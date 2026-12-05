# GATE 6 — Architecture and Technology Decisions

**Project:** Bethesda Worship Studio  
**Milestone:** GATE 6  
**Branch:** `feat/gate-6-universal-ingestion-audio-to-score`  
**Date:** 2026-12-04

---

## 1. Decision Record Summary

| Decision ID | Area | Chosen Technology / Pattern | License | Cost | Python 3.14 Windows Viability |
| :--- | :--- | :--- | :--- | :--- | :--- |
| ADR-01 | Source Separation (Stems) | **Demucs `htdemucs_6s` / `htdemucs`** (`demucs==4.1.0` + `torch`) | MIT | Free / Local | Verified (`demucs 4.1.0`, `torch` cp314 wheel) |
| ADR-02 | Polyphonic Audio-to-MIDI | **Spotify Basic Pitch `nmp.onnx`** executed via **`onnxruntime`** + SciPy/NumPy DSP decoding | Apache-2.0 | Free / Local | Verified (`onnxruntime 1.32.0`, avoids broken TF<2.15 constraint on Py 3.14) |
| ADR-03 | MIR Signal & Harmonic Analysis | **`librosa` + `scipy` + `soundfile` + `numpy`** (CQT chroma, dynamic beat tracker, HMM/Viterbi chord decoder, novelty sections) | ISC / BSD-3-Clause | Free / Local | Verified (`librosa 1.0.1`, `scipy 1.18.1`, `soundfile 0.14.0`) |
| ADR-04 | Drums / Percussion Extraction | Multi-band spectral onset + decay/centroid classifier mapped to GM Drum MIDI Channel 10 (`isPercussion: true`) | Internal / Apache-BSD deps | Free / Local | Pure NumPy/Librosa DSP |
| ADR-05 | Optional Vocal Lyrics Transcription | **Optional Local `faster-whisper`** (`tiny`/`base`) on separated `vocals` stem, strictly gated & labeled `AI_ASR_DRAFT` (`REVIEW_REQUIRED`) | MIT | Free / Local | Verified (`faster-whisper 1.2.1`, `ctranslate2 4.9.2`) |
| ADR-06 | Audio Decoding & Container Probe | **`imageio-ffmpeg`** bundled FFmpeg subprocess (non-linked GPLv3 process isolation) | BSD-2 wrapper / GPLv3 CLI | Free / Local | Verified in repo (WS-AUDIO-01) |
| ADR-07 | Async Audio Conversion Execution | `pg-boss` `AUDIO_TRANSCRIPTION` job + live frontend polling + CAS output externalization (`GET /jobs/:id/payload`) | Internal / PostgreSQL | Free / Local | Reuses hardened GATE 4/5 infrastructure |
| ADR-08 | Canonical Format & Multi-Track Parity | Single Registry in `@bethesda/music-core` + `UnifiedMusicImporter` binary support (`MidiImporter`, `TxtLyricsImporter`) + multi-part MusicXML/Projection | Internal | Free | Zero browser/Node leakage into core |

---

## 2. Detailed Justification for Open-Source Audio-to-Score Stack

### 2.1 Why Basic Pitch via `onnxruntime` (instead of `pip install basic-pitch`)
- `basic-pitch==0.4.0` on PyPI specifies `tensorflow<2.15.1; python_version >= "3.11"`. TensorFlow 2.15 does not ship wheels for **Python 3.14.2**, causing `pip install basic-pitch` to fail on this environment.
- Spotify's `basic-pitch` is **Apache-2.0 licensed** and already includes the pre-trained **`nmp.onnx` (~17 MB)** weights designed specifically for `onnxruntime` CPU/DirectML inference without TensorFlow.
- Running `nmp.onnx` through `onnxruntime` (`1.32.0`) + `numpy`/`scipy`/`librosa` achieves:
  - Identical neural multi-pitch, onset, and frame activation predictions per stem (`vocals`, `guitar`, `piano`, `bass`, `other`).
  - Zero TensorFlow dependency weight (~1.5 GB avoided) and deterministic CPU execution (<3–10s per stem on the Intel Core i5-12450H).
  - Transparent capability downgrade (clear `UNAVAILABLE` / explicit DSP fallback status if the model asset is absent on a minimal CI host, never fabricating notes).

### 2.2 Why Demucs (`htdemucs_6s` with `htdemucs` 4-stem option)
- `htdemucs_6s` natively separates **6 musical stems**: `vocals`, `drums`, `bass`, `guitar`, `piano`, `other` — matching Bethesda Worship Studio's exact target worship band arrangement (Lead Vocal, Guitar, Bass, Piano/Keys, Drums).
- Runs 100% offline/locally after one-time model weight cache download (HuggingFace/TorchHub official MIT release).
- Paired with bounded duration (`<= 420s`), memory/thread caps (`OMP_NUM_THREADS`), timeout management, and cancellation inside the worker bridge, plus optional `separationMode: 'AUTO' | 'FAST_DSP'`.
- **Epistemic Integrity:** Instrument confidence per track is computed from stem RMS activity ratio, spectral occupancy, and pitch-range plausibility (e.g., bass `28..67` MIDI, vocal `48..84`, guitar `40..88`, piano `21..108`). Ambiguous energy in `other` is labeled explicitly rather than assigned false certainty.

### 2.3 Harmonic, Beat, Structure & Percussion Layers
- Replace fixed-width STFT chroma (`audio_analyzer.py`) with **Constant-Q Transform (`librosa.cqt` / `chroma_cqt`)** + **true Viterbi / HMM transition decoding** supporting triads, 7ths (`7`, `m7`, `maj7`), `sus2`, `sus4`, `dim`, `aug`, and **bass-chroma slash inversions (`C/E`, `G/B`)**.
- Remove the arbitrary `160`-measure hard truncation in `_recognize_chords_and_measures` (bounded instead by `MAX_ANALYSIS_DURATION_SECONDS = 420s` / `MAX_MEASURES = 512`).
- Replace hardcoded `phrase_len = 8` sections (`Intro/Verso/Coro`) with **CQT/MFCC self-similarity structural boundary detection** (`librosa.segment.agglomerative`), assigning neutral structural markers (`Sección A`, `Sección B`, etc.) with novelty confidence scores so section labels are evidence-grounded rather than invented.
- Percussion transcription extracts kick (`35..110 Hz`), snare (`180..450 Hz` + mid crack), and hi-hat/cymbal (`>= 5 kHz`) onset impulses quantized to the beat grid on MIDI channel `9` (`isPercussion: true`).

### 2.4 Optional Local Lyrics Processing (`faster-whisper`)
- Disabled from inventing lyrics: when an audio conversion includes an isolated vocal stem **and** the local CTranslate2 `faster-whisper` model is enabled/cached, ASR transcribes vocal phrases with per-word probability scores (`avgWordConfidence`), strictly attaching `lyricsSource: 'AI_ASR_DRAFT'`, marking low-confidence phrases as `[?]`, and requiring explicit human confirmation before approval. When disabled/unavailable or confidence `< 0.35`, `LYRICS_ONLY` remains honestly marked for human entry.

---

## 3. Unified Ingestion & Conversion Architecture

1. **Authoritative Format Registry (`packages/music-core/src/conversion/format-capabilities.ts` & `ingestion/validation.ts`):**
   - Consolidate extensions, MIME types, magic-byte inspection (`MThd`, `%PDF`, PNG/JPEG/TIFF/WEBP, MP3/WAV/FLAC/M4A/OGG), text structural detectors (`MusicXML`, `ChordPro`, strict `ASCII Tablature`, `TXT_LYRICS`), and size limits (`5 MiB` structured text/MIDI, `15 MiB` documents/images, `50 MiB` audio).
   - Provide `IngestionService.importBinarySource(bytes, filename, options)` and fix `importBrowserFile(file)` so binary `.mid`/`.midi` reads via `file.arrayBuffer()`, PDF/IMAGE uses `isVisualDoc`, and text files (`.musicxml`, `.xml`, `.chordpro`, `.pro`, `.crd`, `.tab`, `.ascii`, `.txt`) preserve UTF-8 without corruption.
   - Register `MidiImporter` and new `TxtLyricsImporter` inside `UnifiedMusicImporter`.
   - Unify backend `MidiIngestionAdapter` (`midi-adapter.ts`) to delegate directly to `@bethesda/music-core`'s `MidiImporter` so channel, percussion, voices, and Rest fillers always satisfy `MidiExportGatekeeper`.
   - Align `SongSourceFormatSchema` (`song.schemas.ts`) and `ConversionJobService.mapCategoryToFormat` to support `MIDI`, `TABLATURE`, `AUDIO`, `LYRICS_ONLY`.

2. **Server Conversion & Audio Job Payload Retrieval (`ConversionCenterWorkspace` <-> Backend):**
   - Expose `GET /api/v1/conversion/jobs/:jobId/payload` (owner/RBAC checked) returning CAS-externalized `canonicalPayload` JSON + preview text/metadata so **Abrir en Atril Digital** and preview panels work identically for authenticated server jobs and offline conversions.
   - Support async queued audio transcription (`POST /api/v1/audio/:id/analyze` with async job option + `GET /api/v1/audio/jobs/:jobId`) alongside synchronous test compatibility, giving Conversion Center real stage telemetry (`UPLOADED` -> `VALIDATED` -> `QUEUED` -> `PROCESSING` -> `REVIEW_REQUIRED` -> `APPROVED`).

---

## 4. Multi-Instrument Digital Atril & Persistence Architecture

1. **Multi-Part MusicXML & Projection:**
   - Update `MusicXmlImporter` to import **all `<score-part>` / `<part>` elements** (preserving every `<part>`'s notes/voices mapped cleanly into distinct `InstrumentTrack` voice IDs, synced on master measure timeline).
   - Update `ProjectionService.project()` to filter each measure's notes/rests using `canonicalMusic.getTrackEvents(selectedTrack.id)` when matching track voice IDs exist (falling back cleanly only when single-track / no track match).
   - Update `CanonicalToMusicXmlSerializer`, `MusicXmlGenerator`, and `AlphaTexGenerator` to serialize multi-part MusicXML (`<part-list>` / `<part id="P1">..`) and multi-track AlphaTex cleanly, including Bass clef (`F/4`), Grand Staff (`<staves>2</staves>`), and Percussion clef (`percussion`) without forcing drum MIDI pitches into treble clef.
   - Align `InstrumentSelector`, `InstrumentRegistry` (`bass` / `electric_bass` alias, `drums` / `drum_kit` alias, `guitar_7` / `bass_5`), `StandFormatCapabilityResolver` (`GRAND_STAFF`, `PERCUSSION_NOTATION`), `computeFormatDefinitions` (chord-only `CHORD_CHART` support + `unalignedLyrics` support in `LeadSheetDomAdapter`), and `VisualDocumentStand` (scrollable viewport wrapper fixing PDF autoscroll).

2. **Database & Security Controls:**
   - Additive migration `0022_gate6_audio_pipeline_and_draft_links.sql` (preserving `0000`–`0021`): adds nullable indexed `audio_asset_id`, `song_id`, `cas_analysis_key`, and `quality_report` JSONB on `omr_proposals` + indexes on `audio_assets(song_id, checksum_sha256)`.
   - Enforce owner/tenant checks (`createdByUserId` / `uploadedByUserId` / `ADMIN` / `SUPER_ADMIN`) on all `/audio/*`, `/audio-drafts/*`, `/conversion/jobs/*`, and `/ingestion/*` routes.
   - Persist `omr_audit_history` entries on draft creation/edit/review/approval and stop swallowing `audit_logs` failures.
