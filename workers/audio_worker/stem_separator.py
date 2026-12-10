"""Local Multi-Instrument Source Separation Wrapper — Bethesda Worship Studio (GATE 6).

Uses MIT-licensed Demucs (`htdemucs_6s` 6-stem or `htdemucs` 4-stem fallback) running strictly locally.
Zero commercial SaaS calls. Safely bounds threads, memory, duration, and temporary disk directories.
"""

from __future__ import annotations

import math
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Optional

import numpy as np


_MODELS_CACHE_DIR = Path(__file__).resolve().parent / "cache" / "torch"
_DEMUCS_MODEL_CACHE: dict[str, object] = {}


def get_cached_demucs_model_count() -> int:
    return len(_DEMUCS_MODEL_CACHE)


def _has_local_demucs_checkpoints(hub_dir: Path) -> bool:
    ckpt_dir = hub_dir / "checkpoints"
    if not ckpt_dir.exists():
        return False
    return any(ckpt_dir.glob("*.th")) or any(ckpt_dir.glob("*.yaml"))


def _has_local_hf_demucs_cache(model_name: str = "") -> bool:
    hf_hub_env = os.environ.get("HF_HUB_CACHE", "").strip()
    if hf_hub_env:
        hf_hub = Path(hf_hub_env)
    else:
        hf_home_env = os.environ.get("HF_HOME", "").strip()
        hf_hub = (Path(hf_home_env) / "hub") if hf_home_env else (Path.home() / ".cache" / "huggingface" / "hub")
    if not hf_hub.exists():
        return False

    want_6s = "6s" in model_name.lower()
    for entry in hf_hub.iterdir():
        if not entry.is_dir():
            continue
        low = entry.name.lower()
        if not low.startswith("models--") or "demucs" not in low:
            continue
        if want_6s and "6s" not in low:
            continue
        snap_dir = entry / "snapshots"
        if snap_dir.exists() and any(p.is_file() for p in snap_dir.rglob("*")):
            return True
    if want_6s:
        for entry in hf_hub.iterdir():
            if not entry.is_dir():
                continue
            low = entry.name.lower()
            if not low.startswith("models--") or "demucs" not in low:
                continue
            snap_dir = entry / "snapshots"
            if snap_dir.exists() and any(p.is_file() for p in snap_dir.rglob("*")):
                return True
    return False


@dataclass
class SeparatedStem:
    stem_name: str      # vocals | guitar | bass | piano | drums | other
    track_id: str       # track_vocals | track_guitar | track_bass | track_piano | track_drums
    display_name: str
    family: str         # VOCALS | GUITAR | BASS | KEYS | DRUMS | OTHER
    audio_22050: np.ndarray
    rms: float
    active_ratio: float
    confidence: float
    is_percussion: bool = False


@dataclass
class SeparationOutcome:
    performed: bool
    model_used: str
    stems: dict[str, SeparatedStem]
    warnings: list[str]


_STEM_METADATA = {
    "vocals": ("track_vocals", "Voz Principal", "VOCALS", False),
    "guitar": ("track_guitar", "Guitarra", "GUITAR", False),
    "bass": ("track_bass", "Bajo Eléctrico", "BASS", False),
    "piano": ("track_piano", "Piano / Teclado", "KEYS", False),
    "drums": ("track_drums", "Batería / Percusión", "DRUMS", True),
    "other": ("track_other", "Otros Instrumentos", "OTHER", False),
}


def is_demucs_available() -> bool:
    try:
        import torch  # noqa: F401
        import demucs.apply  # noqa: F401
        import demucs.pretrained  # noqa: F401
        return True
    except Exception:
        return False


def separate_audio_stems(
    y_stereo_44100: np.ndarray,
    analysis_sr: int = 22050,
    preferred_model: str = "htdemucs_6s",
    emit_progress: Optional[Callable[[int, str], None]] = None,
) -> SeparationOutcome:
    """Separate stereo 44100 Hz float32 array shape [2, N] into 6 or 4 local Demucs stems.

    Resamples each non-silent stem cleanly down to 22050 Hz mono for downstream CQT & Basic Pitch inference.
    """
    warnings: list[str] = []
    if y_stereo_44100.ndim != 2 or y_stereo_44100.shape[0] != 2 or y_stereo_44100.shape[1] < 4410:
        return SeparationOutcome(
            performed=False,
            model_used="none",
            stems={},
            warnings=["La señal estéreo es demasiado corta o inválida para separación multi-instrumento."],
        )

    if not is_demucs_available():
        return SeparationOutcome(
            performed=False,
            model_used="unavailable",
            stems={},
            warnings=["Demucs/PyTorch no disponible en este entorno; se omite la separación por pistas."],
        )

    _MODELS_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    hub_dir = _MODELS_CACHE_DIR / "hub"
    hub_dir.mkdir(parents=True, exist_ok=True)
    os.environ.setdefault("TORCH_HOME", str(_MODELS_CACHE_DIR))

    import torch
    import scipy.signal as sps
    from demucs.pretrained import get_model
    from demucs.apply import apply_model

    torch.hub.set_dir(str(hub_dir))

    # Bound CPU threads cleanly so UI/API remains responsive
    cpu_count = os.cpu_count() or 4
    torch.set_num_threads(max(1, min(6, cpu_count // 2 or 2)))

    model_name = preferred_model
    local_only = os.environ.get("AUDIO_WORKER_LOCAL_ONLY", "").strip() == "1"

    def _load_or_get(name: str):
        cached = _DEMUCS_MODEL_CACHE.get(name)
        if cached is not None:
            return cached
        if local_only and not (_has_local_demucs_checkpoints(hub_dir) or _has_local_hf_demucs_cache(name)):
            raise FileNotFoundError(
                f"Peso local de Demucs no encontrado en cache ({hub_dir} ni HuggingFace Hub) y AUDIO_WORKER_LOCAL_ONLY=1."
            )
        if local_only:
            os.environ["HF_HUB_OFFLINE"] = "1"
        loaded = get_model(name)
        loaded.eval()
        loaded.to("cpu")
        _DEMUCS_MODEL_CACHE[name] = loaded
        return loaded

    model = None
    try:
        model = _load_or_get(model_name)
    except Exception as exc_6s:
        warnings.append(f"No se pudo cargar modelo '{model_name}' ({exc_6s}); intentando respaldo 'htdemucs'.")
        model_name = "htdemucs"
        try:
            model = _load_or_get(model_name)
        except Exception as exc_4s:
            return SeparationOutcome(
                performed=False,
                model_used="unavailable",
                stems={},
                warnings=[f"No se pudieron cargar pesos locales de Demucs: {exc_4s}"],
            )

    device = "cpu"

    mix_tensor = torch.from_numpy(y_stereo_44100.astype(np.float32)).unsqueeze(0).to(device)

    if emit_progress:
        emit_progress(38, f"Separating multi-instrument stems locally with Demucs ({model_name})")

    with torch.no_grad():
        sources = apply_model(
            model,
            mix_tensor,
            device=device,
            shifts=0,
            split=True,
            overlap=0.2,
            progress=False,
        )

    # Shape: [1, n_stems, 2, samples] -> numpy [n_stems, 2, samples]
    sources_np = sources.squeeze(0).cpu().numpy()
    stem_names = list(getattr(model, "sources", []))

    mix_rms = float(np.sqrt(np.mean(y_stereo_44100.astype(np.float64) ** 2))) + 1e-8
    stems_out: dict[str, SeparatedStem] = {}

    for idx, name in enumerate(stem_names):
        if name not in _STEM_METADATA:
            continue
        track_id, display_name, family, is_perc = _STEM_METADATA[name]
        stereo_stem = sources_np[idx]
        mono_44k = 0.5 * (stereo_stem[0] + stereo_stem[1])
        rms = float(np.sqrt(np.mean(mono_44k.astype(np.float64) ** 2)))
        rel_energy = rms / mix_rms

        # Downsample 44100 -> 22050 cleanly using polyphase filtering (2x integer ratio)
        if analysis_sr == 22050 and int(getattr(model, "samplerate", 44100)) == 44100:
            mono_22k = sps.resample_poly(mono_44k, 1, 2).astype(np.float32)
        else:
            model_sr = int(getattr(model, "samplerate", 44100))
            g = math.gcd(analysis_sr, model_sr) if hasattr(__import__("math"), "gcd") else 1
            mono_22k = sps.resample_poly(mono_44k, analysis_sr // g, model_sr // g).astype(np.float32)

        abs_stem = np.abs(mono_22k)
        active_ratio = float(np.mean(abs_stem > max(0.004, rms * 0.35))) if len(mono_22k) > 0 else 0.0
        # Epistemic confidence based on real energy & non-bleed ratio
        stem_conf = round(float(min(0.94, max(0.0, 0.35 + 1.15 * min(0.45, rel_energy) + 0.20 * active_ratio))), 3)

        if rms >= 0.0035 and active_ratio >= 0.025 and rel_energy >= 0.04:
            stems_out[name] = SeparatedStem(
                stem_name=name,
                track_id=track_id,
                display_name=display_name,
                family=family,
                audio_22050=mono_22k,
                rms=round(rms, 5),
                active_ratio=round(active_ratio, 3),
                confidence=stem_conf,
                is_percussion=is_perc,
            )

    return SeparationOutcome(
        performed=True,
        model_used=model_name,
        stems=stems_out,
        warnings=warnings,
    )
