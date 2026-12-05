# GATE 6 — Track A Report: Universal Music Ingestion

**Project:** Bethesda Worship Studio  
**Milestone:** GATE 6 — Track A (`@bethesda/music-core`, Backend Adapters, Ingestion Routes, Frontend Upload)  
**Branch:** `feat/gate-6-universal-ingestion-audio-to-score`  
**Date:** 2026-12-04

---

## 1. Track A Root Fixes Implemented

### A1. Centralized Registry & Fail-Closed Signature Validation
- Added `SUPPORTED_FORMAT_REGISTRY` and `SupportedFormatDescriptor` to `packages/music-core/src/ingestion/validation.ts` (`export` re-exported through `packages/music-core/src/ingestion/index.ts`).
- `GET /api/v1/ingestion/formats` (`backend/src/interfaces/http/routes/ingestion.routes.ts`) returns `{ registryVersion: 'gate-6.0', formats: SUPPORTED_FORMAT_REGISTRY }`, synchronizing frontend accept filters and backend capabilities from a single source of truth.
- `IngestionValidator.isBinaryFilename()` identifies `.mid`, `.midi`, `.pdf`, `.png`, `.jpg`, `.jpeg`, `.webp`, `.tiff`, `.tif`, `.mp3`, `.wav`, `.m4a`, `.flac`.

### A2. End-to-End Binary-Safe MIDI Ingestion (`.mid` / `.midi`)
- **Fixed `UNSUPPORTED_FORMAT` Defect:**
  - `UnifiedMusicImporter` (`packages/music-core/src/ingestion/unified-importer.ts`) now registers `MidiImporter` and exposes `importBytes(bytes: Uint8Array, ...)`.
  - `IngestionService` (`packages/music-core/src/ingestion/ingestion-service.ts`) adds `importBinarySource(bytes, filename, options)` and updates `importBrowserFile(file)` to read binary `.mid`/`.midi` via `await file.arrayBuffer()` instead of destructive `await file.text()`.
  - `MidiIngestionAdapter` (`backend/src/domain/ingestion/adapters/midi/midi-adapter.ts`) now delegates directly to core `MidiImporter` rather than duplicating diverging parser logic, preserving MIDI channels, `isPercussion: true` (Channel 9/10), polyphonic `voiceIds`, tempo map, key signature, meter, `Rest` fillers, and mapping `'MIDI_UNMETERED_TIMELINE'` -> `'MISSING_TIME_SIGNATURE'` + `'UNMETERED_TIMELINE'` diagnostics cleanly.
  - `SongSourceFormatSchema` (`backend/src/interfaces/http/schemas/song.schemas.ts`) and `backend/src/domain/types.ts` include `'MIDI'`, `'TABLATURE'`, `'AUDIO'`, and `'LYRICS_ONLY'`.
  - `ConversionCenterWorkspace.tsx` handles case-insensitive `.mid`/`.midi`/`.aac`/audio detection and reads binary MIDI bytes without `TextDecoder` corruption.

### A3. TAB (`.tab`, `.ascii`) & Plain Lyrics (`.txt`) Ingestion
- Created `TxtLyricsImporter` (`packages/music-core/src/ingestion/txt/`) and registered it in `UnifiedMusicImporter` after `AsciiTabImporter` and `ChordProImporter`, so plain `.txt` files that do not match strict tablature (`TAB_STRING_PREFIX_RE`/`TAB_LINE_RE`) or ChordPro directives resolve cleanly to `TXT_LYRICS` with `metadata.unalignedLyrics`.
- Created backend adapter `TxtLyricsIngestionAdapter` (`backend/src/domain/ingestion/adapters/txt/`) and registered it inside `UniversalIngestionService` (`backend/src/application/universal-ingestion-service.ts`).
- Removed obsolete `"Fase 2B"` / `TABLATURE_INGESTION_UNSUPPORTED` messages in `ConversionCenterWorkspace.tsx` and added `.mid`, `.midi`, `.tab`, `.ascii`, `.txt` to `SourceFileUploader.tsx` `<input accept>`.

### A4. Multi-Part MusicXML Importer Upgrade
- Upgraded `MusicXmlImporter` (`packages/music-core/src/ingestion/musicxml/musicxml-importer.ts`) so documents containing multiple `<score-part>` / `<part>` elements import **every part** on the aligned measure timeline with distinct `InstrumentTrack` voice mappings instead of discarding `parts[1..n]`.

### A5. Honest Visual PDF / Image Handling & Ingestion Upload Wiring
- Wired `POST /api/v1/ingestion/upload` in `BethesdaApiClient` (`frontend/src/core/api/api-client.ts`) and preserved visual metadata (`storageKey`, `documentUrl`, `pageCount`) returned to `SourceFileUploader.tsx` and `MusicalWorkspace.tsx` rather than discarding metadata or forcing `'CHORD_PRO'`.

---

## 2. Automated Verification Coverage

- **`packages/music-core/src/__tests__/gate6-universal-ingestion-and-atril.test.ts`:**
  - Registry completeness (`MUSIC_XML`, `MIDI`, `CHORD_PRO`, `TABLATURE`, `TXT_LYRICS`, `PDF`, `IMAGE`, `AUDIO`).
  - Binary `.mid` polyphonic + percussion ingestion through `IngestionService.importBinarySource` with zero `0xFFFD` corruption.
  - `.txt` vs `.tab` discrimination (plain text -> `TXT_LYRICS` + `unalignedLyrics`; valid guitar tab -> `TABLATURE` with tuning & zero fabricated rhythms).
  - Multi-part MusicXML import (`2` `<part>` instruments -> separate track voice sets + clean export round-trip).
- Full cross-suite verification results recorded in `GATE_6_REGRESSION_AND_E2E_VERIFICATION_REPORT.md` (`14/14` core, `634/634` frontend, `830/830` backend suites passing).
