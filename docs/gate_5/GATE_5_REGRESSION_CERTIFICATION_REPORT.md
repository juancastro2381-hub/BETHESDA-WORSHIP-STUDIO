# GATE 5 — Integrated Regression Certification Report

**Branch:** `integration/gate-5-stabilization`  
**Base (`main`):** `6b4cfec90086cff7f20d1796e03d862791575139`  
**Integrated Tracks:** Track A (`feat/gate-5a-security-hardening` @ `f12195ea8080ba01d9eaf85e23742dbe0b8f118c`) + Track B (`feat/gate-5b-musical-pipeline-fidelity` @ `77d0a1c6bdf62819e2f4a7643e7ea652214b3db6`)

---

## 1. Integrated Certification Summary Matrix

| Suite / Verification Gate | Execution Command / Scope | Total | Passed | Failed | Skipped | Baseline Delta | Verdict |
| :--- | :--- | ---: | ---: | ---: | ---: | :---: | :---: |
| Workspace Clean Install | `npm ci` (`187` pkgs, clean lockfile) | — | 187 | 0 | — | `0` diffs | **PASS** |
| TypeScript Check | `npm run typecheck` (`music-core`, `backend`, `frontend`) | 3 | 3 | 0 | — | — | **PASS** |
| Production Build | `npm run build` (`tsc` + Vite `v8.4.0`, `176` modules, `1.31s`) | 3 | 3 | 0 | — | — | **PASS** |
| Dependency Security Audit | `npm audit --json` (`docs/gate_5/gate_5_npm_audit_after.json`) | 4 | — | 0 HIGH / 0 CRIT | — | `-3` HIGH, `-3` MOD | **PASS** |
| `@bethesda/music-core` Unit Tests | `npm run test:core` (`2` suites) | 10 | 10 | 0 | 0 | `+6` tests | **PASS** |
| Frontend Regression Suite | `npm run test:frontend` (`89` suites) | 634 | 634 | 0 | 0 | `+1` test | **PASS** |
| Python Audio Worker | `.venv` `pytest workers/audio_worker -v` | 22 | 22 | 0 | 0 | `+4` tests | **PASS** |
| Backend Sequential Certification | `54` suites (`docs/gate_5/gate_5_backend_sequential_results.csv`) | 827 | 827 | 0 | 0 | `+17` tests (`+2` suites) | **PASS** |
| Compiled `"test"`-Path Smoke Probe | `dist/config/env.js` & `dist/server.js` (`bethesda_app_runtime`) | 2 | 2 | 0 | — | Added `/documentation` 404 check | **PASS** |

## 2. Compiled Production Security Smoke Verification

Executed via temporary directory link containing `"test"` (`test-gate5-smoke`) with `NODE_ENV=production`, `DATABASE_URL` running under least-privilege `bethesda_app_runtime` on `bethesda_worship_r2_cert_tmp`, and `MIGRATION_DATABASE_URL` / `SWAGGER_ENABLED` / `AUTO_RUN_MIGRATIONS` unset:

- `env.js` probe (`ENV_PROBE_EC=0`): `{"NODE_ENV":"production","PORT":3199,"SWAGGER_ENABLED":false,"AUTO_RUN_MIGRATIONS":false}`.
- `dist/server.js` booted cleanly without privileged migration attempts and served HTTP `200` on `GET /api/v1/health` (`{"status":"ok","database":"connected","service":"Bethesda Worship Studio Backend","version":"1.0.0"}`).
- `GET /documentation` returned HTTP **`404`**, confirming Swagger UI is disabled by default in production.

## 3. Database & Migration Invariance

- Historical migrations `0000`–`0021`: `MIGRATIONS_DIFF_LEN=0`.
- `bethesda_worship_dev`: `24|656|426|0|8|1754|15` pre & post (`DEV_DELTA_MATCH=True`).
- `bethesda_worship_test`: `22|1705|1239|0|2681|3169|1566` pre & post (`TEST_DELTA_MATCH=True`).
- `TMP_DB_LEFT=0`, `TMP_ROLE_LEFT=0`.
