"""Percussion / Drums Spectral Band Onset Transcriber — Bethesda Worship Studio (GATE 6).

Extracts kick, snare, and hi-hat/cymbal onset events from a separated drum stem
(or percussive HPSS band when stem separation is unavailable) quantized to the beat grid.
Never fabricates drum events when percussive onset energy is below threshold.
"""

from __future__ import annotations

import math
from typing import Optional

import numpy as np


GM_KICK = 36     # Bass Drum 1 (C2)
GM_SNARE = 38    # Acoustic Snare (D2)
GM_HIHAT_CL = 42 # Closed Hi-Hat (F#2)
GM_HIHAT_OP = 46 # Open Hi-Hat (Bb2)
GM_CRASH = 49    # Crash Cymbal 1 (C#3)

MIDI_TO_PITCH_NAME = {
    36: ("C", 0, 2, "C2"),
    38: ("D", 0, 2, "D2"),
    42: ("F", 1, 2, "F#2"),
    46: ("B", -1, 2, "Bb2"),
    49: ("C", 1, 3, "C#3"),
}


def transcribe_drum_stem(
    y_drums: np.ndarray,
    sr: int,
    beat_times: np.ndarray,
    beats_per_bar: int,
    num_measures: int,
) -> tuple[list[dict], float]:
    """Extract kick, snare, and hi-hat/cymbal drum events mapped cleanly to measures & 16th-subdivision ticks.

    Returns (drum_notes, track_confidence).
    """
    if len(y_drums) < sr // 2 or len(beat_times) < 2 or num_measures <= 0:
        return [], 0.0

    rms = float(np.sqrt(np.mean(y_drums.astype(np.float64) ** 2)))
    if rms < 0.004:
        return [], 0.0

    n_fft = 2048
    hop = 512
    y_f = y_drums.astype(np.float64)
    if len(y_f) < n_fft:
        return [], 0.0

    # Pure NumPy framed STFT power for deterministic, fast band envelopes
    num_frames = 1 + (len(y_f) - n_fft) // hop
    if num_frames < 8:
        return [], 0.0

    window = np.hanning(n_fft)
    frames = np.lib.stride_tricks.sliding_window_view(y_f, n_fft)[::hop]
    spec = np.abs(np.fft.rfft(frames * window, axis=1)).T  # [freq_bins, num_frames]
    freqs = np.fft.rfftfreq(n_fft, d=1.0 / sr)
    frame_times = np.arange(spec.shape[1], dtype=np.float64) * (hop / float(sr))

    def _band_flux(f_lo: float, f_hi: float) -> np.ndarray:
        mask = (freqs >= f_lo) & (freqs <= f_hi)
        if not np.any(mask):
            return np.zeros(spec.shape[1], dtype=np.float64)
        band = np.log1p(12.0 * spec[mask, :])
        diff = np.diff(band, axis=1, prepend=band[:, :1])
        flux = np.sum(np.maximum(0.0, diff), axis=0)
        p95 = float(np.percentile(flux, 95)) + 1e-8
        return flux / p95

    kick_env = _band_flux(35.0, 110.0)
    snare_env = 0.55 * _band_flux(170.0, 420.0) + 0.45 * _band_flux(1600.0, 4200.0)
    hh_env = _band_flux(5500.0, min(10800.0, 0.49 * sr))

    # Quantize to 16th-note subdivisions inside each measure
    total_subdivisions_per_bar = beats_per_bar * 4
    ticks_per_sub = 120  # 480 / 4

    def _pick_hits(env: np.ndarray, midi_pitch: int, thresh: float) -> list[tuple[int, int, float]]:
        hits: list[tuple[int, int, float]] = []
        if float(np.max(env)) < thresh:
            return hits
        mean_val = float(np.mean(env)) + 1e-6
        last_hit_t = -1.0
        for f_i in range(1, len(env) - 1):
            val = float(env[f_i])
            if val >= thresh and val > 1.85 * mean_val and val >= env[f_i - 1] and val >= env[f_i + 1]:
                t_sec = float(frame_times[f_i])
                if t_sec - last_hit_t < 0.085:
                    continue
                last_hit_t = t_sec
                # Find measure & beat fraction from beat_times
                b_idx = int(np.searchsorted(beat_times, t_sec, side="right")) - 1
                if b_idx < 0:
                    b_idx = 0
                if b_idx >= len(beat_times) - 1:
                    b_idx = len(beat_times) - 2
                b0 = float(beat_times[b_idx])
                b1 = float(beat_times[min(len(beat_times) - 1, b_idx + 1)])
                beat_dur = max(0.2, b1 - b0)
                frac = max(0.0, min(0.99, (t_sec - b0) / beat_dur))
                global_sub = b_idx * 4 + int(round(frac * 4.0))
                measure_idx = global_sub // total_subdivisions_per_bar
                if measure_idx >= num_measures:
                    continue
                sub_in_bar = global_sub % total_subdivisions_per_bar
                conf = min(0.95, max(0.42, 0.55 + 0.15 * min(2.5, val / max(1e-5, thresh))))
                hits.append((measure_idx + 1, sub_in_bar * ticks_per_sub, conf))
        return hits

    raw_hits: list[tuple[int, int, int, float]] = []
    for m_num, tick_off, conf in _pick_hits(kick_env, GM_KICK, 0.62):
        raw_hits.append((m_num, tick_off, GM_KICK, conf))
    for m_num, tick_off, conf in _pick_hits(snare_env, GM_SNARE, 0.68):
        raw_hits.append((m_num, tick_off, GM_SNARE, conf))
    for m_num, tick_off, conf in _pick_hits(hh_env, GM_HIHAT_CL, 0.58):
        raw_hits.append((m_num, tick_off, GM_HIHAT_CL, conf))

    # Deduplicate same (measure, tick, midi)
    seen: set[tuple[int, int, int]] = set()
    drum_notes: list[dict] = []
    confs: list[float] = []
    for m_num, tick_off, midi_p, conf in sorted(raw_hits, key=lambda x: (x[0], x[1], x[2])):
        key = (m_num, tick_off, midi_p)
        if key in seen:
            continue
        seen.add(key)
        step, alter, octave, note_name = MIDI_TO_PITCH_NAME[midi_p]
        drum_notes.append(
            {
                "trackId": "track_drums",
                "measureNumber": m_num,
                "startTick": tick_off,
                "durationTicks": 120,
                "duration": "16th",
                "midiPitch": midi_p,
                "step": step,
                "alter": alter,
                "octave": octave,
                "noteName": note_name,
                "velocity": int(min(120, max(55, round(60 + conf * 50)))),
                "confidence": round(conf, 3),
                "isRest": False,
                "isPercussion": True,
                "channel": 9,
            }
        )
        confs.append(conf)

    if not drum_notes:
        return [], 0.0

    track_conf = round(float(np.mean(confs)), 3)
    return drum_notes, track_conf
