/**
 * @file friendly-status-mapper.ts
 * @description Mapeador puro de estados musicales y mensajes humanos en español para músicos de iglesia.
 * Traduce cualquier estado técnico o error de procesamiento a un lenguaje claro, libre de jerga técnica.
 */

import type { AudioJobStatusDTO, FriendlyAudioStageCodeDTO } from '../../core/api/api-client.ts';

export interface FriendlyStageStep {
  readonly index: number;
  readonly code: FriendlyAudioStageCodeDTO;
  readonly label: string;
}

export const FRIENDLY_AUDIO_STAGE_STEPS: readonly FriendlyStageStep[] = [
  { index: 1, code: 'RECEIVING', label: 'Recibiendo tu canción' },
  { index: 2, code: 'ANALYZING', label: 'Analizando la música' },
  { index: 3, code: 'IDENTIFYING', label: 'Identificando instrumentos y acordes' },
  { index: 4, code: 'PREPARING_FORMATS', label: 'Preparando partituras y cifrados' },
  { index: 5, code: 'ORGANIZING_STAND', label: 'Organizando el material para el atril' },
  { index: 6, code: 'READY', label: 'Tu material musical está listo' },
] as const;

export function mapJobToFriendlyStage(job: AudioJobStatusDTO | null): {
  code: FriendlyAudioStageCodeDTO;
  label: string;
  stepNumber: number;
  progressPercent: number | null;
  isTerminal: boolean;
  isError: boolean;
} {
  if (!job) {
    return {
      code: 'RECEIVING',
      label: 'Recibiendo tu canción',
      stepNumber: 1,
      progressPercent: null,
      isTerminal: false,
      isError: false,
    };
  }

  const pct = typeof job.progress === 'number' && Number.isFinite(job.progress)
    ? Math.max(0, Math.min(100, Math.round(job.progress)))
    : null;

  if (job.status === 'FAILED') {
    return {
      code: 'FAILED',
      label: 'No pudimos completar esta conversión',
      stepNumber: 0,
      progressPercent: pct,
      isTerminal: true,
      isError: true,
    };
  }

  if (job.status === 'CANCELLED') {
    return {
      code: 'CANCELLED',
      label: 'Conversión cancelada',
      stepNumber: 0,
      progressPercent: pct,
      isTerminal: true,
      isError: false,
    };
  }

  if (job.status === 'REVIEW_REQUIRED' || job.status === 'COMPLETED' || (pct !== null && pct >= 100)) {
    return {
      code: 'READY',
      label: 'Tu material musical está listo',
      stepNumber: 6,
      progressPercent: 100,
      isTerminal: true,
      isError: false,
    };
  }

  const code: FriendlyAudioStageCodeDTO =
    job.friendlyStageCode ??
    (pct !== null && pct >= 89
      ? 'ORGANIZING_STAND'
      : pct !== null && pct >= 73
        ? 'PREPARING_FORMATS'
        : pct !== null && pct >= 35
          ? 'IDENTIFYING'
          : pct !== null && pct >= 11
            ? 'ANALYZING'
            : 'RECEIVING');

  const stepMatch = FRIENDLY_AUDIO_STAGE_STEPS.find((s) => s.code === code) ?? FRIENDLY_AUDIO_STAGE_STEPS[0]!;
  return {
    code: stepMatch.code,
    label: job.friendlyStageLabel?.trim() || stepMatch.label,
    stepNumber: stepMatch.index,
    progressPercent: pct,
    isTerminal: false,
    isError: false,
  };
}

export function mapReadingFormatToSpanishLabel(format: string): string {
  switch (format) {
    case 'MUSIC_XML':
    case 'STAFF_NOTATION':
    case 'PARTITURE':
      return 'Partitura';
    case 'CHORD_PRO':
    case 'CHORD_SHEET':
    case 'CHORDS_WITH_LYRICS':
      return 'Cifrado con Letra';
    case 'LYRICS_ONLY':
    case 'LYRICS':
      return 'Letra Sola';
    case 'TABLATURE':
    case 'TAB':
      return 'Tablatura';
    case 'MIDI':
      return 'Archivo MIDI';
    default:
      return format;
  }
}

export function mapUnavailabilityToFriendlyMessage(format: string, rawReason?: string): string {
  const lower = (rawReason ?? '').toLowerCase();
  if (format === 'LYRICS_ONLY' || lower.includes('letra')) {
    return 'No se encontró una letra confirmada en esta grabación; puedes escribirla en la revisión musical.';
  }
  if (format === 'TABLATURE' || lower.includes('tablatura') || lower.includes('cuerda')) {
    return 'No hay notas melódicas claras para guitarra o bajo en esta fuente.';
  }
  if (format === 'MIDI' || format === 'MUSIC_XML' || lower.includes('notas')) {
    return 'La grabación no entregó notas individuales suficientemente claras para una partitura completa.';
  }
  return 'Este formato no está disponible con la información actual de la canción.';
}

/**
 * Elimina acrónimos internos y trazas técnicas antes de mostrar un aviso o error a un músico.
 */
export function formatFriendlyErrorMessage(rawError?: string | null): string {
  if (!rawError || !rawError.trim()) {
    return 'No pudimos procesar tu archivo en este momento. Verifica que el archivo no esté dañado e inténtalo de nuevo.';
  }
  const msg = rawError.trim();
  const hasTechnicalNoise =
    /WS-AUDIO|NOT_GENERATABLE|REVIEW_REQUIRED|CONDITIONAL[_\s]PASS|\bDSP\b|Error:|at\s+\w+\s*\(|ENOENT|ECONNREFUSED|TRACEBACK/i.test(
      msg
    );
  if (!hasTechnicalNoise && msg.length <= 220) {
    return msg;
  }
  if (/timeout|tiempo de espera/i.test(msg)) {
    return 'La canción tardó más de lo habitual en analizarse. Puedes intentar nuevamente en unos momentos.';
  }
  if (/firma binaria|magic|corrupt|invalid.*audio|decod/i.test(msg)) {
    return 'El archivo no parece ser un audio o partitura válidos o podría estar dañado. Prueba con otro archivo (MP3, WAV, M4A, FLAC, OGG, MIDI o MusicXML).';
  }
  if (/tamaño|size|mb|mib|límite/i.test(msg)) {
    return 'El archivo supera el tamaño máximo permitido para subirlo.';
  }
  if (/autoriz|permiso|forbidden|403|sesión|unauthorized|401/i.test(msg)) {
    return 'Tu sesión actual no tiene permiso para realizar esta acción o ha expirado. Inicia sesión con una cuenta autorizada.';
  }
  return 'Ocurrió un inconveniente al preparar tu música. Puedes reintentar ahora sin perder el archivo.';
}
