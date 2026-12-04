import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import pg from 'pg'
import { clientConfig, pgEnv, scrub, type ConnInfo } from './conn.js'
import { cleanError, loadIntoScratch, psqlErrors, type DrillTable } from './drill.js'
import { deployFunction, isCustomSecret, listFunctions, type FunctionsManifest } from './functions.js'
import { EXCLUDED_SCHEMAS, qualified, quoteIdent, tableKey, type Manifest } from './manifest.js'
import type { JobDeps } from './job.js'
import { objectPrefix, stamp, type RestoreReport, type RunDoc } from './model.js'
import { run as runBin } from './pgbin.js'
import { restoreMail } from './report.js'
import { startScratch } from './scratch.js'
import { maskScratch } from './staging.js'
import { createWriteLoginRole, deleteWriteLoginRoles, isScopeError, poolerHost, query, reconnectHint, refreshTokens, storageSecretKey } from './supabase.js'

/**
 * Restore a copy into another, EMPTY Supabase project ("Restore into a Supabase project…" on the dashboard).
 *
 * Supabase's postgres role is not a superuser, and every new project already has the auth and storage schemas, owned
 * by supabase_auth_admin and supabase_storage_admin. So the copy is not replayed as it is. The worker:
 *   1. checks the target is empty (no tables of its own, no users, no Storage objects or buckets, no Edge Functions),
 *   2. restores the copy into a scratch Postgres (as the drill does) and re-dumps it in three parts:
 *        a. auth and storage: DATA ONLY, into the tables the target already has (users, identities, sessions,
 *           buckets…), without the migration tables and without storage.objects (see 4),
 *        b. every other schema: schema and data (public and your own schemas),
 *        c. your RLS policies and triggers on auth and storage tables (e.g. storage.objects policies, an
 *           on_auth_user_created trigger), each only if the target does not have one of that name,
 *   3. loads a, b, c in that order through a temporary write login role (the one `supabase db push` uses), as
 *      postgres, with session_replication_role = replica so no trigger fires while rows are loaded, and creates the
 *      copy's extensions first,
 *   4. uploads the Storage files through the target's Storage API (its secret key, read through OAuth): that creates the
 *      storage.objects rows the way Storage expects them, then sets their owner and metadata back from the copy,
 *   5. redeploys the Edge Functions and lists the secret names to set,
 *   6. counts every table on the target and compares with the copy's manifest, table by table.
 * Never touches a project that is not empty.
 */

type Fetch = typeof fetch

/** Tables whose rows are not restored as rows: migrations the target has its own version of, and Storage tables that
 * Storage fills itself (objects are uploaded; prefixes, multipart uploads, analytics and vector buckets are internal). */
export const DATA_SKIPPED = [
  'auth.schema_migrations',
  'storage.migrations',
  'storage.objects',
  'storage.prefixes',
  'storage.s3_multipart_uploads',
  'storage.s3_multipart_uploads_parts',
  'storage.buckets_analytics',
  'storage.buckets_vectors',
  'storage.vector_indexes',
]
/** Schemas restored data-only into the target's existing tables. */
export const SUPABASE_OWNED = ['auth', 'storage']

const enc = encodeURIComponent

export interface TargetState {
  empty: boolean
  /** why it is not empty, for the person */
  reasons: string[]
}

/** Is the target empty? Through the Management API: one query (database:write) and the function list (edge_functions:read). */
export async function targetState(token: string, ref: string, f: Fetch = fetch): Promise<TargetState> {
  const skip = [...EXCLUDED_SCHEMAS, ...SUPABASE_OWNED, 'extensions', 'information_schema'].map((s) => `'${s}'`).join(',')
  const rows = await query<{ tables: number; names: string[] | null; users: number; objects: number; buckets: number }[]>(
    token,
    ref,
    `select
       (select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where c.relkind in ('r','p','v','m','f') and n.nspname not in (${skip}) and n.nspname not like 'pg\\_%'
           and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')) as tables,
       (select array_agg(k) from (select n.nspname || '.' || c.relname as k from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where c.relkind in ('r','p','v','m','f') and n.nspname not in (${skip}) and n.nspname not like 'pg\\_%'
           and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e') order by 1 limit 5) t) as names,
       (select count(*)::int from auth.users) as users,
       (select count(*)::int from storage.objects) as objects,
       (select count(*)::int from storage.buckets) as buckets`,
    f,
    'target check',
  )
  const r = rows[0]
  const fns = await listFunctions(token, ref, f)
  const live = fns.filter((x) => x.status !== 'REMOVED')
  const reasons: string[] = []
  if (r.tables) reasons.push(`${r.tables} ${r.tables === 1 ? 'table' : 'tables'} of its own (${(r.names ?? []).join(', ')}${r.tables > 5 ? ', …' : ''})`)
  if (r.users) reasons.push(`${r.users} auth ${r.users === 1 ? 'user' : 'users'}`)
  if (r.buckets || r.objects) reasons.push(`${r.buckets} Storage ${r.buckets === 1 ? 'bucket' : 'buckets'} with ${r.objects} files`)
  if (live.length) reasons.push(`${live.length} Edge ${live.length === 1 ? 'Function' : 'Functions'} (${live.slice(0, 5).map((x) => x.slug).join(', ')})`)
  return { empty: reasons.length === 0, reasons }
}

export const notEmptyMessage = (name: string, reasons: string[]) =>
  `${name} is not empty: it has ${reasons.join(', ')}. Liferaft only restores into an empty project, so nothing there is overwritten. Create a new project in Supabase and pick that one`

const sql = (s: string) => `'${s.replaceAll("'", "''")}'`

/** Your RLS policies and triggers on auth and storage tables, each created only if the target has none of that name. */
export async function supabaseTableExtras(client: pg.Client): Promise<string[]> {
  // An empty search path makes pg_get_triggerdef and the policy expressions name every schema (public.handle_new_user()).
  await client.query(`select set_config('search_path', '', false)`)
  const policies = await client.query<{ s: string }>(
    `select format('do $l$ begin if not exists (select 1 from pg_policies where schemaname = %L and tablename = %L and policyname = %L) then execute %L; end if; end $l$;',
             schemaname, tablename, policyname,
             format('create policy %I on %I.%I as %s for %s to %s%s%s', policyname, schemaname, tablename, permissive, cmd,
                    array_to_string(array(select case when r = 'public' then 'public' else quote_ident(r) end from unnest(roles) r), ', '),
                    case when qual is not null then ' using (' || qual || ')' else '' end,
                    case when with_check is not null then ' with check (' || with_check || ')' else '' end)) as s
       from pg_policies where schemaname in ('auth', 'storage') order by schemaname, tablename, policyname`,
  )
  // Only triggers that call your own functions: Supabase's own triggers on its tables come with the target already.
  const triggers = await client.query<{ s: string }>(
    `select format('do $l$ begin if not exists (select 1 from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname = %L and c.relname = %L and t.tgname = %L) then execute %L; end if; end $l$;',
             n.nspname, c.relname, t.tgname, pg_get_triggerdef(t.oid)) as s
       from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
       join pg_proc p on p.oid = t.tgfoid join pg_namespace pn on pn.oid = p.pronamespace
      where not t.tgisinternal and n.nspname in ('auth', 'storage') and pn.nspname not in ('auth', 'storage')
      order by n.nspname, c.relname, t.tgname`,
  )
  return [...policies.rows.map((r) => r.s), ...triggers.rows.map((r) => r.s)]
}

/** The three restore files, re-dumped from the scratch copy. */
export async function restoreFiles(o: { bin: string; env: Record<string, string | undefined>; client: pg.Client; dir: string }): Promise<{ data: string; schema: string; extras: string; errors: string[] }> {
  const data = join(o.dir, '1-auth-storage-data.sql')
  const schema = join(o.dir, '2-schemas.sql')
  const extras = join(o.dir, '3-auth-storage-policies.sql')
  const common = ['--no-owner', '--no-privileges', '--no-publications', '--no-subscriptions', '--no-comments', '--quote-all-identifiers']
  const a = await runBin(join(o.bin, 'pg_dump'), [...common, '--data-only', ...SUPABASE_OWNED.map((s) => `--schema=${s}`), ...DATA_SKIPPED.map((t) => `--exclude-table=${t}`), '-f', data], { env: o.env })
  const b = await runBin(
    join(o.bin, 'pg_dump'),
    [...common, ...[...SUPABASE_OWNED, 'extensions', ...EXCLUDED_SCHEMAS].map((s) => `--exclude-schema=${s}`), '-f', schema],
    { env: o.env },
  )
  for (const r of [a, b]) if (r.code !== 0) throw new Error(`pg_dump of the scratch copy failed: ${r.stderr.trim().split('\n').slice(-2).join(' ')}`)
  await writeFile(extras, (await supabaseTableExtras(o.client)).join('\n') + '\n')
  return { data, schema, extras, errors: [] }
}

/** The psql script that loads the three files into the target, as postgres, with triggers off while rows load. */
export function loadScript(files: { data: string; schema: string; extras: string }, extensions: { name: string; schema: string }[]): string {
  const ext = extensions
    .filter((e) => /^[a-z0-9_-]{1,63}$/i.test(e.name) && /^[a-z0-9_]{1,63}$/i.test(e.schema))
    .map((e) => `create extension if not exists ${quoteIdent(e.name)} with schema ${quoteIdent(e.schema === 'public' ? 'public' : 'extensions')};`)
  const inc = (p: string) => `\\i ${sql(p)}`
  return [
    'set role postgres;',
    'set session_replication_role = replica;',
    ...ext,
    inc(files.data),
    inc(files.schema),
    inc(files.extras),
    'reset session_replication_role;',
    '',
  ].join('\n')
}

/** storage.objects rows of the copy: what to upload, and the owner and metadata to put back afterwards. */
interface ObjectRow {
  bucket_id: string
  name: string
  mimetype: string | null
  row: Record<string, unknown>
}

const OBJECT_FIELDS = ['owner', 'owner_id', 'user_metadata', 'created_at', 'last_accessed_at']

async function copyObjects(client: pg.Client): Promise<ObjectRow[]> {
  const has = await client.query<{ n: number }>(`select count(*)::int as n from information_schema.tables where table_schema = 'storage' and table_name = 'objects'`)
  if (!has.rows[0].n) return []
  const r = await client.query<{ bucket_id: string; name: string; mimetype: string | null; row: Record<string, unknown> }>(
    `select bucket_id, name, metadata->>'mimetype' as mimetype, to_jsonb(o) as row from storage.objects o where name is not null order by bucket_id, name`,
  )
  return r.rows
}

const encPath = (p: string) => p.split('/').map(enc).join('/')

async function uploadAll<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
  let i = 0
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) await fn(items[i++])
    }),
  )
}

async function connectWithRetry(c: ConnInfo, tries = 6): Promise<pg.Client> {
  for (let n = 1; ; n++) {
    const client = new pg.Client(clientConfig(c))
    try {
      await client.connect()
      return client
    } catch (e) {
      await client.end().catch(() => {})
      // A new login role can take a few seconds to reach the pooler.
      if (n >= tries) throw e
      await new Promise((r) => setTimeout(r, 1500 * n))
    }
  }
}

async function sha256(file: string): Promise<string> {
  const h = createHash('sha256')
  for await (const c of createReadStream(file)) h.update(c as Buffer)
  return h.digest('hex')
}

/** The worker's restore run (LIFERAFT_MODE=restore). */
export async function runRestore(uid: string, pid: string, deps: JobDeps): Promise<RunDoc> {
  const now = deps.now ?? Date.now
  const f = deps.fetch ?? fetch
  const project = await deps.getProject(uid, pid)
  if (!project) throw new Error(`Project ${pid} not found`)
  const secret = await deps.getSecret(pid)
  const req = secret?.restore
  if (!secret || secret.uid !== uid || !req) throw new Error(`No restore was requested for project ${pid}`)
  // One request, one run: the stored authorization is used once and removed at once.
  await deps.updateSecret(pid, { restore: null })
  const started = now()
  const run: RunDoc = { id: req.runId, kind: 'restore', status: 'running', startedAt: req.at }
  await deps.saveRun(uid, pid, run)
  await deps.updateProject(uid, pid, { running: { kind: 'restore', since: started } })
  const dir = await mkdtemp(join(deps.tmpDir ?? (process.env.LIFERAFT_TMP || '/tmp'), 'liferaft-restore-'))
  let token = ''
  let roleMade = false
  const report: RestoreReport = {
    targetRef: req.ref,
    targetName: req.name,
    backupRunId: req.backupRunId,
    backupAt: 0,
    passed: false,
    tables: [],
    expectedRows: 0,
    restoredRows: 0,
    restoreErrors: [],
    restoreErrorCount: 0,
    files: { listed: 0, available: 0, uploaded: 0, failed: 0 },
    functions: { stored: 0, deployed: 0, failed: [] },
    secrets: [],
    notes: [],
  }
  const target = `${req.name} (${req.ref})`
  try {
    if (!deps.oauth) throw new Error('Connect with Supabase is not configured on this worker')
    const backup = deps.getRun ? await deps.getRun(uid, pid, req.backupRunId) : null
    if (!backup?.object || backup.kind !== 'backup' || backup.status !== 'ok') throw new Error('That backup is no longer available')
    report.backupAt = backup.startedAt
    token = (await refreshTokens({ ...deps.oauth, refreshToken: await deps.decrypt(req.refreshEnc), fetch: f })).access_token

    // 1. Never touch a project that is not empty (checked again here: the dashboard's check may be minutes old).
    const state = await targetState(token, req.ref, f).catch((e) => {
      throw isScopeError(e) ? new Error(reconnectHint('read the target project (database and Edge Functions)')) : e
    })
    if (!state.empty) throw new Error(notEmptyMessage(req.name, state.reasons))

    // 2. The copy, checked against its checksum, into a scratch Postgres, re-dumped in three parts.
    const file = join(dir, 'dump.sql.gz')
    await deps.download(backup.object, file)
    const manifest = await deps.readJson<Manifest>(backup.object.replace(/\.sql\.gz$/, '.manifest.json'))
    const actual = await sha256(file)
    report.notCopied = manifest.tables.filter((t) => DATA_SKIPPED.includes(tableKey(t)) && tableKey(t) !== 'storage.objects' && t.rows > 0).map((t) => ({ schema: t.schema, name: t.name, rows: t.rows }))
    if (actual !== manifest.sha256) throw new Error(`The stored copy does not match its checksum (expected ${manifest.sha256.slice(0, 12)}…, got ${actual.slice(0, 12)}…)`)
    const s = await startScratch(Math.floor(manifest.serverVersionNum / 10000), deps.log)
    let files: { data: string; schema: string; extras: string }
    let objects: ObjectRow[]
    let expected: Map<string, number> | undefined
    try {
      const loaded = await loadIntoScratch(s, file)
      try {
        // Staging copy: personal data is masked here, in the worker's scratch copy, before anything is dumped for
        // the target. The target only ever receives masked rows.
        if (req.staging) {
          const m = await maskScratch(loaded.client, req.staging)
          report.staging = { masked: [...m.masked, ...m.skipped], skipFiles: req.staging.skipFiles }
          expected = new Map()
          for (const t of manifest.tables) {
            const ok = (await loaded.client.query<{ ok: boolean }>(`select to_regclass($1) is not null as ok`, [qualified(t)])).rows[0].ok
            if (ok) expected.set(tableKey(t), Number((await loaded.client.query<{ n: string }>(`select count(*)::text as n from ${qualified(t)}`)).rows[0].n))
          }
          await deps.access(uid, pid, { at: now(), actor: 'worker', action: 'staging mask', detail: `Masked personal data in the worker's scratch copy before writing to ${target}: ${m.masked.length} masks applied` })
        }
        files = await restoreFiles({ bin: s.bin, env: loaded.env, client: loaded.client, dir })
        objects = await copyObjects(loaded.client)
      } finally {
        await loaded.client.end().catch(() => {})
      }

      // 3. Load into the target through a temporary write login role, as postgres.
      const pool = await poolerHost(token, req.ref, f)
      const login = async (): Promise<ConnInfo> => {
        const r = await createWriteLoginRole(token, req.ref, f)
        roleMade = true
        return { host: pool.host, port: pool.port, database: pool.database, user: `${r.role}.${req.ref}`, password: r.password }
      }
      const conn = await login()
      await deps.access(uid, pid, { at: now(), actor: 'worker', action: 'restore login role', detail: `Temporary write role on ${target}, through the Supabase Management API` })
      ;(await connectWithRetry(conn)).end().catch(() => {})
      const script = join(dir, 'load.sql')
      await writeFile(script, loadScript(files, manifest.extensions ?? []))
      const res = await runBin(join(s.bin, 'psql'), ['-X', '-q', '-v', 'ON_ERROR_STOP=0', '-f', script], { env: { ...process.env, ...pgEnv(conn) } })
      const errors = psqlErrors(scrub(res.stderr, [conn.password]))
      report.restoreErrors = errors.slice(0, 20).map(cleanError)
      report.restoreErrorCount = errors.length
      await deps.access(uid, pid, { at: now(), actor: 'worker', action: 'restore', detail: `Loaded the copy of ${new Date(backup.startedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC into ${target}` })
    } finally {
      await s.stop()
    }

    // 4. Storage files: uploaded through the target's Storage API, then owner and metadata set back.
    const fileBase = `${objectPrefix(uid, pid)}files/`
    const stored = new Set((await deps.objectSizes(fileBase).catch(() => [])).map((o) => o.name.slice(fileBase.length)))
    const skipFiles = !!req.staging?.skipFiles
    const toUpload = skipFiles ? [] : objects!.filter((o) => stored.has(`${o.bucket_id}/${o.name}`))
    report.files.listed = objects!.length
    report.files.available = toUpload.length
    if (skipFiles && objects!.length) report.notes.push(`Storage files left out as chosen for this staging copy (${objects!.length} in the copy); the buckets were created.`)
    else if (objects!.length && !toUpload.length) report.notes.push(`The copy lists ${objects!.length} Storage files, but Liferaft holds none of them (Storage file copies were off), so only the buckets were restored.`)
    if (toUpload.length) {
      let key = ''
      try {
        key = await storageSecretKey(token, req.ref, f)
      } catch (e) {
        report.notes.push(isScopeError(e) ? reconnectHint('read the target project’s API keys to upload Storage files') : `Storage files were not uploaded: ${scrub(e instanceof Error ? e.message : String(e))}`)
      }
      if (key) {
        const base = `https://${req.ref}.supabase.co`
        const failed: string[] = []
        await uploadAll(toUpload, 8, async (o) => {
          const local = join(dir, `up-${createHash('sha1').update(`${o.bucket_id}/${o.name}`).digest('hex')}`)
          try {
            await deps.download(`${fileBase}${o.bucket_id}/${o.name}`, local)
            const r = await f(`${base}/storage/v1/object/${enc(o.bucket_id)}/${encPath(o.name)}`, {
              method: 'POST',
              headers: { authorization: `Bearer ${key}`, apikey: key, 'content-type': o.mimetype || 'application/octet-stream', 'x-upsert': 'true', 'cache-control': 'max-age=3600' },
              body: new Uint8Array(await readFile(local)),
            })
            if (!r.ok) throw new Error(`HTTP ${r.status}`)
            report.files.uploaded++
          } catch (e) {
            failed.push(`${o.bucket_id}/${o.name}: ${e instanceof Error ? e.message : String(e)}`)
          } finally {
            await rm(local, { force: true })
          }
        })
        report.files.failed = failed.length
        if (failed.length) report.notes.push(`${failed.length} Storage files did not upload, first: ${failed[0].slice(0, 200)}`)
        await deps.access(uid, pid, { at: now(), actor: 'worker', action: 'restore files', detail: `Uploaded ${report.files.uploaded} of ${toUpload.length} Storage files to ${target}` })
      }
    }

    // 5. Edge Functions.
    if (backup.functions?.manifest) {
      const fm = await deps.readJson<FunctionsManifest>(backup.functions.manifest)
      report.secrets = fm.secrets.filter(isCustomSecret)
      const list = fm.functions.filter((x) => x.object)
      report.functions.stored = list.length
      for (const fn of list) {
        try {
          const local = join(dir, 'fn.body')
          await deps.download(fn.object!, local)
          await deployFunction({ token, ref: req.ref, fn, body: await readFile(local), fetch: f })
          report.functions.deployed++
        } catch (e) {
          if (isScopeError(e)) {
            report.functions.error = reconnectHint('deploy Edge Functions to the target (Edge Functions: write)')
            report.functions.failed = list.slice(report.functions.deployed).map((x) => x.slug)
            break
          }
          report.functions.failed.push(fn.slug)
          report.notes.push(`Edge Function ${fn.slug}: ${scrub(e instanceof Error ? e.message : String(e)).slice(0, 200)}`)
        }
      }
      if (list.length) await deps.access(uid, pid, { at: now(), actor: 'worker', action: 'restore functions', detail: `Deployed ${report.functions.deployed} of ${list.length} Edge Functions to ${target}` })
    }

    // 6. Owner and metadata of the uploaded files, then count every table on the target.
    const conn = await (async () => {
      const r = await createWriteLoginRole(token, req.ref, f)
      const pool = await poolerHost(token, req.ref, f)
      return { host: pool.host, port: pool.port, database: pool.database, user: `${r.role}.${req.ref}`, password: r.password }
    })()
    const client = await connectWithRetry(conn)
    try {
      await client.query('set role postgres').catch(() => undefined)
      if (report.files.uploaded) await restoreObjectFields(client, toUpload)
      const counts = await countTarget(client, manifest, report.files.available, expected)
      report.tables = counts
      report.expectedRows = counts.reduce((n, t) => n + t.expected, 0)
      report.restoredRows = counts.reduce((n, t) => n + (t.restored ?? 0), 0)
    } finally {
      await client.end().catch(() => {})
    }
    report.passed = report.tables.every((t) => t.ok) && report.files.failed === 0 && report.functions.failed.length === 0 && !report.functions.error

    Object.assign(run, {
      status: report.passed ? 'ok' : 'failed',
      finishedAt: now(),
      durationMs: now() - started,
      rows: report.restoredRows,
      tables: report.tables.length,
      serverVersion: manifest.serverVersion,
      restore: report,
      ...(report.passed ? {} : { error: restoreProblems(report) }),
    } satisfies Partial<RunDoc>)
    await deps.saveRun(uid, pid, run)
    await deps.updateProject(uid, pid, { running: null })
    await mail(uid, pid, project.name, run, deps)
    return run
  } catch (e) {
    const error = scrub(e instanceof Error ? e.message : String(e))
    Object.assign(run, { status: 'failed', finishedAt: now(), durationMs: now() - started, error, restore: report })
    await deps.saveRun(uid, pid, run)
    await deps.updateProject(uid, pid, { running: null })
    await deps.access(uid, pid, { at: now(), actor: 'worker', action: 'restore failed', detail: `Restore into ${target} stopped: ${error.slice(0, 300)}` })
    await mail(uid, pid, project.name, run, deps)
    deps.log('restore failed', { uid, pid, error })
    return run
  } finally {
    if (roleMade && token) await deleteWriteLoginRoles(token, req.ref, f).catch((e) => deps.log('restore: login role delete failed (it expires on its own)', { error: String(e) }))
    await rm(dir, { recursive: true, force: true })
  }
}

export function restoreProblems(r: RestoreReport): string {
  const bad = r.tables.filter((t) => !t.ok)
  return [
    ...(bad.length ? [`${bad.length} tables differ from the copy`] : []),
    ...(r.files.failed ? [`${r.files.failed} Storage files did not upload`] : []),
    ...(r.functions.error ? [r.functions.error] : r.functions.failed.length ? [`${r.functions.failed.length} Edge Functions did not deploy`] : []),
  ].join('; ')
}

async function mail(uid: string, pid: string, projectName: string, run: RunDoc, deps: JobDeps) {
  if (!deps.sendMail) return
  const to = await deps.userEmail(uid)
  if (to) await deps.sendMail(to, restoreMail({ projectName, projectId: pid, run, appUrl: deps.appUrl })).catch((e) => deps.log('mail failed', { error: String(e) }))
}

/** Puts owner, owner_id, user metadata and timestamps of uploaded files back as they were in the copy. */
async function restoreObjectFields(client: pg.Client, rows: ObjectRow[]) {
  const cols = (
    await client.query<{ c: string }>(`select column_name as c from information_schema.columns where table_schema = 'storage' and table_name = 'objects'`)
  ).rows.map((r) => r.c)
  const set = OBJECT_FIELDS.filter((c) => cols.includes(c))
  if (!set.length) return
  const types: Record<string, string> = { owner: 'uuid', owner_id: 'text', user_metadata: 'jsonb', created_at: 'timestamptz', last_accessed_at: 'timestamptz' }
  for (let i = 0; i < rows.length; i += 500) {
    const batch = rows.slice(i, i + 500).map((o) => Object.fromEntries([['bucket_id', o.bucket_id], ['name', o.name], ...set.map((c) => [c, o.row[c] ?? null])]))
    await client.query(
      `update storage.objects o set ${set.map((c) => `${quoteIdent(c)} = coalesce(v.${quoteIdent(c)}, o.${quoteIdent(c)})`).join(', ')}
         from jsonb_to_recordset($1::jsonb) as v(bucket_id text, name text, ${set.map((c) => `${quoteIdent(c)} ${types[c]}`).join(', ')})
        where o.bucket_id = v.bucket_id and o.name = v.name`,
      [JSON.stringify(batch)],
    )
  }
}

/**
 * Row counts on the target for every table of the copy. Your schemas must match exactly; in auth and storage the
 * target may hold rows of its own, so at least the copy's rows must be there. storage.objects is compared with the
 * files Liferaft could upload.
 */
export async function countTarget(client: pg.Client, manifest: Manifest, filesAvailable: number, override?: Map<string, number>): Promise<DrillTable[]> {
  const existing = new Set(
    (
      await client.query<{ k: string }>(`select n.nspname || '.' || c.relname as k from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r','p')`)
    ).rows.map((r) => r.k),
  )
  const out: DrillTable[] = []
  for (const t of manifest.tables) {
    const k = tableKey(t)
    const objects = k === 'storage.objects'
    if (DATA_SKIPPED.includes(k) && !objects) continue
    const expected = objects ? filesAvailable : (override?.get(k) ?? t.rows)
    const restored = existing.has(k) ? Number((await client.query<{ n: string }>(`select count(*)::text as n from ${qualified(t)}`)).rows[0].n) : null
    const supabase = SUPABASE_OWNED.includes(t.schema)
    out.push({ schema: t.schema, name: t.name, expected, restored, ok: restored !== null && (supabase ? restored >= expected : restored === expected) })
  }
  return out
}

/** The id of a restore run (the API creates it, the worker fills it in). */
export const restoreRunId = (ms: number) => `${stamp(ms)}-restore`
