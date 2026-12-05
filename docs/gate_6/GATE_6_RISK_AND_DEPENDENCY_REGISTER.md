# GATE 6 — Risk and Dependency Register

**Project:** Bethesda Worship Studio  
**Milestone:** GATE 6  
**Branch:** `feat/gate-6-universal-ingestion-audio-to-score`  
**Date:** 2026-12-04

---

| ID | Risk / Dependency | Severity | Impact | Mitigation Strategy |
| :--- | :--- | :---: | :--- | :--- |
| R-01 | `basic-pitch==0.4.0` PyPI metadata requires `tensorflow<2.15.1` on Python >=3.11 (broken on Python 3.14) | High | Pip install fails or forces Python downgrade | Use Spotify Basic Pitch's Apache-2.0 `nmp.onnx` model via `onnxruntime 1.32.0` + SciPy/NumPy DSP note extraction; zero TF bloat, full Python 3.14 support. |
| R-02 | Demucs stem separation CPU runtime (~25–90s on full 4.5-min song) exceeding current `90s` worker IPC timeout | High | Worker kills active transcription mid-song | Increase bounded `ANALYZE_AUDIO` timeout to configurable limit (`300s` default / bounded by audio duration), emit granular `PROGRESS` lines per stage/stem, run asynchronously via `pg-boss` / polling. |
| R-03 | ML model weight availability (`htdemucs` / `nmp.onnx` / Whisper) in offline tests or CI runners | Medium | Tests fail if network unavailable | Cache verified open-source weights cleanly in local model cache; unit tests supply synthetic/mocked ONNX or fast deterministic DSP tests while real MP3 E2E runs with verified local weights and explicit capability flags. |
| R-04 | `MidiExportGatekeeper` rejecting polyphonic / gapped extracted tracks | High | MIDI export blocked after transcription | Use `MidiImporter` / gap-filling `Rest` synthesis + `Voice` lane partitioning per simultaneous note onset in `AudioTranscriptionService` and `MidiIngestionAdapter`, followed by mandatory serialize -> re-import verification. |
| R-05 | Multi-part MusicXML breaking single-part OSMD / frontend tests | High | Regressions in existing MusicXML tests | Preserve single-part default output structure when only 1 part exists (`P1`) and update `MusicXmlImporter`, `ProjectionService`, and `CanonicalToMusicXmlSerializer` cleanly with backward-compatible multi-part support verified against existing fixtures. |
| R-06 | Audio route IDOR / RBAC leaks & PostgreSQL TOAST bloat | High | Cross-user exposure of private drafts & DB growth | Enforce creator/admin authorization on audio/draft endpoints, add indexed `audio_asset_id`/`song_id` columns via additive migration `0022`, externalize heavy JSON artifacts to CAS storage. |
| R-07 | Binary MIDI `.mid` corruption via UTF-8 `TextDecoder` / `file.text()` | High | `UNSUPPORTED_FORMAT` or corrupted tracks | Route binary formats strictly through `Uint8Array` / `ArrayBuffer` across `IngestionService`, `ConversionCenterWorkspace`, and `SourceFileUploader`. |
| R-08 | Fabricated notes, chords, drum parts, or lyrics in low-confidence audio | Critical | Violates core Zero-Fabrication rule | Preserve stem/note/chord/ASR confidence metrics (`DETECTED`, `ESTIMATED`, `AMBIGUOUS`, `UNSUPPORTED`); emit empty tracks rather than hallucinating silent stems or fake lyrics. |
| R-09 | Unintended interference with GATE 5 PR #12 or `main` | Critical | Repository governance breach | Execute exclusively inside worktree `C:\dev\bws-wt\gate6` on `feat/gate-6-universal-ingestion-audio-to-score`; never modify `main`, PR #12, or migrations `0000`–`0021`. |
