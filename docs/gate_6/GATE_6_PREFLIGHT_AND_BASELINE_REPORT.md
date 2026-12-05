# GATE 6 — Preflight & Baseline Report

**Project:** Bethesda Worship Studio  
**Milestone:** GATE 6 — Universal Music Ingestion, AI Audio-to-Score Conversion & Digital Atril Fidelity  
**Feature Branch:** `feat/gate-6-universal-ingestion-audio-to-score`  
**Verified Baseline Commit:** `dffb8418fe6ed5ba4e69963f9636d1813769d2e5` (`integration/gate-5-stabilization`, PR #12 `open`, `mergeable=True`)  
**Remote `origin/main`:** `6b4cfec90086cff7f20d1796e03d862791575139` (`protected: true`)  
**Date:** 2026-12-04

---

## 1. Git & Workspace Baseline

- `PR #12` (`integration/gate-5-stabilization` -> `main`) verified `state=open`, `merged=False`, `mergeable=True`, `head=dffb8418fe6ed5ba4e69963f9636d1813769d2e5`, `base=6b4cfec90086cff7f20d1796e03d862791575139`. Left completely untouched per Section 12.
- Dedicated isolated worktree provisioned at `C:\dev\bws-wt\gate6` on branch `feat/gate-6-universal-ingestion-audio-to-score` from `dffb8418fe6ed5ba4e69963f9636d1813769d2e5`.
- Clean workspace dependency install (`npm ci`) completed (`EXIT=0`, `187` packages, `@bethesda/music-core` built cleanly).
- Local PostgreSQL 18 (`127.0.0.1:5432`) verified running and accepting connections (`pg_isready` `EXIT=0`); historical migrations `0000`–`0021` intact.

### Hardware & Local Runtime Baseline
- **CPU:** Intel Core i5-12450H (12th Gen, `8` cores / `12` logical processors)
- **RAM:** `31.65 GB`
- **Free Disk (`C:`):** `167.44 GB`
- **GPU:** NVIDIA GeForce RTX 2050 (`4095 MB`) + Intel UHD Graphics
- **Node / npm:** Node `v24.12.0`, npm `11.6.2`
- **Python:** `Python 3.14.2` (`C:\Users\juanc\AppData\Local\Programs\Python\Python314\python.exe`). Note: `workers/audio_worker/.venv` was absent in the worktree (present only in root working dir with 4 baseline packages: `numpy`, `pydantic`, `imageio-ffmpeg`, `pytest`). System `python`/`ffprobe`/`ffmpeg` had no global `ffmpeg` binary or MIR packages (`librosa`, `scipy`, `demucs`, `onnxruntime`, etc.) installed.
- **User-Supplied Real Test Fixtures Verified on Disk:**
  - `C:\Users\juanc\Downloads\El Dios de Lo Imposible.mp3` (`6,682,677` bytes; FFmpeg probe: `00:04:38.37` = `278.37s`, MP3 `44100 Hz`, stereo, `192 kb/s`)
  - Benchmark MIDI: `C:\Users\juanc\Downloads\El_Dios_de_Lo_Imposible_converted_by_jukeblocks.mid` (`21,291` bytes, `MThd format=1 tracks=2 division=220`)
  - Local QA Pack (`Sistema musical - partituras/Nueva carpeta/`): `Tu_Luz_Me_Guiara.musicxml`, `Tu_Luz_Me_Guiara.pro`, `Tu_Luz_Me_Guiara_Guitarra.tab`, `Tu_Luz_Me_Guiara_Letra.txt`

---

## 2. Current Architecture & Existing Reusable Components

1. **Domain Core (`packages/music-core`):**
   - Canonical model (`CanonicalMusicPayload`, `Measure`, `Voice`, `Note`, `Rest`, `ChordEvent`, `LyricSyllable`, `InstrumentTrack`, `TempoMap`, `TemporalValidator`, `MidiExportGatekeeper`).
   - Importers & Parsers: `MidiImporter` (`packages/music-core/src/ingestion/midi/midi-importer.ts`), `MusicXmlImporter` (`musicxml/musicxml-importer.ts`), `ChordProImporter`, `AsciiTabImporter` / `AsciiTabParser` (`packages/music-core/src/tablature/`).
   - Conversion & Exporters: `ConversionEngine`, `FormatCapabilitiesEvaluator`, `CanonicalToMidiSerializer` (fixed in GATE 5 for absolute ticks), `CanonicalToMusicXmlSerializer`, `CanonicalToChordProSerializer`, `CanonicalToTablatureSerializer`, `CanonicalToLyricsSerializer`.
   - Projection & Stand Capabilities: `ProjectionService`, `InstrumentRegistry`, `TablatureCalculator`, `StandFormatCapabilityResolver`.
2. **Backend (`backend/src`):**
   - `AudioService` (RFC 7233 streaming, SHA-256 preservation, magic-byte validation, reconciliation), `AudioTranscriptionService` (draft persistence & approval workflow), `PythonAudioWorkerBridge` (sanitized allowlist env IPC), `ConversionJobService` + `ConversionWorker` (pg-boss leases + CAS artifact externalization), `UniversalIngestionService` + adapters, `MusicalContentCompletionService`.
3. **Python Audio Worker (`workers/audio_worker`):**
   - Versioned JSON-line IPC (`main.py`), `audio_inspector.py` + `signature_inspector.py` + FFmpeg bundled decoder, 10-stage DSP analyzer (`audio_analyzer.py`, currently mono `22,050 Hz` STFT/HPSS harmonic lead-sheet analyzer).
4. **Frontend (`frontend/src`):**
   - Public upload (`SourceFileUploader.tsx`), Conversion Center (`ConversionCenterWorkspace.tsx`), Digital Atril (`MusicalWorkspace.tsx`, `use-musical-workspace.ts`, `MusicStandController`, `OsmdAdapter`, `AlphaTabAdapter`, `LeadSheetDomAdapter`, `VisualDocumentStand`, `InstrumentSelector`, `ReadingFormatSelector`, `AutoscrollControl`).

---

## 3. Confirmed Defects (Root Causes Verified in Code)

### Defect 1 — Public MIDI Ingestion Fails with `UNSUPPORTED_FORMAT` & UTF-8 Corruption
- `frontend/src/components/workspace/SourceFileUploader.tsx:L60, L165, L296`: `<input accept>` omits `.mid`/`.midi`; `processFile` delegates to `ingestionService.importBrowserFile(file)`.
- `packages/music-core/src/ingestion/validation.ts:L27-57, L145-155`: `IngestionValidator.detectFormat` omits `.mid`/`.midi`, returning `'UNKNOWN'`, causing `validateSource()` to fail with `UNSUPPORTED_FORMAT`.
- `packages/music-core/src/ingestion/ingestion-service.ts:L215-217`: `importBrowserFile` calls `await file.text()`, corrupting binary MIDI bytes (`>= 0x80` -> `U+FFFD`).
- `packages/music-core/src/ingestion/unified-importer.ts:L18-24`: `UnifiedMusicImporter` does NOT register `MidiImporter` (and omits `.mid`/`.midi` in its unsupported error message). Consequently `POST /api/v1/songs/import` (`song.routes.ts:L73-83`) also fails for MIDI.
- `frontend/src/components/conversion/ConversionCenterWorkspace.tsx:L346-360, L908-918`: guest/offline conversion uses case-sensitive `.endsWith('.mid')` and decodes `Uint8Array` via `new TextDecoder().decode(fileRawBytes)` before passing text into `ConversionEngine.convertSource`, corrupting binary MIDI.
- `backend/src/domain/ingestion/adapters/midi/midi-adapter.ts:L160-205, L336-341`: diverges from core `MidiImporter`, omits `channel`/`isPercussion` on `InstrumentTrack` and `Rest` fillers, triggering `TEMPORAL_VOICE_GAP` in `MidiExportGatekeeper`. Also `SongSourceFormatSchema` (`backend/src/interfaces/http/schemas/song.schemas.ts:L9`) omits `'MIDI'`, `'TABLATURE'`, `'AUDIO'`, `'LYRICS_ONLY'`.

### Defect 2 — TAB & `.txt` Ingestion Inconsistencies
- `SourceFileUploader.tsx:L296` omits `.tab`/`.ascii`; `ConversionCenterWorkspace.tsx:L1325` omits `.tab`/`.ascii`/`.txt`; `ConversionCenterWorkspace.tsx:L1107, L1187-1197` still shows obsolete `TABLATURE_INGESTION_UNSUPPORTED` messages despite GATE 5 adapter implementation.
- **`.txt` Contradiction:** `FormatCapabilitiesEvaluator` classifies `.txt` as `TXT_LYRICS` with `canConvert: true`, yet `UnifiedMusicImporter` (`unified-importer.ts:L18-24`), `IngestionValidator`, `ConversionEngine` (`TXT_LYRICS -> UnifiedMusicImporter`), and `UniversalIngestionService` have **no plain-text `.txt` / lyrics importer**, causing deterministic `UNSUPPORTED_FORMAT` failure.
- `ConversionJobService.mapCategoryToFormat` (`conversion-job-service.ts:L757-761`) maps `TABLATURE` and `MIDI` to `'INTERNAL'`.
- `StandFormatCapabilityResolver` vs `FormatEvaluator`: `FormatEvaluator` (`format-evaluator.ts:L194-206`) advertises chord-only sheets as `TABLATURE` ("Diagramas de Acordes"), conflicting with zero-fabrication rules in `music-core`.

### Defect 3 — MP3 Audio Conversion Produces Only Mono Lead-Sheet Chords (Zero Multi-Instrument Transcription)
- `workers/audio_worker/audio_analyzer.py:L267-295, L704-760`: mixes audio to mono (`-ac 1 -ar 22050`), performs zero stem/source separation, and gates note extraction on `monophonic_salience >= 0.62 and polyphony_index <= 0.42` (line `742`).
- Any real polyphonic full-band worship recording (including `El Dios de Lo Imposible.mp3`) yields `totalNotesDetected = 0`, `noteExtractionStatus = "AMBIGUOUS"|"UNSUPPORTED"`, `MIDI = NOT_GENERATABLE`, `TABLATURE = NOT_GENERATABLE`, and `MUSIC_XML = HARMONIC_LEAD_SHEET_ONLY` (chord symbols only, 0 notes).
- Even solo audio extracts only 1 quantized `argmax` FFT bin per beat (`quarter` note) with zero polyphony, zero drum/percussion mapping, hardcoded 8-bar sections (line `968-1011`), a `160`-measure cap (line `698`), no HMM/Viterbi decoding, and no ASR vocal lyrics support.
- `AudioTranscriptionService.analyzeAndTranscribeAudioAsset` runs synchronously inline inside `POST /audio/:id/analyze` (`90s` timeout, no pg-boss async queueing, no live progress polling in `ConversionCenterWorkspace.tsx`).

### Defect 4 — Conversion Outputs Do Not Reliably Reach Digital Atril
- `ConversionWorker` (`conversion-worker.ts:L1530-1542`) externalizes `canonicalPayload` and output files to CAS (`canonicalStorageKey`, `outputStorageKey`) and omits inline `canonicalPayload` / `data` from `job.errorDetails`.
- `ConversionCenterWorkspace.tsx:L769-798` polls `details.canonicalPayload` and `details.data` (both `undefined` on server jobs), so `exportResult.canonicalPayload` is missing and **"Abrir en Atril Digital" (`L2948`) never appears** for authenticated server conversion jobs.
- `MusicalWorkspace.tsx:L735-738` hardcodes `format: 'CHORD_PRO'` and clears `persistedMeta = null`; `SourceFileUploader.tsx:L106` discards `importVisualDocumentSong` response metadata; `POST /api/v1/ingestion/upload` (`ingestion.routes.ts`) is completely unwired from `BethesdaApiClient`.

### Defect 5 — Multi-Instrument Notation & Digital Atril Rendering Gaps
- `MusicXmlImporter` (`musicxml-importer.ts:L141`) builds `instrumentTracks` then parses **only `parts[0]`** (`const primaryPart = parts[0]!`).
- `ProjectionService` (`projection-service.ts:L125`) calls `measure.getAllNotes()` directly instead of filtering by the selected `InstrumentTrack`'s `voiceIds` (`canonicalMusic.getTrackEvents`), blending all tracks/percussion into one stave.
- `CanonicalToMusicXmlSerializer` (`musicxml-serializer.ts:L120-127`), `MusicXmlGenerator` (`musicxml-generator.ts:L67-75`), and `AlphaTexGenerator` (`alphatex-generator.ts:L17-48`) hardcode a single part/track (`P1` / single `\track`).
- `InstrumentSelector.tsx:L45-54` requests `'electric_bass'` and `'drum_kit'` while `InstrumentRegistry` registers `'bass'` and `'drums'` — silently hiding bass and drum pills. `StandFormatCapabilityResolver` and `MusicStandController` omit `'GRAND_STAFF'` and `'PERCUSSION_NOTATION'`.
- `workspace-orchestrator.ts:L220` and `LeadSheetDomAdapter` fail to render `metadata.unalignedLyrics` when selecting `LYRICS_ONLY`.
- `VisualDocumentStand.tsx:L487-503` renders PDFs inside an `<iframe>`, breaking `useAutoscroll` (`scrollHeight - clientHeight <= 2` immediately marks autoscroll `COMPLETED`).

### Defect 6 — Security, RBAC & Data Bloat Findings Identified in Preflight
- **Missing Ownership/Tenant Anti-IDOR on Audio & Audio Drafts:** `audio.routes.ts` endpoints (`GET /songs/:songId/audio`, `GET /audio/:id*`, `GET /audio/:id/drafts*`, `GET /songs/:songId/audio-drafts`, `GET .../export/:format`) only verify `songs:read` with no ownership/creator check; `listDraftsBySongId` (`audio-transcription-service.ts:L611-626`) executes an unfiltered `SELECT * FROM omr_proposals`.
- **RBAC Mismatches:** `ConversionCenterWorkspace.tsx` checks only `!user` instead of `!isReadOnlyOffline` and role permissions; `.aac` is missing from `isBinaryFormat` (`L346-359`).
- **Immutability & Bloat:** `omr_audit_history` is unused by `AudioTranscriptionService`, `audit_logs` inserts swallow errors (`.catch(() => {})`), and full `canonicalPayload` + `targets` are duplicated inline in `omr_proposals.raw_payload` / `background_jobs.error_details` instead of CAS externalization.

---

## 4. Database Impact Assessment

- Migrations `0000`–`0021` MUST remain unmodified byte-for-byte.
- Existing `background_jobs` (`AUDIO_TRANSCRIPTION` / `CONVERSION`), `omr_proposals`, `omr_proposal_measures`, `omr_audit_history`, `audio_assets`, `songs`, `song_versions`, and `song_sources` cover nearly all persistence needs.
- **Minimal Additive Migration (`0022_gate6_audio_pipeline_and_draft_links.sql` + `.down.sql`):**
  - Add nullable indexed foreign keys `audio_asset_id` (`REFERENCES audio_assets(id) ON DELETE SET NULL`), `song_id` (`REFERENCES songs(id) ON DELETE SET NULL`), and `cas_analysis_key` / `quality_report` metadata on `omr_proposals` so audio draft queries are strictly indexed/owner-scoped without unbounded table scans or JSONB TOAST bloat (while preserving `canonical_song_id` unique index semantics for committed songs).

---

## 5. Acceptance Criteria Baseline

1. Unified Format Registry across Core, Backend, `SourceFileUploader`, and `ConversionCenterWorkspace` with signature + structural validation.
2. End-to-end MIDI (multitrack, velocity, tempo, key, meter, percussion) and TAB (tuning, frets, polyphony, section markers, no fabricated rhythm) ingestion & Atril display.
3. Genuine open-source multi-instrument local AI audio-to-score conversion (`Demucs` + `Basic Pitch ONNX` + `librosa/scipy` CQT/HMM/beat tracking + drum onset mapping + optional local `faster-whisper` ASR) tested against real MP3 `El Dios de Lo Imposible.mp3`.
4. Multi-part MusicXML import/export, track-filtered `ProjectionService`, Digital Atril instrument/reading modes, and PDF autoscroll fix.
5. Full security preservation (anti-IDOR, safe paths, sanitized worker env, RBAC, immutable audits), complete regression (`npm ci`, `typecheck`, `build`, Core, Frontend, Python, 54+ backend sequential suites on disposable DB), 3 independent read-only audits (`PASS`), and Spanish manual validation guide.
