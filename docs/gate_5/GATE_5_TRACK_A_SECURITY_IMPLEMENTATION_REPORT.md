# GATE 5 Track A — Security & Production Hardening Implementation Report

**Branch:** `feat/gate-5a-security-hardening`  
**Base Commit:** `cf42812` (branched from `main` @ `6b4cfec90086cff7f20d1796e03d862791575139`)  
**Scope:** Tasks A1–A9 (Security & Production Hardening — Zero Real OMR (`POD-09`) Activation)

---

## 1. Executive Summary

Track A hardens persistence, authorization (Anti-IDOR & RBAC), local storage path containment, child-process environment isolation, production Swagger exposure, runtime/migration database separation, and third-party dependency hygiene across `@bethesda/backend` while preserving 100% backward compatibility with `@bethesda/music-core` and `@bethesda/frontend`.

---

## 2. Implemented Security Controls (A1–A8)

### A1 & A2 — Durable `visual_documents` PostgreSQL Persistence & Anti-IDOR Ownership
- **Repository (`backend/src/repositories/visual-document-repository.ts`):**
  - Added `IVisualDocumentRepository` and `DrizzleVisualDocumentRepository` mapped to `visualDocuments` (`visual_documents`, Migration `0021`).
  - Implemented `create`, `findById`, `findByStorageKey`, `linkToSong`, `deleteByStorageKey`, and `findByUploadedByUserId`.
- **Service (`backend/src/application/document-service.ts`):**
  - Replaced volatile in-memory `registeredDocuments: Map` with injected `IVisualDocumentRepository` (defaulting to `new DrizzleVisualDocumentRepository()`).
  - `inspectAndStoreDocument()` persists metadata in `visual_documents` and performs compensating file deletion in `catch` if database insertion fails (zero orphan files).
  - Implemented `assertDocumentAccess(doc, actor, resourceIdentifier)` enforcing deny-by-default ownership: access allowed only when `doc.uploadedByUserId === actor.sub` (non-null) or `actor.role` is `'ADMIN'` or `'SUPER_ADMIN'`. Throws `NotFoundError` when missing and `ForbiddenError` on cross-user access.
  - Enforced ownership checks across `getDocumentFile(storageKey, actor?)`, `importVisualDocumentSong(...)` (also invoking `linkToSong`), `analyzeDocument(storageKey, actor?)`, `convertAndSaveSong(...)` / `convertSongFromDocument(...)`, and added `deleteDocument(storageKey, actor)`.
- **HTTP Routes (`backend/src/interfaces/http/routes/document.routes.ts`):**
  - Injected `DrizzleVisualDocumentRepository` into `DocumentService`.
  - Enforced Base64 pre-decode validation (`MAX_DOCUMENT_BASE64_LENGTH = 20_971_524` chars for `15 MiB` binary + strict Base64 alphabet/padding regex) returning `400 ValidationError` prior to `Buffer.from`.
  - Enforced actor ownership across `POST /import-song`, `POST /:storageKey/ticket`, `GET /:storageKey/file` (both Bearer and `DOCUMENT_VIEW` ticket flows), `POST /:storageKey/analyze`, `POST /:storageKey/convert-song`, and added `DELETE /:storageKey`.

### A3 — File Storage Path Containment & Symlink Escape Defense
- **Shared Containment Helper (`backend/src/domain/storage/safe-path.ts`):**
  - `canonicalizeStorageBaseDir()` creates `baseDir` if absent and canonicalizes via `fs.realpathSync()`.
  - `resolveContainedStorageKeyPath()` rejects empty/whitespace strings, `\0` null bytes, `.` / `..`, path separators (`/` and `\`), absolute paths, and Windows drive prefixes, then verifies `baseDirWithSep` prefix containment and `fs.realpathSync()` on parent directory and existing/symlink targets to block symlink escapes.
- **Storage Providers (`backend/src/domain/documents/document-storage-provider.ts`, `backend/src/domain/ingestion/source-storage-provider.ts`):**
  - Both providers delegate path validation to `canonicalizeStorageBaseDir()` and `resolveContainedStorageKeyPath()`.
  - `LocalFileSystemDocumentStorageProvider.save()` enforces an explicit extension allowlist (`.pdf`, `.png`, `.jpg`, `.jpeg`, `.webp`, `.tif`, `.tiff`) and writes atomically via temp-file + `fs.promises.rename`.

### A4 — Python Audio Worker Environment Isolation
- **`backend/src/infrastructure/python-worker/python-audio-worker-bridge.ts`:**
  - Exported `buildSanitizedWorkerEnv(sourceEnv = process.env)` returning strictly an explicit minimal allowlist (`PATH`, `SYSTEMROOT`, `WINDIR`, `COMSPEC`, `PATHEXT`, `TEMP`, `TMP`, `TMPDIR`, `HOME`, `USERPROFILE`, `LANG`, `LC_ALL`, `VIRTUAL_ENV`, `FFMPEG_BINARY`, `IMAGEIO_FFMPEG_EXE`) plus `PYTHONIOENCODING='utf-8'` and `PYTHONUTF8='1'`.
  - Updated `executeSubprocess()` `spawn(...)` to pass `env: buildSanitizedWorkerEnv()`, preventing secrets (`JWT_SECRET`, `COOKIE_SECRET`, `STORAGE_SIGNING_SECRET`, `DATABASE_URL`, `TEST_DATABASE_URL`, `MIGRATION_DATABASE_URL`, `INITIAL_SUPERADMIN_PASSWORD`, etc.) from reaching Python or child `ffmpeg` processes.

### A5 — Audio Recovery RBAC, Audit Logging & Delete Parity
- **`backend/src/interfaces/http/middlewares/auth-middleware.ts` & `backend/src/domain/auth-types.ts`:**
  - Added `AuthGuard.requireRole(allowedRoles, verifyDatabaseRole = true)` validating both JWT claim and live PostgreSQL user status/role.
  - Added `'AUDIO_STORAGE_RECONCILED'` to `SecurityEventType`.
- **`backend/src/interfaces/http/routes/audio.routes.ts`:**
  - Restricted `POST /api/v1/audio/recovery/reconcile` with both `authGuard.requirePermission('audit:read', true)` and `authGuard.requireRole(['ADMIN', 'SUPER_ADMIN'], true)`.
  - Required explicit `confirmPurge: true` when `purgeOrphanFiles: true` is requested (`400 ValidationError` otherwise).
  - Recorded `AUDIO_STORAGE_RECONCILED` events in `audit_logs` via `AuditService.log()`.
  - Updated `DELETE /api/v1/audio/:id` privilege check to include `'ADMIN'` alongside `'SUPER_ADMIN'` and `'WORSHIP_LEADER'`.

### A6 & A8 — Production Swagger Guard, Migration/Runtime Separation & `env.ts` Bound
- **`backend/src/config/env.ts`:**
  - Added `SWAGGER_ENABLED` (default `false`) and `AUTO_RUN_MIGRATIONS` (default `false`).
  - Bounded `findDotenvPath()` upward traversal to stop at workspace/package root markers (`package.json` or `.git`) after checking `.env` and `backend/.env` at that level.
- **`backend/src/app.ts`:**
  - Registered `@fastify/swagger` and `@fastify/swagger-ui` only when `NODE_ENV !== 'production' || SWAGGER_ENABLED`.
  - When `NODE_ENV === 'production' && SWAGGER_ENABLED`, enforced an `onRequest` guard on `/documentation` and `/documentation/*` requiring authenticated `ADMIN` or `SUPER_ADMIN` role.
- **`backend/src/db/migrate.ts` & `backend/src/server.ts`:**
  - `resolveMigrationDatabaseUrl()` in `NODE_ENV === 'production'` requires `MIGRATION_DATABASE_URL` distinct from `DATABASE_URL` (rejecting missing, identical URLs, or equivalent targets sharing the runtime username).
  - `server.ts` always executes `assertNonSuperuserRuntimeRole()` first and skips `runMigrations()` in `NODE_ENV === 'production'` unless both `AUTO_RUN_MIGRATIONS=true` and `MIGRATION_DATABASE_URL` are explicitly configured.

### A7 — Dependency Security Upgrades & Zod v4 Migration
- Updated `backend/package.json` and regenerated root `package-lock.json`:
  - `drizzle-orm`: `^0.39.3` → `^0.45.4`
  - `drizzle-kit`: `^0.30.4` → `^0.31.11`
  - `@fastify/swagger-ui`: `^5.2.1` → `^6.1.5`
  - `zod`: `^3.24.2` → `^4.6.7`
- Migrated Zod v3 APIs across `backend/src` (`env.ts`, `song.schemas.ts`, `user-preferences.schemas.ts`, `setlist.schemas.ts`, `worship-service.schemas.ts`, `omr.routes.ts`, `omr-service.ts`, `conversion.routes.ts`, and mechanical `.errors` → `.issues` alignment in `ingestion.routes.ts` for TypeScript compilation).
