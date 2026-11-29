# Stage 2B — Full Regression Certification Report

**Workstream:** GATE 4 — Stage 2B (`@bethesda/music-core`)
**Branch:** `feat/ws-r2-5a-music-core`
**Baseline Commit (`main`):** `1575a13e2ec95ffcd9998c6e08191e95ae988241`

---

## 1. Certification Matrix Summary

| Suite / Gate | Target / Environment | Total | Passed | Failed | Skipped | Exit Code | Verdict |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | :--- |
| TypeScript (`npm run typecheck`) | `music-core` + `backend` + `frontend` | 3 | 3 | 0 | 0 | `0` | **PASS** |
| Production Build (`npm run build`) | `tsc` + `vite build` (`175` modules) | 3 | 3 | 0 | 0 | `0` | **PASS** |
| `@bethesda/music-core` Unit Tests | `packages/music-core` (`tsx --test`) | 4 | 4 | 0 | 0 | `0` | **PASS** |
| Backend Sequential Integration Suite | `52` suites on `bethesda_worship_r2_cert_tmp` | 810 | 810 | 0 | 0 | `0` | **PASS** |
| Frontend Regression Suite | `89` suites via adapters (`tsx --test`) | 633 | 633 | 0 | 0 | `0` | **PASS** |
| Python Audio Worker Suite | `workers/audio_worker` (`pytest`) | 18 | 18 | 0 | 0 | `0` | **PASS** |
| Compiled Prod `"test"`-Path Smoke | `node .../test-smoke-probe/backend/dist/server.js` | 1 | 1 | 0 | 0 | `0` | **PASS** |

**Per-suite backend CSV artifact:** `docs/stage_2b/stage_2b_backend_sequential_results.csv` (`52` rows, `SUM_TESTS=810`, `SUM_PASS=810`, `SUM_FAIL=0`, `SUM_SKIP=0`).

## 2. Database Isolation & Migration Invariance

All backend integration tests executed exclusively against disposable `bethesda_worship_r2_cert_tmp` created cleanly from migrations `0000`–`0021` (`MIGRATE_EC=0`). Both primary databases were snapshotted before and after execution:

| Check | Pre-Execution | Post-Execution | Result |
| :--- | :--- | :--- | :--- |
| `bethesda_worship_dev` snapshot (`tables\|users\|songs\|setlists\|omr\|audit\|jobs`) | `23\|656\|426\|0\|8\|1754\|15` | `23\|656\|426\|0\|8\|1754\|15` | `DEV_DELTA_MATCH=True` |
| `bethesda_worship_test` snapshot (`tables\|users\|songs\|setlists\|omr\|audit\|jobs`) | `22\|1705\|1239\|0\|2681\|3169\|1566` | `22\|1705\|1239\|0\|2681\|3169\|1566` | `TEST_DELTA_MATCH=True` |
| Disposable database leftover (`bethesda_worship_r2_cert_tmp`) | `—` | `0` | Clean |
| Disposable runtime role leftover (`bethesda_app_runtime`) | `—` | `0` | Clean |
| Historical migrations diff (`git diff main -- backend/src/db/migrations`) | `—` | `0` bytes | Unmodified |

## 3. Focused Stage 2B Verification Coverage

- `packages/music-core/src/__tests__/music-core-boundary.test.ts` (`4/4` PASS):
  1. Verifies `CanonicalModelValidator.validate()` detects same-measure boundary overlap (`<=`) with `SECTION_OVERLAP_OR_DISORDER` while accepting adjacent non-overlapping sections.
  2. Verifies `AsciiTabParser.parse()` calculates multi-byte UTF-8 input sizing using `TextEncoder` without Node `Buffer`.
  3. Scans all browser-safe `packages/music-core/src/` modules (excluding `fixtures/node` and `__tests__`) confirming zero `node:*`, `Buffer.`, `process.`, `window.`, `document.`, or app-level imports.
  4. Verifies `@bethesda/music-core/fixtures/node` loading and `inspectAudioSignature()` fail-closed behavior.
- `backend/src/__tests__/env-and-dist-production-readiness.test.ts` (`5/5` PASS):
  1. Verifies `detectTestExecution()` ignores `"test"` inside paths in `NODE_ENV=production` while detecting `--test`, `NODE_TEST_CONTEXT`, and `*.test.ts`.
  2. Verifies `findDotenvPath()` locates `.env` from both `src/config` and `dist/config` depths.
  3. Verifies `resolveRepoRoot()` locates repository root containing `workers/audio_worker/main.py` from both source and compiled `dist/` depths.
  4. Verifies `INSTRUMENT_SUPPORTED_VIEWS` matches `new InstrumentRegistry().getAll()` (`12` profiles) with zero drift.
  5. Scans `backend/src/` verifying zero remaining references to the legacy `frontend/src` path.
