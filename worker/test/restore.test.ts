import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { functionSource, multipartParts } from '../src/functions.js'
import { runBackup } from '../src/job.js'
import { installedMajors } from '../src/pgbin.js'
import { runRestore } from '../src/restore.js'
import { startScratch, type Scratch } from '../src/scratch.js'
import { SEED } from './fixtures.js'
import { memoryDeps, project } from './memory.js'

const majors = installedMajors('postgres')
const run = majors.length ? describe : describe.skip
const enc = (s: string) => Buffer.from(`enc:${s}`).toString('base64')
const SRC = 'sourcesourcesourcesr'
const DST = 'targettargettargettt'

/** On top of the shared seed: a profiles table filled by a trigger on auth.users, the usual Supabase pattern. */
const SOURCE_EXTRA = `
create table public.profiles (id uuid primary key references auth.users(id), email text);
create function public.handle_new_user() returns trigger language plpgsql security definer set search_path = '' as $$
begin insert into public.profiles (id, email) values (new.id, new.email); return new; end $$;
create trigger on_auth_user_created after insert on auth.users for each row execute function public.handle_new_user();
insert into public.profiles select id, email from auth.users;
alter table auth.users add column phone text;
update auth.users set phone = '+4915' || substr(md5(email), 1, 8), encrypted_password = 'prod-hash-' || md5(email), raw_user_meta_data = raw_user_meta_data || jsonb_build_object('full_name', 'Real Person ' || email);
create table auth.identities (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id), provider text not null, identity_data jsonb not null);
insert into auth.identities (user_id, provider, identity_data) select id, 'email', jsonb_build_object('sub', id, 'email', email, 'name', 'Real Person ' || email) from auth.users;
`

/**
 * A new Supabase project, as far as a restore can tell: a superuser that is not "postgres" (supabase_admin), a postgres
 * role that is NOT a superuser but owns the database, auth and storage schemas owned by their admin roles with their
 * own migration rows, grants to postgres on them, default privileges for anon/authenticated/service_role, and
 * session_replication_role settable by postgres.
 */
const TARGET = `
create role postgres login createrole bypassrls;
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
create role supabase_auth_admin nologin; create role supabase_storage_admin nologin;
grant set on parameter session_replication_role to postgres;
-- On Supabase, postgres can create policies on storage.objects (the dashboard and SQL editor do); modelled as membership.
grant supabase_storage_admin to postgres;
`
const TARGET_DB = `
create schema auth authorization supabase_auth_admin;
create schema storage authorization supabase_storage_admin;
create schema extensions;
set role supabase_auth_admin;
create table auth.users (id uuid primary key default gen_random_uuid(), email text unique, encrypted_password text, created_at timestamptz not null default now(), raw_user_meta_data jsonb, is_anonymous boolean not null default false);
alter table auth.users add column phone text;
create table auth.identities (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id), provider text not null, identity_data jsonb not null);
create table auth.schema_migrations (version text primary key);
insert into auth.schema_migrations values ('20250101000000');
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
reset role;
set role supabase_storage_admin;
create table storage.buckets (id text primary key, name text not null, public boolean default false, file_size_limit bigint);
create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text references storage.buckets(id), name text not null, owner uuid, owner_id text, metadata jsonb, user_metadata jsonb, created_at timestamptz default now(), updated_at timestamptz default now());
create table storage.migrations (id int primary key, name text);
insert into storage.migrations values (0, 'create-migrations-table');
alter table storage.objects enable row level security;
reset role;
grant usage on schema auth, storage to postgres, anon, authenticated, service_role;
grant all on all tables in schema auth to postgres;
grant all on all tables in schema storage to postgres;
grant execute on function auth.uid() to postgres, anon, authenticated;
alter default privileges for role postgres in schema public grant all on tables to anon, authenticated, service_role;
`

run('restore into an empty Supabase-like project', () => {
  let src: Scratch
  let dst: Scratch
  let dir: string
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'liferaft-restore-'))
    src = await startScratch(majors[majors.length - 1], undefined, { tcp: true })
    const c = new pg.Client({ ...src.client, host: '127.0.0.1' })
    await c.connect()
    await c.query(SEED)
    await c.query(SOURCE_EXTRA)
    await c.end()
    dst = await startScratch(majors[majors.length - 1], undefined, { tcp: true, superuser: 'supabase_admin' })
    const a = new pg.Client({ ...dst.client, host: '127.0.0.1' })
    await a.connect()
    await a.query(TARGET)
    await a.end()
  }, 120_000)
  afterAll(async () => {
    await src?.stop()
    await dst?.stop()
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  async function freshTarget(db: string, extra = '') {
    const a = new pg.Client({ ...dst.client, host: '127.0.0.1' })
    await a.connect()
    await a.query(`create database ${db} owner postgres`)
    await a.end()
    const t = new pg.Client({ ...dst.client, host: '127.0.0.1', database: db })
    await t.connect()
    await t.query(TARGET_DB + extra)
    return t
  }

  /** The Management API for the source (backups) and the target (restore), plus the target's Storage API. */
  function api(o: { target: pg.Client; db: string; calls: string[]; deployed: { slug: string; meta: Record<string, unknown>; files: string[] }[] }) {
    const boundary = 'xYz'
    const body = [
      `--${boundary}`,
      'content-disposition: form-data; name="metadata"',
      '',
      JSON.stringify({ deno2_entrypoint_path: 'file:///tmp/fn/source/functions/hello/index.ts' }),
      `--${boundary}`,
      'content-disposition: form-data; name="file"; filename="/tmp/fn/source/functions/hello/index.ts"',
      '',
      "import { cors } from '../_shared/cors.ts'\nDeno.serve(() => new Response('hi', { headers: cors }))",
      `--${boundary}`,
      'content-disposition: form-data; name="file"; filename="/tmp/fn/source/functions/_shared/cors.ts"',
      '',
      "export const cors = { 'access-control-allow-origin': '*' }",
      `--${boundary}--`,
      '',
    ].join('\r\n')
    const srcClient = new pg.Client({ ...src.client, host: '127.0.0.1' })
    const connected = srcClient.connect()
    const f = (async (url: string | URL, init?: RequestInit) => {
      await connected
      const u = String(url).replace('https://api.supabase.com', '')
      const m = init?.method ?? 'GET'
      o.calls.push(`${m} ${u}`)
      const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } })
      if (u.endsWith('/v1/oauth/token')) return json({ access_token: 'at', refresh_token: 'rt-next' })
      // source
      if (u === `/v1/projects/${SRC}/database/query`) {
        await srcClient.query((JSON.parse(String(init!.body)) as { query: string }).query.replace(/liferaft_run_[0-9a-f]+/g, (r) => `"${r}.${SRC}"`))
        return json([])
      }
      if (u === `/v1/projects/${SRC}/config/database/pooler`) return json([{ db_host: '127.0.0.1', db_port: src.port, db_name: 'postgres', pool_mode: 'session' }])
      if (u === `/v1/projects/${SRC}/functions`) return json([{ id: '1', slug: 'hello', name: 'hello', status: 'ACTIVE', version: 4, verify_jwt: false, entrypoint_path: 'file:///tmp/fn/source/functions/hello/index.ts' }])
      if (u === `/v1/projects/${SRC}/functions/hello/body`) return new Response(body, { headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } })
      if (u === `/v1/projects/${SRC}/secrets`) return json([{ name: 'STRIPE_KEY', value: 'sk_live_x' }])
      // target
      if (u === `/v1/projects/${DST}/database/query`) return json((await o.target.query((JSON.parse(String(init!.body)) as { query: string }).query)).rows)
      if (u === `/v1/projects/${DST}/config/database/pooler`) return json([{ db_host: '127.0.0.1', db_port: dst.port, db_name: o.db, pool_mode: 'session' }])
      if (u === `/v1/projects/${DST}/cli/login-role` && m === 'POST') {
        const password = `pw${Date.now()}`
        const role = `"cli_login_postgres.${DST}"`
        await o.target.query(`do $$ begin if not exists (select 1 from pg_roles where rolname = 'cli_login_postgres.${DST}') then create role ${role} login; end if; end $$`)
        await o.target.query(`alter role ${role} password '${password}'; grant postgres to ${role}`)
        return json({ role: 'cli_login_postgres', password, ttl_seconds: 300 }, 201)
      }
      if (u === `/v1/projects/${DST}/cli/login-role` && m === 'DELETE') {
        await o.target.query(`drop role if exists "cli_login_postgres.${DST}"`)
        return json({ message: 'ok' })
      }
      if (u === `/v1/projects/${DST}/functions` && m === 'GET') return json(o.deployed.map((d) => ({ slug: d.slug, name: d.slug, status: 'ACTIVE', version: 1 })))
      if (u.startsWith(`/v1/projects/${DST}/functions/deploy?slug=`) && m === 'POST') {
        const form = init!.body as FormData
        const slug = new URL(`http://x${u}`).searchParams.get('slug')!
        o.deployed.push({ slug, meta: JSON.parse(String(form.get('metadata'))), files: form.getAll('file').map((x) => (x as File).name) })
        return json({ id: 'n', slug, name: slug, status: 'ACTIVE', version: 1 }, 201)
      }
      if (u === `/v1/projects/${DST}/api-keys?reveal=true`) return json([{ name: 'secret', type: 'secret', api_key: 'sb_secret_target' }])
      const up = new RegExp(`^https://${DST}\\.supabase\\.co/storage/v1/object/([^/]+)/(.+)$`).exec(u)
      if (up && m === 'POST') {
        if ((init!.headers as Record<string, string>).authorization !== 'Bearer sb_secret_target') return new Response('no', { status: 403 })
        const size = (init!.body as Uint8Array).length
        await o.target.query(`insert into storage.objects (bucket_id, name, metadata) values ($1, $2, $3)`, [decodeURIComponent(up[1]), up[2].split('/').map(decodeURIComponent).join('/'), { size }])
        return json({ Key: `${up[1]}/${up[2]}` })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch
    return { f, close: () => srcClient.end() }
  }

  async function backedUp(bucket: string, f: typeof fetch) {
    const m = memoryDeps(join(dir, bucket), { fetch: f, oauth: { clientId: 'c', clientSecret: 's' } })
    m.projects.set('u1/p1', project({ ref: SRC, method: 'oauth', filesPlan: true, functionsPlan: true }))
    m.secrets.set('p1', { uid: 'u1', method: 'oauth', refreshEnc: enc('rt') })
    const b = await runBackup('u1', 'p1', m.deps)
    expect(b.status, b.error).toBe('ok')
    // The Storage files as an earlier backup copied them: one per storage.objects row of the seed.
    for (let g = 1; g <= 75; g++) {
      const path = join(dir, bucket, `u1/p1/files/${g % 3 === 0 ? 'invoices' : 'avatars'}/file-${g}.png`)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, `png ${g}`)
    }
    return { m, b }
  }

  it('restores database, auth users, Storage files and Edge Functions, and compares every table', async () => {
    const target = await freshTarget('t1')
    const calls: string[] = []
    const deployed: { slug: string; meta: Record<string, unknown>; files: string[] }[] = []
    const a = api({ target, db: 't1', calls, deployed })
    const { m, b } = await backedUp('b1', a.f)
    m.secrets.set('p1', { ...m.secrets.get('p1')!, restore: { runId: '2026-12-04T03-00-00Z-restore', backupRunId: b.id, ref: DST, name: 'restore-target', refreshEnc: enc('rt-target'), by: 'dev@example.com', at: Date.now() } })
    const r = await runRestore('u1', 'p1', m.deps)
    await a.close()
    expect(r.error).toBeUndefined()
    expect(r.status).toBe('ok')
    const rep = r.restore!
    expect(rep.tables.filter((t) => !t.ok)).toEqual([])
    expect(rep.restoreErrors).toEqual([])
    expect(rep.files).toEqual({ listed: 75, available: 75, uploaded: 75, failed: 0 })
    expect(rep.functions).toMatchObject({ stored: 1, deployed: 1, failed: [] })
    expect(rep.secrets).toEqual(['STRIPE_KEY'])

    const q = async (s: string) => (await target.query(s)).rows
    expect(await q('select count(*)::int as n from auth.users')).toEqual([{ n: 240 }])
    expect(await q('select count(*)::int as n from public.profiles')).toEqual([{ n: 240 }])
    expect(await q('select count(*)::int as n from public.invoices')).toEqual([{ n: 4321 }])
    // The target's own migration rows stay as they were.
    expect(await q('select version from auth.schema_migrations')).toEqual([{ version: '20250101000000' }])
    // Tables are owned by postgres, and anon/authenticated got the default grants like in a Supabase dashboard.
    expect(await q(`select tableowner from pg_tables where schemaname = 'public' and tablename = 'customers'`)).toEqual([{ tableowner: 'postgres' }])
    expect(await q(`select has_table_privilege('authenticated', 'public.customers', 'select') as ok`)).toEqual([{ ok: true }])
    // RLS stays on, policies come back, including the one on storage.objects; the auth trigger is back.
    expect(await q(`select relrowsecurity as on from pg_class where oid = 'public.invoices'::regclass`)).toEqual([{ on: true }])
    expect((await q(`select policyname from pg_policies where schemaname = 'storage'`)).map((x) => x.policyname)).toEqual(['own files'])
    expect(await q(`select tgname from pg_trigger where tgrelid = 'auth.users'::regclass and not tgisinternal`)).toEqual([{ tgname: 'on_auth_user_created' }])
    // Files: uploaded through Storage, then given their owner back.
    expect(await q(`select count(*)::int as n from storage.objects where owner is not null`)).toEqual([{ n: 75 }])
    expect(await q(`select count(*)::int as n from storage.buckets`)).toEqual([{ n: 2 }])
    // Sequences continue after the restored ids.
    expect(await q(`select nextval('public.invoices_id_seq')::int as n`)).toEqual([{ n: 4322 }])
    // Edge Function: source files relative to their common folder, so ../_shared still resolves.
    expect(deployed).toEqual([{ slug: 'hello', meta: { entrypoint_path: 'hello/index.ts', verify_jwt: false, name: 'hello' }, files: ['hello/index.ts', '_shared/cors.ts'] }])
    // The temporary login role is gone, the request was used once.
    expect(await q(`select count(*)::int as n from pg_roles where rolname like 'cli_login_postgres%'`)).toEqual([{ n: 0 }])
    expect(m.secrets.get('p1')!.restore).toBeNull()
    expect(m.projects.get('u1/p1')!.running).toBeNull()
    const mail = m.mails.at(-1)!.mail
    expect(mail.subject).toMatch(/^Restored copy of .* into restore-target: 6,621 rows, 75 files, 1 function$/)
    expect(mail.text).toContain('STRIPE_KEY')
    expect(mail.text).not.toContain('sk_live')
    await target.end()
  }, 300_000)

  it('refuses a target that is not empty and changes nothing there', async () => {
    const target = await freshTarget('t2', `create table public.todos (id int); insert into auth.users (email) values ('someone@example.com');`)
    const calls: string[] = []
    const a = api({ target, db: 't2', calls, deployed: [] })
    const { m, b } = await backedUp('b2', a.f)
    m.secrets.set('p1', { ...m.secrets.get('p1')!, restore: { runId: '2026-12-04T03-00-00Z-restore', backupRunId: b.id, ref: DST, name: 'busy', refreshEnc: enc('rt'), by: 'x', at: Date.now() } })
    const r = await runRestore('u1', 'p1', m.deps)
    await a.close()
    expect(r.status).toBe('failed')
    expect(r.error).toMatch(/^busy is not empty: it has 1 table of its own \(public\.todos\), 1 auth user\./)
    expect(calls.some((c) => c.includes('/cli/login-role'))).toBe(false)
    expect((await target.query('select count(*)::int as n from auth.users')).rows).toEqual([{ n: 1 }])
    expect(m.mails.at(-1)!.mail.subject).toBe('Action needed: restore into busy did not finish (harbor-crm-prod)')
    await target.end()
  }, 300_000)

  it('staging copy: personal data is masked before it reaches the target, and no original email, name, phone or password hash is there', async () => {
    const target = await freshTarget('t3')
    const calls: string[] = []
    const a = api({ target, db: 't3', calls, deployed: [] })
    const { m, b } = await backedUp('b3', a.f)
    expect(b.columns?.some((c) => c.schema === 'public' && c.table === 'profiles' && c.name === 'email' && c.type === 'text')).toBe(true)
    const sc = new pg.Client({ ...src.client, host: '127.0.0.1' })
    await sc.connect()
    const someId = (await sc.query<{ id: string }>(`select id from auth.users order by email limit 1`)).rows[0].id
    await sc.end()
    m.secrets.set('p1', {
      ...m.secrets.get('p1')!,
      restore: {
        runId: '2026-12-04T04-00-00Z-restore',
        backupRunId: b.id,
        ref: DST,
        name: 'staging',
        refreshEnc: enc('rt'),
        by: 'dev@example.com',
        at: Date.now(),
        staging: {
          skipFiles: true,
          columns: [
            { schema: 'public', table: 'profiles', column: 'email', mask: 'email' },
            { schema: 'public', table: 'customers', column: 'name', mask: 'name' },
            { schema: 'public', table: 'customers', column: 'notes', mask: 'redact' },
            // Does not fit (a date can't hold an email): reported, nothing else changes.
            { schema: 'public', table: 'invoices', column: 'issued_on', mask: 'email' },
          ],
        },
      },
    })
    const r = await runRestore('u1', 'p1', m.deps)
    await a.close()
    expect(r.error).toBeUndefined()
    expect(r.status).toBe('ok')
    const q = async (s: string) => (await target.query(s)).rows
    // Not one original email, name, phone number or production password hash anywhere in the target.
    const tables = (await q(`select quote_ident(n.nspname) || '.' || quote_ident(c.relname) as k from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind = 'r' and n.nspname in ('public', 'auth', 'storage')`)) as { k: string }[]
    for (const t of tables) {
      const hits = await q(`select count(*)::int as n from ${t.k} x where x::text ~ '(user[0-9]+@example\\.com|Real Person|prod-hash|\\+4915)'`)
      expect(hits, t.k).toEqual([{ n: 0 }])
    }
    expect(await q(`select count(*)::int as n from auth.users where email !~ '^user\\+[0-9a-f]{12}@example\\.com$' or phone is not null or encrypted_password !~ '^\\$2a\\$10\\$'`)).toEqual([{ n: 0 }])
    // Ids are kept, so foreign keys and RLS by user id still work.
    expect(await q(`select count(*)::int as n from auth.users where id = '${someId}'`)).toEqual([{ n: 1 }])
    expect(await q(`select count(*)::int as n from public.profiles p join auth.users u on u.id = p.id`)).toEqual([{ n: 240 }])
    expect(await q(`select count(*)::int as n from public.customers where name !~ '^Person [0-9a-f]{6}$' or notes <> '[redacted]'`)).toEqual([{ n: 0 }])
    expect(await q(`select count(*)::int as n from auth.identities where identity_data->>'email' !~ '^user\\+' or identity_data ? 'name'`)).toEqual([{ n: 0 }])
    // Files left out by choice, buckets there.
    expect(await q(`select count(*)::int as n from storage.objects`)).toEqual([{ n: 0 }])
    expect(await q(`select count(*)::int as n from storage.buckets`)).toEqual([{ n: 2 }])
    const st = r.restore!.staging!
    expect(st.skipFiles).toBe(true)
    expect(st.masked.join('\n')).toMatch(/auth\.users \(240 users\): email → user\+<hash>@example\.com; password hash → random unusable hash/)
    expect(st.masked).toContain('public.profiles.email (240 rows): user+<hash>@example.com')
    expect(st.masked.some((x) => /public\.invoices\.issued_on: a email mask does not fit a date/.test(x))).toBe(true)
    const mail = m.mails.at(-1)!.mail
    expect(mail.subject).toMatch(/^Staging copy of .* in staging: [\d,]+ rows, personal data masked$/)
    expect(mail.text).toContain('public.customers.notes (500 rows): [redacted]')
    expect(mail.text).not.toMatch(/user[0-9]+@example\.com|Real Person/)
    await target.end()
  }, 300_000)
})

describe('stored function bodies', () => {
  it('parses Supabase’s multipart answer and makes paths relative to the common folder', () => {
    const b = Buffer.from(
      ['--B', 'content-disposition: form-data; name="metadata"', '', '{"deno2_entrypoint_path":"file:///src/fns/a/index.ts"}', '--B', 'content-disposition: form-data; name="file"; filename="x"', 'supabase-path: /src/fns/a/index.ts', '', 'one', '--B', 'content-disposition: form-data; name="file"; filename*=utf-8\'\'%2Fsrc%2Ffns%2Fa%2Fdeep%2Fb.ts', '', 'two\r\nlines', '--B--', ''].join('\r\n'),
    )
    expect(multipartParts(b, 'multipart/form-data; boundary=B').length).toBe(3)
    const s = functionSource(b, 'multipart/form-data; boundary="B"', {})
    expect(s.entrypoint).toBe('index.ts')
    expect(s.files.map((x) => [x.path, x.body.toString()])).toEqual([
      ['index.ts', 'one'],
      ['deep/b.ts', 'two\r\nlines'],
    ])
  })
})
