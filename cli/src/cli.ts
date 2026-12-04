#!/usr/bin/env node
/**
 * liferaft-backup: the same dump and restore drill the hosted Liferaft runs every night, on your own machine.
 *
 *   npx liferaft-backup snippet                     SQL for a read-only backup role (bypassrls + pg_read_all_data)
 *   npx liferaft-backup dump <connection> [-o file]  pg_dump with exact row counts from the same snapshot
 *   npx liferaft-backup drill <file.sql.gz>          restore into a throwaway Postgres and count every row again
 *
 * Needs the Postgres binaries (pg_dump, psql, initdb, pg_ctl, postgres) of the server's major version or newer.
 * Functional Source License (FSL-1.1-MIT). https://github.com/SaschaHeyer/liferaft-backup
 */
import { randomBytes } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { checkAccess, drill, dumpDatabase, fmt, maskConn, parseConn, type Manifest } from 'liferaft-worker'

export const HELP = `liferaft-backup: back up a Supabase (or any Postgres) database and prove the copy restores.

Usage:
  liferaft-backup snippet
      Print the SQL for a read-only backup role. Run it in the Supabase SQL editor.
  liferaft-backup dump <postgresql://…> [-o backup.sql.gz]
      Dump schema and data (including auth and storage) to a gzip file, plus <file>.manifest.json with the exact
      row count of every table, taken in the same snapshot as the dump.
  liferaft-backup drill <backup.sql.gz> [--manifest <file>]
      Restore the dump into a throwaway Postgres started on the spot and compare every table's rows with the
      manifest. Exits with 1 when anything does not match.

Tip: pass the connection string in the LIFERAFT_DB environment variable instead of the command line, so it does not
end up in your shell history: LIFERAFT_DB=postgresql://… liferaft-backup dump -o backup.sql.gz

Hosted, nightly and with weekly drills: https://liferaftbackups.com`

export interface Io {
  out(s: string): void
  err(s: string): void
}

const consoleIo: Io = { out: (s) => console.log(s), err: (s) => console.error(s) }

export function snippet(password = randomBytes(18).toString('base64url')): string {
  return `-- A login role that can read every table, also those with row level security, and nothing else.
create role liferaft_backup with login password '${password}' bypassrls;
grant pg_read_all_data to liferaft_backup;

-- Connect through the session pooler as liferaft_backup.<project-ref> with this password.
-- Remove it again any time:  drop role liferaft_backup;`
}

function flag(args: string[], name: string, short?: string): string | undefined {
  const i = args.findIndex((a) => a === name || (short && a === short))
  if (i < 0) return undefined
  const v = args[i + 1]
  args.splice(i, 2)
  return v
}

const pad = (s: string, n: number) => (s.length >= n ? s : s + ' '.repeat(n - s.length))
const lpad = (s: string, n: number) => (s.length >= n ? s : ' '.repeat(n - s.length) + s)

export async function main(argv: string[], io: Io = consoleIo): Promise<number> {
  const args = [...argv]
  const cmd = args.shift()
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    io.out(HELP)
    return cmd ? 0 : 1
  }
  if (cmd === 'snippet') {
    io.out(snippet())
    return 0
  }
  if (cmd === 'dump') {
    const outFile = flag(args, '--out', '-o') ?? `backup-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.sql.gz`
    const conn = args[0] ?? process.env.LIFERAFT_DB
    if (!conn) {
      io.err('Give a connection string (postgresql://…) or set LIFERAFT_DB.')
      return 2
    }
    parseConn(conn)
    io.err(`Connecting to ${maskConn(conn)}`)
    const a = await checkAccess(conn)
    if (!a.bypassRls) io.err(`Warning: ${a.user} cannot bypass row level security; pg_dump will stop at the first table with RLS. Run "liferaft-backup snippet".`)
    const { manifest, durationMs } = await dumpDatabase({ conn, outFile })
    await writeFile(`${outFile.replace(/\.sql\.gz$/, '')}.manifest.json`, JSON.stringify(manifest, null, 2))
    io.out(`${fmt(manifest.totalRows)} rows in ${manifest.tables.length} tables from Postgres ${manifest.serverVersion}, ${(manifest.bytes / 1e6).toFixed(1)} MB in ${(durationMs / 1000).toFixed(1)} s`)
    io.out(`${manifest.consistent ? 'Counts and dump share one snapshot.' : 'No snapshot (transaction pooler?): counts were taken just before the dump.'}`)
    io.out(`Wrote ${outFile} and ${basename(outFile.replace(/\.sql\.gz$/, ''))}.manifest.json. Check it restores: liferaft-backup drill ${outFile}`)
    return 0
  }
  if (cmd === 'drill') {
    const manifestFile = flag(args, '--manifest')
    const file = args[0]
    if (!file) {
      io.err('Give the .sql.gz file to restore.')
      return 2
    }
    const manifest = JSON.parse(await readFile(manifestFile ?? `${file.replace(/\.sql\.gz$/, '')}.manifest.json`, 'utf8')) as Manifest
    io.err(`Restoring ${file} into a throwaway Postgres ${Math.floor(manifest.serverVersionNum / 10000)}…`)
    const d = await drill({ dumpFile: file, manifest })
    const w = Math.min(48, Math.max(5, ...d.tables.map((t) => `${t.schema}.${t.name}`.length)))
    io.out(`${pad('Table', w)}  ${lpad('Backup', 12)}  ${lpad('Restored', 12)}  Check`)
    for (const t of d.tables) io.out(`${pad(`${t.schema}.${t.name}`, w)}  ${lpad(fmt(t.expected), 12)}  ${lpad(t.restored === null ? 'missing' : fmt(t.restored), 12)}  ${t.ok ? 'match' : 'MISMATCH'}`)
    if (d.restoreErrorCount) io.out(`\n${d.restoreErrorCount} objects did not restore (usually Supabase-only extensions; rows are not affected). First: ${d.restoreErrors[0]}`)
    io.out(d.passed ? `\nPASSED: ${fmt(d.restoredRows)} rows. All of them came back. (${(d.durationMs / 1000).toFixed(1)} s)` : `\nFAILED: ${d.tables.filter((t) => !t.ok).length} tables do not match the manifest.`)
    return d.passed ? 0 : 1
  }
  io.err(`Unknown command "${cmd}".\n\n${HELP}`)
  return 2
}

const invoked = process.argv[1] && import.meta.url.endsWith(basename(process.argv[1]))
if (invoked) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(e instanceof Error ? e.message : String(e))
      process.exit(1)
    },
  )
}
