import { describe, expect, it } from 'vitest'
import { longestGap, mergeCron, nextFire, parseSchedule, type CronRow } from '../src/cron.js'

const MIN = 60_000
const H = 3_600_000
const DAY = 86_400_000
const gap = (s: string) => {
  const p = parseSchedule(s)
  return p ? longestGap(p) : null
}

describe('pg_cron schedules', () => {
  it('reads cron fields, shorthands and pg_cron’s seconds syntax', () => {
    expect(gap('* * * * *')).toBe(MIN)
    expect(gap('*/5 * * * *')).toBe(5 * MIN)
    expect(gap('0 3 * * *')).toBe(DAY)
    expect(gap('15,45 * * * *')).toBe(30 * MIN)
    expect(gap('0 9-17/4 * * *')).toBe(16 * H) // 9, 13, 17, then 9 the next day
    expect(gap('0 9 * * 1-5')).toBe(3 * DAY) // Friday to Monday
    expect(gap('0 9 * * mon-fri')).toBe(3 * DAY)
    expect(gap('0 0 * * 7')).toBe(7 * DAY) // 7 is Sunday too
    expect(gap('@hourly')).toBe(H)
    expect(gap('@daily')).toBe(DAY)
    expect(gap('@weekly')).toBe(7 * DAY)
    expect(gap('@monthly')).toBe(31 * DAY)
    expect(gap('0 0 $ * *')).toBe(31 * DAY) // last day of the month: Feb 29 → Mar 31
    expect(gap('0 12 1 jan *')).toBe(366 * DAY)
    expect(gap('30 seconds')).toBe(30_000)
    expect(gap('1 second')).toBe(1000)
  })

  it('refuses what pg_cron would refuse (no missed-run check for those jobs)', () => {
    for (const s of ['61 * * * *', '* 24 * * *', '* * 0 * *', '* * * 13 *', 'foo', '* * * *', '@reboot', '60 seconds', '0 seconds', '5-1 * * * *', '*/0 * * * *']) expect(parseSchedule(s), s).toBeNull()
  })

  it('fires on the day of month OR the weekday when both are given, like cron', () => {
    const s = parseSchedule('0 0 13 * 5')!
    // Thu 2026-11-12 → Fri 2026-11-13 (both), then Fri 2026-11-20 (weekday only), … Sun 2026-12-13 (day only)
    let t = Date.UTC(2026, 10, 12)
    const fires: string[] = []
    for (let i = 0; i < 6; i++) {
      t = nextFire(s, t)!
      fires.push(new Date(t).toISOString().slice(0, 10))
    }
    expect(fires).toEqual(['2026-11-13', '2026-11-20', '2026-11-27', '2026-12-04', '2026-12-11', '2026-12-13'])
  })
})

const NOW = Date.UTC(2026, 11, 4, 12)
const iso = (ms: number) => new Date(ms).toISOString()
const row = (o: Partial<Record<string, unknown>> = {}): CronRow => ({
  jobid: '1',
  jobname: 'send-digest',
  command: 'select app.send_digest()',
  schedule: '*/5 * * * *',
  active: true,
  last_start: iso(NOW - 2 * MIN),
  last_status: 'succeeded',
  last_ok: iso(NOW - 2 * MIN),
  runs_24h: '288',
  failed_24h: '0',
  runs_7d: '2016',
  failed_7d: '0',
  last_fail_at: null,
  last_fail_message: null,
  logging: true,
  ...o,
})

describe('the cron monitor', () => {
  it('opens a failure incident once, keeps quiet while it keeps failing, closes it on a success', () => {
    const fail = (at: number) => row({ last_start: iso(at), last_status: 'failed', last_fail_at: iso(at), last_fail_message: 'ERROR:  division by zero\nCONTEXT: postgresql://u:secret@h/db', failed_24h: '3' })
    const a = mergeCron(null, [fail(NOW - 3 * MIN)], NOW, 'hourly')
    expect(a.alerts.map((x) => x.kind)).toEqual(['failed'])
    const j = a.state.jobs[0]
    expect(j).toMatchObject({ id: 1, name: 'send-digest', failed24h: 3, failingSince: NOW - 3 * MIN, failAlertedAt: NOW })
    expect(j.lastError).toBe('ERROR: division by zero CONTEXT: postgresql://…')

    const b = mergeCron(a.state, [fail(NOW + H - MIN)], NOW + H, 'hourly')
    expect(b.alerts).toEqual([])
    expect(b.state.jobs[0].failingSince).toBe(NOW - 3 * MIN)

    const c = mergeCron(b.state, [row({ last_start: iso(NOW + 2 * H - MIN), last_ok: iso(NOW + 2 * H - MIN), last_fail_at: iso(NOW + H - MIN) })], NOW + 2 * H, 'hourly')
    expect(c.alerts).toEqual([])
    expect(c.state.jobs[0].failingSince).toBeNull()

    // A new failure the same day: a new incident, but at most one email a day per job.
    const d = mergeCron(c.state, [fail(NOW + 3 * H - MIN)], NOW + 3 * H, 'hourly')
    expect(d.alerts).toEqual([])
    expect(d.state.jobs[0].failingSince).toBe(NOW + 3 * H - MIN)
    const e = mergeCron(mergeCron(d.state, [row({ last_start: iso(NOW + 25 * H), last_ok: iso(NOW + 25 * H), last_fail_at: iso(NOW + 3 * H - MIN) })], NOW + 25 * H, 'hourly').state, [fail(NOW + 26 * H - MIN)], NOW + 26 * H, 'hourly')
    expect(e.alerts.map((x) => x.kind)).toEqual(['failed'])
  })

  it('does not email failures older than the last check, nor on the first look at failures older than a day', () => {
    expect(mergeCron(null, [row({ last_status: 'succeeded', last_fail_at: iso(NOW - 2 * DAY) })], NOW, 'backup').alerts).toEqual([])
    const first = mergeCron(null, [row()], NOW, 'backup')
    expect(mergeCron(first.state, [row({ last_start: iso(NOW + H - MIN), last_ok: iso(NOW + H - MIN), last_fail_at: iso(NOW - MIN) })], NOW + H, 'hourly').alerts).toEqual([])
  })

  it('flags a job that has not run for twice its gap, once, until it runs again', () => {
    const weekly = (last: number) => row({ jobid: 3, jobname: 'weekly-report', schedule: '0 9 * * 1', last_start: iso(last), last_ok: iso(last) })
    const a = mergeCron(null, [weekly(NOW - 20 * DAY)], NOW, 'backup')
    expect(a.alerts.map((x) => x.kind)).toEqual(['missed'])
    expect(a.state.jobs[0]).toMatchObject({ missed: true, intervalMs: 7 * DAY })
    const b = mergeCron(a.state, [weekly(NOW - 20 * DAY)], NOW + H, 'hourly')
    expect(b.alerts).toEqual([])
    const c = mergeCron(b.state, [weekly(NOW + H)], NOW + 2 * H, 'hourly')
    expect(c.state.jobs[0]).toMatchObject({ missed: false, missedAlertedAt: null })
    // Not missed within twice the gap.
    expect(mergeCron(null, [weekly(NOW - 13 * DAY)], NOW, 'backup').state.jobs[0].missed).toBe(false)
  })

  it('judges no missed runs for inactive jobs, running jobs, unreadable schedules, without run logging, or before a resume', () => {
    const old = { last_start: iso(NOW - 3 * DAY), last_ok: iso(NOW - 3 * DAY) }
    expect(mergeCron(null, [row({ ...old, active: false })], NOW, 'backup').state.jobs[0].missed).toBe(false)
    expect(mergeCron(null, [row({ ...old, last_status: 'running' })], NOW, 'backup').state.jobs[0].missed).toBe(false)
    expect(mergeCron(null, [row({ ...old, schedule: '@reboot' })], NOW, 'backup').state.jobs[0]).toMatchObject({ missed: false, intervalMs: null })
    expect(mergeCron(null, [row({ ...old, logging: false })], NOW, 'backup').state).toMatchObject({ logging: false, jobs: [{ missed: false }] })
    expect(mergeCron(null, [row(old)], NOW, 'backup', NOW - 5 * MIN).state.jobs[0].missed).toBe(false)
    // A minute job counts as missed after 15 minutes, not after 2.
    expect(mergeCron(null, [row({ schedule: '* * * * *', last_start: iso(NOW - 10 * MIN) })], NOW, 'backup').state.jobs[0].missed).toBe(false)
    expect(mergeCron(null, [row({ schedule: '* * * * *', last_start: iso(NOW - 20 * MIN) })], NOW, 'backup').state.jobs[0].missed).toBe(true)
  })

  it('without pg_cron: an empty state, no emails', () => {
    expect(mergeCron(null, null, NOW, 'backup')).toEqual({ state: { checkedAt: NOW, source: 'backup', present: false, logging: false, jobs: [], error: null }, alerts: [] })
  })
})
