# GATE 6 — Implementation Plan

**Project:** Bethesda Worship Studio  
**Branch:** `feat/gate-6-universal-ingestion-audio-to-score`  
**Baseline:** `dffb8418fe6ed5ba4e69963f9636d1813769d2e5`  
**Date:** 2026-12-04

---

## Phased Execution Order & Task Breakdown

### Phase 0 & 1 — Preflight, Architecture Decisions & Risk Register (Completed Before Code Edits)
- Deliver `GATE_6_PREFLIGHT_AND_BASELINE_REPORT.md`, `GATE_6_ARCHITECTURE_AND_TECHNOLOGY_DECISIONS.md`, `GATE_6_IMPLEMENTATION_PLAN.md`, and `GATE_6_RISK_AND_DEPENDENCY_REGISTER.md`.

### Phase 2 — Track A: Universal Ingestion & Format Compatibility
1. **A1 — Centralized Format Registry (`@bethesda/music-core`):**
   - Update `validation.ts` (`IngestionValidator`), `format-capabilities.ts`, `unified-importer.ts`, and `ingestion-service.ts` to unify extensions (`.musicxml`, `.xml`, `.mid`, `.midi`, `.chordpro`, `.pro`, `.crd`, `.tab`, `.ascii`, `.txt`, `.pdf`, `.png`, `.jpg`, `.jpeg`, `.webp`, `.tiff`, `.mp3`, `.wav`, `.m4a`, `.flac`), MIME types, magic bytes, structural checks, and limits.
2. **A2 — End-to-End MIDI Ingestion:**
   - Add `importBinarySource(Uint8Array)` & `Uint8Array`-aware `importBrowserFile(File)` to `IngestionService` and `UnifiedMusicImporter` (registering `MidiImporter`).
   - Refactor backend `MidiIngestionAdapter` (`midi-adapter.ts`) to delegate to core `MidiImporter` (preserving `channel`, `isPercussion`, polyphonic `voiceIds`, `TempoMap`, `KeySignature`, `TimeSignature`, `Rest` fillers).
   - Update `SongSourceFormatSchema` (`song.schemas.ts`), `ConversionJobService.mapCategoryToFormat`, `SourceFileUploader.tsx`, and `ConversionCenterWorkspace.tsx` (case-insensitive binary detection, zero `TextDecoder` corruption on MIDI).
3. **A3 — TAB & `.txt` Ingestion:**
   - Register `TxtLyricsImporter` in `music-core` + `UniversalIngestionService` so plain `.txt` lyrics work consistently with `FormatCapabilitiesEvaluator` without false TAB detection.
   - Fix `.tab` / `.ascii` / `.txt` UI `accept` filters, remove obsolete `TABLATURE_INGESTION_UNSUPPORTED` error text, and ensure unmeasured TAB maintains `rhythmicProvenance: 'NONE'` safely.
4. **A4 & A5 — MusicXML Multi-Part & PDF/Image Honesty:**
   - Upgrade `MusicXmlImporter` (`musicxml-importer.ts`) to import all `<score-part>`/`<part>` tracks into `CanonicalMusicPayload`.
   - Preserve `PDF_SCORE`/`IMAGE_SCORE` OMR deferred/visual-only transparency (no false claims of OMR notation recovery).
   - Wire `POST /api/v1/ingestion/upload` cleanly in `BethesdaApiClient`.

### Phase 3 — Track B: AI Audio-to-Score Conversion Engine (`workers/audio_worker` + `backend`)
1. **B1 — Local Worker Environment & Preprocessing:**
   - Provision isolated `C:\dev\bws-wt\gate6\workers\audio_worker\.venv` with `numpy`, `scipy`, `soundfile`, `librosa`, `onnxruntime`, `demucs`, `mido`, `faster-whisper`, `imageio-ffmpeg`, `pytest` + cached open-source Apache-2.0 `basic-pitch` `nmp.onnx` model & Demucs weights.
   - Enhance `audio_inspector.py` & `audio_analyzer.py` for silence ratio, clipping count/ratio, stereo balance/correlation, sample-rate/channel checks, and configurable duration/size bounds.
2. **B2 & B3 — Multi-Instrument Source Separation, Polyphonic Pitch & Drum Transcription:**
   - Integrate Demucs stem separation (`vocals`, `drums`, `bass`, `guitar`, `piano`, `other`) + `onnxruntime` Spotify Basic Pitch polyphonic MIDI extraction per tonal stem + percussion onset drum transcription (`channel 9`, `isPercussion: true`).
   - Replace STFT chroma with `librosa.chroma_cqt` + Viterbi/HMM extended chord + bass-inversion recognition, remove the `160`-measure truncation, and compute acoustic novelty section boundaries.
   - Return structured per-track note events, chords, beat/tempo map, quality & confidence breakdown, warnings, and per-stage progress telemetry.
3. **B4 & B5 — Valid Multi-Track MIDI & MusicXML Serialization + Round-Trip Verification:**
   - Upgrade `AudioTranscriptionService` (`audio-transcription-service.ts`) to materialize real multi-instrument `InstrumentTrack` + `Voice` layers in `CanonicalMusicPayload` cleanly (zero duplicate notes, `MidiExportGatekeeper` passing when notes exist).
   - Upgrade `CanonicalToMusicXmlSerializer` (`musicxml-serializer.ts`) for multi-part `<part-list>` / `<part id="P1..Pn">` serialization (`TREBLE`, `BASS`, `GRAND_STAFF`, `PERCUSSION` clefs).
   - Validate serialized MIDI and MusicXML by re-importing with `MidiImporter` and `MusicXmlImporter`.
4. **B6, B7 & B8 — Harmonic Analysis, Optional Local ASR Lyrics & Quality Review Workflow:**
   - Optional local `faster-whisper` ASR on separated vocal stem with per-word confidence (`AI_ASR_DRAFT`, `REVIEW_REQUIRED`, zero invented lyrics).
   - Structured `qualityReport` (analysis, melody, instrument, chord, tempo/beat, lyrics confidences, ambiguous spans, warnings) + additive DB migration `0022` + `pg-boss` async audio job / polling + CAS externalization.

### Phase 4 — Digital Atril & Conversion Center UX Integration
1. Upgrade `ProjectionService`, `MusicXmlGenerator`, `AlphaTexGenerator`, `OsmdAdapter`, `AlphaTabAdapter`, and `LeadSheetDomAdapter` so Digital Atril renders per-instrument parts, `Partitura`, `Cifrado con Letra`, `Letra Sola` (including `unalignedLyrics`), and `Tablatura` accurately.
2. Reconcile `InstrumentSelector` (`electric_bass` <-> `bass`, `drum_kit` <-> `drums`), `StandFormatCapabilityResolver` (`GRAND_STAFF`, `PERCUSSION_NOTATION`), and `VisualDocumentStand` PDF autoscroll viewport.
3. Fix `ConversionCenterWorkspace` server payload retrieval (`GET /conversion/jobs/:jobId/payload`), live audio progress polling, RBAC/offline button guards, `.aac` lowercase handling, Spanish status progression, human review controls, and reliable **"Abrir en Atril Digital"**.

### Phase 5 — Security, Regression & Real Audio (`El Dios de Lo Imposible.mp3`) Acceptance
1. Enforce anti-IDOR ownership checks across audio/conversion/draft routes, `omr_audit_history` immutability logging, and filtered SQL queries (`listDraftsBySongId`).
2. Add comprehensive unit, integration, round-trip, security, and real MP3 (`El Dios de Lo Imposible.mp3`) verification tests.
3. Run full regression suite on disposable DB (`bethesda_worship_gate6_cert_tmp`): `npm ci`, `typecheck`, `build`, `test:core`, `test:frontend`, Python `pytest`, and all backend sequential suites.

### Phase 6, 7 & 8 — Independent Audits, Spanish Manual Validation Guide & Open PR
1. Run 3 independent read-only auditors (`Security`, `Musical Functionality`, `Architecture & Regression`).
2. Author `GATE_6_MANUAL_VALIDATION_GUIDE_ES.md`, `GATE_6_FINAL_ACCEPTANCE_REPORT.md`, `GATE_6_PR_AND_MERGE_CHECKLIST.md`, and remaining reports under `docs/gate_6/`.
3. Push `feat/gate-6-universal-ingestion-audio-to-score` and open reviewable PR (never merging without explicit Project Owner authorization, preserving PR #12 and `main`).
