# Stage 2B — Compatibility and Migration Guide

**Workstream:** GATE 4 — Stage 2B (`@bethesda/music-core`)
**Branch:** `feat/ws-r2-5a-music-core`

---

## 1. Backward Compatibility Strategy

All `53+` existing consumer files in `frontend/src/` (components, hooks, workspace state, rendering adapters, and all `89` frontend test suites) continue importing their historical `frontend/src/core/...` paths without requiring any disruptive rewrite in Stage 2B.

Each relocated module file now acts as a zero-overhead TypeScript/ESM barrel adapter re-exporting from its corresponding `@bethesda/music-core/*` subpath (`export * from '@bethesda/music-core/<domain>';`).

## 2. Import Mapping Table for New Development

New modules across both `backend` and `frontend` must import directly from `@bethesda/music-core/*`:

| Legacy Path (`frontend/src/core/...`) | New Workspace Import |
| :--- | :--- |
| `music-theory/*` | `@bethesda/music-core/music-theory` |
| `canonical-model/*` (except fixtures) | `@bethesda/music-core/canonical-model` |
| `canonical-model/fixtures/reference-song.ts` | `@bethesda/music-core/fixtures` |
| `tablature/*` | `@bethesda/music-core/tablature` |
| `projection/*` (except fixtures) | `@bethesda/music-core/projection` |
| `projection/fixtures/golden-scenarios.ts` | `@bethesda/music-core/fixtures` |
| `workspace/stand-format-capabilities.ts` | `@bethesda/music-core/capabilities` |
| `ingestion/*` (active, `pdf-utils.ts`) | `@bethesda/music-core/ingestion` |
| `ingestion/fixtures/golden-fixtures.ts` | `@bethesda/music-core/fixtures` |
| `ingestion/fixtures/real-files.ts` | `@bethesda/music-core/fixtures/node` |
| `conversion/*`, `conversion/exporters/*` | `@bethesda/music-core/conversion` |
| Structured domain errors & diagnostics | `@bethesda/music-core/errors` |
| Pure payload serialization helpers | `@bethesda/music-core/serialization` |

## 3. Developer Workflow Commands (From Repository Root)

1. Initial workspace install (also builds `@bethesda/music-core` via root `prepare` script):
   ```bash
   npm install
   ```
2. Build shared domain package explicitly after editing `packages/music-core/src/`:
   ```bash
   npm run build:core
   ```
3. Run workspace-wide TypeScript checks or production builds:
   ```bash
   npm run typecheck
   npm run build
   ```
4. Run workspace test suites:
   ```bash
   npm run test:core
   npm run test:frontend
   npm run test:backend
   ```

## 4. Behavioral Changes to Note

1. **Section Overlap Boundary (`validator.ts:285`):** `CanonicalModelValidator.validate()` now flags `SECTION_OVERLAP_OR_DISORDER` when a subsequent section starts on or before the previous section's `endMeasure` (`<=`). Previously `<` permitted two sections to share an overlapping boundary measure without validation error.
2. **UTF-8 Byte Sizing in Tablature (`ascii-tab-parser.ts:130`):** Replaced `Buffer.byteLength(input, 'utf-8')` with Web-standard `new TextEncoder().encode(input).byteLength`.
3. **Production Environment Detection (`backend/src/config/env.ts`):** `detectTestExecution()` triggers `'test'` mode only on `NODE_ENV=test`, `NODE_TEST_CONTEXT`, explicit `--test` CLI flags, or `*.test.[cm]?[tj]s` script arguments — never from `"test"` substrings in parent directories.
4. **Hoisted Dependencies:** `npm` workspaces hoists shared dependencies such as `pg-boss` into the root `node_modules/` directory. Any dynamic resolution should use Node package resolution (`createRequire(import.meta.url).resolve(...)`) rather than relative `../../node_modules/...` filesystem paths.
