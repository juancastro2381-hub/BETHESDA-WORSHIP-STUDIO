# GATE 5 — Parallel Implementation Plan

**Baseline:** `main` @ `6b4cfec90086cff7f20d1796e03d862791575139`  
**Execution Model:** Two disjoint parallel tracks merged sequentially into `integration/gate-5-stabilization`

---

## 1. File Ownership & Non-Overlapping Track Matrix

| Deliverable / Workstream | Track & Branch | Owned Modules |
| :--- | :--- | :--- |
| **A1/A2:** Durable `visual_documents` + Anti-IDOR | **Track A** (`feat/gate-5a-security-hardening`) | `backend/src/repositories/visual-document-repository.ts`, `backend/src/application/document-service.ts`, `backend/src/interfaces/http/routes/document.routes.ts` |
| **A3:** Storage path containment + Base64 limits | **Track A** | `backend/src/domain/documents/document-storage-provider.ts`, `backend/src/domain/ingestion/source-storage-provider.ts` |
| **A4:** Python worker env allowlist | **Track A** | `backend/src/infrastructure/python-worker/python-audio-worker-bridge.ts` |
| **A5:** Audio recovery & delete RBAC hardening | **Track A** | `backend/src/interfaces/http/routes/audio.routes.ts` |
| **A6/A8:** Swagger production guard & migration/runtime separation | **Track A** | `backend/src/config/env.ts`, `backend/src/app.ts`, `backend/src/db/migrate.ts`, `backend/src/server.ts` |
| **A7:** Dependency security upgrades | **Track A** | `package-lock.json`, `backend/package.json`, `backend/src/interfaces/http/schemas/{song,user-preferences}.schemas.ts`, `backend/src/config/env.ts` |
| **A9:** Track A security tests & reports | **Track A** | `backend/src/__tests__/gate5-track-a-security.test.ts`, `docs/gate_5/GATE_5_*` (preflight + Track A docs) |
| **B1:** MIDI export tick double-counting fix | **Track B** (`feat/gate-5b-musical-pipeline-fidelity`) | `packages/music-core/src/conversion/exporters/midi-serializer.ts` |
| **B2:** Pure MIDI ingestion + ConversionEngine `STRUCTURED_MIDI` | **Track B** | `packages/music-core/src/ingestion/midi/midi-importer.ts`, `packages/music-core/src/ingestion/index.ts`, `packages/music-core/src/conversion/conversion-engine.ts` |
| **B3:** MusicXML minor-key round-trip normalization | **Track B** | `packages/music-core/src/conversion/exporters/musicxml-serializer.ts`, `packages/music-core/src/ingestion/musicxml/musicxml-importer.ts`, `frontend/src/core/rendering/musicxml-generator.ts` |
| **B4:** ASCII tablature ingestion + API registration | **Track B** | `packages/music-core/src/ingestion/validation.ts`, `backend/src/domain/ingestion/adapters/tablature/tablature-ingestion-adapter.ts`, `backend/src/application/universal-ingestion-service.ts`, `backend/src/interfaces/http/routes/ingestion.routes.ts`, `frontend/src/core/api/api-client.ts` |
| **B5:** Audio format & JS/Python parity (WebM rejected, ID3v2/MPEG-2 L2) | **Track B** | `packages/music-core/src/conversion/audio-signature.ts`, `workers/audio_worker/signature_inspector.py`, `backend/src/application/audio-service.ts` |
| **B6/B7:** Completion meter handling & Atril alignment | **Track B** | `backend/src/application/musical-content-completion-service.ts`, `frontend/src/core/rendering/leadsheet-dom-adapter.ts`, `frontend/src/components/workspace/reading-format-selector-component.ts` |
| **B-Tests:** Core, backend & Python musical parity tests | **Track B** | `packages/music-core/src/__tests__/gate5-track-b-musical-fidelity.test.ts`, `backend/src/__tests__/gate5-track-b-midi-tab-audio.test.ts`, `workers/audio_worker/tests/test_worker.py`, Track B reports |

## 2. Controlled Integration & Certification Sequence

1. **Track A** & **Track B** execute concurrently in isolated worktrees using dedicated disposable databases (`bethesda_worship_gate5a_tmp` and `bethesda_worship_gate5b_tmp`).
2. Create `integration/gate-5-stabilization` from `6b4cfec90086cff7f20d1796e03d862791575139` and merge Track A, then Track B.
3. Run complete post-integration certification (`npm ci`, `npm audit --json`, `typecheck`, `build`, Core, Frontend, Python, all 54+ sequential backend suites on `bethesda_worship_r2_cert_tmp`, and compiled `"test"`-path HTTP `200` production smoke check).
4. Execute **3 parallel independent read-only audits** (Security, Musical Functionality, Architecture & Regression).
5. Push branches and open **integration PR -> `main`** (unmerged) for Project Owner approval.
