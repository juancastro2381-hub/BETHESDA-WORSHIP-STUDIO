"""Master Platform Phase 3/9 Python Worker Daemon & Model Cache Tests."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import stem_separator  # noqa: E402


def test_python_worker_daemon_mode_processes_multiple_requests():
    main_py = Path(__file__).resolve().parent.parent / "main.py"
    cmds = "\n".join([
        json.dumps({"contractVersion": "1.0", "jobId": "p1", "command": "PING"}),
        json.dumps({"contractVersion": "1.0", "jobId": "p2", "command": "PING"}),
        json.dumps({"contractVersion": "1.0", "jobId": "p3", "command": "SHUTDOWN"}),
    ]) + "\n"

    proc = subprocess.run(
        [sys.executable, "-X", "utf8", str(main_py), "--daemon"],
        input=cmds,
        text=True,
        capture_output=True,
        timeout=20,
    )
    assert proc.returncode == 0, proc.stderr
    lines = [json.loads(line) for line in proc.stdout.strip().splitlines() if line.strip()]
    assert len(lines) == 3
    assert lines[0]["jobId"] == "p1"
    assert lines[0]["data"]["status"] == "READY"
    assert lines[0]["data"]["workerVersion"] == "0.1.0"
    assert lines[0]["data"]["daemonMode"] is True
    assert lines[1]["jobId"] == "p2"
    assert lines[2]["jobId"] == "p3"
    assert lines[2]["data"]["status"] == "SHUTDOWN"


def test_demucs_model_cache_and_local_only_guard(tmp_path: Path, monkeypatch):
    assert hasattr(stem_separator, "_DEMUCS_MODEL_CACHE")
    assert isinstance(stem_separator.get_cached_demucs_model_count(), int)
    assert stem_separator._has_local_demucs_checkpoints(tmp_path) is False
    ckpt = tmp_path / "checkpoints"
    ckpt.mkdir(parents=True)
    (ckpt / "dummy.th").write_bytes(b"ok")
    assert stem_separator._has_local_demucs_checkpoints(tmp_path) is True

    hf_hub = tmp_path / "hf_hub"
    hf_hub.mkdir(parents=True)
    monkeypatch.setenv("HF_HUB_CACHE", str(hf_hub))
    assert stem_separator._has_local_hf_demucs_cache("htdemucs_6s") is False
    snap = hf_hub / "models--adefossez--HTDemucs-6s" / "snapshots" / "rev1"
    snap.mkdir(parents=True)
    (snap / "model.safetensors").write_bytes(b"weights")
    assert stem_separator._has_local_hf_demucs_cache("htdemucs_6s") is True
