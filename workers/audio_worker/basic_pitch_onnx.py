"""Local ONNX Basic Pitch Polyphonic Note Transcriber — Bethesda Worship Studio (GATE 6).

Runs Spotify's Apache-2.0 Basic Pitch frozen ONNX model (`models/nmp.onnx`) through
CPU `onnxruntime` without TensorFlow dependencies (compatible with Python 3.14+).
Supports windowing, onset peak-picking, hysteresis contour decoding, pitch-range filtering
per separated stem, and beat-grid 16th-note quantization.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

import numpy as np


_DEFAULT_ONNX_PATH = Path(__file__).resolve().parent / "models" / "nmp.onnx"

# Verified ONNX input/output contract for Spotify Basic Pitch nmp.onnx
BP_SAMPLE_RATE = 22050
BP_WINDOW_SAMPLES = 43844
BP_FFT_HOP = 256
BP_FRAMES_PER_WINDOW = 172
BP_HALF_OVERLAP_FRAMES = 15
BP_STEP_FRAMES = BP_FRAMES_PER_WINDOW - (2 * BP_HALF_OVERLAP_FRAMES)  # 142
BP_STEP_SAMPLES = BP_STEP_FRAMES * BP_FFT_HOP  # 36352
BP_MIDI_OFFSET = 21  # pitch index 0 -> A0 (MIDI 21) .. index 87 -> C8 (MIDI 108)

_PITCH_CLASSES = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"]
_STEP_AND_ALTER: list[tuple[str, int]] = [
    ("C", 0),
    ("C", 1),
    ("D", 0),
    ("E", -1),
    ("E", 0),
    ("F", 0),
    ("F", 1),
    ("G", 0),
    ("A", -1),
    ("A", 0),
    ("B", -1),
    ("B", 0),
]

# Standard notation duration lookup in 480 TPQN ticks
_CANONICAL_TICKS: list[tuple[int, str]] = [
    (120, "16th"),
    (180, "eighth"),  # dotted-16th snaps cleanly to closest canonical duration when filling
    (240, "eighth"),
    (360, "quarter"),
    (480, "quarter"),
    (720, "dotted-quarter"),
    (960, "half"),
    (1440, "dotted-half"),
    (1920, "whole"),
]

# Physically grounded pitch bounds per stem to suppress harmonic bleed
STEM_MIDI_RANGES: dict[str, tuple[int, int]] = {
    "vocals": (45, 86),   # A2 .. D6
    "guitar": (40, 84),   # E2 .. C6
    "bass": (28, 60),     # E1 .. C4
    "piano": (28, 96),    # E1 .. C7
    "other": (36, 90),    # C2 .. F#6
    "mix": (36, 88),
}


@dataclass
class TranscribedNote:
    start_sec: float
    end_sec: float
    midi_pitch: int
    velocity: int
    confidence: float


_SESSION_CACHE: dict[str, object] = {}


def is_basic_pitch_onnx_available(model_path: Optional[Path] = None) -> bool:
    target = model_path or _DEFAULT_ONNX_PATH
    if not target.exists():
        return False
    try:
        import onnxruntime  # noqa: F401
        return True
    except Exception:
        return False


def _get_onnx_session(model_path: Optional[Path] = None):
    import onnxruntime as ort

    target = str((model_path or _DEFAULT_ONNX_PATH).resolve())
    cached = _SESSION_CACHE.get(target)
    if cached is not None:
        return cached

    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 4
    opts.inter_op_num_threads = 1
    sess = ort.InferenceSession(target, sess_options=opts, providers=["CPUExecutionProvider"])
    _SESSION_CACHE[target] = sess
    return sess


def predict_posteriorgrams(
    y_22050: np.ndarray,
    model_path: Optional[Path] = None,
) -> tuple[np.ndarray, np.ndarray]:
    """Run Basic Pitch ONNX across overlapping 43,844-sample windows.

    Returns (notes_probs [total_frames, 88], onsets_probs [total_frames, 88]).
    """
    target = model_path or _DEFAULT_ONNX_PATH
    if not target.exists():
        raise FileNotFoundError(f"Basic Pitch ONNX model not found at {target}")

    y = np.asarray(y_22050, dtype=np.float32)
    if y.ndim != 1:
        y = np.mean(y, axis=0).astype(np.float32)
    orig_len = len(y)
    if orig_len == 0:
        return np.zeros((0, 88), dtype=np.float32), np.zeros((0, 88), dtype=np.float32)

    half_pad = BP_HALF_OVERLAP_FRAMES * BP_FFT_HOP
    expected_frames = max(1, int(math.ceil(orig_len / float(BP_FFT_HOP))))

    # Pad left by half_pad and right enough to cover complete windows
    y_padded = np.concatenate([np.zeros(half_pad, dtype=np.float32), y])
    rem = max(0, len(y_padded) - BP_WINDOW_SAMPLES)
    n_steps = 1 + int(math.ceil(rem / float(BP_STEP_SAMPLES))) if len(y_padded) > BP_WINDOW_SAMPLES else 1
    needed_len = BP_WINDOW_SAMPLES + (n_steps - 1) * BP_STEP_SAMPLES
    if len(y_padded) < needed_len:
        y_padded = np.concatenate([y_padded, np.zeros(needed_len - len(y_padded), dtype=np.float32)])

    windows = np.empty((n_steps, BP_WINDOW_SAMPLES, 1), dtype=np.float32)
    for idx in range(n_steps):
        start = idx * BP_STEP_SAMPLES
        windows[idx, :, 0] = y_padded[start : start + BP_WINDOW_SAMPLES]

    sess = _get_onnx_session(target)
    input_name = sess.get_inputs()[0].name
    output_names = [o.name for o in sess.get_outputs()]

    # Batch inference in bounded chunks of 16 windows to cap RAM spikes
    batch_size = 16
    notes_chunks: list[np.ndarray] = []
    onsets_chunks: list[np.ndarray] = []

    for b0 in range(0, n_steps, batch_size):
        batch = windows[b0 : b0 + batch_size]
        raw_outs = sess.run(output_names, {input_name: batch})
        by_name = dict(zip(output_names, raw_outs))
        # StatefulPartitionedCall:1 = notes (B, 172, 88), StatefulPartitionedCall:2 = onsets (B, 172, 88)
        notes_b = by_name["StatefulPartitionedCall:1"][:, BP_HALF_OVERLAP_FRAMES : BP_FRAMES_PER_WINDOW - BP_HALF_OVERLAP_FRAMES, :]
        onsets_b = by_name["StatefulPartitionedCall:2"][:, BP_HALF_OVERLAP_FRAMES : BP_FRAMES_PER_WINDOW - BP_HALF_OVERLAP_FRAMES, :]
        notes_chunks.append(notes_b.reshape(-1, 88))
        onsets_chunks.append(onsets_b.reshape(-1, 88))

    notes_full = np.concatenate(notes_chunks, axis=0)[:expected_frames]
    onsets_full = np.concatenate(onsets_chunks, axis=0)[:expected_frames]
    return notes_full.astype(np.float32), onsets_full.astype(np.float32)


def decode_notes_from_posteriorgrams(
    notes: np.ndarray,
    onsets: np.ndarray,
    onset_threshold: float = 0.45,
    frame_threshold: float = 0.30,
    min_note_length_sec: float = 0.065,
    min_midi: int = 28,
    max_midi: int = 96,
    max_polyphony_per_frame: int = 6,
) -> list[TranscribedNote]:
    """Decode continuous Basic Pitch onset & note posteriorgrams into discrete note events."""
    n_frames = notes.shape[0]
    if n_frames < 3:
        return []

    sec_per_frame = BP_FFT_HOP / float(BP_SAMPLE_RATE)
    min_frames = max(3, int(round(min_note_length_sec / sec_per_frame)))
    max_gap_frames = 10  # ~116ms drop tolerance for vibrato/transient dips

    # 1. Local onset maxima across time (suppression of blurred multi-frame attacks)
    onset_peaks = np.zeros_like(onsets, dtype=bool)
    onset_peaks[1:-1, :] = (
        (onsets[1:-1, :] >= onset_threshold)
        & (onsets[1:-1, :] >= onsets[:-2, :])
        & (onsets[1:-1, :] >= onsets[2:, :])
    )

    events: list[TranscribedNote] = []
    lo_col = max(0, min_midi - BP_MIDI_OFFSET)
    hi_col = min(88, max_midi - BP_MIDI_OFFSET + 1)

    for col in range(lo_col, hi_col):
        midi_pitch = BP_MIDI_OFFSET + col
        note_col = notes[:, col]
        onset_col = onsets[:, col]
        peak_indices = np.where(onset_peaks[:, col])[0]

        consumed_until = -1
        # Trace from verified onset peaks first
        for pk in peak_indices:
            if pk <= consumed_until:
                continue
            # Also confirm note posterior supports an active pitch right at/after onset
            if float(np.max(note_col[pk : min(n_frames, pk + 4)])) < frame_threshold:
                continue

            t_start = int(pk)
            t_end = t_start + 1
            gap = 0
            while t_end < n_frames:
                # Re-articulation: if a distinct new onset peak occurs after at least min_frames, cut note
                if t_end > t_start + min_frames and onset_peaks[t_end, col]:
                    break
                if note_col[t_end] >= frame_threshold:
                    gap = 0
                else:
                    gap += 1
                    if gap > max_gap_frames:
                        break
                t_end += 1

            # Trim trailing gap frames
            t_end = max(t_start + 1, t_end - gap)
            if (t_end - t_start) < min_frames:
                continue

            consumed_until = t_end - 1
            mean_prob = float(np.mean(note_col[t_start:t_end]))
            peak_prob = float(np.max(note_col[t_start:t_end]))
            onset_prob = float(onset_col[pk])
            conf = round(min(0.97, max(0.30, 0.55 * mean_prob + 0.25 * peak_prob + 0.20 * onset_prob)), 3)
            vel = int(min(120, max(45, round(38 + peak_prob * 82))))

            events.append(
                TranscribedNote(
                    start_sec=round(t_start * sec_per_frame, 4),
                    end_sec=round(t_end * sec_per_frame, 4),
                    midi_pitch=midi_pitch,
                    velocity=vel,
                    confidence=conf,
                )
            )

        # Melodia sustained-energy sweep for bowed/vocal/pad notes lacking a sharp percussive onset
        strong_threshold = max(frame_threshold + 0.24, 0.54)
        idx = 0
        existing_ranges = [(e.start_sec, e.end_sec) for e in events if e.midi_pitch == midi_pitch]
        while idx < n_frames:
            if note_col[idx] >= strong_threshold:
                t_start = idx
                while idx < n_frames and note_col[idx] >= frame_threshold:
                    idx += 1
                t_end = idx
                if (t_end - t_start) >= max(min_frames + 2, 7):
                    s_t = round(t_start * sec_per_frame, 4)
                    e_t = round(t_end * sec_per_frame, 4)
                    overlaps = any(not (e_t <= ex0 or s_t >= ex1) for (ex0, ex1) in existing_ranges)
                    if not overlaps:
                        mean_prob = float(np.mean(note_col[t_start:t_end]))
                        peak_prob = float(np.max(note_col[t_start:t_end]))
                        conf = round(min(0.92, max(0.32, 0.65 * mean_prob + 0.30 * peak_prob)), 3)
                        vel = int(min(115, max(42, round(36 + peak_prob * 78))))
                        events.append(
                            TranscribedNote(
                                start_sec=s_t,
                                end_sec=e_t,
                                midi_pitch=midi_pitch,
                                velocity=vel,
                                confidence=conf,
                            )
                        )
                        existing_ranges.append((s_t, e_t))
            else:
                idx += 1

    # Prune simultaneous octave/bleed excess beyond max_polyphony_per_frame per 60ms bucket
    events.sort(key=lambda e: (e.start_sec, -e.confidence, e.midi_pitch))
    kept: list[TranscribedNote] = []
    bucket_counts: dict[int, int] = {}
    for ev in events:
        b_key = int(round(ev.start_sec / 0.06))
        c = bucket_counts.get(b_key, 0)
        if c >= max_polyphony_per_frame:
            continue
        bucket_counts[b_key] = c + 1
        kept.append(ev)

    kept.sort(key=lambda e: (e.start_sec, e.midi_pitch))
    return kept


def _snap_duration_ticks(raw_ticks: int, max_ticks: int) -> tuple[int, str]:
    clamped = max(120, min(max_ticks, raw_ticks))
    # Quantize to nearest 120-tick (16th-note) grid multiple that keeps cleanly notatable durations
    best_ticks, best_name = min(
        ((t, name) for (t, name) in _CANONICAL_TICKS if t <= max_ticks),
        key=lambda item: abs(item[0] - clamped),
        default=(min(120, max_ticks), "16th"),
    )
    return best_ticks, best_name


def quantize_notes_to_measures(
    notes: list[TranscribedNote],
    track_id: str,
    beat_times: np.ndarray,
    beats_per_bar: int,
    num_measures: int,
    fallback_bpm: float = 100.0,
) -> list[dict]:
    """Quantize detected Basic Pitch notes onto measure/tick notation events."""
    if not notes or num_measures <= 0:
        return []

    ticks_per_beat = 480
    subs_per_beat = 4
    ticks_per_sub = 120  # 16th note
    measure_ticks = beats_per_bar * ticks_per_beat

    # Build clean beat timeline up to num_measures * beats_per_bar beats
    if len(beat_times) >= 2:
        avg_beat = float(np.median(np.diff(beat_times)))
        grid = list(beat_times.astype(float))
    else:
        avg_beat = 60.0 / max(40.0, fallback_bpm)
        grid = [0.0, avg_beat]

    needed_beats = num_measures * beats_per_bar + 2
    while len(grid) < needed_beats:
        grid.append(grid[-1] + avg_beat)
    beat_arr = np.array(grid, dtype=np.float64)

    def _time_to_global_sub(t_sec: float) -> int:
        b_idx = int(np.searchsorted(beat_arr, t_sec, side="right")) - 1
        if b_idx < 0:
            b_idx = 0
        if b_idx >= len(beat_arr) - 1:
            b_idx = len(beat_arr) - 2
        b0 = float(beat_arr[b_idx])
        b1 = float(beat_arr[b_idx + 1])
        b_dur = max(0.18, b1 - b0)
        frac = max(0.0, min(0.999, (t_sec - b0) / b_dur))
        return b_idx * subs_per_beat + int(round(frac * subs_per_beat))

    quantized: list[dict] = []
    seen_keys: set[tuple[int, int, int]] = set()

    for ev in notes:
        s_sub = _time_to_global_sub(ev.start_sec)
        e_sub = max(s_sub + 1, _time_to_global_sub(ev.end_sec))

        m_idx = s_sub // (beats_per_bar * subs_per_beat)
        if m_idx < 0 or m_idx >= num_measures:
            continue

        start_sub_in_bar = s_sub % (beats_per_bar * subs_per_beat)
        start_tick = start_sub_in_bar * ticks_per_sub
        remaining_ticks = measure_ticks - start_tick
        if remaining_ticks < 120:
            continue

        raw_ticks = (e_sub - s_sub) * ticks_per_sub
        dur_ticks, dur_name = _snap_duration_ticks(raw_ticks, remaining_ticks)

        dedup_key = (m_idx + 1, start_tick, ev.midi_pitch)
        if dedup_key in seen_keys:
            continue
        seen_keys.add(dedup_key)

        pc = ev.midi_pitch % 12
        step_letter, alter_val = _STEP_AND_ALTER[pc]
        octave_val = (ev.midi_pitch // 12) - 1
        note_name = f"{_PITCH_CLASSES[pc]}{octave_val}"

        quantized.append(
            {
                "trackId": track_id,
                "measureNumber": m_idx + 1,
                "startTick": start_tick,
                "durationTicks": dur_ticks,
                "duration": dur_name,
                "midiPitch": ev.midi_pitch,
                "step": step_letter,
                "alter": alter_val,
                "octave": octave_val,
                "noteName": note_name,
                "velocity": ev.velocity,
                "confidence": ev.confidence,
                "isRest": False,
                "isPercussion": False,
                "channel": 0,
            }
        )

    quantized.sort(key=lambda n: (n["measureNumber"], n["startTick"], n["midiPitch"]))
    return quantized


def transcribe_stem_basic_pitch(
    y_22050: np.ndarray,
    stem_name: str,
    track_id: str,
    beat_times: np.ndarray,
    beats_per_bar: int,
    num_measures: int,
    fallback_bpm: float = 100.0,
    onset_threshold: float = 0.45,
    frame_threshold: float = 0.30,
    model_path: Optional[Path] = None,
) -> tuple[list[dict], list[TranscribedNote], float]:
    """Transcribe a stem/signal using Basic Pitch ONNX and quantize to measure events."""
    rms = float(np.sqrt(np.mean(np.asarray(y_22050, dtype=np.float64) ** 2))) if len(y_22050) > 0 else 0.0
    if len(y_22050) < 2048 or rms < 0.0025:
        return [], [], 0.0

    # Normalize gently if very quiet (preserving dynamic ceiling so noise floor isn't boosted infinitely)
    peak = float(np.max(np.abs(y_22050)))
    scale = min(6.0, 0.85 / peak) if peak > 0.01 else 1.0
    y_scaled = (np.asarray(y_22050, dtype=np.float32) * scale).astype(np.float32)

    notes_p, onsets_p = predict_posteriorgrams(y_scaled, model_path=model_path)
    min_midi, max_midi = STEM_MIDI_RANGES.get(stem_name, (32, 92))
    max_poly = 1 if stem_name in ("vocals", "bass") else 6

    raw_notes = decode_notes_from_posteriorgrams(
        notes=notes_p,
        onsets=onsets_p,
        onset_threshold=onset_threshold,
        frame_threshold=frame_threshold,
        min_note_length_sec=0.075 if stem_name in ("vocals", "bass") else 0.06,
        min_midi=min_midi,
        max_midi=max_midi,
        max_polyphony_per_frame=max_poly,
    )
    if not raw_notes:
        return [], [], 0.0

    quantized = quantize_notes_to_measures(
        notes=raw_notes,
        track_id=track_id,
        beat_times=beat_times,
        beats_per_bar=beats_per_bar,
        num_measures=num_measures,
        fallback_bpm=fallback_bpm,
    )
    if not quantized:
        return [], raw_notes, 0.0

    avg_conf = round(float(np.mean([n["confidence"] for n in quantized])), 3)
    return quantized, raw_notes, avg_conf
