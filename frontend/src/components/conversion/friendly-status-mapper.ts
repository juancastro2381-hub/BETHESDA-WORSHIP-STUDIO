/**
 * @file friendly-status-mapper.ts
 * @description Mapeador puro de estados musicales y mensajes humanos en español para músicos de iglesia.
 * Traduce cualquier estado técnico, código de disponibilidad o error de procesamiento
 * a un lenguaje claro, libre de jerga técnica.
 */

import type {
  AudioJobStatusDTO,
  FormatAvailabilityStatusDTO,
  FriendlyAudioStageCodeDTO,
} from '../../core/api/api-client.ts';

export interface FriendlyStageStep {
  readonly index: number;
  readonly code: FriendlyAudioStageCodeDTO;
  readonly label: string;
}

export const FRIENDLY_AUDIO_STAGE_STEPS: readonly FriendlyStageStep[] = [
  { index: 1, code: 'RECEIVING', label: 'Recibiendo tu canción' },
  { index: 2, code: 'ANALYZING', label: 'Preparando el material musical' },
  { index: 3, code: 'IDENTIFYING', label: 'Identificando acordes, ritmo e instrumentos' },
  { index: 4, code: 'PREPARING_FORMATS', label: 'Organizando los formatos musicales' },
  { index: 5, code: 'ORGANIZING_STAND', label: 'Preparando tu atril digital' },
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

  const pct =
    typeof job.progress === 'number' && Number.isFinite(job.progress)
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

  const stepMatch =
    FRIENDLY_AUDIO_STAGE_STEPS.find((s) => s.code === code) ?? FRIENDLY_AUDIO_STAGE_STEPS[0]!;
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
      return 'Cifrado de acordes';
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

export function mapAvailabilityToSpanishBadge(
  availabilityStatus: FormatAvailabilityStatusDTO | undefined,
  generatable: boolean
): {
  readonly label: string;
  readonly tone: 'ready' | 'review' | 'partial' | 'unavailable';
} {
  if (!generatable || availabilityStatus === 'NOT_GENERATABLE') {
    return { label: 'No disponible para esta grabación', tone: 'unavailable' };
  }
  if (availabilityStatus === 'PARTIALLY_GENERATED') {
    return { label: 'Material parcial (armónico / sin letra)', tone: 'partial' };
  }
  if (availabilityStatus === 'GENERATED_REQUIRES_REVIEW') {
    return { label: 'Listo (revisión sugerida)', tone: 'review' };
  }
  return { label: 'Disponible para usar', tone: 'ready' };
}

export function mapUnavailabilityToFriendlyMessage(format: string, rawReason?: string): string {
  const lower = (rawReason ?? '').toLowerCase();
  if (format === 'LYRICS_ONLY' || lower.includes('letra')) {
    return 'No se encontró una letra confirmada en esta grabación; un revisor puede agregarla luego.';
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
    return 'No pudimos procesar tu canción en este momento. Verifica el archivo o enlace e inténtalo de nuevo.';
  }
  const msg = rawError.trim();
  const hasTechnicalNoise =
    /WS-AUDIO|NOT_GENERATABLE|REVIEW_REQUIRED|PARTIALLY_GENERATED|GENERATED_REQUIRES_REVIEW|YOUTUBE_REFERENCE_ONLY|CONDITIONAL[_\s]PASS|DEMUCS|BASIC[_\s]?PITCH|SHA-256|\bDSP\b|\bSSRF\b|Error:|at\s+\w+\s*\(|ENOENT|ECONNREFUSED|TRACEBACK/i.test(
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
  if (/privada|local|https|youtube|streaming/i.test(msg)) {
    return 'Ese enlace no se puede descargar directamente. Asegúrate de usar un enlace HTTPS público autorizado o sube tu archivo de audio.';
  }
  return 'Ocurrió un inconveniente al preparar tu material musical. Puedes intentar nuevamente sin volver a subir el archivo.';
}

export function formatFileSizeSpanish(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatDurationSpanish(seconds: number | null | undefined): string | null {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
    return null;
  }
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return `${mins}:${secs.toString().padStart(2, '0')} min`;
}
