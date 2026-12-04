# GATE 5 — Independent Musical Functionality Audit Report

**Audit Role:** Auditor 2 — Independent Musical Functionality Auditor (`43ed591c-4b2b-40d5-8468-c3fd294d5c7c`)  
**Audited Worktree / Branch:** `integration/gate-5-stabilization`  
**Audited Commit SHA:** `e4175cbc5e6927de4c0546f5172d45b5820ed7fa`  
**Audit Method:** Strict read-only inspection (zero files or DBs modified)

---

## Verdict: **PASS**

---

## 1. Audited Musical Capabilities (B1–B7)

| Item | Audited Files & Verified Musical Integrity |
| :--- | :--- |
| **B1 — MIDI Export Absolute Tick Contract** | `packages/music-core/src/conversion/exporters/midi-serializer.ts` (`269`, `366–397`, `418–447`): uses absolute `Math.round(note.startTick)` with zero `measureStart` double-counting, emits Conductor Track 0 events (name, tempo `0x51`, meter `0x58`, key `0x59` with `mi=1` for `NATURAL_MINOR`), sorts NoteOff (`priority: 0`) before NoteOn (`priority: 2`) by `tick -> priority -> channel -> pitch`, clamps delta `>= 0`, and enforces `MidiExportGatekeeper`. |
| **B2 — Pure-TS MIDI Ingestion & Conversion** | `packages/music-core/src/ingestion/midi/midi-importer.ts` (`1–38`, `307–396`, `538–593`, `666–707`, `1136–1252`): browser/Node pure (`Uint8Array`, `DataView`, `TextDecoder`; zero `node:*`/`Buffer`), parses SMF format/ticks/programs/tempo/meter/key/polyphony/ties/rests, reports structured `MIDI_DIAGNOSTIC_CODES` (SysEx, pitch bend, controllers, aftertouch, SMPTE, unmatched note on/off). `packages/music-core/src/conversion/conversion-engine.ts` (`41–150`) converts `STRUCTURED_MIDI` binary inputs end-to-end without UTF-8 corruption. |
| **B3 — MusicXML Minor-Key Round-Trip** | `musicxml-serializer.ts` (`158–162`) and `musicxml-generator.ts` (`10–12`, `95`, `103`) emit `<mode>minor</mode>` for `NATURAL_MINOR`. `musicxml-importer.ts` (`200–222`) normalizes `minor`, `natural_minor`, `harmonic_minor`, `melodic_minor`, `aeolian` -> `'NATURAL_MINOR'`, `major`/`ionian` -> `'MAJOR'`, and emits `UNSUPPORTED_KEY_MODE` warnings otherwise. |
| **B4 — ASCII Tablature Ingestion** | `validation.ts` (`41–43`, `77–82`, `152`) recognizes `.tab`/`.ascii` & tab staves as `'TABLATURE'`. `ascii-tab-parser.ts` and `ascii-tab-importer.ts` preserve `null` timing (`isUnmetered: true`) and `resolvedPitch: null` on muted/unpitched events without fabrication. `TablatureIngestionAdapter` (`tablature-ingestion-adapter.ts:23–117`), `UniversalIngestionService` (`71`, `185`), `ingestion.routes.ts:34`, and `api-client.ts:73,315` wire `'TABLATURE'` end-to-end. |
| **B5 — Unified JS/Python/Backend Audio Policy** | `audio-signature.ts`, `workers/audio_worker/signature_inspector.py`, and `audio-service.ts` consistently reject `audio/webm`/`.webm` fail-closed, reject non-audio `ftyp` brands immediately without raw MPEG fallthrough, handle up to 4 chained ID3v2 tags + zero-byte padding + `131072` scan parity, and separate explicit `MPEG2_L2` / `_MPEG2_BITRATES_L2` tables. |
| **B6 & B7 — Musical Fidelity & Real OMR Deferral** | `leadsheet-dom-adapter.ts` aligns measure >= 2 chords cleanly using measure-relative offset `c.startTick - measureStartTick`; `reading-format-selector-component.ts` aligns local `LYRICS_ONLY` availability with `metadata.unalignedLyrics`; `musical-content-completion-service.ts` preserves `null` meter/ticks on unmetered songs. **Real OMR (`POD-09`) confirmed inactive/deferred** (`omr.routes.ts:204-205`, `omr-provider.ts:136-242`, `visual-score-adapter.ts:124-150`). |
| **Test Suite Inspection** | `packages/music-core/src/__tests__/gate5-track-b-musical-fidelity.test.ts`, `backend/src/__tests__/gate5-track-b-midi-tab-audio.test.ts`, `workers/audio_worker/tests/test_worker.py`, `leadsheet-dom-adapter.test.ts`, and `reading-format-selector.test.ts` all verify B1–B7 invariants. |

## 2. Non-Blocking Musical Notes & Limitations

1. **Dual MIDI Parser Boundary (Non-Blocking):** `ConversionEngine` / `ConversionJobService` / `ConversionWorker` use `@bethesda/music-core` pure-TS `MidiImporter`, while `UniversalIngestionService` still routes through backend `MidiIngestionAdapter`. Both parse canonical `480` TPQN SMF cleanly; unifying `MidiIngestionAdapter` onto `MidiImporter` is an optional future simplification.
2. **Unmeasured Tablature to MIDI Guardrail (Intentional By Design):** Unmeasured tabs (`rhythmicProvenance === 'NONE'`) stay blocked from MIDI export by `MidiExportGatekeeper` / `FormatCapabilitiesEvaluator` to avoid inventing timing.
