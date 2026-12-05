"""Optional Local Vocal Lyrics ASR — Bethesda Worship Studio (GATE 6).

Uses MIT-licensed `faster-whisper` strictly locally on the separated vocal stem.
Never fetches external lyrics from the web, never fabricates words on non-vocal audio,
and always flags generated output as AI_ASR_DRAFT requiring human confirmation.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Optional

import numpy as np


_ASR_CACHE_DIR = Path(__file__).resolve().parent / "cache" / "whisper"


@dataclass
class AsrPhraseSegment:
    startSec: float
    endSec: float
    text: str
    confidence: float


@dataclass
class AsrLyricsOutcome:
    executed: bool
    available: bool
    language: Optional[str]
    text: str
    phrases: list[AsrPhraseSegment]
    averageConfidence: float
    status: str  # DETECTED | ESTIMATED | AMBIGUOUS | UNSUPPORTED
    reason: str


def is_whisper_available() -> bool:
    try:
        import faster_whisper  # noqa: F401
        return True
    except Exception:
        return False


def transcribe_vocal_stem(
    y_vocals_22050: np.ndarray,
    sr: int = 22050,
    language_hint: Optional[str] = None,
    local_only: bool = False,
) -> AsrLyricsOutcome:
    """Run local faster-whisper speech/singing recognition on an isolated vocal stem."""
    if len(y_vocals_22050) < sr:
        return AsrLyricsOutcome(
            executed=False,
            available=False,
            language=None,
            text="",
            phrases=[],
            averageConfidence=0.0,
            status="UNSUPPORTED",
            reason="Señal vocal demasiado corta para reconocimiento de letra.",
        )

    rms = float(np.sqrt(np.mean(y_vocals_22050.astype(np.float64) ** 2)))
    if rms < 0.006:
        return AsrLyricsOutcome(
            executed=False,
            available=True,
            language=None,
            text="",
            phrases=[],
            averageConfidence=0.0,
            status="UNSUPPORTED",
            reason="No se detectó energía vocal suficiente en la pista de voz separada.",
        )

    if not is_whisper_available():
        return AsrLyricsOutcome(
            executed=False,
            available=False,
            language=None,
            text="",
            phrases=[],
            averageConfidence=0.0,
            status="UNSUPPORTED",
            reason="Motor local faster-whisper no instalado; se requiere entrada manual de letra.",
        )

    try:
        import scipy.signal as sps
        from faster_whisper import WhisperModel

        _ASR_CACHE_DIR.mkdir(parents=True, exist_ok=True)
        # Whisper expects 16 kHz mono float32
        y_16k = sps.resample_poly(y_vocals_22050.astype(np.float32), 320, 441).astype(np.float32)

        model = WhisperModel(
            "small",
            device="cpu",
            compute_type="int8",
            download_root=str(_ASR_CACHE_DIR),
            local_files_only=local_only,
        )
        segments, info = model.transcribe(
            y_16k,
            language=language_hint,
            vad_filter=True,
            word_timestamps=True,
            condition_on_previous_text=False,
        )

        phrases: list[AsrPhraseSegment] = []
        lines: list[str] = []
        confs: list[float] = []

        for seg in segments:
            text_clean = (seg.text or "").strip()
            if not text_clean or getattr(seg, "no_speech_prob", 0.0) > 0.65:
                continue
            words = getattr(seg, "words", None) or []
            if words:
                seg_conf = float(np.mean([max(0.0, min(1.0, float(w.probability))) for w in words]))
            else:
                # avg_logprob usually in [-2.0, -0.05]
                seg_conf = float(max(0.0, min(1.0, np.exp(getattr(seg, "avg_logprob", -1.2)))))

            if seg_conf < 0.22:
                continue

            phrases.append(
                AsrPhraseSegment(
                    startSec=round(float(seg.start), 3),
                    endSec=round(float(seg.end), 3),
                    text=text_clean,
                    confidence=round(seg_conf, 3),
                )
            )
            lines.append(text_clean if seg_conf >= 0.45 else f"{text_clean} [?]")
            confs.append(seg_conf)

        if not phrases:
            return AsrLyricsOutcome(
                executed=True,
                available=True,
                language=getattr(info, "language", None),
                text="",
                phrases=[],
                averageConfidence=0.0,
                status="UNSUPPORTED",
                reason="El reconocimiento vocal local no alcanzó confianza mínima verificable para transcribir letra.",
            )

        avg_conf = round(float(np.mean(confs)), 3)
        status = "DETECTED" if avg_conf >= 0.68 else ("ESTIMATED" if avg_conf >= 0.42 else "AMBIGUOUS")
        return AsrLyricsOutcome(
            executed=True,
            available=True,
            language=getattr(info, "language", None),
            text="\n".join(lines),
            phrases=phrases,
            averageConfidence=avg_conf,
            status=status,
            reason=f"Borrador lírico ASR local ({len(phrases)} frases, confianza media {round(avg_conf * 100)}%) pendiente de revisión humana.",
        )
    except Exception as exc:
        return AsrLyricsOutcome(
            executed=False,
            available=False,
            language=None,
            text="",
            phrases=[],
            averageConfidence=0.0,
            status="UNSUPPORTED",
            reason=f"ASR vocal omitido ({exc}); se requiere confirmación o ingreso manual de letra.",
        )
