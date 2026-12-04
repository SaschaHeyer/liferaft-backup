import { randomBytes } from 'node:crypto'
/**
 * The Supabase Management API calls behind "Connect with Supabase" (OAuth, PKCE). Per run, the worker:
 *   1. refreshes the access token (the refresh token rotates and is stored again, KMS-encrypted),
 *   2. creates a temporary login role through  POST /v1/projects/{ref}/database/query: a random name and password,
 *      BYPASSRLS + pg_read_all_data (the same grants as the manual SQL connect), VALID UNTIL ttl. Postgres checks
 *      VALID UNTIL only at login, so a dump that started in time runs to the end. Not the CLI's
 *      /cli/login-role {"read_only": true}: that role has no USAGE on the auth schema, so dumping auth.users fails
 *      with "permission denied for schema auth" (seen on the first live OAuth backup, 2026-12-04),
 *   3. reads the pooler host:  GET /v1/projects/{ref}/config/database/pooler,
 *   4. dumps, then drops the role again through the same query endpoint.
 * No database password is ever stored.
 */
export const API = process.env.SUPABASE_API_URL || 'https://api.supabase.com'

export interface OAuthTokens {
  access_token: string
  refresh_token: string
  expires_in?: number
}

export interface LoginRole {
  role: string
  password: string
  ttl_seconds: number
}

type Fetch = typeof fetch

/** A Management API call that failed. 403 usually means the authorization lacks a scope (see scopeHint). */
export class SupabaseApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

const redact = (text: string) => text.slice(0, 200).replace(/"(password|access_token|refresh_token|value|api_key)"\s*:\s*"[^"]*"/g, '"$1":"…"')

export async function call<T>(f: Fetch, path: string, init: RequestInit, what: string): Promise<T> {
  const r = await f(`${API}${path}`, init)
  const text = await r.text()
  if (!r.ok) throw new SupabaseApiError(`Supabase ${what} failed: HTTP ${r.status} ${redact(text)}`, r.status)
  return (text ? JSON.parse(text) : {}) as T
}

/** A call whose answer is not JSON (a function bundle): the raw bytes and their content type. */
export async function callRaw(f: Fetch, path: string, init: RequestInit, what: string): Promise<{ body: Buffer; contentType: string }> {
  const r = await f(`${API}${path}`, init)
  if (!r.ok) throw new SupabaseApiError(`Supabase ${what} failed: HTTP ${r.status} ${redact(await r.text())}`, r.status)
  return { body: Buffer.from(await r.arrayBuffer()), contentType: r.headers.get('content-type') ?? 'application/octet-stream' }
}

/** A 403 from the Management API: the stored authorization was granted before Liferaft asked for this permission. */
export const isScopeError = (e: unknown): boolean => e instanceof SupabaseApiError && e.status === 403
export const reconnectHint = (what: string) => `Reconnect with Supabase on the project page to allow Liferaft to ${what}`

const basic = (id: string, secret: string) => `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`

export function refreshTokens(o: { clientId: string; clientSecret: string; refreshToken: string; fetch?: Fetch }): Promise<OAuthTokens> {
  return call<OAuthTokens>(
    o.fetch ?? fetch,
    '/v1/oauth/token',
    {
      method: 'POST',
      headers: { authorization: basic(o.clientId, o.clientSecret), 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: o.refreshToken }).toString(),
    },
    'token refresh',
  )
}

export function exchangeCode(o: { clientId: string; clientSecret: string; code: string; verifier: string; redirectUri: string; fetch?: Fetch }): Promise<OAuthTokens> {
  return call<OAuthTokens>(
    o.fetch ?? fetch,
    '/v1/oauth/token',
    {
      method: 'POST',
      headers: { authorization: basic(o.clientId, o.clientSecret), 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: o.code, code_verifier: o.verifier, redirect_uri: o.redirectUri }).toString(),
    },
    'code exchange',
  )
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}`, accept: 'application/json' })

const ROLE_TTL_SECONDS = 600

export function query<T = unknown>(token: string, ref: string, sql: string, f: Fetch, what: string): Promise<T> {
  return call<T>(
    f,
    `/v1/projects/${encodeURIComponent(ref)}/database/query`,
    { method: 'POST', headers: { ...bearer(token), 'content-type': 'application/json' }, body: JSON.stringify({ query: sql }) },
    what,
  )
}

/** Name and password are hex only, so they are safe as a bare identifier and a quoted literal. */
export function loginRoleSql(role: string, password: string, validUntil: Date): string {
  if (!/^liferaft_run_[0-9a-f]+$/.test(role) || !/^[0-9a-f]+$/.test(password)) throw new Error('unexpected role name or password')
  return `create role ${role} with login password '${password}' bypassrls valid until '${validUntil.toISOString()}'; grant pg_read_all_data to ${role};`
}

export async function createLoginRole(token: string, ref: string, f: Fetch = fetch, now: () => number = Date.now): Promise<LoginRole> {
  const role = `liferaft_run_${randomBytes(6).toString('hex')}`
  const password = randomBytes(24).toString('hex')
  await query(token, ref, loginRoleSql(role, password, new Date(now() + ROLE_TTL_SECONDS * 1000)), f, 'login role')
  return { role, password, ttl_seconds: ROLE_TTL_SECONDS }
}

export async function deleteLoginRole(token: string, ref: string, role: string, f: Fetch = fetch): Promise<void> {
  if (!/^liferaft_run_[0-9a-f]+$/.test(role)) throw new Error('unexpected role name')
  await query(token, ref, `drop role if exists ${role};`, f, 'login role delete')
}

/**
 * A temporary login role that can write, for a restore target: the one `supabase db push` uses
 * (POST /v1/projects/{ref}/cli/login-role {"read_only": false}, scope database:write). It acts as the project's
 * postgres role; Liferaft also says SET ROLE postgres so everything it creates is owned by postgres, as in the dashboard.
 */
export function createWriteLoginRole(token: string, ref: string, f: Fetch = fetch): Promise<LoginRole> {
  return call<LoginRole>(
    f,
    `/v1/projects/${encodeURIComponent(ref)}/cli/login-role`,
    { method: 'POST', headers: { ...bearer(token), 'content-type': 'application/json' }, body: JSON.stringify({ read_only: false }) },
    'login role',
  )
}

/** Drops the temporary login roles of a project again (DELETE /v1/projects/{ref}/cli/login-role). */
export async function deleteWriteLoginRoles(token: string, ref: string, f: Fetch = fetch): Promise<void> {
  await call(f, `/v1/projects/${encodeURIComponent(ref)}/cli/login-role`, { method: 'DELETE', headers: bearer(token) }, 'login role delete')
}

export interface PoolerConfig {
  database_type?: string
  db_host: string
  db_port: number
  db_name: string
  db_user: string
  pool_mode?: string
}

/** The session-mode pooler (port 5432) of the primary database: pg_dump needs a session for its snapshot. */
export async function poolerHost(token: string, ref: string, f: Fetch = fetch): Promise<{ host: string; port: number; database: string }> {
  const list = await call<PoolerConfig[]>(f, `/v1/projects/${encodeURIComponent(ref)}/config/database/pooler`, { headers: bearer(token) }, 'pooler config')
  const p = list.find((x) => (x.database_type ?? 'PRIMARY') === 'PRIMARY') ?? list[0]
  if (!p) throw new Error('Supabase returned no pooler for this project')
  // The config lists the transaction-mode port (6543); session mode is 5432 on the same host.
  return { host: p.db_host, port: p.pool_mode === 'session' ? p.db_port : 5432, database: p.db_name || 'postgres' }
}

export interface SupabaseProject {
  id: string
  ref?: string
  name: string
  region: string
  organization_id?: string
}

export function listProjects(token: string, f: Fetch = fetch): Promise<SupabaseProject[]> {
  return call<SupabaseProject[]>(f, '/v1/projects', { headers: bearer(token) }, 'project list')
}

interface ApiKey {
  name?: string
  type?: string | null
  api_key?: string | null
}

/**
 * The key the Storage copy uses, read for one run and never stored: the project's secret key (sb_secret_…), else the
 * legacy service_role key. Needs the secrets:read scope.
 */
export async function storageSecretKey(token: string, ref: string, f: Fetch = fetch): Promise<string> {
  const keys = await call<ApiKey[]>(f, `/v1/projects/${encodeURIComponent(ref)}/api-keys?reveal=true`, { headers: bearer(token) }, 'API keys')
  const secret = keys.find((k) => k.type === 'secret' && k.api_key?.startsWith('sb_secret_'))?.api_key
  const legacy = keys.find((k) => k.name === 'service_role' && k.api_key?.startsWith('eyJ'))?.api_key
  const key = secret || legacy
  if (!key) throw new Error('Supabase returned no secret key for this project. Create one under Project Settings › API Keys')
  return key
}

/**
 * The plan of the organization that owns the project ('free', 'pro', 'team', 'enterprise', …), for the egress note on
 * the project page. GET /v1/projects/{ref} (projects:read) names the organization; GET /v1/organizations/{slug} needs
 * organizations:read, which older authorizations may lack. Any failure: null (unknown), never an error.
 */
export async function organizationPlan(token: string, ref: string, f: Fetch = fetch): Promise<string | null> {
  try {
    const p = await call<{ organization_slug?: string; organization_id?: string }>(f, `/v1/projects/${encodeURIComponent(ref)}`, { headers: bearer(token) }, 'project')
    const slug = p.organization_slug ?? p.organization_id
    if (!slug) return null
    const o = await call<{ plan?: string }>(f, `/v1/organizations/${encodeURIComponent(slug)}`, { headers: bearer(token) }, 'organization')
    return typeof o.plan === 'string' ? o.plan : null
  } catch {
    return null
  }
}

/**
 * The project's status (GET /v1/projects/{ref}, projects:read): ACTIVE_HEALTHY, INACTIVE (paused), PAUSING,
 * COMING_UP, RESTORING, … (the enum in https://api.supabase.com/api/v1-json). The API offers no "will be paused
 * soon" signal; Supabase emails the owner about that itself.
 */
export async function projectStatus(token: string, ref: string, f: Fetch = fetch): Promise<string | null> {
  const p = await call<{ status?: string }>(f, `/v1/projects/${encodeURIComponent(ref)}`, { headers: bearer(token) }, 'project status')
  return typeof p.status === 'string' ? p.status : null
}

/** Runs one read-only SELECT through the Management API (database:write is the scope this endpoint asks for). */
export async function selectRows(token: string, ref: string, sql: string, f: Fetch = fetch): Promise<Record<string, unknown>[]> {
  if (!/^\s*(select|with)\b/i.test(sql)) throw new Error('only SELECT queries')
  const r = await query<unknown>(token, ref, sql, f, 'cron query')
  return Array.isArray(r) ? (r as Record<string, unknown>[]) : []
}
