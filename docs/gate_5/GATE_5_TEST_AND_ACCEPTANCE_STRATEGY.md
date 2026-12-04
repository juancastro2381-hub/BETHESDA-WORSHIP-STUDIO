# GATE 5 — Test and Acceptance Strategy

## 1. Baseline Suites (Must Remain 100% Green)

- `@bethesda/music-core`: `4/4` PASS (`0` skipped)
- `@bethesda/backend`: `52/52` sequential suites, `810/810` PASS (`0` failed, `0` skipped)
- `@bethesda/frontend`: `89` suites, `633/633` PASS (`0` failed, `0` skipped)
- Python Audio Worker: `18/18` PASS (`pytest`)

## 2. New Verification Coverage Required

### Track A Security Matrix (`backend/src/__tests__/gate5-track-a-security.test.ts`)
1. `visual_documents` PostgreSQL persistence survives re-instantiation of `DocumentService` across requests.
2. Owner vs non-owner (`VIEWER`/`MUSICIAN`) Anti-IDOR rejection (`403 Forbidden`) across `POST /documents/import-song`, `POST /documents/:key/ticket`, `GET /documents/:key/file` (Bearer + ticket), `POST /documents/:key/analyze`, `POST /documents/:key/convert-song`, `DELETE /documents/:key`; `ADMIN`/`SUPER_ADMIN` governance access verified.
3. Path traversal (`..`, absolute, `\0` null-byte, trailing separator bypass) and symlink escape (`fs.realpathSync`) fail closed in `LocalFileSystemDocumentStorageProvider` and `LocalFileSystemSourceStorageProvider`.
4. Malformed Base64 and oversized Base64 payloads fail closed with `400 ValidationError` prior to decoding.
5. `buildSanitizedWorkerEnv()` excludes `JWT_SECRET`, `COOKIE_SECRET`, `STORAGE_SIGNING_SECRET`, `DATABASE_URL`, `TEST_DATABASE_URL`, `MIGRATION_DATABASE_URL`, and `INITIAL_SUPERADMIN_PASSWORD`, proven via real child process env inspection.
6. `POST /api/v1/audio/recovery/reconcile` rejects `VIEWER`/`MUSICIAN`/`WORSHIP_LEADER` (`403`) even if possessing `audit:read`, permits `ADMIN`/`SUPER_ADMIN` (`200`), and writes an audit log entry.
7. Production app (`NODE_ENV=production`) disables `/documentation` (`404`) by default, and enforces `ADMIN`/`SUPER_ADMIN` authentication when `SWAGGER_ENABLED=true`.
8. `resolveMigrationDatabaseUrl()` in `NODE_ENV=production` rejects missing or runtime-identical `MIGRATION_DATABASE_URL`.
9. `npm audit --json` verifies resolution of targeted `HIGH` advisories (`drizzle-orm`, `zod`, `@fastify/swagger-ui` / `@fastify/static`).

### Track B Musical Fidelity Matrix
- `@bethesda/music-core` (`packages/music-core/src/__tests__/gate5-track-b-musical-fidelity.test.ts`):
  1. Multi-measure + polyphonic `CanonicalMusicPayload -> Midi -> binary ticks` round-trip confirming exact absolute `note.startTick` delta timing without measure double-counting.
  2. Binary SMF MIDI parsing (`MidiImporter`) + `ConversionEngine.convertSource()` for `.mid` inputs -> ChordPro / Lyrics / MusicXML / Tablature outputs.
  3. MusicXML major & minor (`NATURAL_MINOR` <-> `<mode>minor</mode>`, `natural_minor`, `aeolian`, `harmonic_minor`) round-trip key fidelity.
  4. `IngestionValidator.detectFormat()` recognizing `.tab` extension and ASCII tablature headers/staves.
  5. `inspectAudioSignature()` rejecting WebM, rejecting non-audio `ftyp`, scanning up to 4 chained ID3v2 tags, and resolving MPEG-2 Layer II bitrates via `MPEG2_L2`.
- Backend (`backend/src/__tests__/gate5-track-b-midi-tab-audio.test.ts`):
  1. `ConversionJobService.transpileDirect()` + `ConversionWorker` handling `.mid` binary sources cleanly.
  2. `UniversalIngestionService` ingesting `TABLATURE` sources end-to-end (`TablatureIngestionAdapter`) without fabricating pitches on unmetered tabs.
  3. `AudioService.validateAudioMagicBytes()` rejecting `audio/webm` fail-closed.
  4. `MusicalContentCompletionService` avoiding silent `4/4` / `1920` fabrication on unmetered measures.
- Python Audio Worker (`workers/audio_worker/tests/test_worker.py`):
  - Parity tests for WebM rejection, non-audio `ftyp` fail-closed rejection (no MP3 fallthrough), chained ID3v2 tags, and MPEG-2 Layer II bitrate accuracy.

## 3. Acceptance Gate Criteria

- `0` unresolved CRITICAL or HIGH security vulnerabilities/findings without documented Project Owner exception.
- `100%` pass across all baseline + new unit/integration tests directly on `integration/gate-5-stabilization`.
- `0` bytes changed in migrations `0000`–`0021`, `DEV_DELTA_MATCH=True`, `TEST_DELTA_MATCH=True`.
- `3/3` independent read-only audit reports (`Security`, `Musical Functionality`, `Architecture & Regression`) completed on final commit.
