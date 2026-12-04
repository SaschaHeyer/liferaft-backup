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
    .filter((n) => /^[A-Za-z_][A-Za-z0-9_]{0,255}$/.test(n))
    .sort()
}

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
