# GATE 5 Track B — Musical Pipeline Fidelity Stabilization Implementation Report

- **Branch:** `feat/gate-5b-musical-pipeline-fidelity`
- **Base Commit:** `6b4cfec`
- **Scope:** Track B (`B1`–`B7`) — Musical Pipeline Fidelity Stabilization inside `@bethesda/music-core`, `backend`, `frontend`, and `workers/audio_worker`.
- **Boundary Compliance:** Zero modifications to Track A files (`package-lock.json`, `backend/package.json`, `backend/src/config/env.ts`, `backend/src/app.ts`, `backend/src/server.ts`, `backend/src/db/*`, `document-service.ts`, `document.routes.ts`, `document-storage-provider.ts`, `source-storage-provider.ts`, `python-audio-worker-bridge.ts`, `audio.routes.ts`), zero historical migration changes (`0000`–`0021`), zero `POD-09` Real OMR activation, and strict browser/Node separation in `@bethesda/music-core`.

---

## Implemented Changes by Work Item (B1–B7)

### B1 — MIDI Export Tick Double-Counting Fix
- **File:** `packages/music-core/src/conversion/exporters/midi-serializer.ts`
- **Test Fixture Alignment:** `frontend/src/core/conversion/__tests__/fixtures.ts`
- **Details:**
  - `CanonicalToMidiSerializer.buildMusicTracks()` previously added `measureStart + note.startTick`, double-counting absolute ticks on measures `>= 2`.
  - Fixed to use `startTick = Math.round(note.startTick)` directly with non-negative/finite validation (`MIDI_INVALID_NOTE_TIMING`), preserving exact `durationTicks`.
  - Preserved multi-event tempo maps (`extractTempoEvents`), time signature changes (`0x58`), and key signature changes (`0x59`) across measures in `buildConductorTrack()`, sorted deterministically with non-negative delta times.
  - Preserved multi-track `InstrumentTrack` names, channels, and optional GM program metadata (`midiPrograms`), sorting simultaneous polyphonic notes deterministically by `tick -> priority (NoteOff=0 before NoteOn=2) -> channel -> pitch` and clamping delta times to `>= 0`.
  - Updated measure 2 events (`n_m2_1`, `r_m2_1`, `ch_m2_1`) in `frontend/src/core/conversion/__tests__/fixtures.ts` from relative `0`/`960` to canonical absolute ticks (`1920`/`2880`).

### B2 — Pure-TS MIDI Ingestion & Conversion Pipeline
- **Files:**
  - `packages/music-core/src/ingestion/midi/midi-importer.ts` (new, pure browser/Node-safe SMF parser & normalizer using `Uint8Array`, `DataView`, and `TextDecoder`)
  - `packages/music-core/src/ingestion/types.ts` (added `'MIDI'` to `ImportFormat`)
  - `packages/music-core/src/ingestion/index.ts` (re-exported `MidiImporter` and diagnostic helpers)
  - `packages/music-core/src/conversion/conversion-engine.ts` (wired `STRUCTURED_MIDI` binary branch in `convertSource()`)
- **Details:**
  - Implemented `MidiImporter` (supporting SMF Format 0, 1, and 2) preserving tracks, channels, GM program numbers, tempo events, time signatures, key signatures, absolute `startTick` in `CANONICAL_TPQN = 480`, `durationTicks`, simultaneous polyphonic chords (grouped by `chordId` and collision-free voice lanes), and cross-measure tied notes.
  - Added structured diagnostic helpers (`MIDI_DIAGNOSTIC_CODES`, `createMidiDiagnostic`) for unsupported/exceptional MIDI constructs (`MIDI_UNSUPPORTED_SYSEX`, `MIDI_UNSUPPORTED_PITCH_BEND`, `MIDI_UNSUPPORTED_CONTROLLER`, `MIDI_UNSUPPORTED_AFTERTOUCH`, `MIDI_UNMATCHED_NOTE_ON`, `MIDI_UNMATCHED_NOTE_OFF`, `MIDI_UNSUPPORTED_SMPTE_DIVISION`, `MIDI_MALFORMED_HEADER`, `MIDI_MALFORMED_VLQ`, `MIDI_INVALID_RUNNING_STATUS`, etc.) instead of silent discard.
  - Updated `ConversionEngine.convertSource()` so `STRUCTURED_MIDI` binary `Uint8Array` sources are parsed via `MidiImporter.importBytes()`, validated through `CanonicalModelValidator.validate()`, and routed through `convertPayload()` to `MUSIC_XML`, `MIDI`, `TABLATURE`, `CHORD_PRO`, and `LYRICS_ONLY`.
  - Verified `ConversionJobService` (`transpileDirect` and `createJob`) and `ConversionWorker.processJob()` execute MIDI conversion jobs end-to-end while keeping `MidiIngestionAdapter` and `universal-ingestion-phase1b*.test.ts` intact.

### B3 — MusicXML Minor-Key Round-Trip Fix
- **Files:**
  - `packages/music-core/src/conversion/exporters/musicxml-serializer.ts`
  - `frontend/src/core/rendering/utils/musicxml-generator.ts`
  - `packages/music-core/src/ingestion/musicxml/musicxml-importer.ts`
- **Details:**
  - Mapped `NATURAL_MINOR` to `<mode>minor</mode>` (and `MAJOR` to `<mode>major</mode>`) in both `CanonicalToMusicXmlSerializer` and `MusicXmlGenerator` (both score-level and measure-level `<key>` emission).
  - Updated `MusicXmlImporter` `<key><mode>` parsing to normalize `'minor'`, `'natural_minor'`, `'harmonic_minor'`, `'melodic_minor'`, and `'aeolian'` to `'NATURAL_MINOR'`, `'major'` and `'ionian'` to `'MAJOR'`, and emit an explicit `UNSUPPORTED_KEY_MODE` warning diagnostic for any other unsupported mode.

### B4 — ASCII Tablature Ingestion
- **Files:**
  - `packages/music-core/src/ingestion/validation.ts`
  - `packages/music-core/src/tablature/ascii-tab-importer.ts`
  - `packages/music-core/src/conversion/format-capabilities.ts`
  - `backend/src/domain/ingestion/adapters/tablature/tablature-ingestion-adapter.ts` (new)
  - `backend/src/application/universal-ingestion-service.ts`
  - `backend/src/interfaces/http/routes/ingestion.routes.ts`
  - `frontend/src/core/api/api-client.ts`
- **Details:**
  - Extended `IngestionValidator.detectFormat()` (and `AsciiTabImporter.canHandle()` / `FormatCapabilitiesEvaluator.detectSourceCategory()`) to detect `.tab` and `.ascii` extensions plus ASCII tablature staff/string-prefix patterns as `'TABLATURE'`, allowing `UnifiedMusicImporter` and `IngestionService` to ingest unmeasured tablature with `null` ticks preserved.
  - Added `TablatureIngestionAdapter` implementing `IIngestionAdapter` delegating to `AsciiTabImporter` from `@bethesda/music-core/tablature`, registered it in `UniversalIngestionService`, added `'TABLATURE'` to `IngestionUploadBodySchema` in `ingestion.routes.ts`, and expanded `BackendVersionItem.sourceFormat` (and `listVersions` item type) in `frontend/src/core/api/api-client.ts` to include `'MIDI' | 'TABLATURE' | 'AUDIO'`.

### B5 — Audio Format & Signature Consistency (Unified Policy — WebM Rejected)
- **Files:**
  - `backend/src/application/audio-service.ts`
  - `packages/music-core/src/conversion/audio-signature.ts`
  - `workers/audio_worker/signature_inspector.py`
- **Details:**
  - Removed `'audio/webm'` from `ALLOWED_MIME_TYPES`, `.webm` from `ALLOWED_AUDIO_EXTENSIONS`, and the EBML bypass in `validateAudioMagicBytes()` in `audio-service.ts`, routing all audio uploads through fail-closed `@bethesda/music-core/conversion` inspection (supporting strictly `MP3`, `WAV`, `FLAC`, `OGG`, `M4A`, `AAC`).
  - Defined explicit `MPEG2_L2` in `packages/music-core/src/conversion/audio-signature.ts` and `_MPEG2_BITRATES_L2` in `workers/audio_worker/signature_inspector.py`.
  - Updated `workers/audio_worker/signature_inspector.py` to fail closed immediately on non-audio `ftyp` brands (matching `audio-signature.ts`), support up to 4 chained ID3v2 tags with up to 256 zero bytes between tags/frame, and match scan bounds (`131072` bytes after ID3v2; `4096` bytes raw MP3 after up to `4096` leading zero bytes).

### B6 & B7 — Musical Fidelity & Reading Format Alignment
- **Files:**
  - `frontend/src/core/rendering/adapters/leadsheet-dom-adapter.ts`
  - `frontend/src/components/workspace/reading-format-selector-component.ts`
  - `backend/src/application/musical-content-completion-service.ts`
- **Details:**
  - Fixed measure `>= 2` chord-to-lyric alignment in `LeadSheetDomAdapter.convertViewToData()` by comparing measure-relative chord offset (`c.startTick - (measure.startTick ?? 0)`) against `lyr.tickOffset` cleanly without duplicating orphan tokens.
  - Updated `computeFormatDefinitions()` in `reading-format-selector-component.ts` so the `LYRICS_ONLY` local fallback evaluates `hasUnalignedLyrics` (`metadata.unalignedLyrics` / `lyricAlignmentStatus === 'UNALIGNED'`), aligning UI fallback availability with `StandFormatCapabilityResolver.evaluateLyricsOnly()`.
  - Updated `mergeImportedNotationIntoSong()`, `mergeChordsAndLyricsPreservingEvidence()`, and `applyLyricsCompletion()` in `musical-content-completion-service.ts` to preserve `timeSignature: null`, `durationTicks: null`, `startTick: null`, and `tickOffset: null` when neither base nor imported measures declare meter/timing, avoiding silent `4/4` / `1920` fabrication while retaining resolved meter when present.
