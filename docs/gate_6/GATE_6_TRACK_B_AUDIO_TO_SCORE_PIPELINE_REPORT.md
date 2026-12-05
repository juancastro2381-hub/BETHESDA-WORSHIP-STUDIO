# GATE 6 — Track B Report: Local Open-Source AI Audio-to-Score Pipeline

**Project:** Bethesda Worship Studio  
**Milestone:** GATE 6 — Track B (`workers/audio_worker`, `PythonAudioWorkerBridge`, `AudioTranscriptionService`, `audio.routes.ts`)  
**Branch:** `feat/gate-6-universal-ingestion-audio-to-score`  
**Date:** 2026-12-04

---

## 1. Local Open-Source MIR Engine (`workers/audio_worker`)

All audio analysis executes **100% locally** using free, open-source Python libraries inside `workers/audio_worker/.venv` with zero external commercial APIs or paid dependencies.

### Stack Inventory Verified in `.venv`
| Library | Installed Version | Role in Pipeline | License |
| :--- | :---: | :--- | :--- |
| `torch` / `torchaudio` | `2.15.0` / `2.11.1` | Demucs tensor runtime (`CPU`, bounded OpenMP threads) | BSD-3-Clause |
| `demucs` | `4.1.0` | `htdemucs_6s` 6-stem source separation (`vocals`, `drums`, `bass`, `guitar`, `piano`, `other`) | MIT |
| `onnxruntime` | `1.32.0` | Spotify Basic Pitch `nmp.onnx` neural multi-pitch & onset inference (`CPUExecutionProvider`) | MIT (runtime) / Apache-2.0 (`nmp.onnx`) |
| `librosa` | `1.0.1` | CQT harmonic/bass chroma (`chroma_cqt`), dynamic programming beat tracking, structural novelty | ISC |
| `scipy` / `numpy` | `1.18.1` / `2.5.5` | Signal processing, Viterbi HMM chord decoding, hysteresis note decoding | BSD-3-Clause |
| `soundfile` / `imageio-ffmpeg` | `0.14.0` / `0.8.2` | Out-of-process FFmpeg decoding (`44100 Hz` stereo) + lossless WAV IO | BSD-3 / GPLv3 subprocess |
| `mido` | `1.3.3` | Standard MIDI structural inspection & validation | MIT |
| `faster-whisper` / `ctranslate2` | `1.2.1` / `4.9.2` | Optional local ASR vocal lyrics draft (`AI_ASR_DRAFT`, `REVIEW_REQUIRED`) | MIT |

---

## 2. Pipeline Architecture (`ws-audio-02-v2.0`)

1. **Decoding & Signal Telemetry (`audio_analyzer.py`):**
   - Decodes stereo `44,100 Hz` WAV via bundled `imageio-ffmpeg` subprocess (`_decode_stereo_44100_with_ffmpeg`) with path validation and zero shell interpolation.
   - Measures exact `clippingSampleCount` and `silenceRatio` for transparent input quality reporting.
2. **Tempo, Beat Grid, Key & Viterbi HMM Harmony:**
   - Computes dynamic programming beat tracking + CQT harmonic/bass chroma.
   - Runs Viterbi HMM chord transition decoding over major, minor, 7th (`7`, `m7`, `maj7`), `sus2`, `sus4`, `dim`, `aug`, and bass-inversion slash chords (`C/E`, `G/B`), removing the old `160`-measure truncation cap (bounded safely up to `600` measures / `420s`).
   - Computes acoustic novelty structural segmentation (`Sección A`, `Sección B`, etc.) with 8-bar minimum peak spacing on `>= 32`-bar recordings.
3. **Stem Separation (`stem_separator.py`):**
   - Loads cached local `htdemucs_6s` weights cleanly with explicit `torch.hub.set_dir(str(_MODELS_CACHE_DIR / "hub"))`.
   - Applies strict stereo / minimum-duration (`>= 12s`) / `separationMode` policy so short or mono synthetic test fixtures preserve exact WS-AUDIO-01 contracts without stalling.
4. **Polyphonic Neural Transcription (`basic_pitch_onnx.py`):**
   - Runs Apache-2.0 Basic Pitch `nmp.onnx` (`serving_default_input_2:0 [B, 43844, 1]` -> `StatefulPartitionedCall:1` notes `[B, 172, 88]`, `StatefulPartitionedCall:2` onsets `[B, 172, 88]`).
   - Enforces stem-specific physical pitch ranges (`STEM_MIDI_RANGES`), hysteresis note activation decoding, and 16th-note beat-grid quantization.
5. **Percussion Stem Transcription (`percussion_transcriber.py`):**
   - Analyzes separated `drums` stem using frequency-band spectral energy (kick `35–110 Hz`, snare `180–450 Hz` + mid crack, hi-hat/cymbal `>= 5 kHz`) mapped strictly to GM Drum MIDI Channel `9` (`isPercussion: true`). Zero output emitted on silent stems.
6. **Optional Local Vocal ASR (`lyrics_asr.py`):**
   - Runs `faster-whisper` only on isolated `vocals` when explicitly enabled and cached; labels every line `AI_ASR_DRAFT` with `requiresHumanReview: true` and marks low-confidence spans rather than fabricating lyrics.
7. **Structured Quality Report:**
   - Emits `qualityReport` containing tempo/beat stability, harmonic confidence, per-stem RMS activity & pitch plausibility, `overallConfidence`, and honest target feasibility flags (`LYRICS_ONLY` stays `NOT_GENERATABLE` / `generatable: false` when ASR is absent or inconclusive).

---

## 3. Backend Bridge, Service, Canonical Materialization & Async API

### Worker Bridge (`backend/src/infrastructure/python-worker/python-audio-worker-bridge.ts`)
- Preserves sanitized zero-secret subprocess env allowlist (`gate5-track-a-security.test.ts` A4 certified) while adding strictly non-sensitive Windows OS/BLAS variables (`SYSTEMDRIVE`, `OS`, `PROCESSOR_ARCHITECTURE`, `NUMBER_OF_PROCESSORS`, `OMP_NUM_THREADS=4`, `MKL_NUM_THREADS=4`, `KMP_DUPLICATE_LIB_OK=TRUE`, `TORCH_HOME`) required by PyTorch on Windows.
- Extends IPC timeout (`360000 ms` bounded) and typed parsing for `tracks`, `qualityReport`, `asrLyrics`, `clippingSampleCount`, `silenceRatio`, and `separationModel`.

### Service & Canonical Materialization (`backend/src/application/audio-transcription-service.ts`)
- **Async Execution & Progress:** Adds `enqueueAudioAnalysisJob`, `runPrecreatedJob` (reusing a single `background_jobs` row with live stage `onProgress`), and `getAudioJobStatus`.
- **Multi-Track Canonical Assembly:** Maps extracted tracks into valid `InstrumentTrack` + `Voice` instances; groups simultaneous polyphonic note onsets onto shared `chordId` slots and synthesizes explicit `Rest` fillers for tick gaps so `TemporalValidator` and `MidiExportGatekeeper` pass cleanly without `SAME_VOICE_NOTE_COLLISION` or `TEMPORAL_VOICE_GAP`.
- **Round-Trip Verification:** Validates serialized MIDI and multi-part MusicXML via `MidiImporter` and `MusicXmlImporter` before marking exports ready.
- **Endpoints (`backend/src/interfaces/http/routes/audio.routes.ts`):** Adds `async`, `separationMode`, `enableLyricsAsr`, `languageHint` request validation on analysis endpoints and `GET /api/v1/audio/jobs/:jobId`.
