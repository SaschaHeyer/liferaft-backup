import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'
import pg from 'pg'
import { clientConfig, parseConn, pgEnv, scrub } from './conn.js'
import { countRows, EXCLUDED_SCHEMAS, listTables, type ColumnInfo, type Manifest } from './manifest.js'
import { binDir } from './pgbin.js'

export interface DumpOptions {
  /** postgresql://… of a role that can read everything (bypassrls + pg_read_all_data, or a Supabase login role). */
  conn: string
  /** Where the .sql.gz goes. */
  outFile: string
  log?: (msg: string, extra?: Record<string, unknown>) => void
}

export interface DumpResult {
  manifest: Manifest
  durationMs: number
}

/** pg_dump flags: plain SQL that restores into any Postgres, without owners and grants (roles differ per project). */
export function dumpArgs(snapshot: string | null): string[] {
  return [
    '--format=plain',
    '--no-owner',
    '--no-privileges',
    '--no-publications',
    '--no-subscriptions',
    '--no-comments',
    '--quote-all-identifiers',
    ...EXCLUDED_SCHEMAS.map((s) => `--exclude-schema=${s}`),
    ...(snapshot ? [`--snapshot=${snapshot}`] : []),
  ]
}

/**
 * Dumps one database to a gzip file and writes its manifest: every table with its exact row count.
 *
 * Consistency: a REPEATABLE READ transaction exports its snapshot, the row counts are taken inside it, and pg_dump
 * runs with --snapshot on the same snapshot while the transaction stays open. So the counts describe exactly the rows
 * in the file, even while the app keeps writing. Where a snapshot can't be exported (transaction-mode pooler), the
 * counts are taken right before the dump and the manifest says consistent: false.
 */
export async function dumpDatabase(o: DumpOptions): Promise<DumpResult> {
  const log = o.log ?? (() => {})
  const info = parseConn(o.conn)
  const started = Date.now()
  const client = new pg.Client(clientConfig(info))
  await client.connect()
  try {
    const v = await client.query<{ num: string; ver: string }>(`select current_setting('server_version_num') as num, current_setting('server_version') as ver`)
    const serverVersionNum = Number(v.rows[0].num)
    const serverVersion = v.rows[0].ver.split(' ')[0]
    const major = Math.floor(serverVersionNum / 10000)
    const { dir, major: pgDumpMajor } = binDir(major, 'pg_dump')
    log('dump: server version', { serverVersion, pgDumpMajor })

    // pg_export_snapshot can't run in a subtransaction, so no savepoint: on failure, start the transaction again.
    await client.query('begin isolation level repeatable read read only')
    let snapshot: string | null = null
    try {
      snapshot = (await client.query<{ id: string }>('select pg_export_snapshot() as id')).rows[0].id
    } catch {
      await client.query('rollback')
      await client.query('begin isolation level repeatable read read only')
      log('dump: no exported snapshot (pooler in transaction mode?); counts are taken just before the dump')
    }
    const tables = await countRows(client, await listTables(client))
    const extensions = (await client.query<{ name: string; schema: string }>(`select e.extname as name, n.nspname as schema from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname <> 'plpgsql' order by 1`)).rows
    const listed = new Set(tables.map((t) => `${t.schema}.${t.name}`))
    const columns = (
      await client.query<ColumnInfo>(
        `select table_schema as schema, table_name as "table", column_name as name, data_type as type, is_nullable = 'YES' as nullable
           from information_schema.columns where table_schema not in ('auth', 'storage') order by table_schema, table_name, ordinal_position`,
      )
    ).rows.filter((c) => listed.has(`${c.schema}.${c.table}`))

    const hash = createHash('sha256')
    let bytes = 0
    const meter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        hash.update(chunk)
        bytes += chunk.length
        cb(null, chunk)
      },
    })
    let rawBytes = 0
    const rawMeter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        rawBytes += chunk.length
        cb(null, chunk)
      },
    })
    const p = spawn(join(dir, 'pg_dump'), dumpArgs(snapshot), { env: { ...process.env, ...pgEnv(info) }, stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    p.stderr.on('data', (d: Buffer) => {
      if (stderr.length < 100_000) stderr += d.toString('utf8')
    })
    const exited = new Promise<number>((resolve, reject) => {
      p.on('error', reject)
      p.on('close', (code) => resolve(code ?? 1))
    })
    await pipeline(p.stdout, rawMeter, createGzip({ level: 6 }), meter, createWriteStream(o.outFile))
    const code = await exited
    if (code !== 0) throw new Error(`pg_dump failed (exit ${code}): ${scrub(stderr.trim().split('\n').slice(-3).join(' '), [info.password])}`)
    await client.query('commit')

    const manifest: Manifest = {
      version: 1,
      createdAt: new Date(started).toISOString(),
      serverVersion,
      serverVersionNum,
      pgDumpMajor,
      consistent: snapshot !== null,
      excludedSchemas: EXCLUDED_SCHEMAS,
      tables,
      extensions,
      columns,
      totalRows: tables.reduce((s, t) => s + t.rows, 0),
      bytes,
      rawBytes,
      sha256: hash.digest('hex'),
      format: 'plain-sql-gzip',
    }
    log('dump: done', { tables: tables.length, rows: manifest.totalRows, bytes, rawBytes })
    return { manifest, durationMs: Date.now() - started }
  } finally {
    await client.end().catch(() => {})
  }
}

/** What a role can read, checked before a project is saved: can it log in, bypass RLS and read every table? */
export async function checkAccess(conn: string): Promise<{ serverVersion: string; user: string; bypassRls: boolean; readAll: boolean; tables: number }> {
  const info = parseConn(conn)
  const client = new pg.Client(clientConfig(info))
  await client.connect()
  try {
    const r = await client.query<{ ver: string; usr: string; bypass: boolean; readall: boolean }>(
      `select current_setting('server_version') as ver, current_user as usr,
              (select rolbypassrls from pg_roles where rolname = current_user) as bypass,
              (pg_has_role(current_user, 'pg_read_all_data', 'MEMBER') or (select rolsuper from pg_roles where rolname = current_user)) as readall`,
    )
    const tables = (await listTables(client)).length
    const row = r.rows[0]
    return { serverVersion: row.ver.split(' ')[0], user: row.usr, bypassRls: !!row.bypass, readAll: !!row.readall, tables }
  } finally {
    await client.end().catch(() => {})
  }
}
