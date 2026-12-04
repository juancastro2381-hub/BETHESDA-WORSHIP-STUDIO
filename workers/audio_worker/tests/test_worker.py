"""Worker v1 contract + signature + integrity tests (offline, no network, no browser)."""

from __future__ import annotations

import hashlib
import json
import subprocess
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
sys.path.insert(0, str(HERE))

from fixtures import (  # noqa: E402
    real_mp3_via_ffmpeg,
    synth_id3v2,
    synth_monophonic_melody_wav,
    synth_mp3_frames,
    synth_polyphonic_chords_wav,
    synth_silent_wav,
    synth_wav,
)
from signature_inspector import inspect_audio_signature, parse_mpeg_frame_header  # noqa: E402

MAIN = HERE.parent / "main.py"


def run_worker(request: dict) -> list[dict]:
    proc = subprocess.run(
        [sys.executable, str(MAIN)], input=json.dumps(request), capture_output=True, text=True, timeout=90
    )
    return [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]


def test_mp3_with_id3_detected():
    data = synth_id3v2() + synth_mp3_frames()
    r = inspect_audio_signature(data)
    assert r.valid and r.detected_format == "MP3" and r.has_id3v2
    assert r.sample_rate_hz == 44100 and r.bitrate_kbps == 128


def test_mp3_without_id3_detected():
    r = inspect_audio_signature(synth_mp3_frames())
    assert r.valid and r.detected_format == "MP3" and not r.has_id3v2 and r.mpeg_frame_offset == 0


def test_id3_header_alone_or_text_is_rejected():
    assert not inspect_audio_signature(synth_id3v2() + b"<html>not audio</html>" * 10).valid
    assert not inspect_audio_signature(b"ID3 this is just text pretending to be mp3").valid
    assert not inspect_audio_signature(b"<html><body>404</body></html>").valid
    assert not inspect_audio_signature(b"MZ\x90\x00\x03\x00\x00\x00" + b"\x00" * 64).valid


def test_wav_detected():
    r = inspect_audio_signature(synth_wav(0.2))
    assert r.valid and r.detected_format == "WAV" and r.sample_rate_hz == 22050 and r.channels == 1


def test_ping_contract():
    out = run_worker({"contractVersion": "1.0", "jobId": "j1", "command": "PING"})
    assert out[-1]["type"] == "RESULT" and out[-1]["data"]["status"] == "READY"


def test_invalid_contract_version_rejected():
    out = run_worker({"contractVersion": "9.9", "jobId": "j1", "command": "PING"})
    assert out[-1]["type"] == "ERROR" and out[-1]["errorCode"] == "INVALID_WORKER_REQUEST"


def test_real_mp3_with_id3_end_to_end_and_source_unchanged(tmp_path: Path):
    mp3 = tmp_path / "tone.mp3"
    data = real_mp3_via_ffmpeg(mp3, 2.0, with_id3=True)
    assert data[:3] == b"ID3"
    sha = hashlib.sha256(data).hexdigest()
    out = run_worker({
        "contractVersion": "1.0", "jobId": "j2", "command": "INSPECT_AND_VERIFY_AUDIO",
        "sourcePath": str(mp3), "expectedSha256": sha,
    })
    res = out[-1]
    assert res["type"] == "RESULT", res
    d = res["data"]
    assert d["detectedFormat"] == "MP3" and d["hasId3v2"] is True and d["pcmDecodeVerified"] is True
    assert d["verifiedSha256"] == sha
    assert abs(d["durationMs"] - 2000) < 150
    assert hashlib.sha256(mp3.read_bytes()).hexdigest() == sha  # original never modified
    assert [m["type"] for m in out].count("PROGRESS") >= 3


def test_real_mp3_without_id3_end_to_end(tmp_path: Path):
    mp3 = tmp_path / "noid3.mp3"
    data = real_mp3_via_ffmpeg(mp3, 1.5, with_id3=False)
    assert data[:3] != b"ID3"
    sha = hashlib.sha256(data).hexdigest()
    out = run_worker({
        "contractVersion": "1.0", "jobId": "j3", "command": "INSPECT_AND_VERIFY_AUDIO",
        "sourcePath": str(mp3), "expectedSha256": sha,
    })
    assert out[-1]["type"] == "RESULT", out[-1]
    assert out[-1]["data"]["hasId3v2"] is False and out[-1]["data"]["detectedFormat"] == "MP3"


def test_sha_mismatch_rejected(tmp_path: Path):
    wav = tmp_path / "a.wav"
    wav.write_bytes(synth_wav(0.2))
    out = run_worker({
        "contractVersion": "1.0", "jobId": "j4", "command": "INSPECT_AND_VERIFY_AUDIO",
        "sourcePath": str(wav), "expectedSha256": "0" * 64,
    })
    assert out[-1]["type"] == "ERROR" and out[-1]["errorCode"] == "AUDIO_VALIDATION_FAILED"
    assert "mismatch" in out[-1]["message"].lower()


def test_undecodable_synthetic_mp3_is_not_false_success(tmp_path: Path):
    # Structurally valid headers but truncated garbage: must never be reported as a healthy result.
    p = tmp_path / "bad.mp3"
    data = synth_mp3_frames(3)
    p.write_bytes(data)
    out = run_worker({
        "contractVersion": "1.0", "jobId": "j5", "command": "INSPECT_AND_VERIFY_AUDIO",
        "sourcePath": str(p), "expectedSha256": hashlib.sha256(data).hexdigest(),
    })
    last = out[-1]
    assert last["type"] in ("RESULT", "ERROR")
    if last["type"] == "RESULT":
        assert last["data"]["pcmDecodeVerified"] is True  # only acceptable if ffmpeg truly decoded it
    else:
        assert last["errorCode"] in ("AUDIO_DECODE_FAILED", "DECODER_UNAVAILABLE")


def test_missing_source_file(tmp_path: Path):
    out = run_worker({
        "contractVersion": "1.0", "jobId": "j6", "command": "INSPECT_AND_VERIFY_AUDIO",
        "sourcePath": str(tmp_path / "nope.mp3"), "expectedSha256": "0" * 64,
    })
    assert out[-1]["errorCode"] == "SOURCE_FILE_NOT_FOUND"


def test_derivative_path_cannot_overwrite_source(tmp_path: Path):
    mp3 = tmp_path / "immutable.mp3"
    data = real_mp3_via_ffmpeg(mp3, 1.0, with_id3=True)
    sha = hashlib.sha256(data).hexdigest()
    out = run_worker({
        "contractVersion": "1.0",
        "jobId": "j7",
        "command": "INSPECT_AND_VERIFY_AUDIO",
        "sourcePath": str(mp3),
        "expectedSha256": sha,
        "derivativeWavPath": str(mp3),
    })
    assert out[-1]["type"] == "ERROR"
    assert out[-1]["errorCode"] == "INVALID_ARGUMENT"
    assert hashlib.sha256(mp3.read_bytes()).hexdigest() == sha


def test_network_protocol_source_rejected():
    out = run_worker({
        "contractVersion": "1.0",
        "jobId": "j8",
        "command": "INSPECT_AND_VERIFY_AUDIO",
        "sourcePath": "https://evil.example/payload.mp3",
        "expectedSha256": "a" * 64,
    })
    assert out[-1]["type"] == "ERROR"
    assert out[-1]["errorCode"] == "INVALID_ARGUMENT"


def test_malformed_sha256_rejected(tmp_path: Path):
    wav = tmp_path / "sample.wav"
    wav.write_bytes(synth_wav(0.2))
    out = run_worker({
        "contractVersion": "1.0",
        "jobId": "j9",
        "command": "INSPECT_AND_VERIFY_AUDIO",
        "sourcePath": str(wav),
        "expectedSha256": "not-a-valid-sha256",
    })
    assert out[-1]["type"] == "ERROR"
    assert out[-1]["errorCode"] == "INVALID_ARGUMENT"


def test_isolated_derivative_wav_preserves_original_sha(tmp_path: Path):
    mp3 = tmp_path / "worship_ref.mp3"
    data = real_mp3_via_ffmpeg(mp3, 1.0, with_id3=True)
    sha = hashlib.sha256(data).hexdigest()
    deriv = tmp_path / "derivatives" / "normalized.wav"

    out = run_worker({
        "contractVersion": "1.0",
        "jobId": "j10",
        "command": "INSPECT_AND_VERIFY_AUDIO",
        "sourcePath": str(mp3),
        "expectedSha256": sha,
        "derivativeWavPath": str(deriv),
    })
    res = out[-1]
    assert res["type"] == "RESULT", res
    d = res["data"]
    assert d["pcmDecodeVerified"] is True
    assert d["derivativePcmBytes"] is not None and d["derivativePcmBytes"] > 44
    assert d["derivativePcmSha256"] == hashlib.sha256(deriv.read_bytes()).hexdigest()
    assert hashlib.sha256(mp3.read_bytes()).hexdigest() == sha


def test_ws_audio_02_analyze_monophonic_melody_extracts_verified_notes(tmp_path: Path):
    wav = tmp_path / "melody_120bpm.wav"
    data = synth_monophonic_melody_wav(sample_rate=22050, bpm=120)
    wav.write_bytes(data)
    sha = hashlib.sha256(data).hexdigest()

    out = run_worker({
        "contractVersion": "1.0",
        "jobId": "j-analyze-mono",
        "command": "ANALYZE_AUDIO",
        "sourcePath": str(wav),
        "expectedSha256": sha,
    })
    res = out[-1]
    assert res["type"] == "RESULT", res
    d = res["data"]
    assert d["verifiedSha256"] == sha
    assert len(d["stages"]) == 10
    assert d["bpm"] is not None and 110 <= d["bpm"] <= 130
    assert d["key"] in ("C", "Am", "G", "Em")
    assert d["timeSignature"] in ("4/4", "3/4", "6/8")
    assert d["totalNotesDetected"] > 0
    assert d["noteExtractionStatus"] in ("DETECTED", "ESTIMATED")
    evals = {t["format"]: t for t in d["targetEvaluations"]}
    assert evals["MIDI"]["generatable"] is True
    assert evals["TABLATURE"]["generatable"] is True
    assert evals["CHORD_PRO"]["generatable"] is True
    assert evals["MUSIC_XML"]["generatable"] is True
    assert hashlib.sha256(wav.read_bytes()).hexdigest() == sha


def test_ws_audio_02_analyze_polyphonic_chords_recognizes_harmony_without_fabricating_notes(tmp_path: Path):
    wav = tmp_path / "polyphonic_chords.wav"
    data = synth_polyphonic_chords_wav(sample_rate=22050, bpm=120)
    wav.write_bytes(data)
    sha = hashlib.sha256(data).hexdigest()

    out = run_worker({
        "contractVersion": "1.0",
        "jobId": "j-analyze-poly",
        "command": "ANALYZE_AUDIO",
        "sourcePath": str(wav),
        "expectedSha256": sha,
    })
    res = out[-1]
    assert res["type"] == "RESULT", res
    d = res["data"]
    assert len(d["stages"]) == 10
    assert d["totalChordsDetected"] > 0
    assert d["key"] in ("C", "Am")
    assert d["totalNotesDetected"] == 0
    assert d["noteExtractionStatus"] in ("AMBIGUOUS", "UNSUPPORTED")
    evals = {t["format"]: t for t in d["targetEvaluations"]}
    assert evals["CHORD_PRO"]["generatable"] is True
    assert evals["MUSIC_XML"]["generatable"] is True
    assert evals["MIDI"]["generatable"] is False
    assert evals["MIDI"]["status"] == "NOT_GENERATABLE"
    assert evals["TABLATURE"]["generatable"] is False
    assert evals["TABLATURE"]["status"] == "NOT_GENERATABLE"


def test_ws_audio_02_analyze_silent_audio_returns_unsupported_without_fabrication(tmp_path: Path):
    wav = tmp_path / "silent.wav"
    data = synth_silent_wav(duration_s=2.0)
    wav.write_bytes(data)
    sha = hashlib.sha256(data).hexdigest()

    out = run_worker({
        "contractVersion": "1.0",
        "jobId": "j-analyze-silent",
        "command": "ANALYZE_AUDIO",
        "sourcePath": str(wav),
        "expectedSha256": sha,
    })
    res = out[-1]
    assert res["type"] == "RESULT", res
    d = res["data"]
    assert d["overallStatus"] == "UNSUPPORTED"
    assert d["bpm"] is None
    assert d["key"] is None
    assert d["timeSignature"] is None
    assert d["totalChordsDetected"] == 0
    assert d["totalNotesDetected"] == 0
    evals = {t["format"]: t for t in d["targetEvaluations"]}
    assert evals["CHORD_PRO"]["generatable"] is False
    assert evals["MIDI"]["generatable"] is False
    assert evals["TABLATURE"]["generatable"] is False


def test_b5_chained_id3v2_up_to_4_with_zero_padding_detected():
    tag = synth_id3v2(payload_size=16)
    chained = tag + (b"\x00" * 16) + tag + (b"\x00" * 16) + tag + (b"\x00" * 16) + tag + synth_mp3_frames(4)
    r = inspect_audio_signature(chained)
    assert r.valid and r.detected_format == "MP3" and r.has_id3v2
    assert r.id3_tag_size_bytes == len(tag) * 4 + 16 * 3


def test_b5_non_audio_ftyp_fails_closed_even_if_mpeg_sync_follows():
    # ISO-BMFF 'ftypisom' must fail-closed immediately instead of falling through to MPEG sync scan
    fake_mp4 = b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2" + synth_mp3_frames(4)
    r = inspect_audio_signature(fake_mp4)
    assert not r.valid and r.detected_format is None
    assert "isom" in (r.reason or "")

    # Supported audio brand 'M4A ' passes
    m4a = b"\x00\x00\x00\x18ftypM4A \x00\x00\x00\x00M4A mp42"
    r_m4a = inspect_audio_signature(m4a)
    assert r_m4a.valid and r_m4a.detected_format == "M4A"


def test_b5_webm_ebml_rejected_fail_closed():
    ebml_webm = b"\x1a\x45\xdf\xa3\x9f\x42\x86\x81\x01\x42\xf7\x81\x01\x42\xf2\x81\x04\x42\x82\x84webm"
    r = inspect_audio_signature(ebml_webm)
    assert not r.valid and r.detected_format is None


def test_b5_mpeg2_layer2_explicit_table():
    # MPEG-2 (version_id=2), Layer II (layer_id=2), bitrate_idx=9 (80 kbps), sr_idx=0 (22050 Hz)
    # b0=0xFF, b1=0xF4 (1111 0100 -> version=2, layer=2, crc=0), b2=0x90, b3=0x40
    hdr = parse_mpeg_frame_header(bytes([0xFF, 0xF4, 0x90, 0x40]), 0)
    assert hdr is not None
    assert hdr["version_id"] == 2
    assert hdr["layer_id"] == 2
    assert hdr["bitrate_kbps"] == 80
    assert hdr["sample_rate_hz"] == 22050



