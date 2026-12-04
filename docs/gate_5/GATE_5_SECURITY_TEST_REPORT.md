# GATE 5 Track A — Security & Regression Test Report

**Branch:** `feat/gate-5a-security-hardening`  
**Disposable Test Database:** `bethesda_worship_gate5a_tmp` (migrated via Drizzle `0000`–`0021`, dropped cleanly post-verification)

---

## 1. Automated Verification Summary

| Check / Suite | Scope | Result | Exit Code |
| :--- | :--- | :--- | :---: |
| `npm run typecheck` | `@bethesda/music-core`, `@bethesda/backend`, `@bethesda/frontend` | PASS (`0` errors) | `0` |
| `npm run build` | Core + Backend `tsc` + Frontend `vite build` | PASS (`0` errors) | `0` |
| `npm run test:core` | `@bethesda/music-core` (`1` suite) | **4/4 PASS** (`0` fail, `0` skip) | `0` |
| `npm run test:frontend` | `@bethesda/frontend` (`89` suites) | **633/633 PASS** (`0` fail, `0` skip) | `0` |
| `gate5-track-a-security.test.ts` | Track A A1–A8 security controls (`7` suites) | **13/13 PASS** (`0` fail, `0` skip) | `0` |
| Backend Sequential Run (`50` files) | All non-`r2_cert_tmp`-pinned backend suites (`127` suites) | **812/812 PASS** (`0` fail, `0` skip) | `0` |
| `npm audit --json` | Workspace dependency tree (`148` prod, `134` dev) | **0 critical, 0 high**, `4` moderate (dev-only `drizzle-kit`/`esbuild`) | `1` (dev moderate) |

> **Scope Note on `bethesda_worship_r2_cert_tmp`-Pinned Suites:** Three existing Stage 2A/REM certification files (`disposable-test-guard.test.ts`, `migration-0021-integrity.test.ts`, `runtime-role-security.test.ts`) enforce an explicit guard requiring `current_database() === 'bethesda_worship_r2_cert_tmp'`; therefore they were excluded from the `bethesda_worship_gate5a_tmp` run and remain scheduled for post-integration certification on `bethesda_worship_r2_cert_tmp`.

---

## 2. Track A Security Coverage (`backend/src/__tests__/gate5-track-a-security.test.ts`)

1. **A1 (`1.1`–`1.2`):** Verified `visual_documents` PostgreSQL persistence across `DocumentService` re-instantiation, `songId` linking on `importVisualDocumentSong()`, and physical file rollback when database insert fails (zero orphans).
2. **A2 (`2.1`–`2.2`):** Verified `400 ValidationError` rejection of malformed/oversized Base64 before decoding, `403 Forbidden` Anti-IDOR enforcement across `GET /file` (Bearer & mismatched ticket), `POST /ticket`, `POST /analyze`, `POST /import-song`, `POST /convert-song`, and `DELETE /:storageKey`, `ADMIN`/`SUPER_ADMIN` governance access, and `assertDocumentAccess()` deny-by-default on `null` owner.
3. **A3 (`3.1`–`3.2`):** Verified rejection of empty, null-byte (`\0`), separator (`/` and `\`), `..`, and absolute keys in both `LocalFileSystemDocumentStorageProvider` and `LocalFileSystemSourceStorageProvider`, extension allowlist enforcement on document `save()`, and symlink/junction escape rejection via `fs.realpathSync()`.
4. **A4 (`4.1`–`4.2`):** Verified `buildSanitizedWorkerEnv()` strips `JWT_SECRET`, `COOKIE_SECRET`, `STORAGE_SIGNING_SECRET`, `DATABASE_URL`, `TEST_DATABASE_URL`, `MIGRATION_DATABASE_URL`, `INITIAL_SUPERADMIN_PASSWORD`, and `REDIS_URL`, confirmed against a real Python child process spawned by `PythonAudioWorkerBridge`.
5. **A5 (`5.1`–`5.2`):** Verified `POST /api/v1/audio/recovery/reconcile` rejects `VIEWER`/`MUSICIAN`/`WORSHIP_LEADER` (`403`), requires `confirmPurge: true` when `purgeOrphanFiles: true` (`400`), records `AUDIO_STORAGE_RECONCILED` in `audit_logs` for `ADMIN`, and permits `ADMIN` on `DELETE /api/v1/audio/:id`.
6. **A6 (`6.1`):** Verified `/documentation` and `/documentation/json` return `404` in `NODE_ENV=production` by default, and enforce `401`/`403` unless authenticated as `ADMIN`/`SUPER_ADMIN` when `SWAGGER_ENABLED=true`.
7. **A8 (`8.1`–`8.2`):** Verified `resolveMigrationDatabaseUrl()` rejects missing, identical, or runtime-user-sharing `MIGRATION_DATABASE_URL` in `NODE_ENV=production`, and verified `findDotenvPath()` stops at `package.json` and `.git` markers without leaking parent `.env` files.
