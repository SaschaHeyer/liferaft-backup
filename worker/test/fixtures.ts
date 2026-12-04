/**
 * A small database shaped like a Supabase project: the Supabase roles, auth.users, storage.buckets/objects, public
 * tables with row level security on (one forced), a partitioned table, and schemas the worker skips (vault, realtime).
 */
export const SEED = `
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;

create schema auth;
create table auth.users (
  id uuid primary key default gen_random_uuid(),
  email text unique,
  encrypted_password text,
  created_at timestamptz not null default now(),
  raw_user_meta_data jsonb
);
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;

create schema storage;
create table storage.buckets (id text primary key, name text not null, public boolean default false);
create table storage.objects (
  id uuid primary key default gen_random_uuid(),
  bucket_id text references storage.buckets(id),
  name text not null,
  owner uuid,
  metadata jsonb,
  created_at timestamptz default now()
);
alter table storage.objects enable row level security;
create policy "own files" on storage.objects for select to authenticated using (owner = auth.uid());

create table public.customers (id bigint generated always as identity primary key, owner uuid not null references auth.users(id), name text not null, notes text);
alter table public.customers enable row level security;
create policy "owner reads" on public.customers for select to authenticated using (owner = auth.uid());

create table public.invoices (id bigint generated always as identity primary key, customer_id bigint references public.customers(id), cents int not null, issued_on date not null);
alter table public.invoices enable row level security;
alter table public.invoices force row level security;
create policy "nobody" on public.invoices for all to anon using (false);

create table public.events (id bigint, at date not null, kind text) partition by range (at);
create table public.events_2026 partition of public.events for values from ('2026-01-01') to ('2027-01-01');
create table public.events_2027 partition of public.events for values from ('2027-01-01') to ('2028-01-01');

create table public."Odd ""Name""" (x int);

create schema vault;
create table vault.secrets (id int, secret text);
create schema realtime;
create table realtime.messages (id int);

insert into auth.users (email, raw_user_meta_data) select 'user' || g || '@example.com', jsonb_build_object('n', g) from generate_series(1, 240) g;
insert into storage.buckets values ('avatars', 'avatars', true), ('invoices', 'invoices', false);
insert into storage.objects (bucket_id, name, owner, metadata)
  select case when g % 3 = 0 then 'invoices' else 'avatars' end, 'file-' || g || '.png', (select id from auth.users order by email limit 1), '{"size": 1234}'
  from generate_series(1, 75) g;
insert into public.customers (owner, name, notes) select (select id from auth.users order by email offset (g % 240) limit 1), 'Customer ' || g, E'line1\\nline2 ''quoted'' \\t tab' from generate_series(1, 500) g;
insert into public.invoices (customer_id, cents, issued_on) select 1 + (g % 500), g * 7, date '2026-01-01' + (g % 300) from generate_series(1, 4321) g;
insert into public.events select g, date '2026-06-01' + (g % 400), 'k' || (g % 5) from generate_series(1, 1000) g;
insert into public."Odd ""Name""" select generate_series(1, 3);
insert into vault.secrets values (1, 'do not copy');
insert into realtime.messages values (1);
`

/** The snippet the dashboard shows (with a generated password), as a user would run it in the Supabase SQL editor. */
export const roleSnippet = (password: string) => `
create role liferaft_backup with login password '${password}' bypassrls;
grant pg_read_all_data to liferaft_backup;
`

export const EXPECTED = {
  'auth.users': 240,
  'storage.buckets': 2,
  'storage.objects': 75,
  'public.customers': 500,
  'public.invoices': 4321,
  'public.events_2026': 628,
  'public.events_2027': 372,
  'public.Odd "Name"': 3,
}
