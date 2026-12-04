import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { formatConn, parseConn, scrub } from './conn.js'
import { drill } from './drill.js'
import { dumpDatabase } from './dump.js'
import type { Manifest } from './manifest.js'
import { objectPrefix, reportMode, stamp, type AccessEntry, type ProjectDoc, type ProjectSecret, type RunDoc, storageUsage, type StorageUsage } from './model.js'
import { drillMail, failureMail, type Mail } from './report.js'
import { copyStorageFiles, type StorageTarget } from './storagefiles.js'
import { createLoginRole, deleteLoginRole, poolerHost, refreshTokens, storageSecretKey } from './supabase.js'

type Log = (msg: string, extra?: Record<string, unknown>) => void

/** Everything a run touches, injected so the worker runs on any database, object store and key service (see test/memory.ts for a minimal implementation). */
export interface JobDeps {
  getProject(uid: string, pid: string): Promise<ProjectDoc | null>
  updateProject(uid: string, pid: string, fields: Partial<ProjectDoc>): Promise<void>
  getSecret(pid: string): Promise<ProjectSecret | null>
  updateSecret(pid: string, fields: Partial<ProjectSecret>): Promise<void>
  saveRun(uid: string, pid: string, run: RunDoc): Promise<void>
  latestBackup(uid: string, pid: string): Promise<RunDoc | null>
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
}

/** Resolves the credentials of one run. With OAuth, a temporary read-only role that is deleted again afterwards. */
async function credentials(uid: string, pid: string, secret: ProjectSecret, deps: JobDeps): Promise<Creds> {
  const now = deps.now ?? Date.now
  if (secret.method === 'sql') {
    if (!secret.connEnc) throw new Error('No connection string stored for this project')
    const conn = await deps.decrypt(secret.connEnc)
    return { conn, role: parseConn(conn).user.split('.')[0], cleanup: async () => {} }
  }
  if (!deps.oauth) throw new Error('Connect with Supabase is not configured on this worker')
  if (!secret.refreshEnc) throw new Error('No Supabase authorization stored for this project')
  const project = await deps.getProject(uid, pid)
  const ref = project?.ref
  if (!ref) throw new Error('This project has no Supabase project ref')
  const tokens = await refreshTokens({ ...deps.oauth, refreshToken: await deps.decrypt(secret.refreshEnc), fetch: deps.fetch })
  // Refresh tokens rotate: store the new one at once, encrypted.
  if (tokens.refresh_token) await deps.updateSecret(pid, { refreshEnc: await deps.encrypt(tokens.refresh_token) })
  const t0 = now()
  const role = await createLoginRole(tokens.access_token, ref, deps.fetch, now)
  await deps.access(uid, pid, { at: now(), actor: 'worker', action: 'login role created', detail: `Temporary read-only role ${role.role}, valid ${role.ttl_seconds} s, through the Supabase Management API`, role: role.role })
  const pool = await poolerHost(tokens.access_token, ref, deps.fetch)
  const conn = formatConn({ host: pool.host, port: pool.port, database: pool.database, user: `${role.role}.${ref}`, password: role.password })
  return {
    conn,
    role: role.role,
    storageKey: () => storageSecretKey(tokens.access_token, ref, deps.fetch),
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
  await deps.saveRun(uid, pid, run)
  await deps.updateProject(uid, pid, { running: { kind: 'backup', since: started } })
  const dir = await tmp(deps)
  let creds: Creds | null = null
  try {
    creds = await credentials(uid, pid, secret, deps)
    const file = join(dir, 'dump.sql.gz')
    const { manifest, durationMs } = await dumpDatabase({ conn: creds.conn, outFile: file, log: deps.log })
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

    await prune(uid, pid, project.retentionDays, deps)
    const usage = await measure(uid, pid, deps)

    Object.assign(run, {
      status: 'ok',
      finishedAt: now(),
      durationMs: now() - started,
      object: `${base}.sql.gz`,
      bytes: manifest.bytes,
      rows: manifest.totalRows,
      tables: manifest.tables.length,
      serverVersion: manifest.serverVersion,
      consistent: manifest.consistent,
      sha256: manifest.sha256,
      tableCounts: [...manifest.tables].sort((a, b) => b.rows - a.rows).slice(0, 300),
      ...(files ? { files } : {}),
    } satisfies Partial<RunDoc>)
    await deps.saveRun(uid, pid, run)
    await deps.updateProject(uid, pid, {
      running: null,
      status: 'active',
      // A manual run also counts as the scheduled one.
      nextBackupAt: Math.max(project.nextBackupAt, started + project.backupEveryDays * 86_400_000 - 3_600_000),
      serverVersion: manifest.serverVersion,
      lastBackup: { runId: run.id, at: started, ok: true, rows: run.rows, tables: run.tables, bytes: run.bytes },
      ...(usage ? { usage } : {}),
    })
    return run
  } catch (e) {
    const error = scrub(e instanceof Error ? e.message : String(e))
    Object.assign(run, { status: 'failed', finishedAt: now(), durationMs: now() - started, error })
    await deps.saveRun(uid, pid, run)
    await deps.updateProject(uid, pid, { running: null, status: 'error', lastBackup: { runId: run.id, at: started, ok: false, error } })
    await notifyFailure(uid, pid, project, 'backup', error, deps)
    deps.log('backup failed', { uid, pid, error })
    return run
  } finally {
    if (creds) await creds.cleanup()
    await rm(dir, { recursive: true, force: true })
  }
}

/** Deletes copies older than the plan's retention, always keeping the newest one. */
export async function prune(uid: string, pid: string, retentionDays: number, deps: JobDeps): Promise<number> {
  const now = (deps.now ?? Date.now)()
  const prefix = objectPrefix(uid, pid)
  const names = (await deps.listObjects(prefix)).filter((n) => /\.sql\.gz$/.test(n)).sort()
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
    Object.assign(run, {
      status: d.passed ? 'ok' : 'failed',
      finishedAt: now(),
      durationMs: now() - started,
      rows: d.restoredRows,
      tables: d.tables.length,
      serverVersion: manifest.serverVersion,
      drill: {
        passed: d.passed,
        backupRunId: backup.id,
        backupAt: backup.startedAt,
        tables: d.tables.slice(0, 2000),
        expectedRows: d.expectedRows,
        restoredRows: d.restoredRows,
        restoreErrors: d.restoreErrors,
        restoreErrorCount: d.restoreErrorCount,
        scratchMajor: d.scratchMajor,
      },
      ...(d.passed ? {} : { error: `${d.tables.filter((t) => !t.ok).length} tables did not match the manifest` }),
    } satisfies Partial<RunDoc>)
    await deps.saveRun(uid, pid, run)
    await deps.access(uid, pid, { at: now(), actor: 'worker', action: 'restore drill', detail: `Restored the copy of ${new Date(backup.startedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC in an isolated scratch Postgres; your database was not contacted` })
    await deps.updateProject(uid, pid, {
      running: null,
      nextDrillAt: Math.max(project.nextDrillAt, started + project.drillEveryDays * 86_400_000 - 3_600_000),
      lastDrill: { runId: run.id, at: started, ok: d.passed, passed: d.passed, rows: d.restoredRows, tables: d.tables.length },
    })
    // A passed drill is emailed only with "Every report"; a failed one always (it needs attention).
    if (deps.sendMail && (!d.passed || reportMode(project) === 'all')) {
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
