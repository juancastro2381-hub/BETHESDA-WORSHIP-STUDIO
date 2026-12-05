# GATE 6 — Track B Benchmark, Real MP3 Telemetry & Epistemic Limitations Report

**Project:** Bethesda Worship Studio  
**Milestone:** GATE 6  
**Benchmark Fixture:** `C:\Users\juanc\Downloads\El Dios de Lo Imposible.mp3` (`6,682,677` bytes, `278.371s`, `44,100 Hz` stereo MP3)  
**Date:** 2026-12-04

---

## 1. Benchmark Execution Results (Real Full-Length Worship Recording)

Executed end-to-end locally through `workers/audio_worker/audio_analyzer.py` (`ws-audio-02-v2.0`, Demucs `htdemucs_6s` + Basic Pitch `nmp.onnx` + `librosa` CQT/HMM + spectral drum onset detector, ASR disabled by default):

### 1.1 Global Musical Extraction Metrics
| Metric | Verified Worker Output |
| :--- | :--- |
| Duration | `278.371 s` (`4m 38.37s`) |
| Estimated Tempo (BPM) | `129` (`129.2` exact floating estimate) |
| Time Signature | `4/4` |
| Detected Musical Key | `G MAJOR` |
| Measures Materialized | `151` (previously capped at `160` or empty lead sheet, now dynamically aligned to detected beats) |
| Chords Extracted | `166` harmonic events |
| Sample Chord Sequence (first 8) | `['G', 'G', 'Em', 'Em', 'C', 'C', 'D', 'D']` |
| Overall Analysis Confidence | `0.731` |
| `LYRICS_ONLY` Target Status | `generatable: false` (Zero fabricated lyrics when ASR is off/unconfirmed) |

### 1.2 Multi-Instrument Stem Separation & Event Counts (`htdemucs_6s` + `nmp.onnx` / Drum Onset)
| Track ID | Separated Stem | Transcription Engine | Extracted Musical Events | MIDI Channel / Flag |
| :--- | :--- | :--- | :---: | :--- |
| `track_vocals` | `vocals` | Basic Pitch `nmp.onnx` (`VOCAL_MIDI_RANGE`) | `945` | Melodic channel |
| `track_guitar` | `guitar` | Basic Pitch `nmp.onnx` (`GUITAR_MIDI_RANGE`) | `2,541` | Melodic channel |
| `track_piano` | `piano` | Basic Pitch `nmp.onnx` (`PIANO_MIDI_RANGE`) | `929` | Melodic channel |
| `track_bass` | `bass` | Basic Pitch `nmp.onnx` (`BASS_MIDI_RANGE`) | `1,133` | Melodic channel |
| `track_other` | `other` | Basic Pitch `nmp.onnx` | `2,066` | Melodic channel (explicitly labeled as residual mix) |
| `track_drums` | `drums` | `percussion_transcriber.py` (spectral bands) | `1,755` | Channel `9` (`isPercussion: true`) |
| **Total Extracted Multi-Track Events** | **6 Stems** | **Local Open-Source Stack** | **`9,369` events** | Validated for MusicXML & SMF MIDI export |

### 1.3 Isolated Synthetic Triad Benchmark (`test_basic_pitch_onnx_polyphonic_triad_and_quantization`)
- Input: Synthesized A-major triad (`A4=440 Hz`, `C#5=554.37 Hz`, `E5=659.25 Hz`, `t=0.25s..2.0s`).
- Output: Detected MIDI pitches `{69, 73, 76}` quantized cleanly to `[('A4', 240, 1440), ('C#5', 240, 1440), ('E5', 240, 1440)]` (`duration=1440` ticks = dotted-half / exact grid quantization).

---

## 2. Epistemic Honesty & Known MIR Limitations

Per the Bethesda Worship Studio Zero-Fabrication policy:
1. **Polyphonic Audio Transcription Is Probabilistic (`DRAFT_READY` / `REVIEW_REQUIRED`), Never Ground Truth:**
   - Heavy reverb, stacked electric guitars/synths, cymbal wash (`other` / `guitar` stems), or backing vocals can still cause harmonic bleed or octave/grace-note artifacts (`945`–`2,541` events across a 4.5-minute mix). Every audio-derived track enters `REVIEW_REQUIRED` for musician inspection and approval rather than masquerading as human engraving.
2. **Optional Lyrics ASR (`faster-whisper`) vs Singing Phonetics:**
   - Singing voice with dense band accompaniment produces higher word error rates than speech; therefore ASR is optional (`enableLyricsAsr`), strictly isolated on the `vocals` stem, labeled `AI_ASR_DRAFT`, marked `[?]` below confidence threshold, and never emits lyrics when disabled (`LYRICS_ONLY.generatable === false`).
3. **Unlabeled Sections (`Sección A`, `Sección B`, ...):**
   - Acoustic self-similarity novelty detects structural shifts honestly without guessing liturgical names (`Coro`, `Puente`) unsupported by aligned lyrics.
4. **CPU Latency Considerations:**
   - `htdemucs_6s` separation + 5-stem ONNX inference on a full `278s` stereo song takes tens of seconds on laptop CPU (`i5-12450H`). Asynchronous `pg-boss` job execution + live progress polling keeps the UI responsive and non-blocking.
