# GATE 6 — Database Integrity & Migration 0022 Report

**Project:** Bethesda Worship Studio  
**Milestone:** GATE 6  
**Branch:** `feat/gate-6-universal-ingestion-audio-to-score`  
**Date:** 2026-12-04

---

## 1. Historical Migration Immutability (`0000`–`0021`)

Verified via `git diff integration/gate-5-stabilization` across all historical SQL files (`0000`–`0021`) and Drizzle snapshots (`backend/src/db/migrations/meta/*snapshot*.json`):
- **Bytes changed:** `0` (`DIFF_LEN=0`). All historical migrations and snapshots remain byte-for-byte untouched.
- `_journal.json` cleanly appends entry `idx: 22` (`tag: "0022_gate6_audio_pipeline_and_draft_links"`, `version: "7"`, `when: 1794500000000`, `breakpoints: true`).

---

## 2. Additive Migration `0022_gate6_audio_pipeline_and_draft_links`

### Up Migration (`0022_gate6_audio_pipeline_and_draft_links.sql`)
- `omr_proposals`:
  - `ADD COLUMN IF NOT EXISTS "audio_asset_id" uuid REFERENCES "public"."audio_assets"("id") ON DELETE SET NULL`
  - `ADD COLUMN IF NOT EXISTS "song_id" uuid REFERENCES "public"."songs"("id") ON DELETE SET NULL`
  - `ADD COLUMN IF NOT EXISTS "cas_analysis_key" text`
  - `ADD COLUMN IF NOT EXISTS "quality_report" jsonb`
- Indexes created idempotently (`CREATE INDEX IF NOT EXISTS ... USING btree`):
  - `idx_omr_proposals_audio_asset_id` on `omr_proposals("audio_asset_id")`
  - `idx_omr_proposals_song_id` on `omr_proposals("song_id")`
  - `idx_audio_assets_song_checksum` on `audio_assets("song_id", "checksum_sha256")`

### Symmetric Down Migration (`0022_gate6_audio_pipeline_and_draft_links.down.sql`)
- Drops the three indexes and four columns cleanly in reverse dependency order (`DROP INDEX IF EXISTS` -> `ALTER TABLE ... DROP COLUMN IF EXISTS`).

### Drizzle ORM Schema Parity (`backend/src/db/schema.ts`)
- `audioAssets` (`L590`) defines `index('idx_audio_assets_song_checksum').on(table.songId, table.checksumSha256)`.
- `omrProposals` (`L996–1012`) defines `audioAssetId`, `songId`, `casAnalysisKey`, `qualityReport` plus `idx_omr_proposals_audio_asset_id` and `idx_omr_proposals_song_id`, while keeping `uniqueIndex('idx_omr_proposals_canonical_song_id')` intact for committed songs.

---

## 3. Primary & Disposable Database Safety

- All GATE 6 backend tests ran exclusively against disposable database **`bethesda_worship_r2_cert_tmp`**, guarded at test startup by `assertDisposableCertDatabaseUrl(...)` and `verifyLiveDisposableDatabaseIdentity(pool, ...)`.
- Pre/post row-count audits confirmed zero domain table mutations on primary databases `bethesda_worship_dev` and `bethesda_worship_test`.
- Non-superuser production smoke verification temporarily provisioned role `bethesda_smoke_runtime_tmp` (minimum privileges only, schema `public`), executed compiled `node dist/server.js`, received HTTP `200 OK` on `/api/v1/health`, and dropped the temporary role cleanly afterward.
