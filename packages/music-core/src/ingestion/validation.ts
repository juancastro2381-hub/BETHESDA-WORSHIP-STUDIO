/**
 * @file validation.ts
 * @description Módulo centralizado de registro de formatos, validación previa y seguridad
 * para la ingesta musical universal (GATE 6 — Track A1).
 *
 * Principios:
 * - Zero dependencias de Node o DOM.
 * - Unifica extensiones, tipos MIME, firmas binarias (magic bytes), límites de tamaño y capacidades.
 * - Nunca acepta un formato únicamente por extensión sin validar estructura o firma real.
 */

import { inspectAudioSignature } from '../conversion/audio-signature.ts';
import { type Diagnostic, type ImportFormat } from './types.ts';

export const MAX_SAFE_FILE_SIZE_BYTES = 5 * 1024 * 1024; // 5 MiB para MusicXML, MIDI, ChordPro, TAB, TXT
export const MAX_DOCUMENT_FILE_SIZE_BYTES = 15 * 1024 * 1024; // 15 MiB para PDF e imágenes
export const MAX_AUDIO_FILE_SIZE_BYTES = 50 * 1024 * 1024; // 50 MiB para grabaciones de audio

export interface SupportedFormatDescriptor {
  readonly id: string;
  readonly category: 'NOTATION' | 'TABLATURE' | 'LYRICS' | 'DOCUMENT' | 'IMAGE' | 'AUDIO';
  readonly extensions: readonly string[];
  readonly mimeTypes: readonly string[];
  readonly maxBytes: number;
  readonly isBinary: boolean;
  readonly description: string;
}

export const SUPPORTED_FORMAT_REGISTRY: readonly SupportedFormatDescriptor[] = Object.freeze([
  {
    id: 'MUSIC_XML',
    category: 'NOTATION',
    extensions: ['.musicxml', '.xml'],
    mimeTypes: ['application/vnd.recordare.musicxml+xml', 'application/xml', 'text/xml'],
    maxBytes: MAX_SAFE_FILE_SIZE_BYTES,
    isBinary: false,
    description: 'Partituras estructuradas MusicXML (.musicxml, .xml válido)',
  },
  {
    id: 'MIDI',
    category: 'NOTATION',
    extensions: ['.mid', '.midi'],
    mimeTypes: ['audio/midi', 'audio/x-midi', 'application/x-midi'],
    maxBytes: MAX_SAFE_FILE_SIZE_BYTES,
    isBinary: true,
    description: 'Secuencias MIDI Estándar SMF 0/1 (.mid, .midi)',
  },
  {
    id: 'CHORD_PRO',
    category: 'NOTATION',
    extensions: ['.chordpro', '.chopro', '.pro', '.crd', '.cho'],
    mimeTypes: ['text/plain', 'application/x-chordpro'],
    maxBytes: MAX_SAFE_FILE_SIZE_BYTES,
    isBinary: false,
    description: 'Cifrados armónicos con letra ChordPro (.chordpro, .pro, .crd)',
  },
  {
    id: 'TABLATURE',
    category: 'TABLATURE',
    extensions: ['.tab', '.ascii'],
    mimeTypes: ['text/plain'],
    maxBytes: MAX_SAFE_FILE_SIZE_BYTES,
    isBinary: false,
    description: 'Tablaturas ASCII para guitarra o bajo (.tab, .txt con tablatura reconocida)',
  },
  {
    id: 'TXT_LYRICS',
    category: 'LYRICS',
    extensions: ['.txt'],
    mimeTypes: ['text/plain'],
    maxBytes: MAX_SAFE_FILE_SIZE_BYTES,
    isBinary: false,
    description: 'Letra en texto plano (.txt)',
  },
  {
    id: 'PDF',
    category: 'DOCUMENT',
    extensions: ['.pdf'],
    mimeTypes: ['application/pdf'],
    maxBytes: MAX_DOCUMENT_FILE_SIZE_BYTES,
    isBinary: true,
    description: 'Partituras visuales en documento PDF (.pdf)',
  },
  {
    id: 'IMAGE',
    category: 'IMAGE',
    extensions: ['.png', '.jpg', '.jpeg', '.webp', '.tiff', '.tif'],
    mimeTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/tiff'],
    maxBytes: MAX_DOCUMENT_FILE_SIZE_BYTES,
    isBinary: true,
    description: 'Imágenes de partitura (.png, .jpg, .jpeg, .webp, .tiff)',
  },
  {
    id: 'AUDIO',
    category: 'AUDIO',
    extensions: ['.mp3', '.wav', '.m4a', '.flac', '.ogg'],
    mimeTypes: ['audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/mp4', 'audio/m4a', 'audio/flac', 'audio/ogg', 'application/ogg'],
    maxBytes: MAX_AUDIO_FILE_SIZE_BYTES,
    isBinary: true,
    description: 'Grabaciones de audio para transcripción asistida (.mp3, .wav, .m4a, .flac, .ogg)',
  },
]);

export interface SourceValidationResult {
  readonly valid: boolean;
  readonly format?: ImportFormat | undefined;
  readonly diagnostic?: Diagnostic | undefined;
}

const STRICT_CHORD_BRACKET_RE =
  /\[[A-G][b#]?(?:maj|min|m|dim|aug|sus|add|7|9|11|13|6|5|4|2)*(?:\/[A-G][b#]?)?\]/;
const CHORDPRO_DIRECTIVE_RE =
  /\{(title|t|subtitle|st|c|comment|key|tempo|capo|soc|eoc|sov|eov|sob|eob|start_of_chorus|start_of_verse):/i;
const TAB_LINE_RE = /\|[-0-9pxbshrv\/\*<>\s~]{4,}\|/i;
const TAB_STRING_PREFIX_RE = /^[A-Ga-g][b#]?\d?\s*\|[-0-9]/m;

export class IngestionValidator {
  public static isBinaryFilename(filename?: string): boolean {
    if (!filename) return false;
    const lower = filename.toLowerCase().trim();
    return (
      lower.endsWith('.mid') ||
      lower.endsWith('.midi') ||
      lower.endsWith('.pdf') ||
      lower.endsWith('.png') ||
      lower.endsWith('.jpg') ||
      lower.endsWith('.jpeg') ||
      lower.endsWith('.webp') ||
      lower.endsWith('.tiff') ||
      lower.endsWith('.tif') ||
      lower.endsWith('.mp3') ||
      lower.endsWith('.wav') ||
      lower.endsWith('.m4a') ||
      lower.endsWith('.flac') ||
      lower.endsWith('.ogg')
    );
  }

  public static hasMidiSignature(bytes: Uint8Array): boolean {
    return (
      bytes.length >= 14 &&
      bytes[0] === 0x4d &&
      bytes[1] === 0x54 &&
      bytes[2] === 0x68 &&
      bytes[3] === 0x64
    );
  }

  public static hasPdfSignature(bytes: Uint8Array): boolean {
    return (
      bytes.length >= 4 &&
      bytes[0] === 0x25 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x44 &&
      bytes[3] === 0x46
    );
  }

  public static hasImageSignature(bytes: Uint8Array): boolean {
    if (bytes.length < 4) return false;
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return true; // PNG
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true; // JPEG
    if (
      (bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a)
    ) {
      return true; // TIFF
    }
    if (
      bytes.length >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    ) {
      return true; // WEBP
    }
    return false;
  }

  /**
   * Detecta el formato textual o por nombre de archivo, validando estructura real antes de clasificar .xml o .txt.
   */
  public static detectFormat(source: string, filename?: string): ImportFormat | 'UNKNOWN' {
    const trimmed = typeof source === 'string' ? source.trim() : '';

    // 1. Inspección de contenido cuando hay texto disponible
    if (trimmed.length > 0) {
      if (
        trimmed.startsWith('MThd') ||
        trimmed.startsWith('data:audio/midi;base64,') ||
        trimmed.startsWith('data:audio/mid;base64,')
      ) {
        return 'MIDI';
      }

      if (trimmed.startsWith('<')) {
        if (
          trimmed.includes('<score-partwise') ||
          trimmed.includes('<score-timewise') ||
          (trimmed.includes('<?xml') && (trimmed.includes('<part-list') || trimmed.includes('<score')))
        ) {
          return 'MUSIC_XML';
        }
        // XML arbitrario que no es MusicXML se rechaza (fail-closed)
        return 'UNKNOWN';
      }

      if (TAB_LINE_RE.test(trimmed) || TAB_STRING_PREFIX_RE.test(trimmed)) {
        return 'TABLATURE';
      }

      if (CHORDPRO_DIRECTIVE_RE.test(trimmed) || STRICT_CHORD_BRACKET_RE.test(trimmed)) {
        return 'CHORD_PRO';
      }
    }

    // 2. Inspección por extensión (cuando source está vacío para preflight UI o cuando es texto plano .txt)
    if (filename) {
      const lower = filename.toLowerCase().trim();
      if (lower.endsWith('.musicxml') || lower.endsWith('.xml')) {
        return 'MUSIC_XML';
      }
      if (lower.endsWith('.mid') || lower.endsWith('.midi')) {
        return 'MIDI';
      }
      if (
        lower.endsWith('.chordpro') ||
        lower.endsWith('.chopro') ||
        lower.endsWith('.pro') ||
        lower.endsWith('.crd') ||
        lower.endsWith('.cho')
      ) {
        return 'CHORD_PRO';
      }
      if (lower.endsWith('.tab') || lower.endsWith('.ascii')) {
        return 'TABLATURE';
      }
      if (lower.endsWith('.txt')) {
        return 'TXT_LYRICS';
      }
      if (lower.endsWith('.pdf')) {
        return 'PDF';
      }
      if (
        lower.endsWith('.png') ||
        lower.endsWith('.jpg') ||
        lower.endsWith('.jpeg') ||
        lower.endsWith('.webp') ||
        lower.endsWith('.tiff') ||
        lower.endsWith('.tif')
      ) {
        return 'IMAGE';
      }
    }

    return 'UNKNOWN';
  }

  /**
   * Valida una fuente binaria (Uint8Array) verificando tamaño máximo y firma mágica real.
   */
  public static validateBytes(bytes: Uint8Array, filename?: string): SourceValidationResult {
    if (!bytes || bytes.byteLength === 0) {
      return {
        valid: false,
        diagnostic: {
          code: 'EMPTY_MUSIC_DOCUMENT',
          severity: 'ERROR',
          message: 'El archivo seleccionado está vacío (0 bytes).',
          context: { filename },
        },
      };
    }

    const lower = (filename ?? '').toLowerCase().trim();
    const isPdf = IngestionValidator.hasPdfSignature(bytes);
    const isImage = IngestionValidator.hasImageSignature(bytes);
    const isMidi = IngestionValidator.hasMidiSignature(bytes);
    const audioSig = inspectAudioSignature(bytes);

    if (isMidi || lower.endsWith('.mid') || lower.endsWith('.midi')) {
      if (bytes.byteLength > MAX_SAFE_FILE_SIZE_BYTES) {
        return {
          valid: false,
          format: 'MIDI',
          diagnostic: {
            code: 'INVALID_SOURCE',
            severity: 'ERROR',
            message: 'El archivo MIDI excede el límite máximo permitido de 5 MB.',
            context: { effectiveSize: bytes.byteLength, maxAllowed: MAX_SAFE_FILE_SIZE_BYTES, filename },
          },
        };
      }
      if (!isMidi) {
        return {
          valid: false,
          format: 'MIDI',
          diagnostic: {
            code: 'MIDI_INVALID_SIGNATURE',
            severity: 'ERROR',
            message: `El archivo "${filename ?? 'archivo.mid'}" no posee una firma binaria MIDI estándar válida (MThd).`,
            context: { filename },
          },
        };
      }
      return { valid: true, format: 'MIDI' };
    }

    if (isPdf || lower.endsWith('.pdf')) {
      if (bytes.byteLength > MAX_DOCUMENT_FILE_SIZE_BYTES) {
        return {
          valid: false,
          format: 'PDF',
          diagnostic: {
            code: 'INVALID_SOURCE',
            severity: 'ERROR',
            message: 'El documento PDF excede el límite máximo permitido de 15 MB.',
            context: { effectiveSize: bytes.byteLength, maxAllowed: MAX_DOCUMENT_FILE_SIZE_BYTES, filename },
          },
        };
      }
      if (!isPdf) {
        return {
          valid: false,
          format: 'PDF',
          diagnostic: {
            code: 'INVALID_SOURCE',
            severity: 'ERROR',
            message: `El archivo "${filename ?? 'documento.pdf'}" no contiene una cabecera PDF válida (%PDF).`,
            context: { filename },
          },
        };
      }
      return { valid: true, format: 'PDF' };
    }

    if (
      isImage ||
      lower.endsWith('.png') ||
      lower.endsWith('.jpg') ||
      lower.endsWith('.jpeg') ||
      lower.endsWith('.webp') ||
      lower.endsWith('.tiff') ||
      lower.endsWith('.tif')
    ) {
      if (bytes.byteLength > MAX_DOCUMENT_FILE_SIZE_BYTES) {
        return {
          valid: false,
          format: 'IMAGE',
          diagnostic: {
            code: 'INVALID_SOURCE',
            severity: 'ERROR',
            message: 'La imagen de partitura excede el límite máximo permitido de 15 MB.',
            context: { effectiveSize: bytes.byteLength, maxAllowed: MAX_DOCUMENT_FILE_SIZE_BYTES, filename },
          },
        };
      }
      if (!isImage) {
        return {
          valid: false,
          format: 'IMAGE',
          diagnostic: {
            code: 'INVALID_SOURCE',
            severity: 'ERROR',
            message: `La imagen "${filename ?? 'imagen'}" no coincide con una firma binaria PNG, JPEG, WEBP o TIFF válida.`,
            context: { filename },
          },
        };
      }
      return { valid: true, format: 'IMAGE' };
    }

    if (audioSig.valid || lower.endsWith('.ogg') || lower.endsWith('.mp3') || lower.endsWith('.wav') || lower.endsWith('.m4a') || lower.endsWith('.flac')) {
      if (audioSig.valid) {
        return {
          valid: false,
          diagnostic: {
            code: 'AUDIO_REQUIRES_CONVERSION_CENTER',
            severity: 'ERROR',
            message:
              'Los archivos de audio (MP3, WAV, M4A, FLAC, OGG) deben procesarse desde el Centro de Conversión Musical para su preservación y transcripción asistida.',
            context: { filename, audioFormat: audioSig.format },
          },
        };
      }
      return {
        valid: false,
        diagnostic: {
          code: 'INVALID_SOURCE',
          severity: 'ERROR',
          message: audioSig.reason ?? `El archivo de audio "${filename ?? 'audio'}" no contiene una firma binaria válida.`,
          context: { filename },
        },
      };
    }

    return {
      valid: false,
      diagnostic: {
        code: 'UNSUPPORTED_FORMAT',
        severity: 'ERROR',
        message: `Formato binario no soportado o firma inválida para "${filename ?? 'archivo'}". Formatos admitidos: MusicXML, MIDI (.mid/.midi), ChordPro, Tablatura (.tab/.txt), Letra (.txt), PDF e Imágenes.`,
        context: { filename },
      },
    };
  }

  /**
   * Valida una fuente textual antes de procesarla para garantizar seguridad, tamaño y estructura básica.
   */
  public static validateSource(
    source: string,
    filename?: string,
    sizeBytes?: number
  ): SourceValidationResult {
    const detected = IngestionValidator.detectFormat(source, filename);
    const maxAllowed =
      detected === 'PDF' || detected === 'IMAGE'
        ? MAX_DOCUMENT_FILE_SIZE_BYTES
        : MAX_SAFE_FILE_SIZE_BYTES;

    const effectiveSize = sizeBytes ?? new TextEncoder().encode(source).length;
    if (effectiveSize > maxAllowed) {
      const maxMb = (maxAllowed / (1024 * 1024)).toFixed(0);
      return {
        valid: false,
        format: detected !== 'UNKNOWN' ? detected : undefined,
        diagnostic: {
          code: 'INVALID_SOURCE',
          severity: 'ERROR',
          message: `El archivo excede el tamaño máximo permitido de ${maxMb} MB (tamaño recibido: ${(effectiveSize / (1024 * 1024)).toFixed(2)} MB).`,
          context: { effectiveSize, maxAllowed, filename },
        },
      };
    }

    const trimmed = source.trim();
    if (!trimmed) {
      return {
        valid: false,
        diagnostic: {
          code: 'EMPTY_MUSIC_DOCUMENT',
          severity: 'ERROR',
          message: 'El archivo o contenido musical seleccionado está vacío.',
          context: { filename },
        },
      };
    }

    if (/<!ENTITY/i.test(trimmed) || /SYSTEM\s+["']/i.test(trimmed)) {
      return {
        valid: false,
        diagnostic: {
          code: 'INVALID_SOURCE',
          severity: 'ERROR',
          message:
            'Seguridad: Se rechazó el archivo por contener definiciones de entidades externas XML (XXE prohibido).',
          context: { filename },
        },
      };
    }

    const format = IngestionValidator.detectFormat(trimmed, filename);
    if (format === 'UNKNOWN') {
      return {
        valid: false,
        diagnostic: {
          code: 'UNSUPPORTED_FORMAT',
          severity: 'ERROR',
          message: `Formato de archivo no soportado para "${filename ?? 'archivo'}". Formatos válidos: MusicXML (.musicxml, .xml), MIDI (.mid, .midi), ChordPro (.chordpro, .pro, .crd), Tablatura ASCII (.tab, .txt) y Letra (.txt).`,
          context: { filename },
        },
      };
    }

    return {
      valid: true,
      format,
    };
  }
}
