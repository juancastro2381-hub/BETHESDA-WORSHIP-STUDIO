/**
 * @file master-format-registry-ogg.test.ts
 * @description Master Platform Phase 2 verification: complete SUPPORTED_FORMAT_REGISTRY
 * parity across Audio (.mp3, .wav, .m4a, .flac, .ogg), Structured, Text, and Visual formats.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  IngestionValidator,
  SUPPORTED_FORMAT_REGISTRY,
} from '../ingestion/validation.ts';
import { inspectAudioSignature } from '../conversion/audio-signature.ts';

describe('Master Platform — Universal Format Registry & OGG Parity', () => {
  it('1. Registers all required audio extensions including .ogg cleanly', () => {
    const audio = SUPPORTED_FORMAT_REGISTRY.find((f) => f.id === 'AUDIO');
    assert.ok(audio);
    for (const ext of ['.mp3', '.wav', '.m4a', '.flac', '.ogg']) {
      assert.ok(audio.extensions.includes(ext), `Missing audio extension ${ext}`);
      assert.strictEqual(IngestionValidator.isBinaryFilename(`track${ext}`), true);
    }
    assert.ok(audio.mimeTypes.includes('audio/ogg'));
  });

  it('2. Validates genuine OggS binary headers and rejects spoofed .ogg text payloads', () => {
    const oggHeader = new Uint8Array([
      0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x01, 0x1e, 0x01, 0x76, 0x6f, 0x72,
      0x62, 0x69, 0x73, 0x00,
    ]);
    const sigOk = inspectAudioSignature(oggHeader);
    assert.strictEqual(sigOk.valid, true);
    assert.strictEqual(sigOk.format, 'OGG');

    const routedAudio = IngestionValidator.validateBytes(oggHeader, 'canto.ogg');
    assert.strictEqual(routedAudio.diagnostic?.code, 'AUDIO_REQUIRES_CONVERSION_CENTER');

    const fakeOgg = new TextEncoder().encode('This is plain text pretending to be an ogg file');
    const spoofCheck = IngestionValidator.validateBytes(fakeOgg, 'fake.ogg');
    assert.strictEqual(spoofCheck.valid, false);
    assert.strictEqual(spoofCheck.diagnostic?.code, 'INVALID_SOURCE');
  });
});
