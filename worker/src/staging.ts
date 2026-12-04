import { randomBytes } from 'node:crypto'
import type pg from 'pg'
import { qualified, quoteIdent, type ColumnInfo } from './manifest.js'

/**
 * Staging copies (Agency): a restore into an empty project with personal data masked. The masking runs in the
 * worker's scratch Postgres, after the copy is loaded there and BEFORE it is re-dumped for the target, so unmasked
 * personal data never leaves the worker and never becomes visible on the target, not even for a moment.
 *
 * Always, in auth:
 *   auth.users           email → user+<hash>@example.com (ids kept), password hash → a random unusable one (production
 *                        passwords don't work on staging), phone numbers emptied, pending email/phone changes
 *                        emptied, name fields removed from raw_user_meta_data
 *   auth.identities      email in identity_data replaced by the user's masked email, name fields removed
 *   sessions, refresh tokens, audit log, one-time tokens, flow state, MFA factors and challenges: not copied
 * Plus the columns the person picked in their own tables, each with one mask.
 */

/** How a staging copy masks a column: an email or a name derived from a hash, "[redacted]", null, or as it is. */
export type MaskKind = 'email' | 'name' | 'redact' | 'null' | 'keep'
export const MASK_KINDS: MaskKind[] = ['email', 'name', 'redact', 'null', 'keep']

export interface StagingSpec {
  /** columns outside auth and storage to mask (auth users are always masked in a staging copy) */
  columns: { schema: string; table: string; column: string; mask: MaskKind }[]
  /** leave the Storage files out (the buckets are still created) */
  skipFiles: boolean
}

const TEXT_TYPES = ['text', 'character varying', 'character', 'citext', 'USER-DEFINED']
/** email, name and redact write text; null and keep work on any column. */
export const maskFits = (mask: MaskKind, c: Pick<ColumnInfo, 'type' | 'nullable'>) =>
  mask === 'keep' || (mask === 'null' ? c.nullable : TEXT_TYPES.includes(c.type))

/** What the dashboard suggests for a column, from its name and type. */
export function suggestMask(c: Pick<ColumnInfo, 'name' | 'type' | 'nullable'>): MaskKind {
  const n = c.name.toLowerCase()
  const pick = (m: MaskKind): MaskKind => (maskFits(m, c) ? m : c.nullable ? 'null' : 'keep')
  if (/e_?mail/.test(n)) return pick('email')
  if (/(^|_)(phone|mobile|tel|telephone|fax)(_|$)|phone/.test(n)) return pick('null')
  if (/^(name|full_name|fullname|first_name|firstname|last_name|lastname|surname|given_name|family_name|display_name|username|user_name|contact_name)$/.test(n)) return pick('name')
  if (/address|street|city|zip|postal|postcode/.test(n)) return pick('redact')
  if (/^ip$|(^|_)ip(_address)?$|ip_addr|last_ip|remote_addr/.test(n)) return pick('null')
  return 'keep'
}

/** Keys removed from user metadata and identity data: what usually holds a person's name, picture or contact. */
const NAME_KEYS = ['name', 'full_name', 'first_name', 'last_name', 'given_name', 'family_name', 'nickname', 'preferred_username', 'user_name', 'avatar_url', 'picture', 'phone', 'phone_number']

const maskedEmail = (expr: string) => `'user+' || substr(md5(${expr}::text), 1, 12) || '@example.com'`

/** A random string in bcrypt's shape that matches no password. */
const unusableHash = () => `$2a$10$${randomBytes(40).toString('base64').replace(/[^A-Za-z0-9./]/g, '.').slice(0, 53)}`

async function columnsOf(client: pg.Client, schema: string, table: string) {
  const r = await client.query<{ name: string; type: string; nullable: boolean }>(
    `select column_name as name, data_type as type, is_nullable = 'YES' as nullable from information_schema.columns where table_schema = $1 and table_name = $2`,
    [schema, table],
  )
  return new Map(r.rows.map((c) => [c.name, c]))
}

const exists = async (client: pg.Client, k: string) => (await client.query<{ ok: boolean }>(`select to_regclass($1) is not null as ok`, [k])).rows[0].ok

/** Masks the scratch copy in place. Returns one line per thing masked or left out, for the report and the email. */
export async function maskScratch(client: pg.Client, spec: StagingSpec): Promise<{ masked: string[]; skipped: string[] }> {
  const masked: string[] = []
  const skipped: string[] = []
  await client.query('begin')
  // No trigger of the copy runs while masking (a trigger could call out, or copy the unmasked value elsewhere).
  await client.query('set local session_replication_role = replica')
  try {
    if (await exists(client, 'auth.users')) {
      const cols = await columnsOf(client, 'auth', 'users')
      const sets: string[] = []
      const said: string[] = []
      if (cols.has('email')) {
        sets.push(`email = case when email is null then null else ${maskedEmail('coalesce(email, id::text)')} end`)
        said.push('email → user+<hash>@example.com')
      }
      if (cols.has('encrypted_password')) {
        sets.push(`encrypted_password = case when encrypted_password is null or encrypted_password = '' then encrypted_password else $1 end`)
        said.push('password hash → random unusable hash (production passwords do not work)')
      }
      for (const c of ['phone', 'phone_change', 'email_change', 'new_email', 'new_phone']) {
        const info = cols.get(c)
        if (!info) continue
        sets.push(`${quoteIdent(c)} = ${info.nullable ? 'null' : `''`}`)
      }
      if (['phone', 'phone_change', 'email_change'].some((c) => cols.has(c))) said.push('phone numbers and pending email/phone changes emptied')
      for (const c of ['raw_user_meta_data', 'raw_app_meta_data']) {
        if (c === 'raw_user_meta_data' && cols.get(c)?.type === 'jsonb') {
          sets.push(`raw_user_meta_data = case when raw_user_meta_data is null then null else raw_user_meta_data - ${NAME_KEYS.map((k) => `'${k}'`).join(' - ')} - 'email' end`)
          said.push('names, pictures and contact fields removed from raw_user_meta_data')
        }
      }
      if (sets.length) {
        const r = await client.query(`update auth.users set ${sets.join(', ')}`, cols.has('encrypted_password') ? [unusableHash()] : [])
        masked.push(`auth.users (${r.rowCount} users): ${said.join('; ')}`)
      }
      if (await exists(client, 'auth.identities')) {
        const ic = await columnsOf(client, 'auth', 'identities')
        if (ic.get('identity_data')?.type === 'jsonb' && ic.has('user_id')) {
          const r = await client.query(
            `update auth.identities i set identity_data = (coalesce(i.identity_data, '{}'::jsonb) - ${NAME_KEYS.map((k) => `'${k}'`).join(' - ')})
               || case when i.identity_data ? 'email' then jsonb_build_object('email', (select u.email from auth.users u where u.id = i.user_id)) else '{}'::jsonb end`,
          )
          masked.push(`auth.identities (${r.rowCount}): email replaced by the masked one, names and pictures removed from identity_data`)
        }
      }
      for (const t of ['mfa_amr_claims', 'mfa_challenges', 'mfa_factors', 'refresh_tokens', 'sessions', 'one_time_tokens', 'flow_state', 'saml_relay_states', 'audit_log_entries']) {
        if (!(await exists(client, `auth.${t}`))) continue
        const r = await client.query(`delete from auth.${quoteIdent(t)}`)
        if (r.rowCount) skipped.push(`auth.${t}: ${r.rowCount} rows not copied`)
      }
    }

    for (const c of spec.columns) {
      if (c.mask === 'keep') continue
      if (['auth', 'storage'].includes(c.schema)) continue
      const k = `${c.schema}.${c.table}`
      const info = (await exists(client, qualified({ schema: c.schema, name: c.table }))) ? (await columnsOf(client, c.schema, c.table)).get(c.column) : undefined
      if (!info) {
        skipped.push(`${k}.${c.column}: not in this copy, nothing masked`)
        continue
      }
      if (!maskFits(c.mask, info)) {
        skipped.push(`${k}.${c.column}: a ${c.mask} mask does not fit a ${info.type}${info.nullable ? '' : ' not null'} column, nothing masked`)
        continue
      }
      const col = quoteIdent(c.column)
      const value =
        c.mask === 'email' ? maskedEmail(col) : c.mask === 'name' ? `'Person ' || substr(md5(${col}::text), 1, 6)` : c.mask === 'redact' ? `'[redacted]'` : 'null'
      const r = await client.query(`update ${qualified({ schema: c.schema, name: c.table })} set ${col} = ${value} where ${col} is not null`)
      masked.push(`${k}.${c.column} (${r.rowCount} rows): ${c.mask === 'email' ? 'user+<hash>@example.com' : c.mask === 'name' ? 'Person <hash>' : c.mask === 'redact' ? '[redacted]' : 'emptied (null)'}`)
    }
    await client.query('commit')
  } catch (e) {
    await client.query('rollback').catch(() => undefined)
    throw e
  }
  return { masked, skipped }
}
