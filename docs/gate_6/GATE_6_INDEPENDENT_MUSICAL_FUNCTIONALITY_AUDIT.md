# GATE 6 — Independent Musical Functionality & Zero-Fabrication Audit Report

**Project:** Bethesda Worship Studio  
**Milestone:** GATE 6  
**Audited Worktree / Branch:** `C:\dev\bws-wt\gate6` (`feat/gate-6-universal-ingestion-audio-to-score` vs `integration/gate-5-stabilization`)  
**Auditor Role:** `GATE 6 Auditor 2 - Independent Musical Functionality Auditor` (Read-Only Subagent `3d7311d9`)  
**Audit Verdict at Inspection Time:** **`CONDITIONAL_PASS`** -> **All 4 Identified Contract Gaps Remediated Immediately & Re-Tested Post-Fix**

---

## 1. Verified Passing Subsystems (Independent Inspection)

1. **Track A — Binary-Safe MIDI, `.tab`/`.txt` Discrimination & Visual OMR Honesty:**
   - `MidiImporter` parses raw SMF `Uint8Array` bytes without UTF-8 loss (`\uFFFD` rejected as `MIDI_BINARY_CORRUPTED`); `UnifiedMusicImporter.importBytes` & `MidiIngestionAdapter` preserve raw binary flow.
   - `ChordProImporter` & `IngestionValidator` use strict chord-bracket matching so `.txt` section markers `[Coro]` / `[Final]` are never misclassified as ChordPro chords.
   - `VisualScoreIngestionAdapter` & `IngestionService` preserve PDF/images strictly as visual-only (`isVisualOnly: true`, `RECOGNITION_UNAVAILABLE` when `REAL_OMR_ENGINE_CONFIGURED !== 'true'`).
2. **Track B — Genuine Open-Source Local MIR Stack (`workers/audio_worker`) & Zero-Fabrication:**
   - Verified MIT Demucs `htdemucs_6s`, Apache-2.0 Basic Pitch `models/nmp.onnx` (`230,444` bytes on disk) via `onnxruntime`, `librosa` CQT harmonic/bass chroma + DP beat tracking, 7-quality x 12-pitch Viterbi HMM chord decoder + bass-stem slash inversions, checkerboard self-similarity novelty segmentation, spectral band drum transcription (`channel 9`, `isPercussion: true`), optional gated `faster-whisper` (`AI_ASR_DRAFT`, `requiresHumanReview: true`), and honest silence/noise rejection (`totalNotes = 0`, `chordTimeline = []`).
   - Verified `AudioTranscriptionService` beat-aligned gap-filling `Rest` synthesis, `chordId` polyphonic slot grouping, and mandatory MusicXML/MIDI round-trip validation.
3. **Track C — Multi-Part MusicXML, Track Projection & Conversion Center CAS Hydration:**
   - `CanonicalToMusicXmlSerializer` and `MusicXmlImporter` preserve all parts, MIDI percussion channel 10, F/percussion clefs, and non-duplicated `<harmony>`.
   - `ProjectionService.project` filters per-track voices cleanly; `ConversionCenterWorkspace` hydrates CAS payloads from `GET /api/v1/conversion/jobs/:jobId/payload` to enable **"Abrir en Atril Digital"**.

---

## 2. Independent Findings Reported & Targeted Remediations Applied

Every substantive integration finding raised by Auditor 2 was fixed cleanly immediately after receipt of the audit:

| Severity | Finding Raised by Auditor 2 | Root Location | Remediation Applied |
| :---: | :--- | :--- | :--- |
| Medium-High | `unalignedLyrics` type contract mismatch (`string` from `TxtLyricsImporter` vs `string[]` from `MusicalContentCompletionService`) | `projection-service.ts`, `stand-format-capabilities.ts`, `workspace-orchestrator.ts`, `reading-format-selector-component.ts` | Normalized all 4 consumers/evaluators cleanly to accept both `string` and `string[]` (`DerivedMusicalView.unalignedLyrics` + capability readiness), verified by new `Music-Core` Test 5. |
| Medium | `PERCUSSION_NOTATION` / `drums` missing from Atril format mapping and `<unpitched>` / unmetered `<duration>null</duration>` in `MusicXmlGenerator` | `MusicalWorkspace.tsx`, `reading-format-selector-component.ts`, `musicxml-generator.ts` | Added `'PERCUSSION_NOTATION'` mapping to `'SCORE'`/`'STAFF_NOTATION'`; updated `MusicXmlGenerator` to emit `<unpitched><display-step>/<display-octave>` for percussion clefs and safe fallback duration `1920` when `measure.durationTicks` is `null`. |
| Medium | `UniversalIngestionService` omitted `'TXT_LYRICS'` in `mapSourceTypeToFormat` and `prepareBufferAndMime` | `backend/src/application/universal-ingestion-service.ts:169-283` | Added explicit `case 'TXT_LYRICS': return 'TXT_LYRICS'` and default fallback filename `lyrics_<hash>.txt`. |
| Medium | `AudioTranscriptionService` omitted explicit `clef`, `channel`, and `isPercussion` when instantiating `InstrumentTrack` | `backend/src/application/audio-transcription-service.ts:1991-2011` | Explicitly populated `clef` (`'PERCUSSION'`, `'BASS'`, `'TREBLE'`), `isPercussion: true`, and `channel: 9` on percussion tracks. |
| Low | `.tab` files containing bracketed chord annotations (`[Am]`) could match ChordPro regex before extension check; dropzone text omitted `.tab`/`.txt` | `format-capabilities.ts:172-208`, `ConversionCenterWorkspace.tsx:1497` | Checked explicit `.tab`/`.ascii` extensions prior to loose `[Chord]` regex; updated dropzone helper text to explicitly list `.tab`, `.ascii`, and `.txt`. |

**Accepted Non-Blocking Architectural Notes:**
- Simultaneous polyphonic onset bucketing in `AudioTranscriptionService` (normalizing coincident start-tick note durations cleanly within a voice layer so `TemporalValidator` / `MidiExportGatekeeper` never triggers `SAME_VOICE_NOTE_COLLISION`).
- Local HuggingFace/Torch hub weight cache auto-fetch when host cache is cold (`local_only=False` default), documented in operational guide and Low hardening register.
