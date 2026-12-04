/**
 * Shapes shared by the worker and the API. Firestore layout:
 *   users/{uid}/projects/{pid}           ProjectDoc     (read by the owner; written by the server only)
 *   users/{uid}/projects/{pid}/runs/{id}   RunDoc         (backups and drills)
 *   users/{uid}/projects/{pid}/access/{id} AccessEntry    (every time anything touched the database or a copy)
 *   secrets/{pid}                          ProjectSecret  (KMS ciphertext only; server only, never readable by clients)
 * Times are epoch milliseconds.
 */
import type { CronState } from './cron.js'
import type { DrillTable } from './drill.js'
import type { ColumnInfo, TableCount } from './manifest.js'
import type { StagingSpec } from './staging.js'

export type Tier = 'free' | 'solo' | 'agency'

export interface PlanLimits {
  projects: number
  backupEveryDays: number
  retentionDays: number
  drillEveryDays: number
  /** Storage file copies: Solo and Agency only (buckets can be large) */
  files: boolean
  /** Edge Function copies (code, metadata, secret names) with Connect with Supabase: Solo and Agency only */
  functions: boolean
  /** pg_cron monitor (failed or missed jobs by email): Solo and Agency only */
  cron: boolean
  /** Fair use, per account: the newest compressed copy (.sql.gz) of every project, added up */
  dbAllowanceBytes: number
  /** Fair use, per account: Storage files kept across all projects */
  filesAllowanceBytes: number
  /** People who can use the account, the owner included. Only Agency can invite team members. */
  seats: number
}

const GB = 1_000_000_000

export const LIMITS: Record<Tier, PlanLimits> = {
  free: { projects: 1, backupEveryDays: 7, retentionDays: 7, drillEveryDays: 7, files: false, functions: false, cron: false, dbAllowanceBytes: 0.5 * GB, filesAllowanceBytes: 0, seats: 1 },
  solo: { projects: 5, backupEveryDays: 1, retentionDays: 30, drillEveryDays: 7, files: true, functions: true, cron: true, dbAllowanceBytes: 2 * GB, filesAllowanceBytes: 25 * GB, seats: 1 },
  agency: { projects: 30, backupEveryDays: 1, retentionDays: 90, drillEveryDays: 7, files: true, functions: true, cron: true, dbAllowanceBytes: 4 * GB, filesAllowanceBytes: 100 * GB, seats: 10 },
}

export interface RunSummary {
  runId: string
  at: number
  ok: boolean
  rows?: number
  tables?: number
  bytes?: number
  /** backup: bytes pg_dump streamed out of the database before gzip (what the run read from Supabase). Missing on older runs. */
  rawBytes?: number
  /** backup: Storage file bytes copied in this run (only new or changed files) */
  filesBytes?: number
  error?: string
}

export interface ProjectDoc {
  name: string
  /** Supabase project ref, when known */
  ref: string | null
  method: 'sql' | 'oauth'
  /** Database host, for display (no credentials) */
  host: string
  /** Login role used: liferaft_backup, or "temporary read-only role" with OAuth */
  role: string
  serverVersion: string | null
  createdAt: number
  /**
   * How often the owner wants backups: 'daily' (the paid plans' default) or 'weekly' (less egress on the Supabase
   * bill). Missing: 'daily'. The plan still caps it: Free is weekly whatever this says (backupEveryDaysFor).
   */
  frequency?: BackupFrequency
  /**
   * The Supabase organization's plan ('free', 'pro', 'team', …), read with Connect with Supabase when the authorization
   * allows it (organizations:read). Missing or null: unknown.
   */
  supabasePlan?: string | null
  /** paused: over the plan's project limit (after a downgrade); not backed up until it fits again */
  status: 'active' | 'error' | 'paused'
  backupEveryDays: number
  retentionDays: number
  drillEveryDays: number
  nextBackupAt: number
  nextDrillAt: number
  lastBackup: RunSummary | null
  lastDrill: (RunSummary & { passed?: boolean }) | null
  /** Storage files are copied too (switched on by the owner) */
  files: boolean
  /** The plan allows Storage copies (set from LIMITS on create and on every plan change). Missing on older projects: allowed. */
  filesPlan?: boolean
  /** The plan allows Edge Function copies (set like filesPlan). Missing on older projects: follows filesPlan (same plans). */
  functionsPlan?: boolean
  /** The Edge Functions of the newest backup that copied them (Connect with Supabase only), for the project page */
  edgeFunctions?: EdgeFunctionsSummary | null
  /** Measured after every successful backup (after prune). Missing until the first backup that measures. */
  usage?: StorageUsage
  /**
   * Which emails the owner gets. 'issues': only when something needs attention (failed backup or drill, row-count
   * mismatch, connection or role errors, a missed schedule). 'all': every drill report too. Missing on projects created
   * before the setting existed: treat as 'all' (what they got so far). Failures are emailed either way.
   */
  reports?: ReportMode
  /** The egress heads-up email: when it was last sent and the monthly estimate it named */
  egressWarnedAt?: number
  egressWarnedBytes?: number
  /** true while the estimate is above the threshold and that crossing was emailed; cleared when it drops below */
  egressOver?: boolean
  running: { kind: 'backup' | 'drill' | 'restore'; since: number } | null

  // ---- Pause guard: Supabase pauses Free projects after a week of low activity (not the plan pause in `status`).
  /** The project status from the Supabase Management API (ACTIVE_HEALTHY, INACTIVE, COMING_UP, …), Connect with Supabase only */
  supabaseStatus?: string | null
  statusCheckedAt?: number
  /** Set while the Supabase project is paused (or, with a connection string, looks paused): when we first saw it */
  pausedSince?: number | null
  /** 'api': Supabase said INACTIVE. 'connection': two backups in a row could not reach the database the way a paused project fails. */
  pauseSource?: 'api' | 'connection'
  /** the pausedSince value whose email went out (one email per pause) */
  pauseMailFor?: number
  /** when the project came back after the last pause (no cron run counts as missed before it) */
  resumedAt?: number
  /** connection string projects: backups in a row that failed the way a paused project fails, and when the first did */
  pauseFails?: number
  pauseFailSince?: number
  /** the next hourly look at the project through the Management API (status, cron); Connect with Supabase only */
  nextWatchAt?: number

  // ---- pg_cron monitor (Solo and Agency)
  /** The plan includes the cron monitor (set like filesPlan). Missing on older projects: follows functionsPlan. */
  cronPlan?: boolean
  /** false: the owner muted cron emails (the dashboard still shows the jobs). Missing: on. */
  cronAlerts?: boolean
  cron?: CronState | null
}

export interface EdgeFunctionsSummary {
  at: number
  runId: string
  /** functions stored with this backup */
  count: number
  bytes: number
  slugs: string[]
  /** secret names to set again after a restore (never values) */
  secrets: string[]
  /** functions that could not be downloaded */
  failed: number
  /** set when nothing could be copied, e.g. "Reconnect with Supabase to allow …" */
  error?: string
}

/** Edge Functions are copied when the project is connected with Supabase and the plan includes them. */
export const functionsAllowed = (p: Pick<ProjectDoc, 'functionsPlan' | 'filesPlan'>) => p.functionsPlan ?? p.filesPlan !== false

/** The pg_cron monitor runs when the plan includes it (missing on older projects: same plans as Edge Functions). */
export const cronAllowed = (p: Pick<ProjectDoc, 'cronPlan' | 'functionsPlan' | 'filesPlan'>) => p.cronPlan ?? functionsAllowed(p)

/** Supabase project statuses that mean "paused": INACTIVE (paused) and PAUSING (on its way there). */
export const PAUSED_STATUSES = ['INACTIVE', 'PAUSING']
/** Statuses that mean the database is up again. */
export const UP_STATUSES = ['ACTIVE_HEALTHY', 'ACTIVE_UNHEALTHY']
/** How often the Management API status is read (the hourly tick reads it at most this often per project). */
export const STATUS_EVERY_MS = 6 * 3_600_000
/**
 * How a paused Supabase project fails a connection: the pooler (Supavisor) answers "Tenant or user not found", the
 * direct host no longer resolves. Only counted for projects that connected before (a typo fails the same way).
 */
export const PAUSE_LIKE = /tenant or user not found|enotfound|could not translate host name|getaddrinfo|project is paused/i

export type BackupFrequency = 'daily' | 'weekly'
export const FREQUENCIES: BackupFrequency[] = ['daily', 'weekly']
/** Days between backups: the user's choice, never more often than the plan allows (Free: weekly). */
export const backupEveryDaysFor = (tier: Tier, frequency: BackupFrequency | undefined): number => Math.max(LIMITS[tier].backupEveryDays, frequency === 'weekly' ? 7 : 1)

export type ReportMode = 'issues' | 'all'
export const REPORT_MODES: ReportMode[] = ['issues', 'all']
/** The setting that applies: projects from before the setting keep getting every report. */
export const reportMode = (p: Pick<ProjectDoc, 'reports'>): ReportMode => p.reports ?? 'all'

export interface ProjectSecret {
  uid: string
  method: 'sql' | 'oauth'
  /** KMS ciphertext (base64) of the connection string (method sql) */
  connEnc?: string
  /** KMS ciphertext of the Supabase OAuth refresh token (method oauth) */
  refreshEnc?: string
  /** KMS ciphertext of the project's secret key, for Storage files (optional) */
  storageKeyEnc?: string
  /** https://<ref>.supabase.co */
  projectUrl?: string
  /** A restore the dashboard asked for, picked up (and cleared) by the worker in mode restore */
  restore?: RestoreRequest | null
}

export interface RunDoc {
  id: string
  kind: 'backup' | 'drill' | 'restore'
  /** 'skipped' is only returned (a paused Supabase project is not backed up), never stored */
  status: 'running' | 'ok' | 'failed' | 'skipped'
  startedAt: number
  finishedAt?: number
  durationMs?: number
  /** backup: the object path of the .sql.gz in the bucket */
  object?: string
  bytes?: number
  /** backup: bytes pg_dump streamed before gzip (read from the database). Missing on older runs. */
  rawBytes?: number
  rows?: number
  tables?: number
  serverVersion?: string
  consistent?: boolean
  sha256?: string
  /** backup: biggest tables first, at most 300 */
  tableCounts?: TableCount[]
  /** backup: columns outside auth and storage (at most 5000), to choose what a staging copy masks */
  columns?: ColumnInfo[]
  files?: { files: number; copied: number; skipped: number; bytes: number; failed: number }
  /** backup: Edge Functions copied with it (manifest = object path of functions/<stamp>/manifest.json) */
  functions?: { count: number; bytes: number; failed: number; secrets: number; manifest?: string; error?: string }
  drill?: {
    /** Edge Function bundles checked against their SHA-256 (when the backup copied any) */
    functions?: { count: number; intact: number; failed: string[] }
    passed: boolean
    backupRunId: string
    backupAt: number
    tables: DrillTable[]
    expectedRows: number
    restoredRows: number
    restoreErrors: string[]
    restoreErrorCount: number
    scratchMajor: number
  }
  /** restore: a copy restored into another Supabase project */
  restore?: RestoreReport
  error?: string
}

/** Written by the API when someone starts a restore; the worker reads it once and clears it. */
export interface RestoreRequest {
  /** the run doc the API created (status running) */
  runId: string
  /** the backup to restore */
  backupRunId: string
  /** target project ref and name */
  ref: string
  name: string
  /** KMS ciphertext of the refresh token of the authorization that reaches the target */
  refreshEnc: string
  /** a staging copy (Agency): personal data masked in the scratch copy before anything is written to the target */
  staging?: StagingSpec
  /** email of whoever started it */
  by: string
  at: number
}

export interface RestoreReport {
  targetRef: string
  targetName: string
  backupRunId: string
  backupAt: number
  /** every table compared on the target after the restore */
  passed: boolean
  tables: DrillTable[]
  expectedRows: number
  restoredRows: number
  restoreErrors: string[]
  restoreErrorCount: number
  /** Storage files: listed in the copy, available in Liferaft's bucket, uploaded to the target */
  files: { listed: number; available: number; uploaded: number; failed: number }
  functions: { stored: number; deployed: number; failed: string[]; error?: string }
  /** secret names to set on the target (never values) */
  secrets: string[]
  /** where the step that could not run says why (e.g. a missing permission) */
  notes: string[]
  /** staging copy: exactly what was masked or left out before anything reached the target */
  staging?: { masked: string[]; skipFiles: boolean }
  /** Supabase-managed tables of the copy whose rows are not copied because the target has its own (e.g. auth.schema_migrations) */
  notCopied?: { schema: string; name: string; rows: number }[]
}

export interface AccessEntry {
  at: number
  actor: 'worker' | 'api' | 'you'
  /** For actions by a person (actor 'you'): the email of whoever did it, the owner or a team member. Missing on older entries. */
  by?: string
  /** short, e.g. "pg_dump", "login role created", "download link" */
  action: string
  detail: string
  role?: string
  durationMs?: number
  bytes?: number
}

/** 2026-12-04T03:00:00.123Z → 2026-12-04T03-00-00Z, sortable and safe in object names. */
export const stamp = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z').replaceAll(':', '-')

/** What a project keeps in the bucket, measured by the worker after each backup. */
export interface StorageUsage {
  /** Size of the newest kept copy (.sql.gz): what counts against the account's database allowance */
  newestBytes: number
  /** Database copies kept (.sql.gz) and their total size */
  copies: number
  storedBytes: number
  /** Storage files kept under files/ (all of them, not only the ones copied in the last run) */
  filesCount: number
  filesBytes: number
  at: number
}

/** Sums a listing of everything under a project's prefix into its usage. Manifests are not counted (a few kB each). */
export function storageUsage(objects: { name: string; size: number }[], prefix: string, at: number): StorageUsage {
  const u: StorageUsage = { newestBytes: 0, copies: 0, storedBytes: 0, filesCount: 0, filesBytes: 0, at }
  let newest = ''
  for (const o of objects) {
    if (!o.name.startsWith(prefix)) continue
    const rest = o.name.slice(prefix.length)
    if (rest.startsWith('files/')) {
      u.filesCount++
      u.filesBytes += o.size
    } else if (rest.endsWith('.sql.gz')) {
      u.copies++
      u.storedBytes += o.size
      // Copy names are timestamps, so the largest name is the newest copy.
      if (rest > newest) {
        newest = rest
        u.newestBytes = o.size
      }
    }
  }
  return u
}

/** An account's usage against its plan's allowances (pooled across all projects). */
export interface AccountUsage {
  /** The newest copy of every project, added up */
  dbBytes: number
  filesBytes: number
  dbAllowanceBytes: number
  filesAllowanceBytes: number
  /** Projects the worker has measured; the rest count with their last backup's size (or not at all) */
  measured: number
}

/** Adds up every project's newest copy and kept Storage files. Projects not measured yet count with their last good backup's size. */
export function accountUsage(projects: Pick<ProjectDoc, 'usage' | 'lastBackup'>[], tier: Tier): AccountUsage {
  const l = LIMITS[tier]
  const a: AccountUsage = { dbBytes: 0, filesBytes: 0, dbAllowanceBytes: l.dbAllowanceBytes, filesAllowanceBytes: l.filesAllowanceBytes, measured: 0 }
  for (const p of projects) {
    if (p.usage) {
      a.measured++
      a.dbBytes += p.usage.newestBytes ?? 0
      a.filesBytes += p.usage.filesBytes
    } else if (p.lastBackup?.ok) a.dbBytes += p.lastBackup.bytes ?? 0
  }
  return a
}

export const objectPrefix = (uid: string, pid: string) => `${uid}/${pid}/`

/**
 * Egress: every backup reads the whole database out of Supabase (pg_dump, uncompressed), which counts on the
 * customer's Supabase bill. Supabase Free includes 5 GB a month, so above 4 GB from backups alone the app's own
 * traffic likely tips it over. web/src/app/types.ts mirrors this (the web image does not ship the worker).
 */
export const EGRESS_WARN_BYTES = 4e9
/** Plain SQL compresses about 7:1 with gzip; used only when a run did not measure the uncompressed size. */
export const SQL_GZIP_RATIO = 7

export interface EgressEstimate {
  /** bytes read from Supabase per month */
  monthlyBytes: number
  /** per backup: the database (uncompressed) and the Storage files copied */
  dbBytes: number
  filesBytes: number
  backupsPerMonth: number
  /** true when the database size is a guess from the compressed copy */
  estimated: boolean
}

/**
 * What backups read from Supabase per month: the database's uncompressed dump on every backup, plus the Storage
 * files the last run copied (only new or changed files) on every backup. Drills restore from our copy and read
 * nothing from Supabase. Null before the first good backup.
 */
export function egressEstimate(p: Pick<ProjectDoc, 'lastBackup' | 'usage' | 'backupEveryDays'>): EgressEstimate | null {
  const last = p.lastBackup?.ok ? p.lastBackup : null
  const compressed = p.usage?.newestBytes ?? last?.bytes
  const raw = last?.rawBytes
  if (raw == null && compressed == null) return null
  const dbBytes = raw ?? compressed! * SQL_GZIP_RATIO
  const filesBytes = last?.filesBytes ?? 0
  const backupsPerMonth = 30 / Math.max(1, p.backupEveryDays)
  return { monthlyBytes: Math.round((dbBytes + filesBytes) * backupsPerMonth), dbBytes, filesBytes, backupsPerMonth, estimated: raw == null }
}

/** Above the threshold on a Supabase project that is on Free, or whose plan we could not read. Paid plans include 250 GB. */
export function egressAtRisk(e: EgressEstimate | null, supabasePlan: string | null | undefined): boolean {
  return !!e && e.monthlyBytes > EGRESS_WARN_BYTES && (supabasePlan == null || supabasePlan === 'free')
}

/**
 * Whether to send the egress heads-up now, and the fields to store. Once per crossing: sent when the estimate first
 * goes above the threshold, again only after it dropped below and crossed again, and never twice within 30 days
 * (a crossing inside that window waits until it ends, if it is still above then).
 */
export function egressMailDue(
  p: Pick<ProjectDoc, 'egressWarnedAt' | 'egressOver'>,
  atRisk: boolean,
  monthlyBytes: number,
  now: number,
): { send: boolean; fields: Partial<Pick<ProjectDoc, 'egressWarnedAt' | 'egressWarnedBytes' | 'egressOver'>> } {
  if (!atRisk) return { send: false, fields: p.egressOver ? { egressOver: false } : {} }
  if (p.egressOver) return { send: false, fields: {} }
  if (p.egressWarnedAt != null && now - p.egressWarnedAt < 30 * 86_400_000) return { send: false, fields: {} }
  return { send: true, fields: { egressOver: true, egressWarnedAt: now, egressWarnedBytes: monthlyBytes } }
}

/** "4.2 GB" style, decimal units like the plans (1 GB = 1e9), one decimal. */
export function gbText(n: number): string {
  const one = (v: number, u: string) => `${v.toFixed(1).replace(/\.0$/, '')} ${u}`
  return n < 1e6 ? one(n / 1e3, 'kB') : n < 1e9 ? one(n / 1e6, 'MB') : one(n / 1e9, 'GB')
}
