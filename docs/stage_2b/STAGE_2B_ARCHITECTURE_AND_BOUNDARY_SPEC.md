# Stage 2B — Architecture and Boundary Specification (`@bethesda/music-core`)

**Workstream:** GATE 4 — Stage 2B (`@bethesda/music-core`)
**Branch:** `feat/ws-r2-5a-music-core`
**Baseline (`main`):** `1575a13e2ec95ffcd9998c6e08191e95ae988241`

---

## 1. Architectural Problem Solved

Prior to Stage 2B, pure-TypeScript musical domain contracts (music theory, canonical music model, validation, tablature, projection, capabilities, ingestion, conversion, and audio binary signature inspection) resided physically under `frontend/src/core/`. Consequently:

- `backend/src/` contained direct relative cross-app imports reaching into `frontend/src/core/` across application services, domain adapters, routes, and test suites.
- Core contracts duplicated across `backend/src/` (notably `INSTRUMENT_SUPPORTED_VIEWS` in `backend/src/interfaces/http/schemas/user-preferences.schemas.ts` and the binary signature parser in `backend/src/domain/audio/audio-signature-validator.ts`) risked semantic drift.
- `backend/tsconfig.build.json` lacked `"rootDir": "./src"`, causing compiled TypeScript output to nest under `backend/dist/backend/src/server.js`.
- `backend/src/config/env.ts` matched `.includes('test')` against any CLI argument substring (making production deployment paths containing `"test"` silently flip `NODE_ENV` to `'test'`), and hard-coded `../../.env`.
- `backend/src/infrastructure/python-worker/python-audio-worker-bridge.ts` hard-coded 4 parent traversals from `src/`, breaking compiled `dist/` execution depth.
- `frontend/src/core/tablature/ascii-tab-parser.ts` called Node's `Buffer.byteLength`, coupling pure domain parsing to Node globals.
- `frontend/src/core/canonical-model/validator.ts` used `<` instead of `<=` at line 285 when checking section measure overlap.

## 2. Workspace Topology

Root npm workspaces (`package.json`) unify three private ESM packages sharing `tsconfig.base.json`:

| Workspace | Location | Role | Runtime Target |
| :--- | :--- | :--- | :--- |
| `@bethesda/music-core` | `packages/music-core` | Shared pure-TypeScript musical domain core | Browser + Node.js (except `./fixtures/node`) |
| `@bethesda/backend` | `backend` | Fastify API, PostgreSQL/Drizzle persistence, pg-boss worker orchestration | Node.js |
| `@bethesda/frontend` | `frontend` | React + Vite digital music stand UI & thin core adapters | Browser (+ Vite build) |

Toolchain alignment across root and all workspaces:
- `typescript`: `^5.9.3`
- `@types/node`: `^24.10.9`
- `tsx`: `^4.19.3`

## 3. `@bethesda/music-core` Public Subpath Contract

`packages/music-core/package.json` declares zero runtime dependencies and compiles to `packages/music-core/dist/` with declarations (`.d.ts` + `.d.ts.map`) and `.ts` -> `.js` import rewriting via `tsc -p tsconfig.build.json`:

| Subpath | Source Barrel | Environment Guarantee |
| :--- | :--- | :--- |
| `.` | `src/index.ts` | Browser + Node (no `node:*`) |
| `./music-theory` | `src/music-theory/index.ts` | Browser + Node |
| `./canonical-model` | `src/canonical-model/index.ts` | Browser + Node |
| `./tablature` | `src/tablature/index.ts` | Browser + Node (`TextEncoder` UTF-8 sizing) |
| `./projection` | `src/projection/index.ts` | Browser + Node |
| `./capabilities` | `src/capabilities/index.ts` | Browser + Node |
| `./ingestion` | `src/ingestion/index.ts` | Browser + Node |
| `./conversion` | `src/conversion/index.ts` | Browser + Node |
| `./errors` | `src/errors/index.ts` | Browser + Node |
| `./serialization` | `src/serialization/index.ts` | Browser + Node |
| `./fixtures` | `src/fixtures/index.ts` | Browser + Node (in-memory TS fixtures) |
| `./fixtures/node` | `src/fixtures/node/real-files.ts` | Node.js only (`node:fs`, `node:path`, `node:url`) |

Symbol collision note: `DiagnosticSeverity` existed in both `ingestion/types.ts` and `conversion/types.ts` with identical union values (`'INFO' | 'WARNING' | 'ERROR'`); `packages/music-core/src/index.ts` resolves the barrel ambiguity explicitly by re-exporting `{ type DiagnosticSeverity } from './ingestion/types.ts'`.

## 4. Boundary Enforcements & Domain Fixes

1. **Zero `backend -> frontend` coupling:** Verified zero occurrences of `frontend/src` imports across all files in `backend/src/`.
2. **Browser Purity:** `packages/music-core/src` (outside explicit `src/fixtures/node/` and `src/__tests__/`) contains zero `node:*` imports, zero `Buffer.`, zero `process.`, zero `window.`, and zero `document.` references.
3. **Domain Fixes Preserved & Verified:**
   - `CanonicalModelValidator.validate()` uses `section.startMeasure <= lastSectionEndMeasure` to reject same-measure boundary overlaps (`SECTION_OVERLAP_OR_DISORDER`) while permitting adjacent sections.
   - `AsciiTabParser.parse()` uses `new TextEncoder().encode(input).byteLength` instead of `Buffer.byteLength`.
   - Unified `(magic bytes)` invalid-audio rejection wording in `packages/music-core/src/conversion/audio-signature.ts` satisfies both core conversion and backend MIME-spoofing validation contracts.
4. **Deferred/UI-Specific Modules Preserved in Place:**
   - `frontend/src/core/ingestion/conversion/*` (`chord-sheet-converter.ts`, `format-evaluator.ts`, `pdf-chord-extractor.ts`) and `frontend/src/core/ingestion/omr/omr-proposal-handler.ts` remain in `frontend/src/core/` without modifying Real OMR (`POD-09`, deferred to R3+).
   - `backend/src/domain/documents/pdf-utils.ts` (uses `node:zlib` `OBJSTM_DEFLATE`) stays in `backend` for server-side compressed PDF inspection.
5. **Untouched Historical Schema Boundary:** PostgreSQL migrations `0000` through `0021` have 0 bytes changed.
