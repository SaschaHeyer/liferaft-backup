import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { checkAccess, dumpDatabase } from '../src/dump.js'
import { drill } from '../src/drill.js'
import { tableKey, type Manifest } from '../src/manifest.js'
import { installedMajors } from '../src/pgbin.js'
import { startScratch, type Scratch } from '../src/scratch.js'
import { EXPECTED, roleSnippet, SEED } from './fixtures.js'

/**
 * Dump and drill end to end against a real Postgres started on the spot (no Docker needed: initdb + pg_ctl from the
 * installed Postgres binaries). Skipped where no Postgres is installed (the Cloud Build test step); the worker image
 * build runs it, because that image has Postgres 15, 16 and 17.
 */
const majors = installedMajors('postgres')
const run = majors.length ? describe : describe.skip

run('dump and drill against a local Postgres shaped like Supabase', () => {
  let src: Scratch
  let dir: string
  let conn: string
  let manifest: Manifest
  const file = () => join(dir, 'backup.sql.gz')

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'liferaft-test-'))
    src = await startScratch(majors[majors.length - 1], undefined, { tcp: true })
    const c = new pg.Client({ ...src.client, host: '127.0.0.1' })
    await c.connect()
    await c.query(SEED)
    await c.query(roleSnippet('s3cret-Pa55word'))
    await c.end()
    conn = `postgresql://liferaft_backup:s3cret-Pa55word@127.0.0.1:${src.port}/postgres`
  }, 120_000)

  afterAll(async () => {
    await src?.stop()
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  it('checks that the role can bypass RLS and read every table', async () => {
    const a = await checkAccess(conn)
    expect(a.user).toBe('liferaft_backup')
    expect(a.bypassRls).toBe(true)
    expect(a.readAll).toBe(true)
    expect(a.tables).toBe(Object.keys(EXPECTED).length)
  })

  it('dumps every row, including auth and storage, in one snapshot', async () => {
    const r = await dumpDatabase({ conn, outFile: file() })
    manifest = r.manifest
    expect(manifest.consistent).toBe(true)
    const counts = Object.fromEntries(manifest.tables.map((t) => [tableKey(t), t.rows]))
    expect(counts).toEqual(EXPECTED)
    expect(manifest.totalRows).toBe(Object.values(EXPECTED).reduce((a, b) => a + b, 0))
    expect(manifest.bytes).toBeGreaterThan(1000)
    expect(manifest.sha256).toMatch(/^[0-9a-f]{64}$/)
    // Supabase-managed schemas stay out.
    expect(manifest.tables.some((t) => t.schema === 'vault' || t.schema === 'realtime')).toBe(false)
  }, 120_000)

  it('restores the dump into a throwaway Postgres and every row comes back', async () => {
    const d = await drill({ dumpFile: file(), manifest })
    expect(d.tables.filter((t) => !t.ok)).toEqual([])
    expect(d.passed).toBe(true)
    expect(d.restoredRows).toBe(manifest.totalRows)
    expect(d.restoreErrorCount).toBe(0)
  }, 180_000)

  it('fails the drill when a table comes back short or not at all', async () => {
    const tampered: Manifest = {
      ...manifest,
      tables: [...manifest.tables.map((t) => (t.name === 'invoices' ? { ...t, rows: t.rows + 1 } : t)), { schema: 'public', name: 'gone', rows: 5 }],
    }
    const d = await drill({ dumpFile: file(), manifest: tampered })
    expect(d.passed).toBe(false)
    expect(d.tables.find((t) => t.name === 'invoices')).toMatchObject({ ok: false, restored: 4321, expected: 4322 })
    expect(d.tables.find((t) => t.name === 'gone')).toMatchObject({ ok: false, restored: null })
  }, 180_000)

  it('refuses a role without bypassrls: pg_dump stops at the RLS tables', async () => {
    const c = new pg.Client({ ...src.client, host: '127.0.0.1' })
    await c.connect()
    await c.query(`create role weak with login password 'weak-pass'; grant pg_read_all_data to weak;`)
    await c.end()
    const weak = `postgresql://weak:weak-pass@127.0.0.1:${src.port}/postgres`
    expect((await checkAccess(weak)).bypassRls).toBe(false)
    await expect(dumpDatabase({ conn: weak, outFile: join(dir, 'weak.sql.gz') })).rejects.toThrow(/pg_dump failed/)
  }, 120_000)
})
