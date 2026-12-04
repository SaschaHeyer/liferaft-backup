import type pg from 'pg'

/**
 * Schemas Supabase manages itself. Their objects come back when a new Supabase project is created, some can't be read
 * by a read-only role (vault, pgsodium), and they hold no user data worth restoring. Everything else is dumped,
 * including `auth` (your users) and `storage` (the metadata of your Storage files).
 */
export const EXCLUDED_SCHEMAS = [
  '_analytics',
  '_realtime',
  '_supavisor',
  'cron',
  'extensions',
  'graphql',
  'graphql_public',
  'net',
  'pgbouncer',
  'pgsodium',
  'pgsodium_masks',
  'pgtle',
  'realtime',
  'supabase_functions',
  'vault',
]

export interface ColumnInfo {
  schema: string
  table: string
  name: string
  /** information_schema data_type, e.g. "text", "character varying", "uuid", "jsonb" */
  type: string
  nullable: boolean
}

export interface TableCount {
  schema: string
  name: string
  rows: number
}

export interface Manifest {
  version: 1
  createdAt: string
  /** e.g. "15.8" and 150008 */
  serverVersion: string
  serverVersionNum: number
  pgDumpMajor: number
  /** true when the row counts and the dump share one snapshot (exact); false when they were taken one after the other. */
  consistent: boolean
  excludedSchemas: string[]
  tables: TableCount[]
  /** Extensions of the source (not plpgsql), so a restore into a new project can create them first. Missing on older copies. */
  extensions?: { name: string; schema: string }[]
  /** Columns of every table outside auth and storage (for choosing what a staging copy masks). Missing on older copies. */
  columns?: ColumnInfo[]
  totalRows: number
  /** of the .sql.gz file */
  bytes: number
  /** what pg_dump streamed before gzip: the plain SQL, about what the dump read from the database. Missing in older manifests. */
  rawBytes?: number
  sha256: string
  format: 'plain-sql-gzip'
}

export const qualified = (t: { schema: string; name: string }) => `${quoteIdent(t.schema)}.${quoteIdent(t.name)}`
export const quoteIdent = (s: string) => `"${s.replaceAll('"', '""')}"`
export const tableKey = (t: { schema: string; name: string }) => `${t.schema}.${t.name}`

/**
 * Ordinary tables (relkind r, which includes partitions but not their parents, so no row is counted twice) outside
 * the system and excluded schemas, and not owned by an extension (pg_dump does not dump those).
 */
export async function listTables(client: pg.Client | pg.PoolClient): Promise<{ schema: string; name: string }[]> {
  const r = await client.query<{ schema: string; name: string }>(
    `select n.nspname as schema, c.relname as name
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relkind = 'r'
        and n.nspname <> all($1::text[])
        and n.nspname not like 'pg\\_%' and n.nspname <> 'information_schema'
        and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')
      order by 1, 2`,
    [EXCLUDED_SCHEMAS],
  )
  return r.rows
}

/** Exact row counts (count(*), not the planner's estimate). */
export async function countRows(client: pg.Client | pg.PoolClient, tables: { schema: string; name: string }[]): Promise<TableCount[]> {
  const out: TableCount[] = []
  for (const t of tables) {
    const r = await client.query<{ n: string }>(`select count(*)::text as n from ${qualified(t)}`)
    out.push({ ...t, rows: Number(r.rows[0].n) })
  }
  return out
}

export const fmt = (n: number) => n.toLocaleString('en-US')
