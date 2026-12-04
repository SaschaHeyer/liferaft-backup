import { createHash } from 'node:crypto'
import { bearer, call, callRaw } from './supabase.js'

/**
 * Edge Functions, through the Supabase Management API (Connect with Supabase only; scope edge_functions:read, and
 * secrets:read for the secret names):
 *   GET /v1/projects/{ref}/functions               the list with metadata (slug, version, verify_jwt, entrypoint…)
 *   GET /v1/projects/{ref}/functions/{slug}/body   the deployed code. Asked for as multipart/form-data, Supabase
 *        answers with the source files and a metadata part (what `supabase functions download --use-api` reads);
 *        functions that can't be unbundled come back as the eszip bundle. Either way the answer is stored as it came.
 *   GET /v1/projects/{ref}/secrets                 only the NAMES are kept; values are dropped before anything is stored.
 * Stored under <uid>/<pid>/functions/<stamp>/: one <slug>.body per function and manifest.json with each body's
 * size and SHA-256, which the drill checks (like ReviveDB: a hash check, the code is never run).
 */

type Fetch = typeof fetch

export interface RemoteFunction {
  id?: string
  slug: string
  name: string
  status: string
  version: number
  created_at?: number
  updated_at?: number
  verify_jwt?: boolean
  import_map?: boolean
  entrypoint_path?: string
  import_map_path?: string
  ezbr_sha256?: string
}

export interface FunctionEntry {
  slug: string
  name: string
  version: number
  status: string
  updated_at?: number
  verify_jwt?: boolean
  import_map?: boolean
  entrypoint_path?: string
  import_map_path?: string
  /** object path of the stored body; missing when the download failed */
  object?: string
  /** as Supabase sent it: multipart/form-data (source files) or the eszip bundle */
  contentType?: string
  bytes?: number
  sha256?: string
  error?: string
}

export interface FunctionsManifest {
  version: 1
  createdAt: string
  ref: string
  functions: FunctionEntry[]
  /** names of the project's Edge Function secrets, never their values */
  secrets: string[]
  /** why the secret names are missing (e.g. a missing scope) */
  secretsError?: string
}

export const SLUG = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/

const enc = encodeURIComponent

export const listFunctions = (token: string, ref: string, f: Fetch = fetch) => call<RemoteFunction[]>(f, `/v1/projects/${enc(ref)}/functions`, { headers: bearer(token) }, 'function list')

export const functionBody = (token: string, ref: string, slug: string, f: Fetch = fetch) =>
  callRaw(f, `/v1/projects/${enc(ref)}/functions/${enc(slug)}/body`, { headers: { authorization: `Bearer ${token}`, accept: 'multipart/form-data' } }, `download of function ${slug}`)

/** The names of the project's secrets. Supabase sends values (or their digests) too; they are dropped right here. */
export async function secretNames(token: string, ref: string, f: Fetch = fetch): Promise<string[]> {
  const list = await call<{ name?: unknown }[]>(f, `/v1/projects/${enc(ref)}/secrets`, { headers: bearer(token) }, 'secret list')
  return list
    .map((s) => (typeof s?.name === 'string' ? s.name : ''))
    .filter((n) => /^[A-Za-z_][A-Za-z0-9_]{0,255}$/.test(n) && isCustomSecret(n))
    .sort()
}

/** Supabase provides SUPABASE_* secrets (URL, keys, DB URL, JWKS) in every project itself; only the others are yours to set. */
export const isCustomSecret = (name: string) => !/^SUPABASE_/i.test(name)

export const sha256Hex = (b: Buffer) => createHash('sha256').update(b).digest('hex')

/** Lists, downloads and stores every active function. One failed download is recorded, not fatal. */
export async function backupFunctions(o: {
  token: string
  ref: string
  /** <uid>/<pid>/functions/<stamp>/ */
  prefix: string
  put(objectPath: string, body: Buffer, contentType: string): Promise<void>
  fetch?: Fetch
  now?: () => number
  log?: (m: string, e?: Record<string, unknown>) => void
}): Promise<FunctionsManifest> {
  const f = o.fetch ?? fetch
  const list = (await listFunctions(o.token, o.ref, f)).filter((fn) => fn.status !== 'REMOVED')
  const functions: FunctionEntry[] = []
  for (const fn of list) {
    const e: FunctionEntry = {
      slug: fn.slug,
      name: fn.name,
      version: fn.version,
      status: fn.status,
      updated_at: fn.updated_at,
      verify_jwt: fn.verify_jwt,
      import_map: fn.import_map,
      entrypoint_path: fn.entrypoint_path,
      import_map_path: fn.import_map_path,
    }
    if (!SLUG.test(fn.slug)) {
      functions.push({ ...e, error: 'unexpected slug, skipped' })
      continue
    }
    try {
      const { body, contentType } = await functionBody(o.token, o.ref, fn.slug, f)
      const object = `${o.prefix}${fn.slug}.body`
      await o.put(object, body, contentType)
      functions.push({ ...e, object, contentType, bytes: body.length, sha256: sha256Hex(body) })
    } catch (err) {
      functions.push({ ...e, error: err instanceof Error ? err.message : String(err) })
    }
  }
  let secrets: string[] = []
  let secretsError: string | undefined
  try {
    secrets = await secretNames(o.token, o.ref, f)
  } catch (err) {
    secretsError = err instanceof Error ? err.message : String(err)
  }
  const manifest: FunctionsManifest = {
    version: 1,
    createdAt: new Date((o.now ?? Date.now)()).toISOString(),
    ref: o.ref,
    functions,
    secrets,
    ...(secretsError ? { secretsError } : {}),
  }
  o.log?.('functions: copied', { functions: functions.length, failed: functions.filter((x) => x.error).length, secrets: secrets.length })
  return manifest
}

export interface FunctionsCheck {
  count: number
  intact: number
  /** slugs whose stored body is missing or does not match its SHA-256 */
  failed: string[]
}

/** The drill's check: every stored body still has the size and SHA-256 recorded when it was copied. */
export async function verifyFunctions(manifest: FunctionsManifest, read: (objectPath: string) => Promise<Buffer>): Promise<FunctionsCheck> {
  const stored = manifest.functions.filter((x) => x.object && x.sha256)
  const failed: string[] = []
  for (const fn of stored) {
    try {
      const b = await read(fn.object!)
      if (b.length !== fn.bytes || sha256Hex(b) !== fn.sha256) failed.push(fn.slug)
    } catch {
      failed.push(fn.slug)
    }
  }
  return { count: stored.length, intact: stored.length - failed.length, failed }
}

// ---------------------------------------------------------------- restore: deploy a stored function elsewhere

export interface FunctionSource {
  /** relative to the common directory of all files, e.g. "hello/index.ts" */
  entrypoint: string
  importMap?: string
  files: { path: string; body: Buffer }[]
}

function headerParam(h: string, name: string): string | undefined {
  const star = new RegExp(`(?:^|;)\\s*${name}\\*=([^;]+)`, 'i').exec(h)
  if (star) {
    const v = star[1].trim()
    const i = v.indexOf("'", v.indexOf("'") + 1)
    try {
      return decodeURIComponent(v.slice(i + 1))
    } catch {
      return undefined
    }
  }
  const q = new RegExp(`(?:^|;)\\s*${name}="((?:[^"\\\\]|\\\\.)*)"`, 'i').exec(h)
  if (q) return q[1].replaceAll('\\"', '"')
  return new RegExp(`(?:^|;)\\s*${name}=([^;\\s]+)`, 'i').exec(h)?.[1]
}

/** Splits a multipart/form-data body into its parts (header names lower-cased). */
export function multipartParts(body: Buffer, contentType: string): { headers: Record<string, string>; body: Buffer }[] {
  const boundary = /boundary="?([^";]+)"?/i.exec(contentType)?.[1]
  if (!boundary) throw new Error('multipart body without a boundary')
  const delim = Buffer.from(`--${boundary}`)
  const next = Buffer.from(`\r\n--${boundary}`)
  const parts: { headers: Record<string, string>; body: Buffer }[] = []
  let at = body.indexOf(delim)
  while (at >= 0) {
    let start = at + delim.length
    if (body[start] === 45 && body[start + 1] === 45) break // the closing --boundary--
    if (body[start] === 13 && body[start + 1] === 10) start += 2
    const sep = body.indexOf('\r\n\r\n', start)
    if (sep < 0) throw new Error('multipart part without headers')
    const end = body.indexOf(next, sep + 4)
    if (end < 0) throw new Error('multipart body without a closing boundary')
    const headers: Record<string, string> = {}
    for (const line of body.subarray(start, sep).toString('utf8').split('\r\n')) {
      const i = line.indexOf(':')
      if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim()
    }
    parts.push({ headers, body: body.subarray(sep + 4, end) })
    at = end + 2
  }
  return parts
}

const stripFileUrl = (p: string) => (p.startsWith('file://') ? decodeURIComponent(new URL(p).pathname) : p).replaceAll('\\', '/')

/**
 * The source files of a stored multipart body, with paths relative to their common directory (so relative imports
 * such as ../_shared/cors.ts keep working) and the entrypoint on the same base.
 */
export function functionSource(body: Buffer, contentType: string, fn: Pick<FunctionEntry, 'entrypoint_path' | 'import_map_path'>): FunctionSource {
  let meta: { deno2_entrypoint_path?: string; entrypoint_path?: string } = {}
  const raw: { path: string; body: Buffer }[] = []
  for (const part of multipartParts(body, contentType)) {
    const cd = part.headers['content-disposition'] ?? ''
    const path = part.headers['supabase-path'] || headerParam(cd, 'filename')
    if (path) raw.push({ path: stripFileUrl(path), body: part.body })
    else if (headerParam(cd, 'name') === 'metadata') meta = JSON.parse(part.body.toString('utf8') || '{}')
  }
  if (!raw.length) throw new Error('the stored function has no source files')
  const entry = stripFileUrl(meta.deno2_entrypoint_path || meta.entrypoint_path || fn.entrypoint_path || raw[0].path)
  const importMap = fn.import_map_path ? stripFileUrl(fn.import_map_path) : undefined
  const dirs = [...raw.map((f) => f.path), entry].map((p) => p.split('/').slice(0, -1))
  let common = dirs[0]
  for (const d of dirs) {
    let i = 0
    while (i < common.length && i < d.length && common[i] === d[i]) i++
    common = common.slice(0, i)
  }
  const rel = (p: string) => {
    const out = p.split('/').slice(common.length).join('/')
    if (!out || out.split('/').includes('..')) throw new Error(`unexpected path in the stored function: ${p}`)
    return out
  }
  const im = importMap && raw.some((f) => f.path === importMap) ? rel(importMap) : undefined
  return { entrypoint: rel(entry), ...(im ? { importMap: im } : {}), files: raw.map((f) => ({ path: rel(f.path), body: f.body })) }
}

/**
 * Deploys a stored function into another project. Source files go through POST /functions/deploy (multipart, as
 * `supabase functions deploy --use-api` does); an eszip bundle through POST /functions, the endpoint that takes
 * eszip. Needs edge_functions:write.
 */
export async function deployFunction(o: { token: string; ref: string; fn: FunctionEntry; body: Buffer; fetch?: Fetch }): Promise<RemoteFunction> {
  const f = o.fetch ?? fetch
  const { fn } = o
  if (!SLUG.test(fn.slug)) throw new Error(`unexpected slug ${fn.slug}`)
  const ct = fn.contentType ?? ''
  if (/^multipart\//i.test(ct)) {
    const src = functionSource(o.body, ct, fn)
    const form = new FormData()
    form.append('metadata', JSON.stringify({ entrypoint_path: src.entrypoint, ...(src.importMap ? { import_map_path: src.importMap } : {}), verify_jwt: fn.verify_jwt ?? true, name: fn.name }))
    for (const file of src.files) form.append('file', new Blob([new Uint8Array(file.body)]), file.path)
    return call<RemoteFunction>(f, `/v1/projects/${enc(o.ref)}/functions/deploy?slug=${enc(fn.slug)}`, { method: 'POST', headers: bearer(o.token), body: form }, `deploy of function ${fn.slug}`)
  }
  const q = new URLSearchParams({ slug: fn.slug, name: fn.name, verify_jwt: String(fn.verify_jwt ?? true) })
  if (fn.entrypoint_path) q.set('entrypoint_path', fn.entrypoint_path)
  if (fn.import_map_path) q.set('import_map_path', fn.import_map_path)
  return call<RemoteFunction>(
    f,
    `/v1/projects/${enc(o.ref)}/functions?${q}`,
    { method: 'POST', headers: { ...bearer(o.token), 'content-type': 'application/vnd.denoland.eszip' }, body: new Uint8Array(o.body) },
    `deploy of function ${fn.slug}`,
  )
}
