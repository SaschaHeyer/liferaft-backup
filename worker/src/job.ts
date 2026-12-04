import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import pg from 'pg'
import { clientConfig, formatConn, parseConn, scrub } from './conn.js'
import { drill } from './drill.js'
import { dumpDatabase } from './dump.js'
import { backupFunctions, verifyFunctions, type FunctionsCheck, type FunctionsManifest } from './functions.js'
import type { Manifest } from './manifest.js'
import {
  egressAtRisk,
  egressEstimate,
  egressMailDue,
  functionsAllowed,
  PAUSE_LIKE,
  PAUSED_STATUSES,
  objectPrefix,
  reportMode,
  stamp,
  type AccessEntry,
  type EdgeFunctionsSummary,
  type ProjectDoc,
  type ProjectSecret,
  type RunDoc,
  storageUsage,
  type StorageUsage,
} from './model.js'
import { drillMail, egressMail, failureMail, type Mail } from './report.js'
import { copyStorageFiles, type StorageTarget } from './storagefiles.js'
import { createLoginRole, deleteLoginRole, isScopeError, organizationPlan, poolerHost, projectStatus, reconnectHint, refreshTokens, storageSecretKey, type OAuthTokens } from './supabase.js'
import { applyConnected, applyConnectionFailure, applyCron, applyStatus, type WatchDeps } from './watch.js'

type Log = (msg: string, extra?: Record<string, unknown>) => void

/** Everything a run touches, injected so the worker (source-available, FSL-1.1-MIT) runs on GCP (gcp.ts) or anywhere else. */
export interface JobDeps {
  getProject(uid: string, pid: string): Promise<ProjectDoc | null>
  updateProject(uid: string, pid: string, fields: Partial<ProjectDoc>): Promise<void>
  getSecret(pid: string): Promise<ProjectSecret | null>
  updateSecret(pid: string, fields: Partial<ProjectSecret>): Promise<void>
  saveRun(uid: string, pid: string, run: RunDoc): Promise<void>
  latestBackup(uid: string, pid: string): Promise<RunDoc | null>
  /** One run by id (restore reads the backup it restores) */
  getRun?(uid: string, pid: string, runId: string): Promise<RunDoc | null>
  access(uid: string, pid: string, e: AccessEntry): Promise<void>
  recentAccess(uid: string, pid: string, sinceMs: number): Promise<AccessEntry[]>
  decrypt(ciphertext: string): Promise<string>
  encrypt(plaintext: string): Promise<string>
  upload(localFile: string, objectPath: string, contentType: string): Promise<void>
  uploadJson(objectPath: string, value: unknown): Promise<void>
  download(objectPath: string, localFile: string): Promise<void>
  readJson<T>(objectPath: string): Promise<T>
  listObjects(prefix: string): Promise<string[]>
  /** Every object under the prefix (copies, manifests and Storage files) with its size in bytes */
  objectSizes(prefix: string): Promise<{ name: string; size: number }[]>
  deleteObject(objectPath: string): Promise<void>
  storageTarget(prefix: string): StorageTarget
  userEmail(uid: string): Promise<string | null>
  sendMail?(to: string, mail: Mail): Promise<void>
  oauth?: { clientId: string; clientSecret: string }
  fetch?: typeof fetch
  appUrl: string
  tmpDir?: string
  now?: () => number
  log: Log
}

interface Creds {
  conn: string
  role: string
  cleanup(): Promise<void>
  /** With OAuth: reads the Storage secret key through the Management API (still valid after cleanup). */
  storageKey?: () => Promise<string>
  /** With OAuth: the Management API access token of this run (Edge Functions are read with it). */
  api?: { token: string; ref: string }
}

/** Refreshes the OAuth tokens of a project; the rotated refresh token is stored at once, encrypted. */
async function oauthTokens(secret: ProjectSecret, pid: string, deps: JobDeps): Promise<OAuthTokens> {
  if (!deps.oauth) throw new Error('Connect with Supabase is not configured on this worker')
  if (!secret.refreshEnc) throw new Error('No Supabase authorization stored for this project')
  const tokens = await refreshTokens({ ...deps.oauth, refreshToken: await deps.decrypt(secret.refreshEnc), fetch: deps.fetch })
  if (tokens.refresh_token) await deps.updateSecret(pid, { refreshEnc: await deps.encrypt(tokens.refresh_token) })
  return tokens
}

/** The pause guard and cron monitor's view of the job's dependencies: mail goes to the account owner. */
export function watchDeps(uid: string, deps: JobDeps): WatchDeps {
  return {
    appUrl: deps.appUrl,
    now: deps.now ?? Date.now,
    log: deps.log,
    async send(mail) {
      if (!deps.sendMail) return false
      const to = await deps.userEmail(uid)
      if (!to) return false
      await deps.sendMail(to, mail)
      return true
    },
  }
}

/** Reads pg_cron's tables with the run's own login (read-only, one minute at most). */
async function withClient<T>(conn: string, fn: (run: (sql: string) => Promise<Record<string, unknown>[]>) => Promise<T>): Promise<T> {
  const c = new pg.Client(clientConfig(parseConn(conn)))
  await c.connect()
  try {
    await c.query(`set statement_timeout = '60s'`)
    return await fn(async (sql) => (await c.query(sql)).rows)
  } finally {
    await c.end().catch(() => undefined)
  }
}

/** Resolves the credentials of one run. With OAuth, a temporary read-only role that is deleted again afterwards. */
async function credentials(uid: string, pid: string, secret: ProjectSecret, deps: JobDeps, refreshed?: OAuthTokens): Promise<Creds> {
  const now = deps.now ?? Date.now
  if (secret.method === 'sql') {
    if (!secret.connEnc) throw new Error('No connection string stored for this project')
    const conn = await deps.decrypt(secret.connEnc)
    return { conn, role: parseConn(conn).user.split('.')[0], cleanup: async () => {} }
  }
  const project = await deps.getProject(uid, pid)
  const ref = project?.ref
  if (!ref) throw new Error('This project has no Supabase project ref')
  // Refresh tokens rotate: oauthTokens stores the new one at once, encrypted.
  const tokens = refreshed ?? (await oauthTokens(secret, pid, deps))
  const t0 = now()
  const role = await createLoginRole(tokens.access_token, ref, deps.fetch, now)
  await deps.access(uid, pid, { at: now(), actor: 'worker', action: 'login role created', detail: `Temporary read-only role ${role.role}, valid ${role.ttl_seconds} s, through the Supabase Management API`, role: role.role })
  const pool = await poolerHost(tokens.access_token, ref, deps.fetch)
  const conn = formatConn({ host: pool.host, port: pool.port, database: pool.database, user: `${role.role}.${ref}`, password: role.password })
  return {
    conn,
    role: role.role,
    storageKey: () => storageSecretKey(tokens.access_token, ref, deps.fetch),
    api: { token: tokens.access_token, ref },
    async cleanup() {
      try {
        await deleteLoginRole(tokens.access_token, ref, role.role, deps.fetch)
        await deps.access(uid, pid, { at: now(), actor: 'worker', action: 'login role deleted', detail: `${role.role} removed after the run`, role: role.role, durationMs: now() - t0 })
      } catch (e) {
        deps.log('oauth: login role delete failed (it expires on its own)', { pid, error: e instanceof Error ? e.message : String(e) })
      }
    },
  }
}

async function tmp(deps: JobDeps) {
  return mkdtemp(join(deps.tmpDir ?? (process.env.LIFERAFT_TMP || '/tmp'), 'liferaft-run-'))
}

async function notifyFailure(uid: string, pid: string, project: ProjectDoc, kind: 'backup' | 'drill', error: string, deps: JobDeps) {
  if (!deps.sendMail) return
  const to = await deps.userEmail(uid)
  if (to) await deps.sendMail(to, failureMail({ projectName: project.name, projectId: pid, kind, error, appUrl: deps.appUrl })).catch((e) => deps.log('mail failed', { error: String(e) }))
}

/** One backup: dump with a snapshot, upload the .sql.gz and its manifest, copy Storage files, prune old copies. */
export async function runBackup(uid: string, pid: string, deps: JobDeps): Promise<RunDoc> {
  const now = deps.now ?? Date.now
  const project = await deps.getProject(uid, pid)
  if (!project) throw new Error(`Project ${pid} not found`)
  const secret = await deps.getSecret(pid)
  if (!secret || secret.uid !== uid) throw new Error(`No credentials for project ${pid}`)
  const started = now()
  const run: RunDoc = { id: `${stamp(started)}-backup`, kind: 'backup', status: 'running', startedAt: started }
  await deps.updateProject(uid, pid, { running: { kind: 'backup', since: started } })
  const dir = await tmp(deps)
  const watch = watchDeps(uid, deps)
  let creds: Creds | null = null
  let watched: Partial<ProjectDoc> = {}
  try {
    // Connect with Supabase: a project Supabase paused is not backed up (no failed run, no failure email); the pause
    // email goes out once. The status read is cheap and needs only projects:read.
    let tokens: OAuthTokens | undefined
    if (secret.method === 'oauth' && project.ref) {
      tokens = await oauthTokens(secret, pid, deps)
      const status = await projectStatus(tokens.access_token, project.ref, deps.fetch).catch(() => null)
      const newest = status && PAUSED_STATUSES.includes(status) ? ((await deps.latestBackup(uid, pid))?.startedAt ?? null) : null
      watched = await applyStatus(pid, project, status, newest, watch)
      if (watched.pausedSince) {
        await deps.updateProject(uid, pid, { ...watched, running: null, nextBackupAt: started + 6 * 3_600_000 })
        deps.log('backup skipped: the Supabase project is paused', { pid, status })
        return Object.assign(run, { status: 'skipped' as const, finishedAt: now(), error: `The Supabase project is paused (${status})` })
      }
    }
    await deps.saveRun(uid, pid, run)
    creds = await credentials(uid, pid, secret, deps, tokens)
    const file = join(dir, 'dump.sql.gz')
    const { manifest, durationMs } = await dumpDatabase({ conn: creds.conn, outFile: file, log: deps.log })
    // pg_cron jobs, read with the same login while it exists (Solo and Agency). Never fails the backup.
    const cron = await withClient(creds.conn, (q) => applyCron(pid, { ...project, ...watched }, q, 'backup', watch)).catch((e) => {
      deps.log('cron: not read', { pid, error: scrub(e instanceof Error ? e.message : String(e)) })
      return {}
    })
    const back = await applyConnected(pid, { ...project, ...watched }, watch)
    await deps.access(uid, pid, {
      at: now(),
      actor: 'worker',
      action: 'pg_dump',
      detail: `Read ${manifest.tables.length} tables (${manifest.totalRows.toLocaleString('en-US')} rows) as ${creds.role}, ${manifest.consistent ? 'one snapshot' : 'no snapshot'}`,
      role: creds.role,
      durationMs,
      bytes: manifest.bytes,
    })
    const storageKey = creds.storageKey
    const mgmt = creds.api
    await creds.cleanup()
    creds = null

    const base = `${objectPrefix(uid, pid)}${stamp(started)}`
    await deps.upload(file, `${base}.sql.gz`, 'application/gzip')
    await deps.uploadJson(`${base}.manifest.json`, manifest)

    let files: RunDoc['files']
    // Storage copies only while the plan allows them (Free does not: buckets can be large).
    const filesOk = project.filesPlan !== false
    const viaOAuth = secret.method === 'oauth' && project.files && !secret.storageKeyEnc && storageKey
    if (filesOk && secret.projectUrl && (secret.storageKeyEnc || viaOAuth)) {
      const r = await copyStorageFiles({
        projectUrl: secret.projectUrl,
        secretKey: secret.storageKeyEnc ? await deps.decrypt(secret.storageKeyEnc) : await storageKey!(),
        target: deps.storageTarget(`${objectPrefix(uid, pid)}files/`),
        fetch: deps.fetch,
        log: deps.log,
      })
      files = { files: r.files, copied: r.copied, skipped: r.skipped, bytes: r.bytes, failed: r.failed.length }
      await deps.access(uid, pid, { at: now(), actor: 'worker', action: 'storage copy', detail: `${r.copied} new files copied, ${r.skipped} unchanged, from ${r.buckets} buckets`, bytes: r.bytes })
    }

    // Edge Functions: with Connect with Supabase and a plan that includes them. Never fails the backup.
    let fns: { run: NonNullable<RunDoc['functions']>; summary: EdgeFunctionsSummary } | undefined
    if (mgmt && functionsAllowed(project)) fns = await copyFunctions(uid, pid, run.id, started, mgmt, dir, deps)
    // The Supabase plan (for the egress note on the project page): only kept when Supabase tells us.
    const supabasePlan = mgmt ? await organizationPlan(mgmt.token, mgmt.ref, deps.fetch) : null

    await prune(uid, pid, project.retentionDays, deps)
    const usage = await measure(uid, pid, deps)

    Object.assign(run, {
      status: 'ok',
      finishedAt: now(),
      durationMs: now() - started,
      object: `${base}.sql.gz`,
      bytes: manifest.bytes,
      ...(manifest.rawBytes != null ? { rawBytes: manifest.rawBytes } : {}),
      rows: manifest.totalRows,
      tables: manifest.tables.length,
      serverVersion: manifest.serverVersion,
      consistent: manifest.consistent,
      sha256: manifest.sha256,
      tableCounts: [...manifest.tables].sort((a, b) => b.rows - a.rows).slice(0, 300),
      ...(manifest.columns ? { columns: manifest.columns.slice(0, 5000) } : {}),
      ...(files ? { files } : {}),
      ...(fns ? { functions: fns.run } : {}),
    } satisfies Partial<RunDoc>)
    await deps.saveRun(uid, pid, run)
    const lastBackup: ProjectDoc['lastBackup'] = {
      runId: run.id,
      at: started,
      ok: true,
      rows: run.rows,
      tables: run.tables,
      bytes: run.bytes,
      ...(run.rawBytes != null ? { rawBytes: run.rawBytes } : {}),
      ...(files ? { filesBytes: files.bytes } : {}),
    }
    const egress = await egressCheck(uid, pid, { ...project, lastBackup, ...(usage ? { usage } : {}), ...(supabasePlan ? { supabasePlan } : {}) }, deps)
    await deps.updateProject(uid, pid, {
      ...watched,
      ...back,
      ...cron,
      ...(secret.method === 'oauth' && project.nextWatchAt == null ? { nextWatchAt: now() + 3_600_000 } : {}),
      running: null,
      status: 'active',
      // A manual run also counts as the scheduled one.
      nextBackupAt: Math.max(project.nextBackupAt, started + project.backupEveryDays * 86_400_000 - 3_600_000),
      serverVersion: manifest.serverVersion,
      lastBackup,
      ...egress,
      ...(usage ? { usage } : {}),
      ...(supabasePlan ? { supabasePlan } : {}),
      ...(fns ? { edgeFunctions: fns.summary } : {}),
    })
    return run
  } catch (e) {
    const error = scrub(e instanceof Error ? e.message : String(e))
    Object.assign(run, { status: 'failed', finishedAt: now(), durationMs: now() - started, error })
    await deps.saveRun(uid, pid, run)
    // Connection string projects: two failures in a row the way a paused project fails mark it "looks paused" (one
    // email) and the failure emails stop until a backup gets through.
    let pause: { fields: Partial<ProjectDoc>; quiet: boolean } = { fields: project.pauseFails ? { pauseFails: 0 } : {}, quiet: false }
    if (secret.method === 'sql' && project.serverVersion && PAUSE_LIKE.test(error)) {
      const newest = (await deps.latestBackup(uid, pid).catch(() => null))?.startedAt ?? null
      pause = await applyConnectionFailure(pid, project, error, newest, watch)
    }
    await deps.updateProject(uid, pid, { ...watched, ...pause.fields, running: null, status: 'error', lastBackup: { runId: run.id, at: started, ok: false, error } })
    if (!pause.quiet) await notifyFailure(uid, pid, project, 'backup', error, deps)
    deps.log('backup failed', { uid, pid, error })
    return run
  } finally {
    if (creds) await creds.cleanup()
    await rm(dir, { recursive: true, force: true })
  }
}

/**
 * Copies the project's Edge Functions next to the backup (functions/<stamp>/). A missing scope or an API error is
 * recorded on the run and shown on the project page; the database backup stays good either way.
 */
async function copyFunctions(
  uid: string,
  pid: string,
  runId: string,
  started: number,
  mgmt: { token: string; ref: string },
  dir: string,
  deps: JobDeps,
): Promise<{ run: NonNullable<RunDoc['functions']>; summary: EdgeFunctionsSummary }> {
  const now = deps.now ?? Date.now
  const prefix = `${objectPrefix(uid, pid)}functions/${stamp(started)}/`
  try {
    const m = await backupFunctions({
      token: mgmt.token,
      ref: mgmt.ref,
      prefix,
      fetch: deps.fetch,
      now,
      log: deps.log,
      async put(path, body, contentType) {
        const f = join(dir, 'function.body')
        await writeFile(f, body)
        await deps.upload(f, path, contentType)
      },
    })
    const stored = m.functions.filter((f) => f.object)
    const failed = m.functions.length - stored.length
    const bytes = stored.reduce((s, f) => s + (f.bytes ?? 0), 0)
    const manifest = `${prefix}manifest.json`
    await deps.uploadJson(manifest, m)
    const secretsNote = m.secretsError ? (isScopeErrorText(m.secretsError) ? ' Secret names: reconnect with Supabase to allow reading them.' : ' Secret names could not be read.') : ` ${m.secrets.length} secret names (no values).`
    await deps.access(uid, pid, { at: now(), actor: 'worker', action: 'edge functions', detail: `Copied ${stored.length} Edge Functions (code and settings) through the Supabase Management API.${secretsNote}`, bytes })
    return {
      run: { count: stored.length, bytes, failed, secrets: m.secrets.length, manifest },
      summary: { at: started, runId, count: stored.length, bytes, slugs: stored.map((f) => f.slug), secrets: m.secrets, failed },
    }
  } catch (e) {
    const error = isScopeError(e) ? reconnectHint('read Edge Functions') : scrub(e instanceof Error ? e.message : String(e))
    deps.log('functions: not copied', { pid, error })
    return { run: { count: 0, bytes: 0, failed: 0, secrets: 0, error }, summary: { at: started, runId, count: 0, bytes: 0, slugs: [], secrets: [], failed: 0, error } }
  }
}

/**
 * After a good backup: when this project's backups alone read more than 4 GB a month from a Supabase project on Free
 * (or of unknown plan), email the owner once per crossing (egressMailDue). Sent whatever the report setting: it is an
 * issue. Returns the fields to store; a failed send stores nothing, so the next backup tries again.
 */
export async function egressCheck(uid: string, pid: string, p: ProjectDoc, deps: JobDeps): Promise<Partial<ProjectDoc>> {
  const e = egressEstimate(p)
  const due = egressMailDue(p, egressAtRisk(e, p.supabasePlan), e?.monthlyBytes ?? 0, (deps.now ?? Date.now)())
  if (!due.send) return due.fields
  if (!deps.sendMail) return {}
  const to = await deps.userEmail(uid)
  if (!to) return {}
  try {
    await deps.sendMail(to, egressMail({ projectName: p.name, projectId: pid, estimate: e!, backupEveryDays: p.backupEveryDays, supabasePlan: p.supabasePlan ?? null, appUrl: deps.appUrl }))
    return due.fields
  } catch (err) {
    deps.log('egress mail failed', { pid, error: String(err) })
    return {}
  }
}

const isScopeErrorText = (msg: string) => /HTTP 403/.test(msg)

/** Deletes copies older than the plan's retention, always keeping the newest one (and the Edge Functions copied with them). */
export async function prune(uid: string, pid: string, retentionDays: number, deps: JobDeps): Promise<number> {
  const now = (deps.now ?? Date.now)()
  const prefix = objectPrefix(uid, pid)
  const names = (await deps.listObjects(prefix)).filter((n) => /\.sql\.gz$/.test(n) && !n.slice(prefix.length).includes('/')).sort()
  const cutoff = stamp(now - retentionDays * 86_400_000)
  let n = 0
  for (const name of names.slice(0, -1)) {
    const s = name.slice(prefix.length).replace(/\.sql\.gz$/, '')
    if (s < cutoff) {
      await deps.deleteObject(name)
      await deps.deleteObject(name.replace(/\.sql\.gz$/, '.manifest.json')).catch(() => undefined)
      n++
    }
  }
  // Edge Function snapshots follow the same rule: older than the retention go, the newest always stays.
  const fnPrefix = `${prefix}functions/`
  const fnObjects = await deps.objectSizes(fnPrefix).catch(() => [])
  const stamps = [...new Set(fnObjects.map((o) => o.name.slice(fnPrefix.length).split('/')[0]).filter(Boolean))].sort()
  const old = new Set(stamps.slice(0, -1).filter((s) => s < cutoff))
  for (const o of fnObjects) if (old.has(o.name.slice(fnPrefix.length).split('/')[0])) await deps.deleteObject(o.name)
  return n
}

/** What the project keeps in the bucket now. A failed listing only skips the numbers; the backup itself is fine. */
export async function measure(uid: string, pid: string, deps: JobDeps): Promise<StorageUsage | null> {
  const prefix = objectPrefix(uid, pid)
  try {
    return storageUsage(await deps.objectSizes(prefix), prefix, (deps.now ?? Date.now)())
  } catch (e) {
    deps.log('storage usage: listing failed', { pid, error: e instanceof Error ? e.message : String(e) })
    return null
  }
}

async function sha256(file: string): Promise<string> {
  const h = createHash('sha256')
  for await (const c of createReadStream(file)) h.update(c as Buffer)
  return h.digest('hex')
}

/** The weekly drill: restore the newest backup into a throwaway Postgres, count every table, email the report. */
export async function runDrill(uid: string, pid: string, deps: JobDeps): Promise<RunDoc> {
  const now = deps.now ?? Date.now
  const project = await deps.getProject(uid, pid)
  if (!project) throw new Error(`Project ${pid} not found`)
  const started = now()
  const run: RunDoc = { id: `${stamp(started)}-drill`, kind: 'drill', status: 'running', startedAt: started }
  await deps.saveRun(uid, pid, run)
  await deps.updateProject(uid, pid, { running: { kind: 'drill', since: started } })
  const dir = await tmp(deps)
  try {
    const backup = await deps.latestBackup(uid, pid)
    if (!backup?.object) throw new Error('There is no successful backup to restore yet')
    const file = join(dir, 'dump.sql.gz')
    await deps.download(backup.object, file)
    const manifest = await deps.readJson<Manifest>(backup.object.replace(/\.sql\.gz$/, '.manifest.json'))
    const actual = await sha256(file)
    if (actual !== manifest.sha256) throw new Error(`The stored copy does not match its checksum (expected ${manifest.sha256.slice(0, 12)}…, got ${actual.slice(0, 12)}…)`)
    const d = await drill({ dumpFile: file, manifest, log: deps.log })
    // Edge Functions copied with this backup: every stored bundle must still match its SHA-256 (never executed).
    let fnCheck: FunctionsCheck | undefined
    if (backup.functions?.manifest) {
      const fm = await deps.readJson<FunctionsManifest>(backup.functions.manifest)
      fnCheck = await verifyFunctions(fm, async (path) => {
        const f = join(dir, 'function.body')
        await deps.download(path, f)
        return readFile(f)
      })
    }
    const fnOk = !fnCheck || fnCheck.failed.length === 0
    const passed = d.passed && fnOk
    const problems = [
      ...(d.passed ? [] : [`${d.tables.filter((t) => !t.ok).length} tables did not match the manifest`]),
      ...(fnOk ? [] : [`${fnCheck!.failed.length} Edge Function bundles did not match their checksum (${fnCheck!.failed.slice(0, 5).join(', ')})`]),
    ]
    Object.assign(run, {
      status: passed ? 'ok' : 'failed',
      finishedAt: now(),
      durationMs: now() - started,
      rows: d.restoredRows,
      tables: d.tables.length,
      serverVersion: manifest.serverVersion,
      drill: {
        passed,
        ...(fnCheck ? { functions: fnCheck } : {}),
        backupRunId: backup.id,
        backupAt: backup.startedAt,
        tables: d.tables.slice(0, 2000),
        expectedRows: d.expectedRows,
        restoredRows: d.restoredRows,
        restoreErrors: d.restoreErrors,
        restoreErrorCount: d.restoreErrorCount,
        scratchMajor: d.scratchMajor,
      },
      ...(passed ? {} : { error: problems.join('; ') }),
    } satisfies Partial<RunDoc>)
    await deps.saveRun(uid, pid, run)
    const fnNote = fnCheck ? `, and checked ${fnCheck.count} Edge Function bundles against their checksums` : ''
    await deps.access(uid, pid, { at: now(), actor: 'worker', action: 'restore drill', detail: `Restored the copy of ${new Date(backup.startedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC in an isolated scratch Postgres${fnNote}; your database was not contacted` })
    await deps.updateProject(uid, pid, {
      running: null,
      nextDrillAt: Math.max(project.nextDrillAt, started + project.drillEveryDays * 86_400_000 - 3_600_000),
      lastDrill: { runId: run.id, at: started, ok: passed, passed, rows: d.restoredRows, tables: d.tables.length },
    })
    // A passed drill is emailed only with "Every report"; a failed one always (it needs attention).
    if (deps.sendMail && (!passed || reportMode(project) === 'all')) {
      const to = await deps.userEmail(uid)
      const access = await deps.recentAccess(uid, pid, started - 7 * 86_400_000)
      if (to) await deps.sendMail(to, drillMail({ projectName: project.name, projectId: pid, run, appUrl: deps.appUrl, access })).catch((e) => deps.log('mail failed', { error: String(e) }))
    }
    return run
  } catch (e) {
    const error = scrub(e instanceof Error ? e.message : String(e))
    Object.assign(run, { status: 'failed', finishedAt: now(), durationMs: now() - started, error })
    await deps.saveRun(uid, pid, run)
    await deps.updateProject(uid, pid, { running: null, lastDrill: { runId: run.id, at: started, ok: false, passed: false, error } })
    await notifyFailure(uid, pid, project, 'drill', error, deps)
    deps.log('drill failed', { uid, pid, error })
    return run
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
