import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { binDir, run } from './pgbin.js'

export interface Scratch {
  /** Unix socket directory, usable as PGHOST. */
  host: string
  port: number
  major: number
  bin: string
  env: Record<string, string>
  /** node-postgres config for the superuser */
  client: { host: string; port: number; user: string; database: string }
  stop(): Promise<void>
}

/**
 * A throwaway Postgres inside this container: initdb into a temp dir, listen on a unix socket only (no TCP), trust
 * auth for the local superuser, durability switched off because the data is thrown away after the drill.
 * Runs as a non-root user (initdb refuses root).
 */
export async function startScratch(
  major: number,
  log: (m: string, e?: Record<string, unknown>) => void = () => {},
  opts: { tcp?: boolean; superuser?: string } = {},
): Promise<Scratch> {
  const { dir: bin, major: actual } = binDir(major, 'postgres')
  // Unix socket paths are limited to ~100 bytes; macOS's per-user tmpdir is too long for that, so prefer /tmp.
  const root = process.env.LIFERAFT_TMP || (tmpdir().length > 40 ? '/tmp' : tmpdir())
  const base = await mkdtemp(join(root, 'liferaft-pg-'))
  const data = join(base, 'data')
  const port = 20000 + Math.floor(Math.random() * 20000)
  // A valid locale in the environment: macOS otherwise makes the postmaster multithreaded at startup and it refuses.
  const penv = { ...process.env, LC_ALL: 'C', LANG: 'C' }
  const init = await run(join(bin, 'initdb'), ['-D', data, '-U', opts.superuser ?? 'postgres', '--auth=trust', '-E', 'UTF8', '--locale=C', '--no-sync'], { env: penv })
  if (init.code !== 0) throw new Error(`initdb failed: ${init.stderr.trim().split('\n').slice(-2).join(' ')}`)
  const flags = `-p ${port} -k ${base} -c listen_addresses=${opts.tcp ? '127.0.0.1' : ''} -c fsync=off -c full_page_writes=off -c synchronous_commit=off -c max_wal_size=2GB -c maintenance_work_mem=256MB`
  const start = await run(join(bin, 'pg_ctl'), ['-D', data, '-l', join(base, 'server.log'), '-o', flags, '-w', '-t', '60', 'start'], { env: penv })
  if (start.code !== 0) {
    const tail = await readFile(join(base, 'server.log'), 'utf8').catch(() => '')
    await rm(base, { recursive: true, force: true })
    throw new Error(`Postgres ${actual} did not start: ${(tail || start.stderr).trim().split('\n').slice(-3).join(' ')}`)
  }
  log('scratch: postgres started', { major: actual })
  const env = { PGHOST: base, PGPORT: String(port), PGUSER: opts.superuser ?? 'postgres', PGDATABASE: 'postgres', PGSSLMODE: 'disable' }
  return {
    host: base,
    port,
    major: actual,
    bin,
    env,
    client: { host: base, port, user: opts.superuser ?? 'postgres', database: 'postgres' },
    async stop() {
      await run(join(bin, 'pg_ctl'), ['-D', data, '-m', 'immediate', '-w', 'stop']).catch(() => undefined)
      await rm(base, { recursive: true, force: true })
    },
  }
}
