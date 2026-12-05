# GATE 6 — Independent Security Audit Report

**Project:** Bethesda Worship Studio  
**Milestone:** GATE 6  
**Audited Worktree / Branch:** `C:\dev\bws-wt\gate6` (`feat/gate-6-universal-ingestion-audio-to-score` vs `integration/gate-5-stabilization`)  
**Auditor Role:** `GATE 6 Auditor 1 - Independent Security Auditor` (Read-Only Subagent `253b424f`)  
**Audit Posture:** Strict read-only inspection; zero files modified; zero database mutations.  
**Verdict:** **`PASS`** (0 Critical, 0 High, 0 Medium; 4 Low hardening observations)

---

## 1. Verified Security Controls

1. **Anti-IDOR & Ownership Isolation (`audio-transcription-service.ts`):**
   - `updateDraft` (`L921–960`): Enforces role allowlist (`WORSHIP_LEADER`, `ADMIN`, `SUPER_ADMIN`, `MUSICIAN`), validates `audioId` ↔ `proposalId` association, blocks mutation of `COMMITTED` drafts, and restricts `MUSICIAN` edits strictly to owner (`proposalRow.userId === user.id || asset.uploadedByUserId === user.id`), returning `403 Forbidden` otherwise.
   - `getAudioJobStatus` (`L765–794`): Scopes lookup to `jobType = 'AUDIO_TRANSCRIPTION'` and enforces `isPrivileged || job.userId === user.id`.
   - `listDraftsBySongId` (`L833–878`): Uses parameterized Drizzle ORM (`eq`, `inArray`, `or`) with secondary `songId` matching to prevent cross-song leakage across identical audio hashes.
2. **RBAC & Publishing Boundaries:**
   - `reviewDraftDecision` (`L1144–1266`) and `approveAndPublishDraft` (`L1272–1638`) require `['WORSHIP_LEADER', 'ADMIN', 'SUPER_ADMIN']` (blocking `MUSICIAN` and `VIEWER` with `403`), validate target song consistency, and record immutable audit rows in `omr_audit_history` inside `db.transaction` (`CREATE_PROPOSAL`, `UPDATE_MEASURE`, `APPROVE_PROPOSAL` / `REJECT_PROPOSAL` / `FLAG_MEASURE`, `COMMIT_TO_SONG`).
   - `GET /api/v1/audio/jobs/:jobId` (`audio.routes.ts:889–907`) enforces `songs:read` + UUID validation (`AudioJobIdParamSchema`).
   - `GET /api/v1/conversion/jobs/:jobId/payload` (`conversion.routes.ts:339–389`) enforces `songs:read`, owner/admin checks via `conversionService.getJob`, `LocalFileSystemStorageProvider.resolveSafePath` containment, and `job.prunedAt` lifecycle checks.
3. **Worker Process & Secret Isolation (`python-audio-worker-bridge.ts`):**
   - `buildSanitizedWorkerEnv` (`L27–83`) excludes all application secrets (`JWT_SECRET`, `COOKIE_SECRET`, `DATABASE_URL`, `STORAGE_SIGNING_SECRET`), passing only minimal Windows OS/PATH/FFmpeg/OpenMP/Torch cache variables (`OMP_NUM_THREADS=4`, `MKL_NUM_THREADS=4`).
   - Enforces null-byte rejection, URI prefix rejection, `SHA256_HEX_RE` validation, distinct source/derivative path enforcement, array-only spawn (`shell: false`), and bounded timeouts with process termination.
4. **Python Worker Sandbox & Resource Bounds (`workers/audio_worker/*.py`):**
   - Pydantic `WorkerRequest` validation, `shell=False` subprocess execution for bundled `imageio-ffmpeg`, `MAX_AUDIO_BYTES = 50 MiB`, `MAX_DURATION_SECONDS = 900`, `MAX_ANALYSIS_DURATION_SECONDS = 420`, batched ONNX windows, bounded CPU threads (`torch.set_num_threads`), and zero outbound commercial SaaS APIs.
5. **Fail-Closed Ingestion Validation & DOM XSS Prevention:**
   - Magic-byte checks in `packages/music-core/src/ingestion/validation.ts` (`MThd`, `%PDF`, PNG/JPEG/TIFF/WEBP, audio signatures), XML XXE pattern blocking, and strict DOM APIs (`createElement`, `textContent`, `replaceChildren`) with zero `innerHTML` / `dangerouslySetInnerHTML` across `frontend/src`.
6. **Repository Secret & Artifact Hygiene:**
   - `.venv/`, `models/`, `cache/`, `.env`, and `backend/storage/**` confirmed excluded by `.gitignore` and absent from `git ls-files`.

---

## 2. Independent Low-Severity Observations (Non-Blocking)

| ID | Location | Observation | Recommended Follow-Up |
| :--- | :--- | :--- | :--- |
| SEC-L1 | `audio-transcription-service.ts:799–915, 1644–1669`; `audio.routes.ts:909–970, 1052–1080` | `listDraftsByAudioAsset`, `listDraftsBySongId`, `getDraftById`, and `exportDraftArtifact` rely on route `songs:read` without filtering unapproved (`reviewStatus !== 'COMMITTED'`) drafts by creator/admin ownership. | Enforce `isPrivileged || row.userId === user.id || asset.uploadedByUserId === user.id` for non-`COMMITTED` draft reads/exports in next hardening pass. |
| SEC-L2 | `audio_analyzer.py:1913`, `lyrics_asr.py:100–106`, `stem_separator.py:108–113` | Cold HuggingFace/PyTorch caches trigger local-cache fallback downloads when weights are absent on disk. | Support `local_only=True` env toggle for strict air-gapped deployments. |
| SEC-L3 | `conversion.routes.ts:224, 241, 258, 275, 344, 398` | `:jobId` parameter cast without Zod `.uuid()` schema causes invalid strings to trigger `22P02` -> HTTP `500` instead of `400`. | Apply `z.object({ jobId: z.string().uuid() })` param schema consistently. |
| SEC-L4 | `audio-transcription-service.ts:681–683, 812–821` | `listDraftsByAudioAsset` filters by `sourceHash` in SQL then filters `audioAssetId` in JS; `enqueueAudioAnalysisJob` lacks a concurrent Demucs execution semaphore. | Query `eq(omrProposals.audioAssetId, audioId)` directly and cap concurrent async Demucs workers. |
