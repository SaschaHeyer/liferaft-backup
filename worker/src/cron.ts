/**
 * pg_cron monitor: reads cron.job and cron.job_run_details (when the extension exists), keeps a small state per job
 * on the project, and says which jobs need an email: a failed run, or no run for longer than the schedule allows.
 * Read-only: two SELECTs, no parameters. pg_read_all_data covers both tables (USAGE on every schema, SELECT on every
 * table) and BYPASSRLS gets past pg_cron's row-level policies, so the backup role and the hourly Management API query
 * see every job. Without pg_cron nothing is read and nothing is shown.
 */
import { scrub } from './conn.js'

// ---------------------------------------------------------------- schedules

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

const SHORTHANDS: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
}

export type Schedule =
  | { kind: 'seconds'; every: number }
  | { kind: 'cron'; minute: boolean[]; hour: boolean[]; dom: boolean[]; lastDom: boolean; month: boolean[]; dow: boolean[]; domStar: boolean; dowStar: boolean }

function field(text: string, min: number, max: number, names?: string[], allowLast = false): { set: boolean[]; star: boolean; last: boolean } | null {
  const set = new Array<boolean>(max + 1).fill(false)
  let last = false
  const num = (s: string): number | null => {
    const n = names?.indexOf(s.toLowerCase()) ?? -1
    if (n >= 0) return n + (names === MONTHS ? 1 : 0)
    return /^\d+$/.test(s) ? Number(s) : null
  }
  for (const part of text.split(',')) {
    if (allowLast && part === '$') {
      last = true
      continue
    }
    const m = /^(\*|[A-Za-z0-9]+(?:-[A-Za-z0-9]+)?)(?:\/(\d+))?$/.exec(part)
    if (!m) return null
    const step = m[2] ? Number(m[2]) : 1
    if (step < 1) return null
    let lo = min
    let hi = max
    if (m[1] !== '*') {
      const [a, b] = m[1].split('-')
      const x = num(a)
      const y = b === undefined ? (m[2] ? max : x) : num(b)
      if (x === null || y === null) return null
      lo = x
      hi = y
    }
    // Day of week 7 is Sunday too.
    if (max === 7) {
      if (lo > 7 || hi > 7 || lo > hi) return null
    } else if (lo < min || hi > max || lo > hi) return null
    for (let i = lo; i <= hi; i += step) set[i] = true
  }
  if (max === 7 && set[7]) set[0] = true
  return { set, star: text === '*' || text === '*/1', last }
}

/**
 * pg_cron's schedule syntax: five cron fields (minute hour day-of-month month day-of-week, with lists, ranges, steps,
 * month and day names, `$` for the last day of the month), the `@daily` style shorthands, and `'N seconds'`
 * (1 to 59). Anything else (or @reboot): null, and the job gets no missed-run check.
 */
export function parseSchedule(raw: string): Schedule | null {
  const s = raw.trim().toLowerCase()
  const sec = /^(\d+)\s*seconds?$/.exec(s)
  if (sec) {
    const n = Number(sec[1])
    return n >= 1 && n <= 59 ? { kind: 'seconds', every: n } : null
  }
  const parts = (SHORTHANDS[s] ?? s).split(/\s+/)
  if (parts.length !== 5) return null
  const minute = field(parts[0], 0, 59)
  const hour = field(parts[1], 0, 23)
  const dom = field(parts[2], 1, 31, undefined, true)
  const month = field(parts[3], 1, 12, MONTHS)
  const dow = field(parts[4], 0, 7, DAYS)
  if (!minute || !hour || !dom || !month || !dow) return null
  if (!minute.set.some(Boolean) || !hour.set.some(Boolean) || !month.set.some(Boolean) || (!dom.set.some(Boolean) && !dom.last) || !dow.set.some(Boolean)) return null
  return { kind: 'cron', minute: minute.set, hour: hour.set, dom: dom.set, lastDom: dom.last, month: month.set, dow: dow.set, domStar: dom.star, dowStar: dow.star }
}

const MIN = 60_000
const DAY = 86_400_000

function dayMatches(s: Extract<Schedule, { kind: 'cron' }>, d: Date): boolean {
  const dom = d.getUTCDate()
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()
  const domOk = s.dom[dom] || (s.lastDom && dom === lastDay)
  const dowOk = s.dow[d.getUTCDay()]
  // Classic cron: with both fields restricted, either one matching is enough.
  if (!s.domStar && !s.dowStar) return domOk || dowOk
  if (!s.domStar) return domOk
  if (!s.dowStar) return dowOk
  return true
}

/** The first time after `after` (ms, UTC) the schedule fires. pg_cron runs in GMT unless cron.timezone says otherwise. */
export function nextFire(s: Schedule, after: number): number | null {
  if (s.kind === 'seconds') return after + s.every * 1000
  let t = Math.floor(after / MIN) * MIN + MIN
  const limit = after + 5 * 366 * DAY
  while (t <= limit) {
    const d = new Date(t)
    if (!s.month[d.getUTCMonth() + 1]) {
      t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)
      continue
    }
    if (!dayMatches(s, d)) {
      t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
      continue
    }
    if (!s.hour[d.getUTCHours()]) {
      t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours() + 1)
      continue
    }
    if (!s.minute[d.getUTCMinutes()]) {
      t += MIN
      continue
    }
    return t
  }
  return null
}

/**
 * The longest gap between two runs the schedule asks for, in ms: "0 3 * * *" → 1 day, "0 9 * * 1-5" → 3 days (Friday
 * to Monday), "*\/5 * * * *" → 5 minutes. Walked over a window that covers the schedule's period (a day, a week, or
 * a few years when it names days of the month or months).
 */
export function longestGap(s: Schedule): number | null {
  if (s.kind === 'seconds') return s.every * 1000
  const start = Date.UTC(2024, 0, 1)
  const window = s.month.slice(1).every(Boolean) && s.domStar && !s.lastDom ? (s.dowStar ? 2 * DAY : 8 * DAY) : 4 * 366 * DAY
  let prev = nextFire(s, start - MIN)
  if (prev === null) return null
  let gap = 0
  for (let i = 0; i < 300_000; i++) {
    const n = nextFire(s, prev)
    if (n === null) return gap || null
    gap = Math.max(gap, n - prev)
    if (n - start > window) break
    prev = n
  }
  return gap || null
}

// ---------------------------------------------------------------- reading

/** Whether pg_cron's tables are there (no error when the schema is missing). */
export const CRON_EXISTS_SQL = `select (to_regclass('cron.job') is not null and to_regclass('cron.job_run_details') is not null) as present`

/**
 * One row per job (at most 100): its definition, its newest run, and counts over the last 24 hours and 7 days. Runs of
 * the last 8 days are read once; only the newest run of jobs that did not run in that time needs a second pass.
 */
export const CRON_JOBS_SQL = `with d as materialized (
  select jobid, status, start_time, return_message from cron.job_run_details where start_time > now() - interval '8 days'
), agg as (
  select jobid,
    count(*) filter (where start_time > now() - interval '24 hours') as runs_24h,
    count(*) filter (where status = 'failed' and start_time > now() - interval '24 hours') as failed_24h,
    count(*) filter (where start_time > now() - interval '7 days') as runs_7d,
    count(*) filter (where status = 'failed' and start_time > now() - interval '7 days') as failed_7d,
    max(start_time) filter (where status = 'succeeded') as last_ok
  from d group by jobid
), last_run as (
  select distinct on (jobid) jobid, status, start_time from d order by jobid, start_time desc
), last_fail as (
  select distinct on (jobid) jobid, start_time, left(return_message, 600) as message from d where status = 'failed' order by jobid, start_time desc
), older as (
  select distinct on (jobid) jobid, status, start_time from cron.job_run_details
  where jobid in (select jobid from cron.job where jobid not in (select jobid from d)) order by jobid, start_time desc
)
select j.jobid, j.jobname, left(j.command, 300) as command, j.schedule, j.active,
  coalesce(r.start_time, o.start_time) as last_start, coalesce(r.status, o.status) as last_status,
  coalesce(a.last_ok, case when o.status = 'succeeded' then o.start_time end) as last_ok,
  coalesce(a.runs_24h, 0) as runs_24h, coalesce(a.failed_24h, 0) as failed_24h, coalesce(a.runs_7d, 0) as runs_7d, coalesce(a.failed_7d, 0) as failed_7d,
  f.start_time as last_fail_at, f.message as last_fail_message,
  exists (select 1 from cron.job_run_details) as logging
from cron.job j
left join agg a on a.jobid = j.jobid
left join last_run r on r.jobid = j.jobid
left join last_fail f on f.jobid = j.jobid
left join older o on o.jobid = j.jobid
order by j.jobid
limit 100`

/** A row of CRON_JOBS_SQL as node-postgres (Dates, strings for bigint) or the Management API (ISO strings) returns it. */
export type CronRow = Record<string, unknown>

/** Runs the read-only SQL (a pg client, or the Management API's query endpoint). */
export type RunSql = (sql: string) => Promise<CronRow[]>

/** Reads every job, or null when pg_cron is not installed. */
export async function readCron(run: RunSql): Promise<CronRow[] | null> {
  const [e] = await run(CRON_EXISTS_SQL)
  if (!e || !(e.present === true || e.present === 't')) return null
  return run(CRON_JOBS_SQL)
}

// ---------------------------------------------------------------- state

export interface CronJobState {
  id: number
  /** jobname, or "job <id>" for jobs scheduled without a name */
  name: string
  command: string
  schedule: string
  active: boolean
  /** the longest gap the schedule allows, ms; null when the schedule could not be read */
  intervalMs: number | null
  lastRunAt: number | null
  /** pg_cron's status of the newest run: succeeded, failed, running, starting, … */
  lastStatus: string | null
  lastSuccessAt: number | null
  runs24h: number
  failed24h: number
  runs7d: number
  failed7d: number
  /** the newest failure of the last 7 days (message scrubbed and cut) */
  lastError: string | null
  lastErrorAt: number | null
  /** no run for longer than twice the schedule's gap */
  missed: boolean
  /** an open failure incident: the first failure seen, until a run succeeds again */
  failingSince: number | null
  /** when the failure email for this job went out (at most one a day, one per incident) */
  failAlertedAt: number | null
  /** when the missed-run email for the current missed incident went out; cleared once the job runs again */
  missedAlertedAt: number | null
  firstSeenAt: number
}

export interface CronState {
  checkedAt: number
  /** where it was read: during a backup, or by the hourly check through the Supabase Management API */
  source: 'backup' | 'hourly'
  /** pg_cron is installed */
  present: boolean
  /** cron.job_run_details has rows; without them (cron.log_run off) there is no missed-run check */
  logging: boolean
  jobs: CronJobState[]
  /** set when reading failed (the last good state is kept); null otherwise (always written, so a stored error clears) */
  error: string | null
}

export type CronAlert = { kind: 'failed' | 'missed'; job: CronJobState }

const ms = (v: unknown): number | null => {
  if (v == null) return null
  if (v instanceof Date) return v.getTime()
  const t = Date.parse(String(v))
  return Number.isNaN(t) ? null : t
}
const int = (v: unknown) => (v == null ? 0 : Number(v) || 0)
const bool = (v: unknown) => v === true || v === 't' || v === 'true'
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/** The smallest "missed" threshold: hourly checks and jobs that overrun their slot make anything shorter noisy. */
export const MISSED_FLOOR_MS = 15 * MIN

/**
 * Folds a fresh read into the stored state and returns the emails due. Failure: a failed run newer than the last check
 * opens an incident (emailed once; a job that keeps failing is not emailed again, and one job at most once a day); a
 * later successful run closes it. Missed: an active job whose newest run is older than twice its schedule's gap
 * (at least 15 minutes), emailed once until it runs again. Missed runs are only judged while pg_cron logs runs.
 */
export function mergeCron(
  prev: CronState | null | undefined,
  rows: CronRow[] | null,
  now: number,
  source: CronState['source'],
  /** the database was not running before this (resumed after a Supabase pause): nothing before it counts as missed or failed */
  upSince = 0,
): { state: CronState; alerts: CronAlert[] } {
  if (!rows) return { state: { checkedAt: now, source, present: false, logging: false, jobs: [], error: null }, alerts: [] }
  const before = new Map((prev?.jobs ?? []).map((j) => [j.id, j]))
  const since = Math.max(prev?.present && prev.checkedAt ? prev.checkedAt : now - DAY, upSince)
  const logging = rows.some((r) => bool(r.logging))
  const alerts: CronAlert[] = []
  const jobs = rows.map((r): CronJobState => {
    const id = int(r.jobid)
    const old = before.get(id)
    const schedule = String(r.schedule ?? '')
    const parsed = parseSchedule(schedule)
    const intervalMs = parsed ? longestGap(parsed) : null
    const active = bool(r.active)
    const lastRunAt = ms(r.last_start)
    const lastStatus = r.last_status == null ? null : String(r.last_status)
    const lastSuccessAt = ms(r.last_ok)
    const lastErrorAt = ms(r.last_fail_at)
    const firstSeenAt = old?.firstSeenAt ?? now
    const j: CronJobState = {
      id,
      name: cut(String(r.jobname ?? '') || `job ${id}`, 120),
      command: cut(String(r.command ?? '').replace(/\s+/g, ' ').trim(), 160),
      schedule,
      active,
      intervalMs,
      lastRunAt,
      lastStatus,
      lastSuccessAt,
      runs24h: int(r.runs_24h),
      failed24h: int(r.failed_24h),
      runs7d: int(r.runs_7d),
      failed7d: int(r.failed_7d),
      lastError: r.last_fail_message == null ? null : cut(scrub(String(r.last_fail_message)).replace(/\s+/g, ' ').trim(), 300),
      lastErrorAt,
      missed: false,
      failingSince: old?.failingSince ?? null,
      failAlertedAt: old?.failAlertedAt ?? null,
      missedAlertedAt: old?.missedAlertedAt ?? null,
      firstSeenAt,
    }
    // Failures
    const fresh = lastErrorAt != null && lastErrorAt > since
    if (fresh && j.failingSince == null) {
      j.failingSince = lastErrorAt
      if (active && (j.failAlertedAt == null || now - j.failAlertedAt >= DAY)) {
        j.failAlertedAt = now
        alerts.push({ kind: 'failed', job: j })
      }
    }
    if (j.failingSince != null && lastStatus === 'succeeded' && lastRunAt != null && lastRunAt > (lastErrorAt ?? 0)) j.failingSince = null
    // Missed runs: only with a readable schedule, while pg_cron logs runs, and for jobs not running right now.
    const running = lastStatus === 'running' || lastStatus === 'starting' || lastStatus === 'connecting' || lastStatus === 'sending'
    if (active && intervalMs && logging && !running) {
      const threshold = Math.max(2 * intervalMs, MISSED_FLOOR_MS)
      const ref = Math.max(lastRunAt ?? firstSeenAt, upSince)
      j.missed = now - ref > threshold
    }
    if (!j.missed) j.missedAlertedAt = null
    else if (j.missedAlertedAt == null) {
      j.missedAlertedAt = now
      alerts.push({ kind: 'missed', job: j })
    }
    return j
  })
  return { state: { checkedAt: now, source, present: true, logging, jobs, error: null }, alerts }
}

/** "every 5 minutes", "every day", "every 3 days": a gap in words, for emails and the dashboard. */
export function gapText(msGap: number): string {
  const unit = (n: number, u: string) => `${n} ${u}${n === 1 ? '' : 's'}`
  if (msGap < MIN) return unit(Math.round(msGap / 1000), 'second')
  if (msGap < 3_600_000) return unit(Math.round(msGap / MIN), 'minute')
  if (msGap < DAY) return unit(Math.round(msGap / 3_600_000), 'hour')
  return unit(Math.round(msGap / DAY), 'day')
}
