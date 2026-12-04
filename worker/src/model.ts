/**
 * Shapes shared by the worker and the API. Firestore layout:
 *   users/{uid}/projects/{pid}           ProjectDoc     (read by the owner; written by the server only)
 *   users/{uid}/projects/{pid}/runs/{id}   RunDoc         (backups and drills)
 *   users/{uid}/projects/{pid}/access/{id} AccessEntry    (every time anything touched the database or a copy)
 *   secrets/{pid}                          ProjectSecret  (KMS ciphertext only; server only, never readable by clients)
 * Times are epoch milliseconds.
 */
import type { DrillTable } from './drill.js'
import type { TableCount } from './manifest.js'

export type Tier = 'free' | 'solo' | 'agency'

export interface PlanLimits {
  projects: number
  backupEveryDays: number
  retentionDays: number
  drillEveryDays: number
  /** Storage file copies: Solo and Agency only (buckets can be large) */
  files: boolean
  /** Fair use, per account: the newest compressed copy (.sql.gz) of every project, added up */
  dbAllowanceBytes: number
  /** Fair use, per account: Storage files kept across all projects */
  filesAllowanceBytes: number
}

const GB = 1_000_000_000

export const LIMITS: Record<Tier, PlanLimits> = {
  free: { projects: 1, backupEveryDays: 7, retentionDays: 7, drillEveryDays: 7, files: false, dbAllowanceBytes: 0.5 * GB, filesAllowanceBytes: 0 },
  solo: { projects: 5, backupEveryDays: 1, retentionDays: 30, drillEveryDays: 7, files: true, dbAllowanceBytes: 2 * GB, filesAllowanceBytes: 25 * GB },
  agency: { projects: 30, backupEveryDays: 1, retentionDays: 90, drillEveryDays: 7, files: true, dbAllowanceBytes: 4 * GB, filesAllowanceBytes: 100 * GB },
}

export interface RunSummary {
  runId: string
  at: number
  ok: boolean
  rows?: number
  tables?: number
  bytes?: number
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
  /** Measured after every successful backup (after prune). Missing until the first backup that measures. */
  usage?: StorageUsage
  /**
   * Which emails the owner gets. 'issues': only when something needs attention (failed backup or drill, row-count
   * mismatch, connection or role errors, a missed schedule). 'all': every drill report too. Missing on projects created
   * before the setting existed: treat as 'all' (what they got so far). Failures are emailed either way.
   */
  reports?: ReportMode
  running: { kind: 'backup' | 'drill'; since: number } | null
}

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
}

export interface RunDoc {
  id: string
  kind: 'backup' | 'drill'
  status: 'running' | 'ok' | 'failed'
  startedAt: number
  finishedAt?: number
  durationMs?: number
  /** backup: the object path of the .sql.gz in the bucket */
  object?: string
  bytes?: number
  rows?: number
  tables?: number
  serverVersion?: string
  consistent?: boolean
  sha256?: string
  /** backup: biggest tables first, at most 300 */
  tableCounts?: TableCount[]
  files?: { files: number; copied: number; skipped: number; bytes: number; failed: number }
  drill?: {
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
  error?: string
}

export interface AccessEntry {
  at: number
  actor: 'worker' | 'api' | 'you'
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
