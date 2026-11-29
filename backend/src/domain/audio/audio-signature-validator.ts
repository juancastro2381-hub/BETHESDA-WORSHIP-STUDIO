/**
 * @file audio-signature-validator.ts
 * @description Validador unificado de firmas binarias de audio para el backend de Bethesda Worship Studio.
 * Delega la inspección binaria pura a `@bethesda/music-core/conversion` y añade
 * validación estricta de MIME con mapeo a `ValidationError` HTTP.
 */

import {
  AUDIO_EXTENSIONS,
  type AudioFormat,
  type AudioSignatureResult,
  type MpegFrameHeader,
  audioFormatFamilyFromMime,
  hasAudioExtension,
  inspectAudioSignature,
  parseMpegFrameHeader,
} from '@bethesda/music-core/conversion';
import { ValidationError } from '../errors.ts';

export {
  AUDIO_EXTENSIONS,
  type AudioFormat,
  type AudioSignatureResult,
  type MpegFrameHeader,
  audioFormatFamilyFromMime,
  hasAudioExtension,
  inspectAudioSignature,
  parseMpegFrameHeader,
};

function u32le(bytes: Uint8Array | Buffer, offset: number): number {
  return (
    (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16) | (bytes[offset + 3]! << 24)) >>> 0
  );
}

/**
 * Valida la firma binaria de un buffer y opcionalmente comprueba coherencia con el MIME declarado.
 * Lanza ValidationError si el archivo no es un audio admitido o si hay conflicto MIME.
 */
export function validateAudioBuffer(buffer: Buffer | Uint8Array, declaredMimeType?: string): AudioSignatureResult {
  const result = inspectAudioSignature(buffer);
  if (!result.valid || !result.format) {
    throw new ValidationError(
      result.reason ?? 'El archivo no posee una firma binaria de audio válida o está corrupto.'
    );
  }

  if (declaredMimeType) {
    const family = audioFormatFamilyFromMime(declaredMimeType);
    if (family !== 'GENERIC' && family !== 'UNKNOWN' && family !== result.format) {
      throw new ValidationError(
        `Inconsistencia MIME: el archivo contiene datos binarios ${result.format} pero fue declarado como '${declaredMimeType}'.`
      );
    }
  }

  return result;
}

/**
 * Función compatible con AudioIngestionAdapter.detectAudioFormatFromBytes().
 */
export function detectAudioFormatFromBytes(buffer: Buffer | Uint8Array): {
  format: AudioFormat;
  mimeType: string;
  durationEstimateSeconds?: number;
} {
  const result = validateAudioBuffer(buffer);
  let durationEstimateSeconds: number | undefined;

  if (result.format === 'WAV' && buffer.length >= 32) {
    try {
      const byteRate = u32le(buffer, 28);
      if (byteRate > 0) {
        durationEstimateSeconds = Math.round((buffer.length - 44) / byteRate);
      }
    } catch {
      // Ignorar fallo de estimación
    }
  } else if (result.format === 'MP3' && result.bitrateKbps && result.bitrateKbps > 0) {
    const audioBytes = buffer.length - result.id3TagSizeBytes;
    if (audioBytes > 0) {
      durationEstimateSeconds = Math.round((audioBytes * 8) / (result.bitrateKbps * 1000));
    }
  }

  return {
    format: result.format!,
    mimeType: result.mimeType!,
    ...(durationEstimateSeconds !== undefined ? { durationEstimateSeconds } : {}),
  };
}
