import { createReadStream } from 'node:fs'
import { join } from 'node:path'
import { createGunzip } from 'node:zlib'
import pg from 'pg'
import { qualified, tableKey, type Manifest } from './manifest.js'
import { run } from './pgbin.js'
import { startScratch, type Scratch } from './scratch.js'

export interface DrillTable {
  schema: string
  name: string
  expected: number
  /** null when the table did not come back at all */
  restored: number | null
  ok: boolean
}

export interface DrillResult {
  passed: boolean
  tables: DrillTable[]
  expectedRows: number
  restoredRows: number
  /** Errors psql printed while restoring (first 20). Objects that need Supabase-only extensions land here, rows don't. */
  restoreErrors: string[]
  restoreErrorCount: number
  scratchMajor: number
  durationMs: number
}

/**
 * Roles and schemas every Supabase database has. RLS policies and functions in the dump refer to them; without them a
 * policy or function would fail to restore. Created before the restore, like a fresh Supabase project would have them.
 */
export const PRELUDE = `
do $$
declare r text;
begin
  foreach r in array array['anon','authenticated','service_role','authenticator','supabase_admin','supabase_auth_admin',
    'supabase_storage_admin','supabase_functions_admin','supabase_realtime_admin','supabase_replication_admin',
    'supabase_read_only_user','dashboard_user','pgbouncer','supabase_etl_admin']
  loop
    if not exists (select 1 from pg_roles where rolname = r) then execute format('create role %I nologin', r); end if;
  end loop;
end $$;
create schema if not exists extensions;
`
/** Common extensions, created in the extensions schema if the scratch server has them; missing ones are skipped. */
const EXTENSIONS = ['uuid-ossp', 'pgcrypto', 'citext', 'pg_trgm', 'hstore', 'unaccent', 'ltree', 'btree_gist', 'fuzzystrmatch']

/**
 * Restores a dump into a throwaway Postgres of the same major and compares every table's row count with the manifest.
 * The drill passes when every table in the manifest exists again with exactly the same number of rows.
 */
/** psql's ERROR lines, without the input position. */
export const psqlErrors = (stderr: string) => stderr.split('\n').filter((l) => /ERROR:/.test(l))
export const cleanError = (l: string) => l.replace(/^psql:[^:]*:\d+: /, '').slice(0, 300)

/**
 * Loads a dump into a new database "drill" of the scratch server, after the Supabase roles and schemas a fresh
 * project has. Returns a connected client (the caller ends it) and psql's error lines.
 */
export async function loadIntoScratch(s: Scratch, dumpFile: string): Promise<{ client: pg.Client; errors: string[]; env: Record<string, string | undefined> }> {
  const admin = new pg.Client(s.client)
  await admin.connect()
  await admin.query('create database drill')
  await admin.end()
  const client = new pg.Client({ ...s.client, database: 'drill' })
  await client.connect()
  await client.query(PRELUDE)
  for (const e of EXTENSIONS) await client.query(`create extension if not exists "${e}" with schema extensions`).catch(() => undefined)
  const env = { ...process.env, ...s.env, PGDATABASE: 'drill' }
  const res = await run(join(s.bin, 'psql'), ['-X', '-q', '-v', 'ON_ERROR_STOP=0', '-f', '-'], { env, input: createReadStream(dumpFile).pipe(createGunzip()) })
  return { client, errors: psqlErrors(res.stderr), env }
}

export async function drill(o: { dumpFile: string; manifest: Manifest; log?: (m: string, e?: Record<string, unknown>) => void }): Promise<DrillResult> {
  const log = o.log ?? (() => {})
  const started = Date.now()
  const major = Math.floor(o.manifest.serverVersionNum / 10000)
  const s = await startScratch(major, log)
  try {
    const { client, errors } = await loadIntoScratch(s, o.dumpFile)
    try {
      log('drill: restored', { errors: errors.length })

      const existing = new Set(
        (
          await client.query<{ k: string }>(
            `select n.nspname || '.' || c.relname as k from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r','p')`,
          )
        ).rows.map((r) => r.k),
      )
      const tables: DrillTable[] = []
      for (const t of o.manifest.tables) {
        let restored: number | null = null
        if (existing.has(tableKey(t))) restored = Number((await client.query<{ n: string }>(`select count(*)::text as n from ${qualified(t)}`)).rows[0].n)
        tables.push({ schema: t.schema, name: t.name, expected: t.rows, restored, ok: restored === t.rows })
      }
      const result: DrillResult = {
        passed: tables.every((t) => t.ok),
        tables,
        expectedRows: o.manifest.totalRows,
        restoredRows: tables.reduce((n, t) => n + (t.restored ?? 0), 0),
        restoreErrors: errors.slice(0, 20).map(cleanError),
        restoreErrorCount: errors.length,
        scratchMajor: s.major,
        durationMs: Date.now() - started,
      }
      log('drill: compared', { passed: result.passed, tables: tables.length, rows: result.restoredRows })
      return result
    } finally {
      await client.end().catch(() => {})
    }
  } finally {
    await s.stop()
  }
}
