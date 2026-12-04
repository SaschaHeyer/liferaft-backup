/**
 * "Liferaft watches your Supabase project": the pause guard and the pg_cron monitor, shared by the worker (during a
 * backup) and the API's hourly tick (Connect with Supabase projects, through the Management API). Each function takes
 * the stored project and returns the fields to store; emails go out once per event (the fields remember which).
 */
import { scrub } from './conn.js'
import { gapText, mergeCron, readCron, type RunSql } from './cron.js'
import { cronAllowed, PAUSED_STATUSES, reportMode, UP_STATUSES, type ProjectDoc } from './model.js'
import { backOnlineMail, cronFailedMail, cronMissedMail, pausedMail, type Mail } from './report.js'

export interface WatchDeps {
  appUrl: string
  now(): number
  log(msg: string, extra?: Record<string, unknown>): void
  /**
   * Emails the project's owner. `key` names the event; the API also claims it in its email log, so a retry never sends
   * twice. Resolves false when nothing could be sent (no address, mail switched off).
   */
  send(mail: Mail, key: string): Promise<boolean>
}

async function sendOnce(deps: WatchDeps, mail: Mail, key: string): Promise<boolean> {
  try {
    await deps.send(mail, key)
    return true
  } catch (e) {
    deps.log('watch: mail failed', { key, error: e instanceof Error ? e.message : String(e) })
    return false
  }
}

/** The project runs again: clear the pause, back up soon, and send the short note with "Every report". */
async function resumed(pid: string, p: ProjectDoc, t: number, deps: WatchDeps): Promise<Partial<ProjectDoc>> {
  const since = p.pausedSince!
  if (reportMode(p) === 'all') await sendOnce(deps, backOnlineMail({ projectName: p.name, projectId: pid, pausedSince: since, at: t, appUrl: deps.appUrl }), `back-${pid}-${since}`)
  return { pausedSince: null, resumedAt: t, pauseFails: 0 }
}

/**
 * After reading the Management API status: a newly paused project gets one email (its Liferaft copies are safe, how
 * to resume it); a project that runs again gets the back-online note (only with "Every report") and its next backup
 * moved up to now. An unreadable status (null) changes nothing but the time of the check.
 */
export async function applyStatus(pid: string, p: ProjectDoc, status: string | null, newestCopyAt: number | null, deps: WatchDeps): Promise<Partial<ProjectDoc>> {
  const t = deps.now()
  const f: Partial<ProjectDoc> = { statusCheckedAt: t, ...(status ? { supabaseStatus: status } : {}) }
  if (!status) return f
  if (PAUSED_STATUSES.includes(status)) {
    const since = p.pausedSince ?? t
    Object.assign(f, { pausedSince: since, pauseSource: 'api' as const })
    if (p.pauseMailFor !== since) {
      const mail = pausedMail({ projectName: p.name, projectId: pid, ref: p.ref, source: 'api', since, newestCopyAt, appUrl: deps.appUrl })
      if (await sendOnce(deps, mail, `pause-${pid}-${since}`)) f.pauseMailFor = since
    }
    return f
  }
  if (p.pausedSince && UP_STATUSES.includes(status)) return { ...f, ...(await resumed(pid, p, t, deps)), nextBackupAt: Math.min(p.nextBackupAt, t) }
  return f
}

/**
 * Connection string projects have no status to read: a backup that fails the way a paused project fails counts, and
 * the second one in a row (on a project that connected before) marks it "looks paused" and sends the email once.
 * Returns the fields and whether the usual failure email should be left out (while it looks paused).
 */
export async function applyConnectionFailure(pid: string, p: ProjectDoc, error: string, newestCopyAt: number | null, deps: WatchDeps): Promise<{ fields: Partial<ProjectDoc>; quiet: boolean }> {
  const t = deps.now()
  if (p.pausedSince) return { fields: {}, quiet: true }
  const fails = (p.pauseFails ?? 0) + 1
  const first = fails === 1 ? t : (p.pauseFailSince ?? t)
  const fields: Partial<ProjectDoc> = { pauseFails: fails, pauseFailSince: first }
  if (fails < 2) return { fields, quiet: false }
  Object.assign(fields, { pausedSince: first, pauseSource: 'connection' as const })
  const mail = pausedMail({ projectName: p.name, projectId: pid, ref: p.ref, source: 'connection', since: first, newestCopyAt, error, appUrl: deps.appUrl })
  if (await sendOnce(deps, mail, `pause-${pid}-${first}`)) fields.pauseMailFor = first
  return { fields, quiet: true }
}

/** After a backup reached the database: clear the failure count, and end a pause seen through connections. */
export async function applyConnected(pid: string, p: ProjectDoc, deps: WatchDeps): Promise<Partial<ProjectDoc>> {
  const t = deps.now()
  if (p.pausedSince) return resumed(pid, p, t, deps)
  return p.pauseFails ? { pauseFails: 0 } : {}
}

/**
 * Reads the pg_cron jobs, folds them into the stored state and emails failed or missed jobs (unless muted, and never
 * while the project is paused). Only on plans with the cron monitor. A failed read keeps the last state with the error.
 */
export async function applyCron(pid: string, p: ProjectDoc, run: RunSql, source: 'backup' | 'hourly', deps: WatchDeps): Promise<Partial<ProjectDoc>> {
  if (!cronAllowed(p) || p.pausedSince) return {}
  const t = deps.now()
  let rows
  try {
    rows = await readCron(run)
  } catch (e) {
    const error = scrub(e instanceof Error ? e.message : String(e)).slice(0, 300)
    deps.log('cron: read failed', { pid, error })
    return { cron: p.cron ? { ...p.cron, error } : { checkedAt: t, source, present: false, logging: false, jobs: [], error } }
  }
  const { state, alerts } = mergeCron(p.cron, rows, t, source, p.resumedAt ?? 0)
  if (p.cronAlerts !== false) {
    for (const a of alerts) {
      const j = a.job
      const mail =
        a.kind === 'failed'
          ? cronFailedMail({ projectName: p.name, projectId: pid, job: j, appUrl: deps.appUrl })
          : cronMissedMail({ projectName: p.name, projectId: pid, job: j, gap: gapText(j.intervalMs ?? 0), appUrl: deps.appUrl })
      await sendOnce(deps, mail, `cron-${a.kind}-${pid}-${j.id}-${a.kind === 'failed' ? j.failingSince : j.missedAlertedAt}`)
    }
  }
  return { cron: state }
}
