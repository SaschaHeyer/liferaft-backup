import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import type { JobDeps } from '../src/job.js'
import type { AccessEntry, ProjectDoc, ProjectSecret, RunDoc } from '../src/model.js'
import type { Mail } from '../src/report.js'

/** In-memory Firestore and a folder as the bucket: the job runs exactly as on GCP, without GCP. */
export function memoryDeps(bucketDir: string, extra: Partial<JobDeps> = {}) {
  const projects = new Map<string, ProjectDoc>()
  const secrets = new Map<string, ProjectSecret>()
  const runs = new Map<string, RunDoc[]>()
  const access = new Map<string, AccessEntry[]>()
  const mails: { to: string; mail: Mail }[] = []
  const meta = new Map<string, { size: number; etag: string }>()
  const k = (uid: string, pid: string) => `${uid}/${pid}`
  const walk = async (d: string): Promise<string[]> => {
    const out: string[] = []
    for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
      const p = join(d, e.name)
      if (e.isDirectory()) out.push(...(await walk(p)))
      else out.push(relative(bucketDir, p))
    }
    return out
  }
  const deps: JobDeps = {
    async getProject(uid, pid) {
      return projects.get(k(uid, pid)) ?? null
    },
    async updateProject(uid, pid, f) {
      projects.set(k(uid, pid), { ...projects.get(k(uid, pid))!, ...f })
    },
    async getSecret(pid) {
      return secrets.get(pid) ?? null
    },
    async updateSecret(pid, f) {
      secrets.set(pid, { ...secrets.get(pid)!, ...f })
    },
    async saveRun(uid, pid, run) {
      const list = runs.get(k(uid, pid)) ?? []
      runs.set(k(uid, pid), [...list.filter((r) => r.id !== run.id), structuredClone(run)])
    },
    async latestBackup(uid, pid) {
      return (runs.get(k(uid, pid)) ?? []).filter((r) => r.kind === 'backup' && r.status === 'ok').sort((a, b) => b.startedAt - a.startedAt)[0] ?? null
    },
    async getRun(uid, pid, runId) {
      return structuredClone((runs.get(k(uid, pid)) ?? []).find((r) => r.id === runId) ?? null)
    },
    async access(uid, pid, e) {
      access.set(k(uid, pid), [...(access.get(k(uid, pid)) ?? []), e])
    },
    async recentAccess(uid, pid, since) {
      return (access.get(k(uid, pid)) ?? []).filter((a) => a.at >= since)
    },
    decrypt: async (c) => Buffer.from(c, 'base64').toString('utf8').replace(/^enc:/, ''),
    encrypt: async (p) => Buffer.from(`enc:${p}`).toString('base64'),
    async upload(file, path) {
      await mkdir(dirname(join(bucketDir, path)), { recursive: true })
      await copyFile(file, join(bucketDir, path))
    },
    async uploadJson(path, v) {
      await mkdir(dirname(join(bucketDir, path)), { recursive: true })
      await writeFile(join(bucketDir, path), JSON.stringify(v))
    },
    async download(path, file) {
      await copyFile(join(bucketDir, path), file)
    },
    async readJson(path) {
      return JSON.parse(await readFile(join(bucketDir, path), 'utf8'))
    },
    async listObjects(prefix) {
      return (await walk(bucketDir)).filter((n) => n.startsWith(prefix) && n.endsWith('.sql.gz'))
    },
    async objectSizes(prefix) {
      const names = (await walk(bucketDir)).filter((n) => n.startsWith(prefix))
      return Promise.all(names.map(async (name) => ({ name, size: (await stat(join(bucketDir, name))).size })))
    },
    async deleteObject(path) {
      await rm(join(bucketDir, path), { force: true })
    },
    storageTarget(prefix) {
      return {
        async has(path, size, etag) {
          const m = meta.get(prefix + path)
          return !!m && m.size === size && m.etag === etag
        },
        async put(path, body, m) {
          await mkdir(dirname(join(bucketDir, prefix + path)), { recursive: true })
          await writeFile(join(bucketDir, prefix + path), body)
          meta.set(prefix + path, { size: body.length, etag: m.etag })
        },
      }
    },
    userEmail: async () => 'dev@example.com',
    sendMail: async (to, mail) => void mails.push({ to, mail }),
    appUrl: 'http://localhost:4173',
    log: () => {},
    ...extra,
  }
  return { deps, projects, secrets, runs, access, mails, walk: () => walk(bucketDir) }
}

export const project = (over: Partial<ProjectDoc> = {}): ProjectDoc => ({
  name: 'harbor-crm-prod',
  ref: 'abcdefghijklmnopqrst',
  method: 'sql',
  host: '127.0.0.1',
  role: 'liferaft_backup',
  serverVersion: null,
  createdAt: Date.now(),
  status: 'active',
  backupEveryDays: 1,
  retentionDays: 30,
  drillEveryDays: 7,
  nextBackupAt: 0,
  nextDrillAt: 0,
  lastBackup: null,
  lastDrill: null,
  files: false,
  running: null,
  ...over,
})
