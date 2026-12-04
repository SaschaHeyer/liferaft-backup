/**
 * Connection strings: parsing, masking and the host allow-list. A connection string carries a password, so it never
 * goes into a log line, an error message, a process argument or a Firestore document in plain text. Child processes
 * (pg_dump, psql) get it through PG* environment variables only.
 */

export interface ConnInfo {
  host: string
  port: number
  user: string
  password: string
  database: string
}

export class ConnError extends Error {}

export function parseConn(raw: string): ConnInfo {
  const s = raw.trim()
  if (!/^postgres(ql)?:\/\//i.test(s)) throw new ConnError('A connection string starts with postgresql://')
  let u: URL
  try {
    u = new URL(s.replace(/^postgres(ql)?:/i, 'http:'))
  } catch {
    throw new ConnError('This does not look like a connection string')
  }
  const info: ConnInfo = {
    host: decodeURIComponent(u.hostname).replace(/^\[|\]$/g, ''),
    port: u.port ? Number(u.port) : 5432,
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: decodeURIComponent(u.pathname.replace(/^\//, '')) || 'postgres',
  }
  if (!info.host) throw new ConnError('The connection string has no host')
  if (!info.user) throw new ConnError('The connection string has no user')
  if (!Number.isInteger(info.port) || info.port < 1 || info.port > 65535) throw new ConnError('The port is not valid')
  return info
}

export function formatConn(c: ConnInfo): string {
  const e = encodeURIComponent
  return `postgresql://${e(c.user)}:${e(c.password)}@${c.host.includes(':') ? `[${c.host}]` : c.host}:${c.port}/${e(c.database)}`
}

/** The same string with the password replaced, safe to show and to log. */
export function maskConn(raw: string): string {
  try {
    const c = parseConn(raw)
    return formatConn({ ...c, password: c.password ? '********' : '' }).replace('%2A%2A%2A%2A%2A%2A%2A%2A', '********')
  } catch {
    return 'postgresql://…'
  }
}

/** Removes anything that looks like a password or a connection string from a message before it is logged or stored. */
export function scrub(msg: string, secrets: string[] = []): string {
  let out = msg.replace(/postgres(ql)?:\/\/[^\s'"]+/gi, 'postgresql://…').replace(/password=[^\s'"]+/gi, 'password=…')
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join('…')
  return out
}

const SUPABASE_HOST = /^(?:aws-\d+-[a-z0-9-]+\.pooler\.supabase\.com|db\.[a-z0-9]{20}\.supabase\.co)$/i
const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1|::1|\/.*)$/

/**
 * Liferaft only connects to Supabase database hosts (the pooler or db.<ref>.supabase.co), so the connect form can't be
 * used to make our servers talk to anything else. Local hosts are allowed only in development and in tests.
 */
export function isAllowedHost(host: string, allowLocal = false): boolean {
  return SUPABASE_HOST.test(host) || (allowLocal && LOCAL_HOST.test(host))
}

/** The Supabase project ref: from the pooler user (role.<ref>) or from db.<ref>.supabase.co. */
export function projectRef(c: ConnInfo): string | null {
  const fromUser = /\.([a-z0-9]{20})$/.exec(c.user)
  if (fromUser) return fromUser[1]
  const fromHost = /^db\.([a-z0-9]{20})\.supabase\.co$/i.exec(c.host)
  return fromHost ? fromHost[1].toLowerCase() : null
}

const isLocal = (host: string) => LOCAL_HOST.test(host)

/** Environment for pg_dump / psql. Remote hosts always use TLS. */
export function pgEnv(c: ConnInfo): Record<string, string> {
  return {
    PGHOST: c.host,
    PGPORT: String(c.port),
    PGUSER: c.user,
    PGPASSWORD: c.password,
    PGDATABASE: c.database,
    PGSSLMODE: isLocal(c.host) ? 'disable' : 'require',
    PGAPPNAME: 'liferaft',
    PGCONNECT_TIMEOUT: '20',
  }
}

/** Options for the node-postgres client. */
export function clientConfig(c: ConnInfo) {
  return {
    host: c.host,
    port: c.port,
    user: c.user,
    password: c.password,
    database: c.database,
    ssl: isLocal(c.host) ? false : { rejectUnauthorized: false },
    application_name: 'liferaft',
    connectionTimeoutMillis: 20_000,
    statement_timeout: 0,
  }
}
