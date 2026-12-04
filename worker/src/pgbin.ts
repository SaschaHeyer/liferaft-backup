import { spawn, type SpawnOptions } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

/** Postgres majors the worker image ships (client and server binaries). Supabase runs 15 and 17 today. */
export const SUPPORTED = [15, 16, 17, 18]

/**
 * Where the binaries of one Postgres major live. LIFERAFT_PG_BIN may name a template with {v}
 * (e.g. /opt/pg/{v}/bin); then the Debian layout of the worker image; then Homebrew on macOS.
 */
export function candidates(v: number): string[] {
  const t = process.env.LIFERAFT_PG_BIN
  return [
    ...(t ? [t.replaceAll('{v}', String(v))] : []),
    `/usr/lib/postgresql/${v}/bin`,
    `/opt/homebrew/opt/postgresql@${v}/bin`,
    `/usr/local/opt/postgresql@${v}/bin`,
  ]
}

export function installedMajors(tool = 'pg_dump'): number[] {
  return SUPPORTED.filter((v) => candidates(v).some((d) => existsSync(join(d, tool))))
}

/**
 * The bin directory for a server of major `v`: the same major, or else the lowest newer one. A newer pg_dump can dump
 * an older server, and a newer server can restore an older dump; an older one can do neither reliably.
 */
export function binDir(v: number, tool = 'pg_dump'): { dir: string; major: number } {
  for (const m of SUPPORTED.filter((x) => x >= v)) {
    const dir = candidates(m).find((d) => existsSync(join(d, tool)))
    if (dir) return { dir, major: m }
  }
  throw new Error(`No ${tool} for Postgres ${v} or newer is installed (looked for majors ${SUPPORTED.filter((x) => x >= v).join(', ')})`)
}

export interface RunResult {
  code: number
  stderr: string
}

/** Runs a program, collecting stderr (capped). Never pass secrets as arguments; use env. */
export function run(cmd: string, args: string[], opts: SpawnOptions & { input?: NodeJS.ReadableStream } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { ...opts, stdio: [opts.input ? 'pipe' : 'ignore', opts.stdio === 'inherit' ? 'inherit' : 'ignore', 'pipe'] })
    let stderr = ''
    p.stderr?.on('data', (d: Buffer) => {
      if (stderr.length < 200_000) stderr += d.toString('utf8')
    })
    if (opts.input && p.stdin) {
      opts.input.on('error', (e) => p.kill() && reject(e))
      opts.input.pipe(p.stdin)
      p.stdin.on('error', () => {})
    }
    p.on('error', reject)
    p.on('close', (code) => resolve({ code: code ?? 1, stderr }))
  })
}
