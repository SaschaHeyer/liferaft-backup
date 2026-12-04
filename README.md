# Liferaft backup

Back up a Supabase database and prove the copy restores.

This is the backup engine behind [Liferaft](https://liferaftbackups.com), plus a small command line tool that runs the
same dump and restore drill on your own machine.

- **Dump.** `pg_dump` of the whole database (schema and data, including `auth` and `storage`), gzipped. In the same
  snapshot it counts the rows of every table, so the counts describe exactly what is in the file.
- **Manifest.** Next to the dump: a JSON manifest with the Postgres version, every table's row count, the file size and
  its sha256 checksum.
- **Restore drill.** Starts a throwaway Postgres of the same major version, restores the dump into it and counts every
  table again. The drill passes only when every table has the same number of rows as the manifest says.
- **Storage files (optional, library only).** Copies the objects in your Supabase Storage buckets (not only their
  `storage.objects` rows), incrementally: a file with the same size and etag is skipped.

Hosted version with daily schedules, off-site storage, weekly drills and email alerts: https://liferaftbackups.com

## Requirements

- Node.js 22 or newer
- The Postgres binaries (`pg_dump`, `psql`, `initdb`, `pg_ctl`, `postgres`) of your server's major version or newer.
  Supabase runs Postgres 15 and 17. On macOS: `brew install postgresql@17`. On Debian/Ubuntu: the `postgresql-17`
  package from the [PostgreSQL apt repository](https://www.postgresql.org/download/linux/ubuntu/).
  The tool looks in `/usr/lib/postgresql/<major>/bin`, `/opt/homebrew/opt/postgresql@<major>/bin` and
  `/usr/local/opt/postgresql@<major>/bin`. Somewhere else? Set `LIFERAFT_PG_BIN=/path/to/pg/{v}/bin` (`{v}` is the
  major version).

## 1. Create a read-only backup role

Run this in the Supabase SQL editor (pick your own password, or let `liferaft-backup snippet` generate one):

```sql
create role liferaft_backup with login password '…' bypassrls;
grant pg_read_all_data to liferaft_backup;
```

`bypassrls` lets the role read tables with row level security; `pg_read_all_data` gives it read access to everything and
nothing else. Remove it any time with `drop role liferaft_backup;`.

Connect through the **session pooler** (Project Settings, Database, Connection string, Session pooler) as
`liferaft_backup.<project-ref>`:

```
postgresql://liferaft_backup.<project-ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres
```

The transaction pooler (port 6543) works too, but cannot share one snapshot between the counts and the dump.

## 2. Run the CLI

The CLI is not on npm yet. Run it straight from GitHub:

```sh
npx github:SaschaHeyer/liferaft-backup --help
npx github:SaschaHeyer/liferaft-backup snippet
LIFERAFT_DB='postgresql://liferaft_backup.<project-ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres' \
  npx github:SaschaHeyer/liferaft-backup dump -o backup.sql.gz
npx github:SaschaHeyer/liferaft-backup drill backup.sql.gz
```

Or clone and build it:

```sh
git clone https://github.com/SaschaHeyer/liferaft-backup.git
cd liferaft-backup
npm install
npm run build
node bin/liferaft-backup.js --help
```

Commands:

| Command | What it does |
| --- | --- |
| `snippet` | Prints the SQL for the backup role with a fresh random password. |
| `dump <postgresql://…> [-o backup.sql.gz]` | Writes the gzipped dump and `backup.manifest.json` with every table's row count. Pass the connection string in `LIFERAFT_DB` instead of the argument to keep it out of your shell history. |
| `drill <backup.sql.gz> [--manifest file]` | Restores into a throwaway Postgres and compares every table with the manifest. Exits with 1 when anything does not match. |

## Use it as a library

`worker/` exports the building blocks: `dumpDatabase`, `drill`, `checkAccess`, `copyStorageFiles`, the Supabase
Management API helpers (OAuth token refresh, temporary login roles, pooler lookup) and `runBackup` / `runDrill`, which
run a whole job against storage and key services you pass in (`JobDeps`; `worker/test/memory.ts` is a minimal in-memory
implementation).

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
