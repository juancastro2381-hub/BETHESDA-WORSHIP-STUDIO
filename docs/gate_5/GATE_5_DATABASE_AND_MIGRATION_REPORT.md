# GATE 5 Track A — Database & Migration Integrity Report

**Branch:** `feat/gate-5a-security-hardening`  
**Verification Target:** Disposable PostgreSQL Database (`bethesda_worship_gate5a_tmp`)

---

## 1. Historical Migrations Invariant (`0000`–`0021`)

- All historical Drizzle SQL migration files (`0000_normal_randall_flagg.sql` through `0021_hardening_constraints_and_immutability.sql`, including `.down.sql` scripts) remain **100% unmodified** (`0` bytes changed compared against baseline `6b4cfec90086cff7f20d1796e03d862791575139`).
- Zero new DDL migrations were introduced in Track A; durable document ownership persistence leverages the existing `visual_documents` table created by Migration `0021` (`backend/src/db/schema.ts`).
- Primary local databases (`bethesda_worship_dev`, `bethesda_worship_test`) were never targeted or mutated by Track A verification.

---

## 2. Production Runtime / Migration Separation (`A8`)

### `resolveMigrationDatabaseUrl()` (`backend/src/db/migrate.ts`)
- **Test (`NODE_ENV=test`):** Preserves strict `NF-01` isolation requiring `TEST_DATABASE_URL` distinct from `DATABASE_URL` and rejecting any `MIGRATION_DATABASE_URL` pointing outside `TEST_DATABASE_URL`.
- **Production (`NODE_ENV=production`):**
  - Fails closed if `MIGRATION_DATABASE_URL` is absent or empty.
  - Fails closed if `MIGRATION_DATABASE_URL` equals `DATABASE_URL`.
  - Fails closed if `areDatabaseTargetsEquivalent(MIGRATION_DATABASE_URL, DATABASE_URL)` is true AND the database username matches the runtime user (while permitting separate DBA/migrator credentials targeting the production database, e.g., `bethesda_migrator` vs `bethesda_app_runtime`).

### Server Startup Guard (`backend/src/server.ts`)
- Always invokes `await assertNonSuperuserRuntimeRole()` before any database migration or bootstrap check.
- In `NODE_ENV=production`, `runMigrations()` is omitted by default (`AUTO_RUN_MIGRATIONS=false`) and only invoked when both `env.AUTO_RUN_MIGRATIONS === true` and `env.MIGRATION_DATABASE_URL` are explicitly configured, ensuring the restricted `bethesda_app_runtime` role never attempts DDL at startup.

---

## 3. Disposable Database Verification (`bethesda_worship_gate5a_tmp`)

- Created clean disposable database `bethesda_worship_gate5a_tmp`, applied all Drizzle migrations (`0000`–`0021`) via `npm run migrate --workspace=@bethesda/backend` under `NODE_ENV=test` (exit code `0`), executed Track A backend verification suites against `bethesda_worship_gate5a_tmp`, and dropped the disposable database and temporary `.env` artifact upon completion.
