# GATE 6 — Digital Atril & Conversion Center UX Integration Report

**Project:** Bethesda Worship Studio  
**Milestone:** GATE 6  
**Branch:** `feat/gate-6-universal-ingestion-audio-to-score`  
**Date:** 2026-12-04

---

## 1. Track-Aware Projection & Multi-Instrument Reading Flow

1. **Multi-Part MusicXML & Serializer Upgrades:**
   - `MusicXmlImporter` (`packages/music-core/src/ingestion/musicxml/musicxml-importer.ts`) imports all `<score-part>` / `<part>` elements into separate `InstrumentTrack` definitions mapped by `voiceIds` on a unified measure timeline.
   - `CanonicalToMusicXmlSerializer` (`packages/music-core/src/conversion/exporters/musicxml-serializer.ts`) emits complete `<part-list>` and `<part id="P1..Pn">` sections (allocating MIDI channel 10 on percussion parts, assigning lyrics to `VOCALS` or primary part, and emitting `<harmony>` without duplication).
2. **Track-Filtered `ProjectionService` (`packages/music-core/src/projection/projection-service.ts`):**
   - Resolves `allowedVoiceIds` by matching selected `InstrumentProfile` against `canonicalMusic.instrumentTracks` (`isPercussion`, `family`, `track.id`), excluding drum/percussion channels (`channel === 9`) from melodic instruments when projecting multi-track arrangements.
3. **Unaligned Plain-Text Lyrics (`unalignedLyrics`) Support:**
   - `DerivedMusicalView` (`packages/music-core/src/projection/derived-musical-view.ts`) exposes optional `unalignedLyrics?: string`.
   - `ProjectionService.project()` propagates `metadata.unalignedLyrics` onto the view.
   - `workspace-orchestrator.ts` checks `unalignedLyrics` when determining `hasLyrics` eligibility for `LYRICS_ONLY`.
   - `LeadSheetDomAdapter` (`frontend/src/core/rendering/adapters/leadsheet-dom-adapter.ts`) renders `.bethesda-lyrics-only-lines` cleanly via DOM APIs (`createElement`, `textContent`) when `measures` contain no aligned syllable tokens in `LYRICS_ONLY` mode — zero `innerHTML`.
4. **Instrument & Stand Capability Reconciliation:**
   - `InstrumentSelector.tsx` aligns quick-pill IDs with `InstrumentRegistry` (`bass`, `drums`, `lead_vocal`, `acoustic_guitar`, `acoustic_piano`, `alto_sax`) so bass and drums are directly selectable.
   - `StandFormatCapabilityResolver` (`packages/music-core/src/capabilities/stand-format-capabilities.ts`) and `MusicStandController` support `GRAND_STAFF` and `PERCUSSION_NOTATION` alongside `STANDARD_NOTATION`, `CHORDS`, `LYRICS`, and `TABLATURE`.
5. **Visual PDF Autoscroll Viewport Fix (`VisualDocumentStand.tsx`):**
   - Wrapped PDF `<iframe>` elements inside `.visual-pdf-scroll-wrapper` with explicit computed height (`CONTINUOUS`: `Math.max(1, totalPages) * 1050px`; single-page: `1020px`) inside `.visual-document-viewport` so `useAutoscroll` detects genuine scrollable height cleanly.

---

## 2. Conversion Center -> Digital Atril End-to-End Integration

1. **CAS Payload Hydration (`GET /api/v1/conversion/jobs/:jobId/payload`):**
   - Added endpoint in `backend/src/interfaces/http/routes/conversion.routes.ts` (`L339-389`) guarded by `authGuard.requirePermission('songs:read', true)` + strict owner/admin check via `conversionService.getJob(jobId, user)` and `prunedAt` / CAS storage checks.
   - `ConversionCenterWorkspace.tsx` hydrates `canonicalPayload` and output text/binary payload from `/conversion/jobs/:jobId/payload`, enabling **"Abrir en Atril Digital"** consistently for authenticated server jobs just as in offline mode.
2. **Async Audio Job Polling & Review UI (`ConversionCenterWorkspace.tsx` + `BethesdaApiClient`):**
   - Added `startAsyncAudioAnalysis`, `getAudioJobStatus`, `getAudioDraft`, and DTO types (`AudioJobStatusDTO`, `AudioQualityReportDTO`, `AudioAsrLyricsDTO`) in `frontend/src/core/api/api-client.ts`.
   - Displays Spanish workflow states, per-instrument `qualityReport` cards, explicit `AI_ASR_DRAFT` review warning banner when lyrics ASR is active, and RBAC guards (`isReadOnlyOffline` / `VIEWER` disabled actions).
   - Removed stale `"Fase 2B"` / `TABLATURE_INGESTION_UNSUPPORTED` messages for `.tab` and audio formats.
3. **Upload Ingestion Client Wiring (`SourceFileUploader.tsx` & `MusicalWorkspace.tsx`):**
   - Added `.mid`, `.midi`, `.tab`, `.ascii`, `.txt` to `<input accept>`.
   - Preserves visual metadata (`storageKey`, `documentUrl`, `pageCount`, `format`) rather than discarding metadata or forcing `'CHORD_PRO'`.
