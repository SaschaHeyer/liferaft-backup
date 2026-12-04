import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { egressCheck, measure, prune, runBackup, runDrill } from '../src/job.js'
import { accountUsage, egressAtRisk, egressEstimate, LIMITS, stamp, storageUsage } from '../src/model.js'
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
      if (u.endsWith(`/v1/projects/${ref}`)) return json({ ref, organization_slug: 'acme-org' })
      if (u.endsWith('/v1/organizations/acme-org')) return json({ id: 'acme-org', name: 'Acme', plan: 'free' })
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
    // The status read (pause guard) comes first, right after the token refresh.
    expect(calls).toEqual(['POST /v1/oauth/token', `GET /v1/projects/${ref}`, `POST /v1/projects/${ref}/database/query`, `GET /v1/projects/${ref}/config/database/pooler`, `POST /v1/projects/${ref}/database/query`, `GET /v1/projects/${ref}/functions`, `GET /v1/projects/${ref}`, 'GET /v1/organizations/acme-org'])
    // The Supabase plan is kept for the egress note; the uncompressed dump size for the estimate.
    expect(m.projects.get('u1/p4')!.supabasePlan).toBe('free')
    expect(b.rawBytes).toBeGreaterThan(b.bytes!)
    expect(m.projects.get('u1/p4')!.lastBackup!.rawBytes).toBe(b.rawBytes)
    // The temporary role is gone again.
    expect(leftRows[0].n).toBe(0)
    // The rotated refresh token was stored again, encrypted.
    expect(m.secrets.get('p4')!.refreshEnc).toBe(enc('rt-2'))
    expect(m.access.get('u1/p4')!.map((a) => a.action)).toEqual(['login role created', 'pg_dump', 'login role deleted'])
  }, 120_000)

  /** A fake Management API with Edge Functions; `functions` answers 403 when `scoped` is false (old authorization). */
  async function fnApi(o: { scoped: boolean; calls: string[] }) {
    const ref = 'abcdefghijklmnopqrst'
    const c = new pg.Client({ ...src.client, host: '127.0.0.1' })
    await c.connect()
    const boundary = 'b0undary'
    const form = (slug: string) =>
      [`--${boundary}`, 'content-disposition: form-data; name="metadata"', '', JSON.stringify({ deno2_entrypoint_path: 'file:///src/index.ts' }), `--${boundary}`, `content-disposition: form-data; name="file"; filename="/src/index.ts"`, 'content-type: text/plain', '', `Deno.serve(() => new Response("${slug}"))`, `--${boundary}--`, ''].join('\r\n')
    const f = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url).replace('https://api.supabase.com', '')
      o.calls.push(`${init?.method ?? 'GET'} ${u}`)
      const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } })
      if (u.endsWith('/v1/oauth/token')) return json({ access_token: 'at-1', refresh_token: 'rt-2' })
      if (u.endsWith('/database/query')) {
        await c.query((JSON.parse(String(init!.body)) as { query: string }).query.replace(/liferaft_run_[0-9a-f]+/g, (r) => `"${r}.${ref}"`))
        return json([])
      }
      if (u.endsWith('/config/database/pooler')) return json([{ database_type: 'PRIMARY', db_host: '127.0.0.1', db_port: src.port, db_name: 'postgres', db_user: 'postgres', pool_mode: 'session' }])
      if (u === `/v1/projects/${ref}/functions`) {
        if (!o.scoped) return json({ message: 'missing scope edge_functions:read' }, 403)
        return json([
          { id: '1', slug: 'hello', name: 'hello', status: 'ACTIVE', version: 3, verify_jwt: true, entrypoint_path: 'file:///src/index.ts', created_at: 1, updated_at: 2 },
          { id: '2', slug: 'stripe-webhook', name: 'stripe-webhook', status: 'ACTIVE', version: 7, verify_jwt: false, created_at: 1, updated_at: 2 },
          { id: '3', slug: 'gone', name: 'gone', status: 'REMOVED', version: 1, created_at: 1, updated_at: 2 },
        ])
      }
      const b = new RegExp(`^/v1/projects/${ref}/functions/([^/]+)/body$`).exec(u)
      if (b) return new Response(form(b[1]), { status: 200, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } })
      if (u === `/v1/projects/${ref}/secrets`) return json([{ name: 'STRIPE_SECRET_KEY', value: 'sk_live_should_never_be_stored' }, { name: 'SUPABASE_URL', value: 'x' }])
      return new Response('{}', { status: 404 })
    }) as typeof fetch
    return { f, close: () => c.end() }
  }

  it('Edge Functions: copies code, settings and secret names (never values), and the drill checks every bundle', async () => {
    const calls: string[] = []
    const api = await fnApi({ scoped: true, calls })
    const m = memoryDeps(join(dir, 'bucket-fn'), { fetch: api.f, oauth: { clientId: 'cid', clientSecret: 'cs' } })
    m.projects.set('u1/p7', project({ method: 'oauth', role: 'temporary read-only role', filesPlan: true, functionsPlan: true }))
    m.secrets.set('p7', { uid: 'u1', method: 'oauth', refreshEnc: enc('rt-1') })
    const b = await runBackup('u1', 'p7', m.deps)
    await api.close()
    expect(b.status, b.error).toBe('ok')
    expect(b.functions).toMatchObject({ count: 2, failed: 0, secrets: 1 })
    expect(calls.filter((c) => c.includes('/body'))).toHaveLength(2)
    const p = m.projects.get('u1/p7')!
    expect(p.edgeFunctions).toMatchObject({ count: 2, slugs: ['hello', 'stripe-webhook'], secrets: ['STRIPE_SECRET_KEY'], failed: 0 })
    const stored = await m.walk()
    expect(stored.filter((s) => s.includes('/functions/'))).toHaveLength(3)
    // Secret values never reach the bucket, the run or the project.
    for (const s of stored.filter((x) => x.includes('/functions/'))) expect(await readFile(join(dir, 'bucket-fn', s), 'utf8')).not.toContain('sk_live')
    expect(JSON.stringify([...m.runs.values(), ...m.projects.values(), ...m.access.values()])).not.toContain('sk_live')
    expect(m.access.get('u1/p7')!.map((a) => a.action)).toContain('edge functions')

    const d = await runDrill('u1', 'p7', m.deps)
    expect(d.status, d.error).toBe('ok')
    expect(d.drill?.functions).toEqual({ count: 2, intact: 2, failed: [] })
    expect(m.mails[0].mail.text).toContain('Edge Functions: 2, all intact')

    // A changed bundle fails the drill, though every table matched.
    const body = stored.find((s) => s.endsWith('hello.body'))!
    await writeFile(join(dir, 'bucket-fn', body), 'tampered')
    const d2 = await runDrill('u1', 'p7', m.deps)
    expect(d2.status).toBe('failed')
    expect(d2.drill).toMatchObject({ passed: false, functions: { count: 2, intact: 1, failed: ['hello'] } })
    expect(d2.drill!.tables.every((t) => t.ok)).toBe(true)
    expect(m.mails[1].mail.subject).toBe('Action needed: restore drill failed for harbor-crm-prod')
    expect(m.mails[1].mail.html).toContain('The Edge Function hello does not match the stored checksum.')
  }, 240_000)

  it('Edge Functions: an authorization without the scope keeps the backup good and says to reconnect; Free copies none', async () => {
    const calls: string[] = []
    const api = await fnApi({ scoped: false, calls })
    const m = memoryDeps(join(dir, 'bucket-fn-scope'), { fetch: api.f, oauth: { clientId: 'cid', clientSecret: 'cs' } })
    m.projects.set('u1/p8', project({ method: 'oauth', filesPlan: true }))
    m.secrets.set('p8', { uid: 'u1', method: 'oauth', refreshEnc: enc('rt-1') })
    const b = await runBackup('u1', 'p8', m.deps)
    expect(b.status, b.error).toBe('ok')
    expect(b.functions?.error).toMatch(/Reconnect with Supabase .* Edge Functions/)
    expect(m.projects.get('u1/p8')!.edgeFunctions?.error).toMatch(/Reconnect/)

    calls.length = 0
    const free = memoryDeps(join(dir, 'bucket-fn-free'), { fetch: api.f, oauth: { clientId: 'cid', clientSecret: 'cs' } })
    free.projects.set('u1/p9', project({ method: 'oauth', filesPlan: false, functionsPlan: false }))
    free.secrets.set('p9', { uid: 'u1', method: 'oauth', refreshEnc: enc('rt-1') })
    const fb = await runBackup('u1', 'p9', free.deps)
    await api.close()
    expect(fb.status, fb.error).toBe('ok')
    expect(fb.functions).toBeUndefined()
    expect(calls.some((c) => c.includes('/functions'))).toBe(false)
  }, 240_000)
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

  it('prunes Edge Function snapshots with the same retention and keeps the newest', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'liferaft-prune-fn-'))
    const now = Date.parse('2026-12-04T03:00:00Z')
    const m = memoryDeps(dir, { now: () => now })
    for (const daysAgo of [0, 8]) {
      await m.deps.uploadJson(`u/p/${stamp(now - daysAgo * 86_400_000)}.sql.gz`, {})
      await put(dir, `u/p/functions/${stamp(now - daysAgo * 86_400_000)}/hello.body`, 'x')
      await put(dir, `u/p/functions/${stamp(now - daysAgo * 86_400_000)}/manifest.json`, '{}')
    }
    await prune('u', 'p', 7, m.deps)
    expect((await m.walk()).filter((f) => f.includes('functions/')).sort()).toEqual([`u/p/functions/${stamp(now)}/hello.body`, `u/p/functions/${stamp(now)}/manifest.json`])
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

describe('egress', () => {
  const GB = 1e9
  const backup = (rawBytes: number | undefined, extra: Record<string, number> = {}) => ({ runId: 'r', at: 0, ok: true, bytes: 0.3 * GB, ...(rawBytes != null ? { rawBytes } : {}), ...extra })

  it('estimates what backups read from Supabase per month: database uncompressed plus changed Storage files, per backup', () => {
    expect(egressEstimate({ backupEveryDays: 1, lastBackup: backup(0.2 * GB, { filesBytes: 0.01 * GB }), usage: undefined })).toEqual({
      monthlyBytes: 6.3 * GB,
      dbBytes: 0.2 * GB,
      filesBytes: 0.01 * GB,
      backupsPerMonth: 30,
      estimated: false,
    })
    // Weekly: 30/7 backups a month.
    expect(egressEstimate({ backupEveryDays: 7, lastBackup: backup(0.7 * GB), usage: undefined })!.monthlyBytes).toBe(3 * GB)
    // Only the compressed size known (older runs): ×7, flagged as an estimate.
    const old = egressEstimate({ backupEveryDays: 1, lastBackup: { runId: 'r', at: 0, ok: true, bytes: 10e6 }, usage: undefined })!
    expect(old).toMatchObject({ dbBytes: 70e6, estimated: true, monthlyBytes: 2.1 * GB })
    expect(egressEstimate({ backupEveryDays: 1, lastBackup: null, usage: undefined })).toBeNull()
  })

  it('is at risk above 4 GB a month on Supabase Free or an unknown plan, never on a paid plan', () => {
    const e = egressEstimate({ backupEveryDays: 1, lastBackup: backup(0.2 * GB), usage: undefined })
    expect(egressAtRisk(e, 'free')).toBe(true)
    expect(egressAtRisk(e, null)).toBe(true)
    expect(egressAtRisk(e, 'pro')).toBe(false)
    expect(egressAtRisk(egressEstimate({ backupEveryDays: 7, lastBackup: backup(0.2 * GB), usage: undefined }), 'free')).toBe(false)
  })

  it('emails once per crossing, never twice in 30 days, again after dropping below and crossing again', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'liferaft-egress-'))
    let now = Date.parse('2026-12-04T03:00:00Z')
    const m = memoryDeps(dir, { now: () => now })
    let p = project({ name: 'harbor-crm-prod', backupEveryDays: 1, reports: 'issues', supabasePlan: 'free' })
    const step = async (rawBytes: number, days: number) => {
      now += days * 86_400_000
      p = { ...p, lastBackup: backup(rawBytes) }
      p = { ...p, ...(await egressCheck('u', 'p1', p, m.deps)) }
    }
    await step(0.2 * GB, 0) // 6 GB/month: first crossing
    expect(m.mails).toHaveLength(1)
    expect(p).toMatchObject({ egressOver: true, egressWarnedBytes: 6 * GB })
    await step(0.21 * GB, 1) // still above: nothing new
    expect(m.mails).toHaveLength(1)
    await step(0.05 * GB, 1) // dropped below
    expect(p.egressOver).toBe(false)
    await step(0.2 * GB, 1) // crossed again, but within 30 days of the last email
    expect(m.mails).toHaveLength(1)
    await step(0.2 * GB, 30) // 30 days later and still above: sent
    expect(m.mails).toHaveLength(2)
    await step(0.05 * GB, 1)
    await step(0.2 * GB, 31) // dropped and crossed again after 30 days: sent
    expect(m.mails).toHaveLength(3)

    const mail = m.mails[0].mail
    expect(mail.subject).toBe("harbor-crm-prod may exceed Supabase Free's egress")
    expect(mail.html).toContain('Heads-up')
    expect(mail.html).toContain('Switch to weekly')
    expect(mail.html).toContain('/app/projects/p1#backup-frequency')
    expect(mail.text).toContain('Database (uncompressed): 200 MB')
    expect(mail.text).toContain('Backups per month: 30')
    expect(mail.text).toContain('Read from Supabase: about 6 GB/month')
    expect(mail.text).toContain('1. Switch this project to weekly backups')
    expect(mail.text).toContain('2. Or upgrade the Supabase project')
    expect(mail.text).not.toMatch(/urgent|warning|danger|!/i)

    // A paid Supabase plan: no email.
    const paid = memoryDeps(join(dir, 'paid'), { now: () => now })
    expect(await egressCheck('u', 'p2', project({ supabasePlan: 'pro', lastBackup: backup(0.5 * GB) }), paid.deps)).toEqual({})
    expect(paid.mails).toHaveLength(0)
    // A failed send stores nothing, so the next backup tries again.
    const broken = memoryDeps(join(dir, 'broken'), { now: () => now, sendMail: async () => Promise.reject(new Error('smtp')) })
    expect(await egressCheck('u', 'p3', project({ lastBackup: backup(0.5 * GB) }), broken.deps)).toEqual({})
    await rm(dir, { recursive: true, force: true })
  })
})

async function put(dir: string, path: string, body: string) {
  await mkdir(dirname(join(dir, path)), { recursive: true })
  await writeFile(join(dir, path), body)
}
