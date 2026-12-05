# GATE 6 — Complete Regression & End-to-End Verification Report

**Project:** Bethesda Worship Studio  
**Milestone:** GATE 6  
**Verified Worktree / Branch:** `C:\dev\bws-wt\gate6` (`feat/gate-6-universal-ingestion-audio-to-score`)  
**Disposable Database Used:** `bethesda_worship_r2_cert_tmp`  
**Date:** 2026-12-04

---

## 1. Summary of Executed Verification Gates (Post-Final-Edit, Including Audit Remediations)

All commands executed inside `C:\dev\bws-wt\gate6` after all code, schema, test, and audit remediation edits (`task-27272` and `task-27294`):

| Verification Command / Check | Scope | Result | Timing / Details |
| :--- | :--- | :---: | :--- |
| Historical migration check (`git diff integration/gate-5-stabilization -- ...0000..0021...`) | Migrations `0000`–`0021` & snapshots | **`DIFF_LEN=0` (PASS)** | Byte-for-byte unchanged |
| `npm run typecheck` | `@bethesda/music-core`, `@bethesda/backend`, `@bethesda/frontend` | **`EXIT 0` (`0` errors)** | Clean cross-workspace compilation |
| `npm run build` | `music-core` + `backend` `dist/` + `frontend` Vite | **`EXIT 0` (`0` errors)** | `177` frontend modules bundled (`dist/assets/index-Latn5AYb.js`) |
| `npm run test:core` (`packages/music-core`) | `3` suites (incl. purity boundary & GATE 6 suite) | **`15/15 PASS` (`0` fail, `0` skip)** | Includes post-audit Test 5 (`unalignedLyrics` `string[]` + `.tab` chord hint check) |
| `npm run test:frontend` (`frontend`) | `89` suites (projection, renderers, workspace, API) | **`634/634 PASS` (`0` fail, `0` skip)** | Clean (`duration_ms 9778.2274`) |
| `workers/audio_worker/.venv/Scripts/python.exe -m pytest workers/audio_worker/tests` | `test_worker.py` + `test_gate6_mir.py` | **`25/25 PASSED` (`0` fail, `0` skip)** | `55.69 s` (Basic Pitch ONNX, percussion, silent/mono/stereo invariants) |
| `tsx --test --test-concurrency=1 "src/**/__tests__/**/*.test.ts"` (`backend`) | Full sequential backend suite on `bethesda_worship_r2_cert_tmp` | **`830/830 PASS` across `132` suites (`0` fail, `0` skip)** | `duration_ms = 805951.7803` (~`13.4 min`), incl. real MP3 E2E + security + anti-IDOR |
| Compiled production health smoke (`NODE_ENV=production node dist/server.js`) | Least-privilege role `bethesda_smoke_runtime_tmp` -> `GET /api/v1/health` | **`200 OK` (PASS)** | `{"status":"ok","database":"connected","service":"Bethesda Worship Studio Backend","version":"1.0.0","timestamp":"2026-12-05T02:55:49.269Z"}`; temp role dropped cleanly |

---

## 2. Database Preservation Verification

- **Disposable Certification Database:** Freshly recreated `bethesda_worship_r2_cert_tmp` enforced via `assertDisposableCertDatabaseUrl` & `verifyLiveDisposableDatabaseIdentity`.
- **Primary Database Integrity (`bethesda_worship_test` & `bethesda_worship_dev`):**
  - `bethesda_worship_test`: 100% identical row counts across all 23 tables pre/post certification (`songs: 1239`, `song_versions: 1250`, `omr_proposals: 2681`, `omr_audit_history: 5037`, `background_jobs: 1566`, `users: 1705`).
  - `bethesda_worship_dev`: zero domain table mutations across all song, audio, proposal, version, and job tables (`songs: 426`, `audio_assets: 5`, `omr_proposals: 9`, `song_versions: 550`; `refresh_tokens: 959 -> 960` from background dev token activity).

---

## 3. Feature & Test Matrix Status Distinction

| Item | Status | Evidence |
| :--- | :--- | :--- |
| Format Registry, MIDI `.mid`, TAB, `.txt`, Multi-Part MusicXML | `IMPLEMENTED` + `AUTOMATED TESTED` + `INDEPENDENTLY CERTIFIED` | `15/15` core, `634/634` frontend, `830/830` backend |
| Local AI Audio-to-Score (`Demucs` + `Basic Pitch ONNX` + `librosa` + `percussion`) | `IMPLEMENTED` + `AUTOMATED TESTED` + `INDEPENDENTLY CERTIFIED` | `25/25` pytest + `El Dios de Lo Imposible.mp3` `6` stems / `9,369` events |
| Optional Local `faster-whisper` ASR Draft (`AI_ASR_DRAFT`) | `IMPLEMENTED` + `AUTOMATED TESTED` | Unit/service gated, non-fabricating |
| Digital Atril 4-mode rendering + PDF scroll + Server Conversion Payload hydration | `IMPLEMENTED` + `AUTOMATED TESTED` | Core + Frontend + Backend integration suites |
| Real End-to-End Interactive UI Validation by Musician / Project Owner | `MANUALLY VALIDATED` **PENDING** | Awaits execution via `GATE_6_MANUAL_VALIDATION_GUIDE_ES.md` |
| Symbolic Real OMR for Scanned PDF / Raster Images (POD-09) | `DEFERRED` | Preserved explicitly as visual-only; never fabricated |
