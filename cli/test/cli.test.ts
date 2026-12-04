import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { installedMajors, startScratch } from 'liferaft-worker'
import { describe, expect, it } from 'vitest'
import { main, snippet } from '../src/cli.js'

const capture = () => {
  const out: string[] = []
  const err: string[] = []
  return { io: { out: (s: string) => void out.push(s), err: (s: string) => void err.push(s) }, out, err }
}

describe('liferaft-backup', () => {
  it('prints help and the role snippet', async () => {
    const c = capture()
    expect(await main(['--help'], c.io)).toBe(0)
    expect(c.out[0]).toMatch(/^liferaft-backup:/)
    const s = snippet('pw-123')
    expect(s).toContain("create role liferaft_backup with login password 'pw-123' bypassrls;")
    expect(s).toContain('grant pg_read_all_data to liferaft_backup;')
    expect(snippet()).not.toBe(snippet())
  })

  it('rejects unknown commands', async () => {
    const c = capture()
    expect(await main(['restore'], c.io)).toBe(2)
  })

  const majors = installedMajors('postgres')
  it.skipIf(!majors.length)('dumps a database and drills the file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'liferaft-cli-'))
    const s = await startScratch(majors[majors.length - 1], undefined, { tcp: true })
    try {
      const c = new pg.Client({ ...s.client, host: '127.0.0.1' })
      await c.connect()
      await c.query(`create table public.notes (id int primary key, body text); insert into public.notes select g, 'note ' || g from generate_series(1, 1284) g;
        alter table public.notes enable row level security; ${snippet('cli-pass')}`)
      await c.end()
      const file = join(dir, 'b.sql.gz')
      const d = capture()
      expect(await main(['dump', `postgresql://liferaft_backup:cli-pass@127.0.0.1:${s.port}/postgres`, '-o', file], d.io)).toBe(0)
      expect(d.out[0]).toMatch(/^1,284 rows in 1 tables/)
      expect(d.err.join('\n')).not.toContain('cli-pass')
      expect(JSON.parse(await readFile(join(dir, 'b.manifest.json'), 'utf8')).totalRows).toBe(1284)
      const r = capture()
      expect(await main(['drill', file], r.io)).toBe(0)
      expect(r.out.at(-1)).toMatch(/^\nPASSED: 1,284 rows\. All of them came back\./)
    } finally {
      await s.stop()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
