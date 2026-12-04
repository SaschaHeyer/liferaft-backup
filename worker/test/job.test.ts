import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { measure, prune, runBackup, runDrill } from '../src/job.js'
import { accountUsage, LIMITS, stamp, storageUsage } from '../src/model.js'
import { installedMajors } from '../src/pgbin.js'
import { startScratch, type Scratch } from '../src/scratch.js'
import { roleSnippet, SEED } from './fixtures.js'
import { memoryDeps, project } from './memory.js'

const majors = installedMajors('postgres')
const run = majors.length ? describe : describe.skip
const enc = (s: string) => Buffer.from(`enc:${s}`).toString('base64')

run('the job: backup then drill, as the scheduler runs it', () => {
  let src: Scratch
  let dir: string
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'liferaft-job-'))
    src = await startScratch(majors[majors.length - 1], undefined, { tcp: true })
    const c = new pg.Client({ ...src.client, host: '127.0.0.1' })
    await c.connect()
    await c.query(SEED)
    await c.query(roleSnippet('job-pass-123'))
    await c.end()
  }, 120_000)
  afterAll(async () => {
    await src?.stop()
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  it('backs up with a pasted connection string, then drills it and emails the report', async () => {
    const m = memoryDeps(join(dir, 'bucket-sql'))
    m.projects.set('u1/p1', project())
    m.secrets.set('p1', { uid: 'u1', method: 'sql', connEnc: enc(`postgresql://liferaft_backup:job-pass-123@127.0.0.1:${src.port}/postgres`) })

    const b = await runBackup('u1', 'p1', m.deps)
    expect(b.status).toBe('ok')
    expect(b.object).toMatch(/^u1\/p1\/\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z\.sql\.gz$/)
    expect(b.rows).toBe(6141)
    const files = await m.walk()
    expect(files.some((f) => f.endsWith('.manifest.json'))).toBe(true)
    expect(m.projects.get('u1/p1')!.lastBackup).toMatchObject({ ok: true, rows: 6141 })
    // The kept copy is measured after the run: one copy, its size, no Storage files.
    expect(m.projects.get('u1/p1')!.usage).toMatchObject({ newestBytes: b.bytes, copies: 1, storedBytes: b.bytes, filesCount: 0, filesBytes: 0 })
    const acc = m.access.get('u1/p1')!
    expect(acc[0]).toMatchObject({ action: 'pg_dump', role: 'liferaft_backup' })
    // No password anywhere in what is stored for the user to see.
    expect(JSON.stringify([...m.runs.values(), ...m.access.values(), ...m.projects.values()])).not.toContain('job-pass-123')

    const d = await runDrill('u1', 'p1', m.deps)
    expect(d.status).toBe('ok')
    expect(d.drill).toMatchObject({ passed: true, restoredRows: 6141, expectedRows: 6141 })
    expect(m.projects.get('u1/p1')!.lastDrill).toMatchObject({ passed: true })
    expect(m.mails).toHaveLength(1)
    expect(m.mails[0].mail.subject).toBe('Drill passed: 6,141 rows came back (harbor-crm-prod)')
    expect(m.mails[0].mail.html).toContain('All 6,141 rows of harbor-crm-prod came back.')
  }, 240_000)

  it('"Only when something needs attention": a passed drill sends no email, a failed one still does', async () => {
    const m = memoryDeps(join(dir, 'bucket-issues'))
    m.projects.set('u1/p5', project({ reports: 'issues' }))
    m.secrets.set('p5', { uid: 'u1', method: 'sql', connEnc: enc(`postgresql://liferaft_backup:job-pass-123@127.0.0.1:${src.port}/postgres`) })
    const b = await runBackup('u1', 'p5', m.deps)
    expect(b.status).toBe('ok')
    expect((await runDrill('u1', 'p5', m.deps)).drill?.passed).toBe(true)
    expect(m.mails).toHaveLength(0)
    // Break the copy: the drill fails and the owner hears about it despite the setting.
    await writeFile(join(dir, 'bucket-issues', b.object!), Buffer.from('not a backup'))
    expect((await runDrill('u1', 'p5', m.deps)).status).toBe('failed')
    expect(m.mails.map((x) => x.mail.subject)).toEqual(['Action needed: restore drill failed for harbor-crm-prod'])
    // A failed backup is emailed too.
    m.secrets.set('p5', { uid: 'u1', method: 'sql', connEnc: enc(`postgresql://nobody:bad@127.0.0.1:${src.port}/postgres`) })
    expect((await runBackup('u1', 'p5', m.deps)).status).toBe('failed')
    expect(m.mails.map((x) => x.mail.subject)).toContain('Action needed: backup failed for harbor-crm-prod')
  }, 240_000)

  it('"Every report" (and projects from before the setting) gets the passed drill report', async () => {
    for (const reports of ['all', undefined] as const) {
      const m = memoryDeps(join(dir, `bucket-all-${reports}`))
      m.projects.set('u1/p6', project(reports ? { reports } : {}))
      m.secrets.set('p6', { uid: 'u1', method: 'sql', connEnc: enc(`postgresql://liferaft_backup:job-pass-123@127.0.0.1:${src.port}/postgres`) })
      await runBackup('u1', 'p6', m.deps)
      await runDrill('u1', 'p6', m.deps)
      expect(m.mails.map((x) => x.mail.subject)).toEqual(['Drill passed: 6,141 rows came back (harbor-crm-prod)'])
    }
  }, 240_000)

  it('fails the drill when the stored copy was altered', async () => {
    const m = memoryDeps(join(dir, 'bucket-tamper'))
    m.projects.set('u1/p2', project())
    m.secrets.set('p2', { uid: 'u1', method: 'sql', connEnc: enc(`postgresql://liferaft_backup:job-pass-123@127.0.0.1:${src.port}/postgres`) })
    const b = await runBackup('u1', 'p2', m.deps)
    await writeFile(join(dir, 'bucket-tamper', b.object!), Buffer.concat([await readFile(join(dir, 'bucket-tamper', b.object!)), Buffer.from('x')]))
    const d = await runDrill('u1', 'p2', m.deps)
    expect(d.status).toBe('failed')
    expect(d.error).toMatch(/checksum/)
    expect(m.mails[0].mail.subject).toBe('Action needed: restore drill failed for harbor-crm-prod')
  }, 240_000)

  it('records a failed backup without leaking the password when the role is wrong', async () => {
    const m = memoryDeps(join(dir, 'bucket-bad'))
    m.projects.set('u1/p3', project())
    m.secrets.set('p3', { uid: 'u1', method: 'sql', connEnc: enc(`postgresql://nobody:wrong-secret-xyz@127.0.0.1:${src.port}/postgres`) })
    const b = await runBackup('u1', 'p3', m.deps)
    expect(b.status).toBe('failed')
    expect(b.error).not.toContain('wrong-secret-xyz')
    expect(m.projects.get('u1/p3')!.status).toBe('error')
  }, 60_000)

  it('Connect with Supabase: creates a temporary read-only role per run (auth schema readable) and drops it after', async () => {
    const ref = 'abcdefghijklmnopqrst'
    const calls: string[] = []
    const c = new pg.Client({ ...src.client, host: '127.0.0.1' })
    await c.connect()
    const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url)
      calls.push(`${init?.method ?? 'GET'} ${u.replace('https://api.supabase.com', '')}`)
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } })
      if (u.endsWith('/v1/oauth/token')) return json({ access_token: 'at-1', refresh_token: 'rt-2' })
      if (u.endsWith('/database/query') && init?.method === 'POST') {
        // Runs the worker's SQL for real. The pooler logs in as "<role>.<ref>" and strips the ref; locally there is
        // no pooler, so the role gets the full name.
        const sql = (JSON.parse(String(init.body)) as { query: string }).query
        await c.query(sql.replace(/liferaft_run_[0-9a-f]+/g, (r) => `"${r}.${ref}"`))
        return json([])
      }
      if (u.endsWith('/config/database/pooler')) return json([{ database_type: 'PRIMARY', db_host: '127.0.0.1', db_port: src.port, db_name: 'postgres', db_user: 'postgres', pool_mode: 'session' }])
      return new Response('{}', { status: 404 })
    }) as typeof fetch
    const m = memoryDeps(join(dir, 'bucket-oauth'), { fetch: fakeFetch, oauth: { clientId: 'cid', clientSecret: 'csecret' } })
    m.projects.set('u1/p4', project({ method: 'oauth', role: 'temporary read-only role' }))
    m.secrets.set('p4', { uid: 'u1', method: 'oauth', refreshEnc: enc('rt-1') })
    const b = await runBackup('u1', 'p4', m.deps)
    const { rows: leftRows } = await c.query("select count(*)::int as n from pg_roles where rolname like 'liferaft_run_%'")
    await c.end()
    expect(b.status, b.error).toBe('ok')
    expect(b.rows).toBe(6141)
    expect(calls).toEqual(['POST /v1/oauth/token', `POST /v1/projects/${ref}/database/query`, `GET /v1/projects/${ref}/config/database/pooler`, `POST /v1/projects/${ref}/database/query`])
    // The temporary role is gone again.
    expect(leftRows[0].n).toBe(0)
    // The rotated refresh token was stored again, encrypted.
    expect(m.secrets.get('p4')!.refreshEnc).toBe(enc('rt-2'))
    expect(m.access.get('u1/p4')!.map((a) => a.action)).toEqual(['login role created', 'pg_dump', 'login role deleted'])
  }, 120_000)
})

describe('prune', () => {
  it('deletes copies older than the retention and always keeps the newest', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'liferaft-prune-'))
    const now = Date.parse('2026-12-04T03:00:00Z')
    const m = memoryDeps(dir, { now: () => now })
    for (const daysAgo of [0, 3, 8, 40]) await m.deps.uploadJson(`u/p/${stamp(now - daysAgo * 86_400_000)}.sql.gz`, {})
    expect(await prune('u', 'p', 7, m.deps)).toBe(2)
    expect((await m.walk()).length).toBe(2)
    // Only one copy left, even an old one: it stays.
    const m2 = memoryDeps(join(dir, 'b2'), { now: () => now })
    await m2.deps.uploadJson(`u/p/${stamp(now - 90 * 86_400_000)}.sql.gz`, {})
    expect(await prune('u', 'p', 7, m2.deps)).toBe(0)
    await rm(dir, { recursive: true, force: true })
  })
})

describe('storage usage', () => {
  it('sums kept copies and every kept Storage file, not manifests or other projects', () => {
    const u = storageUsage(
      [
        { name: 'u/p/2026-12-01T03-00-00Z.sql.gz', size: 1000 },
        { name: 'u/p/2026-12-01T03-00-00Z.manifest.json', size: 50 },
        { name: 'u/p/2026-12-02T03-00-00Z.sql.gz', size: 1200 },
        { name: 'u/p/files/avatars/a.png', size: 300 },
        { name: 'u/p/files/docs/b/c.pdf', size: 700 },
        { name: 'u/p/files/odd.sql.gz', size: 5 },
        { name: 'u/p2/2026-12-02T03-00-00Z.sql.gz', size: 9999 },
      ],
      'u/p/',
      42,
    )
    expect(u).toEqual({ newestBytes: 1200, copies: 2, storedBytes: 2200, filesCount: 3, filesBytes: 1005, at: 42 })
  })

  it('measures what is left after prune, including Storage files from earlier runs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'liferaft-usage-'))
    const now = Date.parse('2026-12-04T03:00:00Z')
    const m = memoryDeps(dir, { now: () => now })
    for (const daysAgo of [0, 3, 40]) await put(dir, `u/p/${stamp(now - daysAgo * 86_400_000)}.sql.gz`, 'x'.repeat(100))
    await put(dir, 'u/p/files/b/one.txt', 'hello')
    await put(dir, 'u/p/files/b/two.txt', 'world!')
    await prune('u', 'p', 7, m.deps)
    expect(await measure('u', 'p', m.deps)).toEqual({ newestBytes: 100, copies: 2, storedBytes: 200, filesCount: 2, filesBytes: 11, at: now })
    // A failed listing does not fail the backup: no numbers, that is all.
    const broken = memoryDeps(dir, { objectSizes: async () => Promise.reject(new Error('503')) })
    expect(await measure('u', 'p', broken.deps)).toBeNull()
    await rm(dir, { recursive: true, force: true })
  })
})

describe('account allowances', () => {
  it('are pooled per account: 0.5 / 2 / 4 GB of newest copies, 0 / 25 / 100 GB of files', () => {
    expect([LIMITS.free, LIMITS.solo, LIMITS.agency].map((l) => [l.dbAllowanceBytes, l.filesAllowanceBytes])).toEqual([
      [0.5e9, 0],
      [2e9, 25e9],
      [4e9, 100e9],
    ])
  })
  it('adds the newest copy of every project and all kept files; unmeasured projects count with their last good backup', () => {
    const usage = (newestBytes: number, filesBytes: number) => ({ newestBytes, copies: 3, storedBytes: newestBytes * 3, filesCount: 1, filesBytes, at: 0 })
    const a = accountUsage(
      [
        { usage: usage(1.5e9, 10e9), lastBackup: null },
        { usage: usage(0.7e9, 0), lastBackup: null },
        { lastBackup: { runId: 'r', at: 0, ok: true, bytes: 100 } },
        { lastBackup: { runId: 'r', at: 0, ok: false, error: 'x' } },
      ],
      'solo',
    )
    expect(a).toEqual({ dbBytes: 2.2e9 + 100, filesBytes: 10e9, dbAllowanceBytes: 2e9, filesAllowanceBytes: 25e9, measured: 2 })
  })
})

async function put(dir: string, path: string, body: string) {
  await mkdir(dirname(join(dir, path)), { recursive: true })
  await writeFile(join(dir, path), body)
}
