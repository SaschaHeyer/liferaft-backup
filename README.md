<div align="center">

<a href="https://liferaftbackups.com"><img src=".github/assets/logo.svg" alt="Liferaft" width="240"></a>

### Back up your Supabase database — and prove the copy restores.

[![License: FSL-1.1-MIT](https://img.shields.io/badge/license-FSL--1.1--MIT-f2541b)](LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/SaschaHeyer/liferaft-cli?style=flat&color=14212b)](https://github.com/SaschaHeyer/liferaft-cli/stargazers)
[![Hosted: liferaftbackups.com](https://img.shields.io/badge/hosted-liferaftbackups.com-1f6b5a)](https://liferaftbackups.com)

<a href="https://liferaftbackups.com"><img src="https://img.shields.io/badge/Try_the_hosted_version_free_%E2%86%92-liferaftbackups.com-f2541b?style=for-the-badge&labelColor=14212b" alt="Try the hosted version free: liferaftbackups.com"></a>

<br><br>

<a href="https://liferaftbackups.com"><img src=".github/assets/hero.gif" alt="A liferaft riding a big wave under a signal flare" width="720"></a>

</div>

This is the backup engine of [Liferaft](https://liferaftbackups.com) and a command line tool that runs it on your own
machine: `pg_dump` of your Supabase database with exact row counts, then a **restore drill** that loads the copy into a
throwaway Postgres and counts every row again.

## Why Liferaft

- **Supabase's own backups live inside Supabase.** Delete the project, lose the account or hit a billing problem, and
  the backups go with it. On the Free plan there are none you can restore, and none of them include Storage files.
- **A backup nobody restored is a hope.** Most teams find out their dump is incomplete (row level security, missing
  schemas, a version mismatch) on the day they need it.
- **Liferaft restores every copy and counts every row.** Each table's row count is taken in the same snapshot as the
  dump, and the drill passes only when every table comes back with exactly that many rows.

## Why is this public?

- **You give us read access to your whole database, so you should be able to read what we do with it.** This is the
  code that connects to your database in the hosted service: a read-only role (`pg_read_all_data`, nothing else), or with
  the one-click Supabase connect a temporary role that is dropped again after each run. Copies are encrypted at rest.
- **No lock-in.** Every copy is a plain `pg_dump` `.sql.gz`. If Liferaft ever disappears, you run the same engine
  yourself with the commands below.
- **Source-available under the [FSL](https://fsl.software).** Anyone can read it and self-host it for their own
  projects. Nobody can resell it as a competing backup service.
- **Every release becomes MIT two years after it is published.**

## Hosted vs. self-hosted

|  | [Liferaft hosted](https://liferaftbackups.com) | This CLI |
| --- | --- | --- |
| Dump with exact row counts and a checksum | Yes | Yes |
| Restore drill into a throwaway Postgres | Every week, automatically | When you run `liferaft drill` |
| Schedule | Daily or weekly per project (weekly on Free) | Whatever you set up with cron or CI |
| Off-site storage | Encrypted, outside Supabase, kept 7 / 30 / 90 days | Wherever you put the file |
| Email alerts and drill reports | Yes | Exit code 1 when a drill fails |
| Dashboard and access log | Yes, every connection and download listed | No |
| Storage bucket files | Copied on Solo and Agency | Library function only (`copyStorageFiles`) |
| Edge Functions | Code, settings and secret names copied on Solo and Agency, checked in every drill (secret values are never stored) | Library function only (`backupFunctions`, `verifyFunctions`) |
| Restore into another Supabase project | Solo and Agency: into an empty project, row counts checked on the target | Library only (`runRestore`) |
| Staging copy with personal data masked | Agency: emails, names and free text masked before anything reaches the target | Library only (`suggestMask`, `maskScratch`) |
| Pause guard | Every plan: an email when Supabase pauses the project or it stops answering | No |
| pg_cron monitor | Solo and Agency: an email when a scheduled job fails or doesn't run | Library only (`parseSchedule`, `readCron`) |
| Egress estimate | How much each backup reads out of Supabase per month, with a heads-up email | No |
| Connect | SQL role, or one click with Supabase OAuth | SQL role |
| Price | Free for 1 project; Solo $9/month (5 projects), Agency $29/month (30 projects). [Pricing](https://liferaftbackups.com/pricing) | Free |

## Quick start

You need Node.js 22+ and the Postgres binaries of your server's major version or newer (see
[Requirements](#requirements)). The CLI is not on npm yet; run it straight from GitHub:

```sh
# 1. SQL for a read-only backup role, with a fresh random password
npx github:SaschaHeyer/liferaft-cli snippet

# 2. Dump (connection string in an env var, so it stays out of your shell history)
LIFERAFT_DB='postgresql://liferaft_backup.<project-ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres' \
  npx github:SaschaHeyer/liferaft-cli dump -o backup.sql.gz

# 3. Prove it restores
npx github:SaschaHeyer/liferaft-cli drill backup.sql.gz
```

Or clone and build:

```sh
git clone https://github.com/SaschaHeyer/liferaft-cli.git
cd liferaft-cli
npm install
npm run build
node bin/liferaft.js --help
```

| Command | What it does |
| --- | --- |
| `liferaft snippet` | Prints the SQL for the backup role with a fresh random password. |
| `liferaft dump <postgresql://…> [-o backup.sql.gz]` | Writes the gzipped dump and `backup.manifest.json` with every table's row count. Takes the connection string from `LIFERAFT_DB` when no argument is given. |
| `liferaft drill <backup.sql.gz> [--manifest file]` | Restores into a throwaway Postgres and compares every table with the manifest. Exits with 1 when anything does not match. |

### The backup role

Run this in the Supabase SQL editor (or let `liferaft snippet` generate it with a password):

```sql
create role liferaft_backup with login password '…' bypassrls;
grant pg_read_all_data to liferaft_backup;
```

`bypassrls` lets the role read tables with row level security; `pg_read_all_data` gives it read access to everything and
nothing else. Remove it any time with `drop role liferaft_backup;`.

Connect through the **session pooler** (Connect, Session pooler in the Supabase dashboard) as
`liferaft_backup.<project-ref>`. The transaction pooler (port 6543) works too, but cannot share one snapshot between
the counts and the dump.

### What a drill looks like

A real run against a Supabase-shaped test database:

<img src=".github/assets/drill.svg" alt="liferaft dump and drill output: 6,141 rows in 8 tables, every table matches" width="920">

```text
$ liferaft drill backup.sql.gz
Table                     Backup      Restored  Check
auth.users                   240           240  match
public.Odd "Name"              3             3  match
public.customers             500           500  match
public.events_2026           628           628  match
public.events_2027           372           372  match
public.invoices            4,321         4,321  match
storage.buckets                2             2  match
storage.objects               75            75  match

PASSED: 6,141 rows. All of them came back. (0.9 s)
```

## How it works

1. **Dump.** Opens one repeatable-read transaction, counts the rows of every table, exports that snapshot and runs
   `pg_dump --snapshot` against it: schema and data, including `auth` and `storage`, without owners and grants, gzipped.
   Supabase-managed schemas that cannot be restored elsewhere (such as `vault` and `realtime`) are skipped.
2. **Manifest.** Next to the dump: the Postgres version, every table's row count, the file size and its sha256 checksum.
3. **Drill.** Starts a throwaway Postgres of the same major version (`initdb` in a temp folder), creates the Supabase
   roles and common extensions, restores the dump and counts every table again. Passes only when every table matches.
4. **Storage files (library).** `copyStorageFiles` walks every bucket through the Storage API and copies new or changed
   objects (same size and etag are skipped).
5. **Edge Functions (library).** `backupFunctions` downloads every function's bundle and settings through the
   Management API, records the names of your own secrets (never the values) and a sha256 per bundle; `verifyFunctions`
   checks those copies in the drill.
6. **Restore into a project (library).** `runRestore` loads a copy into another, empty Supabase project: schema, data,
   `auth` users, Storage files and functions, then counts every table on the target. It refuses a project that already
   has data.
7. **Staging copies (library).** `suggestMask` proposes a mask per column (email, name, redact, null, keep) and
   `maskScratch` applies it in the throwaway Postgres, so the staging project never sees the real values.
8. **pg_cron (library).** `readCron` reads `cron.job` and its recent runs, `parseSchedule` and `nextFire` work out when
   each job should have run, so failed and missed jobs show up.

The worker also exports the Supabase Management API helpers (OAuth token refresh, temporary login roles, pooler lookup)
and `runBackup` / `runDrill`, which run a whole job against the storage and key services you pass in (`JobDeps`;
`worker/test/memory.ts` is a minimal in-memory implementation).

## Requirements

- Node.js 22 or newer
- The Postgres binaries (`pg_dump`, `psql`, `initdb`, `pg_ctl`, `postgres`) of your server's major version or newer.
  Supabase runs Postgres 15 and 17. On macOS: `brew install postgresql@17`. On Debian/Ubuntu: the `postgresql-17`
  package from the [PostgreSQL apt repository](https://www.postgresql.org/download/linux/ubuntu/).
  The tool looks in `/usr/lib/postgresql/<major>/bin`, `/opt/homebrew/opt/postgresql@<major>/bin` and
  `/usr/local/opt/postgresql@<major>/bin`. Somewhere else? Set `LIFERAFT_PG_BIN=/path/to/pg/{v}/bin` (`{v}` is the
  major version).

## Development

```sh
npm install
npm run build
npm test
```

The end-to-end tests dump and restore a real database and need the Postgres binaries above; without them they are
skipped. `initdb` refuses to run as root, so run the tests as a normal user.

## License

[Functional Source License, Version 1.1, MIT Future License](LICENSE) (FSL-1.1-MIT), © 2026 Sascha Heyer.
Licensed Work: Liferaft backup worker and CLI.

In plain words:

- Use it, change it and self-host it freely for your own projects, also at work and for your clients.
- Do not use it to offer a competing backup service.
- Each version becomes MIT licensed two years after its release.

---

<div align="center">

Made by Sascha Heyer · [liferaftbackups.com](https://liferaftbackups.com)

</div>
