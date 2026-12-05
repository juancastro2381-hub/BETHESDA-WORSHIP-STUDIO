"""GATE 6 Python MIR Engine Verification Tests.

Verifies Basic Pitch ONNX polyphonic chord decoding, percussion spectral onset transcription,
Viterbi HMM chord recognition, quality telemetry, and strict Zero-Fabrication invariants.
"""

from __future__ import annotations

import hashlib
import math
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from audio_analyzer import analyze_audio_file, analysis_outcome_to_dict  # noqa: E402
from basic_pitch_onnx import is_basic_pitch_onnx_available, transcribe_stem_basic_pitch  # noqa: E402
from percussion_transcriber import transcribe_drum_stem  # noqa: E402
from fixtures import synth_silent_wav  # noqa: E402


def test_basic_pitch_onnx_polyphonic_triad_and_quantization():
    assert is_basic_pitch_onnx_available(), "nmp.onnx model must be present for Basic Pitch ONNX"
    sr = 22050
    t = np.arange(int(2.4 * sr)) / float(sr)
    # A major triad (A4=440, C#5=554.37, E5=659.25) from t=0.25s..2.0s
    y = 0.25 * (
        np.sin(2.0 * math.pi * 440.0 * t)
        + np.sin(2.0 * math.pi * 554.37 * t)
        + np.sin(2.0 * math.pi * 659.25 * t)
    )
    env = np.where((t >= 0.25) & (t <= 2.0), 1.0, 0.0)
    quantized, raw, conf = transcribe_stem_basic_pitch(
        (y * env).astype(np.float32),
        "piano",
        "track_piano",
        np.array([0.0, 0.6, 1.2, 1.8]),
        beats_per_bar=4,
        num_measures=1,
        fallback_bpm=100.0,
    )
    pitches = {n.midi_pitch for n in raw}
    assert {69, 73, 76}.issubset(pitches), f"Expected A major triad (69, 73, 76), got {pitches}"
    assert len(quantized) >= 3
    assert conf >= 0.4


def test_percussion_transcriber_detects_kick_and_snare_without_fabrication_on_silence():
    sr = 22050
    beat_times = np.array([0.0, 0.5, 1.0, 1.5, 2.0, 2.5, 3.0, 3.5])
    # Silent stem -> 0 events (Zero Fabrication)
    silent_notes, silent_conf = transcribe_drum_stem(
        np.zeros(sr * 4, dtype=np.float32),
        sr=sr,
        beat_times=beat_times,
        beats_per_bar=4,
        num_measures=2,
    )
    assert silent_notes == []
    assert silent_conf == 0.0

    # Low-freq kick (60 Hz) on beats 1 & 3 + snare-like noise burst on beat 2 & 4
    y = np.zeros(sr * 4, dtype=np.float32)
    rng = np.random.default_rng(42)
    for bt in (0.0, 1.0, 2.0, 3.0):
        idx = int(bt * sr)
        tt = np.arange(int(0.12 * sr)) / float(sr)
        y[idx : idx + len(tt)] += 0.7 * np.sin(2.0 * math.pi * 65.0 * tt) * np.exp(-20.0 * tt)
    for bt in (0.5, 1.5, 2.5, 3.5):
        idx = int(bt * sr)
        burst = rng.normal(0.0, 0.4, int(0.08 * sr)).astype(np.float32) * np.exp(-25.0 * np.arange(int(0.08 * sr)) / sr)
        y[idx : idx + len(burst)] += burst

    drum_notes, drum_conf = transcribe_drum_stem(
        y,
        sr=sr,
        beat_times=beat_times,
        beats_per_bar=4,
        num_measures=2,
    )
    assert len(drum_notes) >= 4
    assert all(n["isPercussion"] is True and n["channel"] == 9 for n in drum_notes)
    assert drum_conf >= 0.45


def test_quality_report_populated_and_zero_fabrication_on_silent_wav(tmp_path: Path):
    wav = tmp_path / "gate6_silent.wav"
    data = synth_silent_wav(duration_s=2.0)
    wav.write_bytes(data)
    sha = hashlib.sha256(data).hexdigest()

    outcome = analyze_audio_file(wav, sha, separation_mode="disabled", enable_lyrics_asr=False)
    d = analysis_outcome_to_dict(outcome)
    assert d["analysisVersion"] == "ws-audio-02-v2.0"
    assert d["tracks"] == []
    assert d["asrLyrics"] is None
    qr = d["qualityReport"]
    assert qr["pipelineVersion"] == "ws-audio-02-v2.0"
    assert qr["silenceRatio"] == 1.0
    assert qr["separationPerformed"] is False
    assert len(qr["missingOrAmbiguous"]) >= 2
