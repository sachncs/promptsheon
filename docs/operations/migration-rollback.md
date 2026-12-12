# Migration rollback

Promptsheon's schema migrations only go forward. There are no down
migrations: `packages/shared/db/migrations/000_down.sql` drops every table and
exists for tests, never for production. To undo an upgrade you roll back the
release and restore the database copy taken before the upgrade migrated it.

This page is the procedure for a single-node deployment, on systemd (see
[air-gapped RHEL](./air-gap-rhel.md)) or the container image (`Dockerfile`,
data volume `/data`). For damage that is not caused by an upgrade, follow
[incident response](./incident-response.md#recovery-and-verification).

## How migrations are applied

- The server applies migrations itself at startup, before it serves a
  request (`runMigrations` in `packages/server/src/db/migrate.ts`). Files are
  `packages/shared/db/migrations/NNN_description.up.sql`, applied in version
  order and recorded in the `_migrations` table with the SHA-256 of their SQL.
- Before migrating, the database must pass `PRAGMA quick_check`; a damaged
  database stops the server instead of being migrated.
- When a file-backed database that already has a schema has pending
  migrations, the server first writes an integrity-checked copy to
  `backups/pre-migrate-v<N>-<timestamp>.sqlite` beside the database, where
  `<N>` is the schema version before the upgrade. If the copy cannot be
  written or verified, nothing is migrated and the server does not start.
  Keep at least the database's size free in the backup directory.
- Pending migrations are applied in batches, each one exclusive transaction
  (`applyMigrations` in `packages/shared/src/db-migrate.ts`) that commits
  every migration in it together with its `_migrations` row. A batch runs up
  to the first migration that turns foreign keys off to rebuild a table
  (`PRAGMA foreign_keys = OFF`). That migration runs alone in its own
  transaction, with enforcement switched off around it because SQLite
  ignores the pragma inside a transaction, and commits only if
  `PRAGMA foreign_key_check` then finds no violation anywhere in the
  database. The next batch follows. Upgrades without such a migration are
  therefore all or nothing.
- A migration that fails rolls back its whole transaction and the server
  exits. Batches committed before it in the same upgrade stay applied, so
  when the upgrade includes a table rebuild the database can be left at an
  intermediate version, which the previous release refuses (see below).
  Restore the pre-migration copy rather than retrying blindly. A rebuild
  that fails on foreign key violations names the first rows; violations left
  by earlier bugs anywhere in the database also stop it, so delete or repair
  those rows before retrying.
- The server refuses to start when the database's schema is newer than its
  own migration files, when an applied migration's file is missing, or when
  an applied file changed after it was applied. A rolled-back release
  therefore cannot run on an upgraded database: roll the release and the
  database back together.
- Migrating holds the database's write lock, so two servers booting on the
  same database file at once do not both migrate: the second waits for the
  lock, then finds nothing pending. The lock is released only for a moment
  between batches, and each batch reads what is applied again under the
  lock, so a migrator that takes it in between neither repeats nor undoes
  the other's work. It waits up to
  `PROMPTSHEON_MIGRATION_LOCK_TIMEOUT_MS` (default 120000, two minutes; 0 to
  3600000) instead of the short serving busy timeout
  (`PROMPTSHEON_DB_BUSY_TIMEOUT_MS`), and the serving timeout applies again
  once migrating is done. A server that runs out of the wait stops with
  `SQLITE_BUSY`. The batch it was waiting for is not applied, but batches it
  committed earlier in the same boot stay applied (only possible when the
  upgrade includes a table rebuild), and the next boot applies the rest. Raise
  the wait when a slow migration on a large database outlasts it. Any other process holding the lock (a backup,
  an `sqlite3` shell left in a transaction) makes boot wait the same way.

The content-addressed store (`PROMPTSHEON_CAS_PATH`) is not migrated. Its
objects are immutable and named by hash, so objects written after the backup
are left unreferenced by a restored database and do no harm.

## Before an upgrade

1. Read `CHANGELOG.md` for the target release; note any migration that says
   it needs a manual step.
2. Record the current release, `schemaVersion` from `GET /api/admin/schema`
   (admin only), and the audit-chain state from `GET /api/audit/state`.
3. Take an operator backup as well as relying on the automatic one, and keep
   it off the database volume:

   ```bash
   PROMPTSHEON_DB_PATH=/var/lib/promptsheon/promptsheon.db \
   PROMPTSHEON_BACKUP_PATH=/var/backups/promptsheon/pre-upgrade.sqlite \
   pnpm --dir packages/server db:backup
   ```

   The command uses SQLite's online backup API, writes the copy with mode
   600 and fails unless the copy passes `PRAGMA integrity_check`. In the
   container the same program is `node server/dist/db/backup-cli.js`, run
   with the data volume mounted.
4. Back up the CAS directory separately; the database backup does not
   include it.
5. Rehearse on a copy at production size with the
   [restore drill](./incident-response.md#restore-drill).

## Rolling back

1. Stop the server. Restore overwrites the database file and must not run
   while a process has it open.
2. Pick the copy to restore: the newest
   `backups/pre-migrate-v<N>-<timestamp>.sqlite` whose `<N>` matches the
   schema version recorded before the upgrade, or the operator backup from
   step 3 above.
3. Restore it:

   ```bash
   PROMPTSHEON_RESTORE_SOURCE=/var/lib/promptsheon/backups/pre-migrate-v<N>-<timestamp>.sqlite \
   PROMPTSHEON_RESTORE_PATH=/var/lib/promptsheon/promptsheon.db \
   PROMPTSHEON_RESTORE_CONFIRM=I_UNDERSTAND \
   pnpm --dir packages/server db:restore
   ```

   The command checks the source's integrity first, moves the destination's
   `-wal`, `-shm` and `-journal` files aside so SQLite cannot replay them
   over the restored pages, swaps the file in atomically, and checks the
   result. In the container run `node server/dist/db/restore-cli.js` with the
   same variables and the volume mounted, while the server container is
   stopped.
4. Reinstall the previous release (the previous tarball, package or image
   tag). Do not start the new release on the restored database: it would
   migrate it again.
5. Start the server and confirm:
   - `/api/ready` returns 200;
   - `GET /api/admin/schema` reports the pre-upgrade `schemaVersion` and
     `current: true`;
   - `GET /api/audit/verify` reports a valid chain, and `GET /api/audit/state`
     matches the state recorded before the upgrade.

## What a rollback loses

Everything written between the backup and the rollback is gone from the
database: runs, evidence, audit entries, settings and keys created on the
new release. Record the window in the incident or change record.

- With an [audit replica](../../packages/server/src/replication/cli.ts), the
  replica keeps the audit entries the primary loses, so it is ahead of the
  restored primary. Keep the replica's copy as the record of that window, and
  stop the replicator until you have decided how to resume it; this page does
  not cover re-seeding a replica.
- Signed exports produced during the window stay verifiable: the export
  signing key is configuration, not database state.

## Forward fix instead of rollback

Prefer a forward fix when the new schema already holds data that must not be
lost and the defect is in application code rather than the migration. Ship
a new release with a new migration; never edit an applied migration file,
since the server refuses to start when an applied file's checksum changes.
