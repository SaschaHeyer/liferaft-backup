import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runBackup, runBackup as backup } from '../src/job.js'
import { installedMajors } from '../src/pgbin.js'
import { startScratch, type Scratch } from '../src/scratch.js'
import { roleSnippet, SEED } from './fixtures.js'
import { memoryDeps, project } from './memory.js'

const majors = installedMajors('postgres')
const run = majors.length ? describe : describe.skip
const enc = (s: string) => Buffer.from(`enc:${s}`).toString('base64')
const REF = 'abcdefghijklmnopqrst'

/** pg_cron's two tables as the extension creates them (row level security on, like Supabase), with a few jobs. */
const CRON = `
create schema cron;
create table cron.job (jobid bigserial primary key, schedule text not null, command text not null, nodename text not null default 'localhost',
  nodeport int not null default 5432, database text not null default current_database(), username text not null default current_user,
  active boolean not null default true, jobname text);
create table cron.job_run_details (jobid bigint, runid bigserial primary key, job_pid int, database text, username text, command text,
  status text, return_message text, start_time timestamptz, end_time timestamptz);
alter table cron.job enable row level security;
alter table cron.job_run_details enable row level security;
create policy cron_job_policy on cron.job using (username = current_user);
create policy cron_job_run_details_policy on cron.job_run_details using (username = current_user);
revoke all on schema cron from public;
insert into cron.job (jobid, schedule, command, jobname, active) values
  (1, '0 3 * * *', 'delete from public.sessions where expires_at < now()', 'nightly-cleanup', true),
  (2, '*/5 * * * *', 'select 1/0', 'send-digest', true),
  (3, '0 9 * * 1', 'select app.weekly_report()', 'weekly-report', true),
  (4, '30 seconds', 'select 1', null, false);
insert into cron.job_run_details (jobid, status, return_message, start_time, end_time) values
  (1, 'succeeded', '1 row', now() - interval '5 hours', now() - interval '5 hours'),
  (1, 'succeeded', '1 row', now() - interval '29 hours', now() - interval '29 hours'),
  (2, 'succeeded', '1 row', now() - interval '20 minutes', now() - interval '20 minutes'),
  (2, 'failed', 'ERROR:  division by zero', now() - interval '13 minutes', now() - interval '13 minutes'),
  (2, 'failed', 'ERROR:  division by zero', now() - interval '8 minutes', now() - interval '8 minutes'),
  (2, 'failed', 'ERROR:  division by zero', now() - interval '3 minutes', now() - interval '3 minutes'),
  (3, 'succeeded', 'done', now() - interval '20 days', now() - interval '20 days');
`

run('the pg_cron monitor during a backup (pg_read_all_data + BYPASSRLS read cron.*)', () => {
  let src: Scratch
  let dir: string
  let conn: string
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'liferaft-watch-'))
    src = await startScratch(majors[majors.length - 1], undefined, { tcp: true })
    const c = new pg.Client({ ...src.client, host: '127.0.0.1' })
    await c.connect()
    await c.query(SEED)
    await c.query(CRON)
    await c.query(roleSnippet('watch-pass-123'))
    await c.end()
    conn = `postgresql://liferaft_backup:watch-pass-123@127.0.0.1:${src.port}/postgres`
  }, 120_000)
  afterAll(async () => {
    await src?.stop()
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  it('records every job and emails the failing one and the missed one, once', async () => {
    const m = memoryDeps(join(dir, 'b1'))
    m.projects.set('u1/p1', project({ cronPlan: true, reports: 'issues' }))
    m.secrets.set('p1', { uid: 'u1', method: 'sql', connEnc: enc(conn) })
    const b = await runBackup('u1', 'p1', m.deps)
    expect(b.status, b.error).toBe('ok')
    const cron = m.projects.get('u1/p1')!.cron!
    expect(cron).toMatchObject({ present: true, logging: true, source: 'backup', error: null })
    expect(cron.jobs.map((j) => [j.name, j.lastStatus, j.missed])).toEqual([
      ['nightly-cleanup', 'succeeded', false],
      ['send-digest', 'failed', false],
      ['weekly-report', 'succeeded', true],
      ['job 4', null, false],
    ])
    const digest = cron.jobs[1]
    expect(digest).toMatchObject({ failed24h: 3, runs24h: 4, failed7d: 3, lastError: 'ERROR: division by zero', intervalMs: 300_000 })
    expect(cron.jobs[3]).toMatchObject({ active: false, intervalMs: 30_000 })
    expect(m.mails.map((x) => x.mail.subject)).toEqual([
      'Cron job send-digest failed (harbor-crm-prod)',
      expect.stringMatching(/^Cron job weekly-report hasn’t run since [A-Z][a-z]{2} \d+, 20\d\d \(harbor-crm-prod\)$/),
    ])
    const fail = m.mails[0].mail
    expect(fail.text).toContain('Last 24 hours: 3 of 4 runs failed')
    expect(fail.text).toContain('Error: ERROR: division by zero')
    expect(fail.text).toContain('where jobid = 2 order by start_time desc')
    expect(fail.html).toContain('#cron')
    // The dump itself never contains pg_cron's tables.
    expect(b.tables).toBeGreaterThan(0)

    // The next backup: still failing, still missed: no new emails.
    await runBackup('u1', 'p1', m.deps)
    expect(m.mails).toHaveLength(2)
  }, 120_000)

  it('muted: keeps the state, sends nothing; Free: does not read pg_cron at all', async () => {
    const m = memoryDeps(join(dir, 'b2'))
    m.projects.set('u1/p2', project({ cronPlan: true, cronAlerts: false, reports: 'issues' }))
    m.secrets.set('p2', { uid: 'u1', method: 'sql', connEnc: enc(conn) })
    await runBackup('u1', 'p2', m.deps)
    expect(m.projects.get('u1/p2')!.cron!.jobs).toHaveLength(4)
    expect(m.mails).toEqual([])

    const f = memoryDeps(join(dir, 'b3'))
    f.projects.set('u1/p3', project({ cronPlan: false, filesPlan: false, functionsPlan: false }))
    f.secrets.set('p3', { uid: 'u1', method: 'sql', connEnc: enc(conn) })
    expect((await runBackup('u1', 'p3', f.deps)).status).toBe('ok')
    expect(f.projects.get('u1/p3')!.cron).toBeUndefined()
  }, 120_000)

  it('connection string: two failures the way a paused project fails mean "looks paused", one email, then quiet until it is back', async () => {
    // Each run an hour later (run ids are per second).
    let clock = Date.now()
    const m = memoryDeps(join(dir, 'b4'), { now: () => clock })
    const runBackup = (uid: string, pid: string, deps: typeof m.deps) => ((clock += 3_600_000), backup(uid, pid, deps))
    m.projects.set('u1/p4', project({ cronPlan: false, serverVersion: '17.0', reports: 'all' }))
    m.secrets.set('p4', { uid: 'u1', method: 'sql', connEnc: enc(conn) })
    expect((await runBackup('u1', 'p4', m.deps)).status).toBe('ok')
    // The database stops resolving (a paused project's direct host is gone).
    m.secrets.set('p4', { uid: 'u1', method: 'sql', connEnc: enc(`postgresql://liferaft_backup:watch-pass-123@db.${REF}.supabase.invalid:5432/postgres`) })
    expect((await runBackup('u1', 'p4', m.deps)).status).toBe('failed')
    expect(m.mails.map((x) => x.mail.subject)).toEqual(['Action needed: backup failed for harbor-crm-prod'])
    expect(m.projects.get('u1/p4')).toMatchObject({ pauseFails: 1 })
    expect(m.projects.get('u1/p4')!.pausedSince).toBeUndefined()

    await runBackup('u1', 'p4', m.deps)
    const p = m.projects.get('u1/p4')!
    expect(p).toMatchObject({ pauseFails: 2, pauseSource: 'connection', pausedSince: p.pauseFailSince, pauseMailFor: p.pauseFailSince })
    expect(m.mails.map((x) => x.mail.subject).slice(1)).toEqual(['harbor-crm-prod looks paused by Supabase'])
    const mail = m.mails[1].mail
    expect(mail.text).toContain(`https://supabase.com/dashboard/project/${REF}`)
    expect(mail.text).toContain('up to 1 year')
    expect(mail.text).toMatch(/Your Liferaft copies are safe\. The newest is from/)

    await runBackup('u1', 'p4', m.deps)
    expect(m.mails).toHaveLength(2)

    // Back: the next backup gets through, the pause ends, and "Every report" gets the short note.
    m.secrets.set('p4', { uid: 'u1', method: 'sql', connEnc: enc(conn) })
    expect((await runBackup('u1', 'p4', m.deps)).status).toBe('ok')
    expect(m.projects.get('u1/p4')).toMatchObject({ pausedSince: null, pauseFails: 0 })
    expect(m.mails.map((x) => x.mail.subject).slice(2)).toEqual(['harbor-crm-prod is back online'])
  }, 120_000)

  it('a new connection that never worked is not "paused": the usual failure email every time', async () => {
    const m = memoryDeps(join(dir, 'b5'))
    m.projects.set('u1/p5', project({ cronPlan: false, serverVersion: null }))
    m.secrets.set('p5', { uid: 'u1', method: 'sql', connEnc: enc(`postgresql://liferaft_backup:x@db.${REF}.supabase.invalid:5432/postgres`) })
    await runBackup('u1', 'p5', m.deps)
    await runBackup('u1', 'p5', m.deps)
    expect(m.mails.map((x) => x.mail.subject)).toEqual(['Action needed: backup failed for harbor-crm-prod', 'Action needed: backup failed for harbor-crm-prod'])
    expect(m.projects.get('u1/p5')!.pausedSince).toBeUndefined()
  }, 120_000)
})

describe('pause guard with Connect with Supabase', () => {
  function api(status: () => string) {
    const calls: string[] = []
    const f = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url)
      calls.push(`${init?.method ?? 'GET'} ${u.replace('https://api.supabase.com', '')}`)
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } })
      if (u.endsWith('/v1/oauth/token')) return json({ access_token: 'at-1', refresh_token: 'rt-2' })
      if (u.endsWith(`/v1/projects/${REF}`)) return json({ ref: REF, status: status() })
      return new Response('{"message":"nope"}', { status: 500 })
    }) as typeof fetch
    return { f, calls }
  }

  it('skips the backup of a paused project (no failed run, no failure email), emails once, and says when it is back', async () => {
    let status = 'INACTIVE'
    const a = api(() => status)
    const m = memoryDeps(join(tmpdir(), 'liferaft-pause-unused'), { fetch: a.f, oauth: { clientId: 'cid', clientSecret: 'cs' } })
    const t0 = Date.now()
    m.projects.set('u1/p6', project({ method: 'oauth', reports: 'all', nextBackupAt: t0 }))
    m.secrets.set('p6', { uid: 'u1', method: 'oauth', refreshEnc: enc('rt-1') })

    const r = await runBackup('u1', 'p6', m.deps)
    expect(r.status).toBe('skipped')
    expect(m.runs.get('u1/p6') ?? []).toEqual([])
    const p = m.projects.get('u1/p6')!
    expect(p).toMatchObject({ supabaseStatus: 'INACTIVE', pauseSource: 'api', running: null })
    expect(p.pausedSince).toBeGreaterThanOrEqual(t0)
    expect(p.pauseMailFor).toBe(p.pausedSince)
    expect(p.nextBackupAt).toBeGreaterThan(t0 + 5 * 3_600_000)
    expect(m.mails.map((x) => x.mail.subject)).toEqual(['harbor-crm-prod was paused by Supabase'])
    expect(m.mails[0].mail.text).toContain('There is no finished copy yet.')
    expect(a.calls).toEqual(['POST /v1/oauth/token', `GET /v1/projects/${REF}`])

    await runBackup('u1', 'p6', m.deps)
    expect(m.mails).toHaveLength(1)

    // Resumed: the pause ends (the back-online note with "Every report"), and the backup goes on (here it then fails
    // at the next Management API call, which is the usual failure email).
    status = 'ACTIVE_HEALTHY'
    const b = await runBackup('u1', 'p6', m.deps)
    expect(b.status).toBe('failed')
    expect(m.projects.get('u1/p6')).toMatchObject({ pausedSince: null, supabaseStatus: 'ACTIVE_HEALTHY' })
    expect(m.mails.map((x) => x.mail.subject).slice(1)).toEqual(['harbor-crm-prod is back online', 'Action needed: backup failed for harbor-crm-prod'])
  })
})
