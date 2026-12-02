# Stage 2B — Extraction & Refactoring Inventory

**Workstream:** GATE 4 — Stage 2B (`@bethesda/music-core`)
**Branch:** `feat/ws-r2-5a-music-core`

---

## 1. Root Workspace Configuration Files

- Created `package.json` (npm workspaces `["packages/*", "backend", "frontend"]`, shared scripts `prepare`, `typecheck`, `build`, `build:core`, `build:backend`, `build:frontend`, `test:core`, `test:backend`, `test:frontend`)
- Created `tsconfig.base.json` (shared `ES2022` / `NodeNext` strict settings)
- Created `package-lock.json` (npm workspace lockfile)
- Updated `.gitignore` to exclude `packages/*/node_modules/` and `packages/*/dist/`

## 2. `@bethesda/music-core` Package Files (`packages/music-core/`)

- Package manifests: `package.json`, `tsconfig.json`, `tsconfig.build.json`
- Root & domain modules (`81` files under `packages/music-core/src/`, including `74` domain/barrel `.ts` files, `6` Node fixture documents, and `1` boundary test suite):
  - `src/index.ts`
  - `src/music-theory/` (`accidental.ts`, `chord-quality.ts`, `chord.ts`, `enharmonic-spelling.ts`, `index.ts`, `interval.ts`, `key-signature.ts`, `musical-key.ts`, `note-name.ts`, `pitch-class.ts`, `pitch.ts`, `scale-degree.ts`, `transposition.ts`)
  - `src/canonical-model/` (`canonical-music-payload.ts`, `chord-event.ts`, `index.ts`, `instrument-track.ts`, `key-signature-reference.ts`, `lyric-syllable.ts`, `measure.ts`, `midi-export-gatekeeper.ts`, `musical-event.ts`, `section.ts`, `tempo-map.ts`, `temporal-validator.ts`, `time-signature.ts`, `timeline.ts`, `types.ts`, `validator.ts`, `fixtures/reference-song.ts`)
  - `src/tablature/` (`index.ts`, `ascii-tab-importer.ts`, `ascii-tab-parser.ts`, `tab-instrument-config.ts`)
  - `src/projection/` (`derived-musical-view.ts`, `index.ts`, `instrument-profile.ts`, `projection-service.ts`, `tablature-calculator.ts`, `types.ts`, `view-preference.ts`, `fixtures/golden-scenarios.ts`)
  - `src/capabilities/` (`index.ts`, `stand-format-capabilities.ts`)
  - `src/ingestion/` (`diagnostics.ts`, `importer-contract.ts`, `index.ts`, `ingestion-service.ts`, `pdf-utils.ts`, `provenance.ts`, `types.ts`, `unified-importer.ts`, `validation.ts`, `chordpro/chordpro-importer.ts`, `musicxml/musicxml-importer.ts`, `xml/xml-parser.ts`, `fixtures/golden-fixtures.ts`)
  - `src/conversion/` (`audio-signature.ts`, `conversion-engine.ts`, `conversion-transformer.ts`, `format-capabilities.ts`, `index.ts`, `types.ts`, `exporters/{index,chordpro-serializer,lyrics-serializer,midi-serializer,musicxml-serializer,tablature-serializer}.ts`)
  - `src/errors/index.ts`
  - `src/serialization/index.ts`
  - `src/fixtures/index.ts`
  - `src/fixtures/node/real-files.ts` + `src/fixtures/node/files/{empty_document.musicxml, malformed_syntax.chordpro, malformed_syntax.musicxml, unsupported_features.musicxml, valid_full_score.musicxml, valid_lead_sheet.chordpro}`
  - `src/__tests__/music-core-boundary.test.ts`

## 3. Backend Refactors (`backend/`)

- **Build & dependencies:**
  - `backend/package.json`: Added `"@bethesda/music-core": "*"`, removed unused `"@fastify/jwt"`, updated `"typescript": "^5.9.3"`, updated `"build"` (`dist/db/migrations`) and `"start"` (`node dist/server.js`).
  - `backend/tsconfig.build.json`: Added `"rootDir": "./src"`.
- **Production runtime hardening:**
  - `backend/src/config/env.ts`: Added exported `detectTestExecution()` and `findDotenvPath()`.
  - `backend/src/infrastructure/python-worker/python-audio-worker-bridge.ts`: Added exported `resolveRepoRoot()`.
- **Contract consolidations:**
  - `backend/src/domain/audio/audio-signature-validator.ts`: Re-exports binary inspection from `@bethesda/music-core/conversion` and retains HTTP `ValidationError` MIME enforcement.
  - `backend/src/domain/canonical-serializer.ts`: Delegates to `@bethesda/music-core/serialization` and maps `CanonicalSerializationError` to `InvalidMusicPayloadError`.
  - `backend/src/interfaces/http/schemas/user-preferences.schemas.ts`: Derives `INSTRUMENT_SUPPORTED_VIEWS` dynamically from `new InstrumentRegistry().getAll()`.
- **Import rewrites (`28` files — `14` source + `14` test files, `99` imports rewritten to `@bethesda/music-core/*`):**
  - Production (`14`): `application/{audio-transcription-service, conversion-job-service, conversion-worker, document-service, ingestion-persistence-service, musical-content-completion-service, omr-service}.ts`, `domain/ingestion/adapters/{chordpro/chordpro-adapter, midi/midi-adapter, musicxml/musicxml-adapter, written-notes/written-notes-adapter}.ts`, `domain/ingestion/types.ts`, `domain/types.ts`, `interfaces/http/routes/audio.routes.ts`.
  - Tests (`14` rewritten + `1` workspace-hoisted `pg-boss` fix + `1` new Stage 2B test): `api-routes.test.ts`, `audio-infrastructure.test.ts`, `audio-preservation-and-worker.test.ts`, `canonical-serializer.test.ts`, `cas-concurrency.test.ts`, `conversion-catalog-idempotency.test.ts`, `conversion-security.test.ts`, `conversion-storage-externalization.test.ts`, `migration-0021-integrity.test.ts`, `multitracks-omr.test.ts`, `musical-content-completion-api.test.ts`, `round-trip-integrity.test.ts`, `song-repository.test.ts`, `universal-ingestion-phase1b-r3.test.ts`, `conversion-worker-certification.test.ts`, plus new `env-and-dist-production-readiness.test.ts`.

## 4. Frontend Compatibility Layer (`frontend/`)

- `frontend/package.json`: Added `"@bethesda/music-core": "*"` and aligned `"typescript": "^5.9.3"`, `"@types/node": "^24.10.9"`.
- Converted `68` relocated module files under `frontend/src/core/{music-theory,canonical-model,tablature,projection,ingestion(active),conversion}` and `frontend/src/core/workspace/stand-format-capabilities.ts` into thin re-export compatibility adapters pointing to `@bethesda/music-core/*`.
- Removed duplicate fixture payload files from `frontend/src/core/ingestion/fixtures/files/` (canonical copy now resides solely under `packages/music-core/src/fixtures/node/files/`).
