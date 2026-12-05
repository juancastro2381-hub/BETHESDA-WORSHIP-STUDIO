/**
 * @file midi-importer.ts
 * @description Importador binario Standard MIDI File (SMF 0 / 1 / 2) puro en TypeScript (navegador y Node).
 *
 * Principios:
 * - Zero dependencias de Node (`node:*`, `Buffer`, `process`) ni de DOM (`window`, `document`).
 * - Opera exclusivamente con `Uint8Array`, `DataView` y `TextDecoder`.
 * - Preserva pistas, canales, eventos de tempo, métricas, armaduras, alturas, velocidades,
 *   acordes polifónicos simultáneos, metadatos de programa General MIDI y ticks absolutos a 480 TPQN.
 * - CERO fabricación silenciosa de tempo, métrica o tonalidad si no están declarados en el archivo MIDI.
 * - Emite diagnósticos estructurados explícitos ante eventos no soportados (SysEx, pitch bend,
 *   controladores, aftertouch, divisiones SMPTE, Note-On/Off sin pareja) o bytes malformados.
 */

import { CanonicalMusicPayload } from '../../canonical-model/canonical-music-payload.ts';
import { InstrumentTrack } from '../../canonical-model/instrument-track.ts';
import { KeySignatureReference } from '../../canonical-model/key-signature-reference.ts';
import { Measure } from '../../canonical-model/measure.ts';
import { Note, Rest, Voice } from '../../canonical-model/musical-event.ts';
import { TempoEvent, TempoMap } from '../../canonical-model/tempo-map.ts';
import { TimeSignature } from '../../canonical-model/time-signature.ts';
import { Timeline } from '../../canonical-model/timeline.ts';
import { CANONICAL_TPQN, type InstrumentFamily, type TieType } from '../../canonical-model/types.ts';
import { Accidental } from '../../music-theory/accidental.ts';
import { KeySignature } from '../../music-theory/key-signature.ts';
import { MusicalKey, type KeyMode } from '../../music-theory/musical-key.ts';
import { NoteName, type BaseNoteLetter } from '../../music-theory/note-name.ts';
import { Pitch } from '../../music-theory/pitch.ts';
import { IngestionResult, type MusicImporter } from '../importer-contract.ts';
import { ProvenanceManager } from '../provenance.ts';
import {
  type Diagnostic,
  type DiagnosticSeverity,
  type DiagnosticSourceLocation,
  type ImportOptions,
  type ImportStatistics,
} from '../types.ts';

export const MIDI_DIAGNOSTIC_CODES = {
  INVALID_SIGNATURE: 'MIDI_INVALID_SIGNATURE',
  MALFORMED_HEADER: 'MIDI_MALFORMED_HEADER',
  UNSUPPORTED_SMPTE_DIVISION: 'MIDI_UNSUPPORTED_SMPTE_DIVISION',
  EMPTY_TRACKS: 'MIDI_EMPTY_TRACKS',
  TRUNCATED_CHUNK: 'MIDI_TRUNCATED_CHUNK',
  UNKNOWN_CHUNK_SKIPPED: 'MIDI_UNKNOWN_CHUNK_SKIPPED',
  MALFORMED_VLQ: 'MIDI_MALFORMED_VLQ',
  TRUNCATED_VLQ: 'MIDI_TRUNCATED_VLQ',
  INVALID_RUNNING_STATUS: 'MIDI_INVALID_RUNNING_STATUS',
  UNSUPPORTED_FORMAT_2: 'MIDI_UNSUPPORTED_FORMAT_2',
  UNSUPPORTED_SYSEX: 'MIDI_UNSUPPORTED_SYSEX',
  UNSUPPORTED_PITCH_BEND: 'MIDI_UNSUPPORTED_PITCH_BEND',
  UNSUPPORTED_CONTROLLER: 'MIDI_UNSUPPORTED_CONTROLLER',
  UNSUPPORTED_AFTERTOUCH: 'MIDI_UNSUPPORTED_AFTERTOUCH',
  UNSUPPORTED_SYSTEM_COMMON: 'MIDI_UNSUPPORTED_SYSTEM_COMMON',
  UNSUPPORTED_META_EVENT: 'MIDI_UNSUPPORTED_META_EVENT',
  UNMATCHED_NOTE_ON: 'MIDI_UNMATCHED_NOTE_ON',
  UNMATCHED_NOTE_OFF: 'MIDI_UNMATCHED_NOTE_OFF',
  INVALID_TIME_SIGNATURE: 'MIDI_INVALID_TIME_SIGNATURE',
  INVALID_KEY_SIGNATURE: 'MIDI_INVALID_KEY_SIGNATURE',
  UNMETERED_TIMELINE: 'MIDI_UNMETERED_TIMELINE',
  MISSING_KEY_SIGNATURE: 'MIDI_MISSING_KEY_SIGNATURE',
  MISSING_TEMPO: 'MIDI_MISSING_TEMPO',
  NO_NOTES_FOUND: 'MIDI_NO_NOTES_FOUND',
} as const;

export type MidiDiagnosticCode = (typeof MIDI_DIAGNOSTIC_CODES)[keyof typeof MIDI_DIAGNOSTIC_CODES];

export interface MidiParsedNote {
  readonly pitch: number;
  readonly velocity: number;
  readonly channel: number;
  readonly startTickMidi: number;
  readonly durationTicksMidi: number;
  readonly startTickCanonical: number;
  readonly durationTicksCanonical: number;
  readonly unmatchedNoteOn?: boolean | undefined;
}

export interface MidiTempoEvent {
  readonly tickMidi: number;
  readonly tickCanonical: number;
  readonly microsecondsPerQuarterNote: number;
  readonly bpm: number;
}

export interface MidiTimeSignatureEvent {
  readonly tickMidi: number;
  readonly tickCanonical: number;
  readonly numerator: number;
  readonly denominator: number;
}

export interface MidiKeySignatureEvent {
  readonly tickMidi: number;
  readonly tickCanonical: number;
  readonly sharpsFlats: number;
  readonly isMinor: boolean;
  readonly keyName: string;
}

export interface MidiParsedTrack {
  readonly trackIndex: number;
  readonly trackName: string;
  readonly instrumentName?: string | undefined;
  readonly channel?: number | undefined;
  readonly programNumber?: number | undefined;
  readonly notes: readonly MidiParsedNote[];
  readonly totalTicksMidi: number;
  readonly totalTicksCanonical: number;
}

export interface MidiParsedData {
  readonly format: number;
  readonly trackCount: number;
  readonly division: number;
  readonly tracks: readonly MidiParsedTrack[];
  readonly tempoEvents: readonly MidiTempoEvent[];
  readonly timeSignatures: readonly MidiTimeSignatureEvent[];
  readonly keySignatures: readonly MidiKeySignatureEvent[];
  readonly defaultBpm: number | null;
  readonly defaultTimeSignature: { numerator: number; denominator: number } | null;
  readonly defaultKey: string | null;
  readonly totalDurationTicksCanonical: number;
}

export interface MidiParseResult {
  readonly ok: boolean;
  readonly data?: MidiParsedData | undefined;
  readonly diagnostics: readonly Diagnostic[];
}

export interface MidiImportOptions extends ImportOptions {
  readonly sourceName?: string | undefined;
}

export function createMidiDiagnostic(
  code: MidiDiagnosticCode | string,
  severity: DiagnosticSeverity,
  message: string,
  location?: DiagnosticSourceLocation,
  context?: Record<string, unknown>
): Diagnostic {
  const diag: Diagnostic = { code, severity, message };
  if (location) diag.location = location;
  if (context) diag.context = context;
  return diag;
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  let out = '';
  const end = Math.min(bytes.length, offset + length);
  for (let i = offset; i < end; i++) {
    out += String.fromCharCode(bytes[i]!);
  }
  return out;
}

function readVlq(
  bytes: Uint8Array,
  startOffset: number,
  maxOffset: number
): { ok: true; value: number; nextOffset: number } | { ok: false; code: MidiDiagnosticCode; message: string } {
  let value = 0;
  let bytesRead = 0;
  let offset = startOffset;

  while (offset < maxOffset) {
    const b = bytes[offset++]!;
    bytesRead++;
    value = (value << 7) | (b & 0x7f);

    if (bytesRead > 4) {
      return {
        ok: false,
        code: MIDI_DIAGNOSTIC_CODES.MALFORMED_VLQ,
        message: `Secuencia VLQ MIDI malformada (excede 4 bytes / 28 bits) en offset ${offset}.`,
      };
    }

    if ((b & 0x80) === 0) {
      return { ok: true, value, nextOffset: offset };
    }
  }

  return {
    ok: false,
    code: MIDI_DIAGNOSTIC_CODES.TRUNCATED_VLQ,
    message: `Secuencia VLQ MIDI truncada antes de completarse en offset ${startOffset}.`,
  };
}

function midiPitchToComponents(midiPitch: number): {
  letter: BaseNoteLetter;
  semitones: number;
  octave: number;
} {
  const clamped = Math.max(0, Math.min(127, Math.round(midiPitch)));
  const octave = Math.floor(clamped / 12) - 1;
  const pitchClass = clamped % 12;
  const table: readonly { letter: BaseNoteLetter; semitones: number }[] = [
    { letter: 'C', semitones: 0 },
    { letter: 'C', semitones: 1 },
    { letter: 'D', semitones: 0 },
    { letter: 'E', semitones: -1 },
    { letter: 'E', semitones: 0 },
    { letter: 'F', semitones: 0 },
    { letter: 'F', semitones: 1 },
    { letter: 'G', semitones: 0 },
    { letter: 'A', semitones: -1 },
    { letter: 'A', semitones: 0 },
    { letter: 'B', semitones: -1 },
    { letter: 'B', semitones: 0 },
  ];
  const entry = table[pitchClass]!;
  return { letter: entry.letter, semitones: entry.semitones, octave };
}

function keySignatureToString(sharpsFlats: number, isMinor: boolean): string {
  const majorKeys: Record<number, string> = {
    [-7]: 'Cb',
    [-6]: 'Gb',
    [-5]: 'Db',
    [-4]: 'Ab',
    [-3]: 'Eb',
    [-2]: 'Bb',
    [-1]: 'F',
    [0]: 'C',
    [1]: 'G',
    [2]: 'D',
    [3]: 'A',
    [4]: 'E',
    [5]: 'B',
    [6]: 'F#',
    [7]: 'C#',
  };
  const minorKeys: Record<number, string> = {
    [-7]: 'Abm',
    [-6]: 'Ebm',
    [-5]: 'Bbm',
    [-4]: 'Fm',
    [-3]: 'Cm',
    [-2]: 'Gm',
    [-1]: 'Dm',
    [0]: 'Am',
    [1]: 'Em',
    [2]: 'Bm',
    [3]: 'F#m',
    [4]: 'C#m',
    [5]: 'G#m',
    [6]: 'D#m',
    [7]: 'A#m',
  };
  return isMinor ? minorKeys[sharpsFlats] ?? 'Am' : majorKeys[sharpsFlats] ?? 'C';
}

function detectInstrumentFamily(
  trackName: string,
  channel?: number,
  programNumber?: number
): InstrumentFamily {
  if (channel === 9) return 'DRUMS';
  const name = trackName.toLowerCase();
  if (/drum|bater|perc/i.test(name)) return 'DRUMS';
  if (/bass|bajo/i.test(name)) return 'BASS';
  if (/guitar|acoust|electr/i.test(name)) return 'GUITAR';
  if (/piano|key|teclad|organ|synth|pad/i.test(name)) return 'KEYS';
  if (/vocal|voice|voz|lead|choir|coro|soprano|alto|tenor/i.test(name)) return 'VOCALS';
  if (/string|violin|cello|orchestr|cuerda/i.test(name)) return 'STRINGS';
  if (/brass|horn|trumpet|trombon/i.test(name)) return 'BRASS';
  if (/sax|flute|oboe|clarinet|wind/i.test(name)) return 'WOODWINDS';

  if (programNumber !== undefined) {
    if (programNumber >= 0 && programNumber <= 23) return 'KEYS';
    if (programNumber >= 24 && programNumber <= 31) return 'GUITAR';
    if (programNumber >= 32 && programNumber <= 39) return 'BASS';
    if (programNumber >= 40 && programNumber <= 47) return 'STRINGS';
    if (programNumber >= 52 && programNumber <= 55) return 'VOCALS';
    if (programNumber >= 56 && programNumber <= 63) return 'BRASS';
    if (programNumber >= 64 && programNumber <= 79) return 'WOODWINDS';
  }
  return 'OTHER';
}

interface MeasureBoundary {
  readonly number: number;
  readonly startTick: number;
  readonly durationTicks: number;
  readonly timeSignature: TimeSignature | null;
}

interface TrackLaneNote {
  readonly pitch: number;
  readonly velocity: number;
  readonly channel: number;
  readonly startTick: number;
  readonly durationTicks: number;
  readonly voiceId: number;
  readonly chordId?: string | undefined;
}

export class MidiImporter implements MusicImporter {
  public static readonly IMPORTER_NAME = 'Bethesda Pure-TS SMF MIDI Importer';
  public static readonly IMPORTER_VERSION = '2.0.0';

  public readonly format = 'MIDI' as const;
  public readonly name = MidiImporter.IMPORTER_NAME;
  public readonly version = MidiImporter.IMPORTER_VERSION;

  public static isMidiFile(bytes: Uint8Array): boolean {
    if (!bytes || bytes.length < 14) return false;
    return (
      bytes[0] === 0x4d &&
      bytes[1] === 0x54 &&
      bytes[2] === 0x68 &&
      bytes[3] === 0x64
    );
  }

  public canHandle(source: string | Uint8Array, filename?: string): boolean {
    if (source instanceof Uint8Array) {
      return MidiImporter.isMidiFile(source);
    }
    if (filename) {
      const lower = filename.toLowerCase().trim();
      if (lower.endsWith('.mid') || lower.endsWith('.midi')) {
        return true;
      }
    }
    if (typeof source === 'string') {
      if (source.startsWith('MThd') || source.startsWith('data:audio/midi;base64,') || source.startsWith('data:audio/mid;base64,')) {
        return true;
      }
    }
    return false;
  }

  /**
   * Parsea bytes crudos SMF (0 / 1 / 2) utilizando exclusivamente Uint8Array y DataView.
   */
  public static parse(bytes: Uint8Array): MidiParseResult {
    const diagnostics: Diagnostic[] = [];

    if (!bytes || bytes.length < 14 || !this.isMidiFile(bytes)) {
      diagnostics.push(
        createMidiDiagnostic(
          MIDI_DIAGNOSTIC_CODES.INVALID_SIGNATURE,
          'ERROR',
          'Firma de archivo MIDI inválida: no comienza con la cabecera mágica "MThd" o es menor a 14 bytes.'
        )
      );
      return { ok: false, diagnostics };
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 4; // 'MThd' ya verificado
    const headerLength = view.getUint32(offset, false);
    offset += 4;

    if (headerLength < 6 || 8 + headerLength > bytes.length) {
      diagnostics.push(
        createMidiDiagnostic(
          MIDI_DIAGNOSTIC_CODES.MALFORMED_HEADER,
          'ERROR',
          `Cabecera MThd corrupta o truncada (longitud declarada: ${headerLength} bytes).`
        )
      );
      return { ok: false, diagnostics };
    }

    const format = view.getUint16(offset, false);
    offset += 2;
    const declaredTrackCount = view.getUint16(offset, false);
    offset += 2;
    const division = view.getUint16(offset, false);
    offset += 2;

    if (headerLength > 6) {
      offset += headerLength - 6;
    }

    if (format === 2) {
      diagnostics.push(
        createMidiDiagnostic(
          MIDI_DIAGNOSTIC_CODES.UNSUPPORTED_FORMAT_2,
          'WARNING',
          'El archivo usa SMF Formato 2 (patrones independientes); se importarán sus pistas secuencialmente en una línea temporal común.'
        )
      );
    }

    if (division <= 0 || (division & 0x8000) !== 0) {
      diagnostics.push(
        createMidiDiagnostic(
          MIDI_DIAGNOSTIC_CODES.UNSUPPORTED_SMPTE_DIVISION,
          'ERROR',
          `División temporal SMPTE o nula no soportada (0x${division.toString(16)}). Se requiere TPQN > 0.`
        )
      );
      return { ok: false, diagnostics };
    }

    if (declaredTrackCount === 0) {
      diagnostics.push(
        createMidiDiagnostic(
          MIDI_DIAGNOSTIC_CODES.EMPTY_TRACKS,
          'ERROR',
          'La cabecera MIDI declara 0 pistas (MTrk).'
        )
      );
      return { ok: false, diagnostics };
    }

    const toCanonicalTicks = (midiTicks: number): number => {
      if (division === CANONICAL_TPQN) return midiTicks;
      return Math.round((midiTicks * CANONICAL_TPQN) / division);
    };

    const tracks: MidiParsedTrack[] = [];
    const tempoEvents: MidiTempoEvent[] = [];
    const timeSignatures: MidiTimeSignatureEvent[] = [];
    const keySignatures: MidiKeySignatureEvent[] = [];

    let processedTracks = 0;
    while (processedTracks < declaredTrackCount && offset < bytes.length) {
      if (offset + 8 > bytes.length) {
        diagnostics.push(
          createMidiDiagnostic(
            MIDI_DIAGNOSTIC_CODES.TRUNCATED_CHUNK,
            processedTracks === 0 ? 'ERROR' : 'WARNING',
            `Chunk MIDI truncado en offset ${offset} (faltan bytes de cabecera de chunk).`
          )
        );
        if (processedTracks === 0) return { ok: false, diagnostics };
        break;
      }

      const chunkId = readAscii(bytes, offset, 4);
      offset += 4;
      const chunkLength = view.getUint32(offset, false);
      offset += 4;

      if (chunkId !== 'MTrk') {
        diagnostics.push(
          createMidiDiagnostic(
            MIDI_DIAGNOSTIC_CODES.UNKNOWN_CHUNK_SKIPPED,
            'INFO',
            `Chunk MIDI no estándar "${chunkId}" (${chunkLength} bytes) omitido de forma segura.`,
            undefined,
            { chunkId, chunkLength }
          )
        );
        offset = Math.min(bytes.length, offset + chunkLength);
        continue;
      }

      processedTracks++;
      let trackEnd = offset + chunkLength;
      if (trackEnd > bytes.length) {
        diagnostics.push(
          createMidiDiagnostic(
            MIDI_DIAGNOSTIC_CODES.TRUNCATED_CHUNK,
            'WARNING',
            `Pista ${processedTracks}: la longitud declarada (${chunkLength} bytes) excede el fin del archivo; se procesa hasta el límite real.`,
            undefined,
            { trackIndex: processedTracks, declaredLength: chunkLength }
          )
        );
        trackEnd = bytes.length;
      }

      let trackCurrentTick = 0;
      let lastStatusByte = 0;
      let trackName = `Pista ${processedTracks}`;
      let instrumentName: string | undefined;
      let detectedChannel: number | undefined;
      let detectedProgram: number | undefined;

      // Contadores de eventos no soportados por pista para emitir diagnósticos estructurados sin saturación
      let sysexCount = 0;
      let firstSysexTick = -1;
      let pitchBendCount = 0;
      let firstPitchBendTick = -1;
      let aftertouchCount = 0;
      let firstAftertouchTick = -1;
      const unsupportedControllers = new Set<number>();
      let controllerCount = 0;
      const unsupportedMetaTypes = new Set<number>();

      const activeNotes = new Map<string, Array<{ startTick: number; velocity: number }>>();
      const completedNotes: MidiParsedNote[] = [];

      while (offset < trackEnd) {
        const deltaRes = readVlq(bytes, offset, trackEnd);
        if (!deltaRes.ok) {
          diagnostics.push(
            createMidiDiagnostic(deltaRes.code, 'ERROR', deltaRes.message, undefined, {
              trackIndex: processedTracks,
            })
          );
          return { ok: false, diagnostics };
        }
        trackCurrentTick += deltaRes.value;
        offset = deltaRes.nextOffset;

        if (offset >= trackEnd) break;

        let statusByte = bytes[offset]!;
        if (statusByte >= 0x80) {
          offset++;
          if (statusByte < 0xf0) {
            lastStatusByte = statusByte;
          } else if (statusByte < 0xf8) {
            lastStatusByte = 0;
          }
        } else {
          if (lastStatusByte === 0) {
            diagnostics.push(
              createMidiDiagnostic(
                MIDI_DIAGNOSTIC_CODES.INVALID_RUNNING_STATUS,
                'ERROR',
                `Running status MIDI inválido en offset ${offset} (pista ${processedTracks}): byte de datos 0x${statusByte.toString(16)} sin status previo.`,
                undefined,
                { trackIndex: processedTracks, offset }
              )
            );
            return { ok: false, diagnostics };
          }
          statusByte = lastStatusByte;
        }

        // Meta Event (0xFF)
        if (statusByte === 0xff) {
          if (offset >= trackEnd) break;
          const metaType = bytes[offset++]!;
          const lenRes = readVlq(bytes, offset, trackEnd);
          if (!lenRes.ok) {
            diagnostics.push(
              createMidiDiagnostic(lenRes.code, 'ERROR', lenRes.message, undefined, {
                trackIndex: processedTracks,
              })
            );
            return { ok: false, diagnostics };
          }
          let metaLen = lenRes.value;
          offset = lenRes.nextOffset;
          if (offset + metaLen > trackEnd) {
            metaLen = trackEnd - offset;
          }
          const metaSlice = bytes.subarray(offset, offset + metaLen);
          offset += metaLen;

          if (metaType === 0x03) {
            const decoded = utf8Decoder.decode(metaSlice).trim();
            if (decoded) trackName = decoded;
          } else if (metaType === 0x04) {
            const decoded = utf8Decoder.decode(metaSlice).trim();
            if (decoded) instrumentName = decoded;
          } else if (metaType === 0x51 && metaLen >= 3) {
            const mpqn = (metaSlice[0]! << 16) | (metaSlice[1]! << 8) | metaSlice[2]!;
            if (mpqn > 0) {
              const bpm = Math.round((60_000_000 / mpqn) * 10) / 10;
              tempoEvents.push({
                tickMidi: trackCurrentTick,
                tickCanonical: toCanonicalTicks(trackCurrentTick),
                microsecondsPerQuarterNote: mpqn,
                bpm,
              });
            }
          } else if (metaType === 0x58 && metaLen >= 2) {
            const num = metaSlice[0]!;
            const den = Math.pow(2, metaSlice[1]!);
            if (num > 0 && den > 0 && Number.isInteger(den)) {
              timeSignatures.push({
                tickMidi: trackCurrentTick,
                tickCanonical: toCanonicalTicks(trackCurrentTick),
                numerator: num,
                denominator: den,
              });
            } else {
              diagnostics.push(
                createMidiDiagnostic(
                  MIDI_DIAGNOSTIC_CODES.INVALID_TIME_SIGNATURE,
                  'WARNING',
                  `Meta-evento de métrica MIDI inválido (${num}/${den}) en tick ${trackCurrentTick}; se ignora.`
                )
              );
            }
          } else if (metaType === 0x59 && metaLen >= 2) {
            const metaView = new DataView(
              metaSlice.buffer,
              metaSlice.byteOffset,
              metaSlice.byteLength
            );
            const sf = metaView.getInt8(0);
            const mi = metaSlice[1]!;
            if (sf >= -7 && sf <= 7) {
              const isMinor = mi === 1;
              keySignatures.push({
                tickMidi: trackCurrentTick,
                tickCanonical: toCanonicalTicks(trackCurrentTick),
                sharpsFlats: sf,
                isMinor,
                keyName: keySignatureToString(sf, isMinor),
              });
            } else {
              diagnostics.push(
                createMidiDiagnostic(
                  MIDI_DIAGNOSTIC_CODES.INVALID_KEY_SIGNATURE,
                  'WARNING',
                  `Meta-evento de armadura MIDI fuera de rango (sf=${sf}) en tick ${trackCurrentTick}; se ignora.`
                )
              );
            }
          } else if (metaType === 0x2f) {
            break;
          } else if (
            metaType !== 0x00 &&
            metaType !== 0x01 &&
            metaType !== 0x02 &&
            metaType !== 0x05 &&
            metaType !== 0x06 &&
            metaType !== 0x07 &&
            metaType !== 0x20 &&
            metaType !== 0x21 &&
            metaType !== 0x54
          ) {
            unsupportedMetaTypes.add(metaType);
          }
          continue;
        }

        // SysEx Events (0xF0 o 0xF7)
        if (statusByte === 0xf0 || statusByte === 0xf7) {
          const lenRes = readVlq(bytes, offset, trackEnd);
          if (!lenRes.ok) {
            diagnostics.push(
              createMidiDiagnostic(lenRes.code, 'ERROR', lenRes.message, undefined, {
                trackIndex: processedTracks,
              })
            );
            return { ok: false, diagnostics };
          }
          sysexCount++;
          if (firstSysexTick < 0) firstSysexTick = trackCurrentTick;
          offset = Math.min(trackEnd, lenRes.nextOffset + lenRes.value);
          continue;
        }

        // System Common / Realtime (0xF1..0xFE)
        if (statusByte >= 0xf1) {
          if (statusByte === 0xf2) offset = Math.min(trackEnd, offset + 2);
          else if (statusByte === 0xf1 || statusByte === 0xf3) offset = Math.min(trackEnd, offset + 1);
          diagnostics.push(
            createMidiDiagnostic(
              MIDI_DIAGNOSTIC_CODES.UNSUPPORTED_SYSTEM_COMMON,
              'INFO',
              `Mensaje de sistema MIDI 0x${statusByte.toString(16)} en tick ${trackCurrentTick} (pista ${processedTracks}) omitido explícitamente.`,
              undefined,
              { trackIndex: processedTracks, statusByte, tick: trackCurrentTick }
            )
          );
          continue;
        }

        // Channel Voice Events
        const messageType = statusByte & 0xf0;
        const channel = statusByte & 0x0f;
        if (detectedChannel === undefined) {
          detectedChannel = channel;
        }

        const dataBytesNeeded = messageType === 0xc0 || messageType === 0xd0 ? 1 : 2;
        if (offset + dataBytesNeeded > trackEnd) {
          diagnostics.push(
            createMidiDiagnostic(
              MIDI_DIAGNOSTIC_CODES.TRUNCATED_CHUNK,
              'WARNING',
              `Evento de canal truncado en pista ${processedTracks} (tick ${trackCurrentTick}).`,
              undefined,
              { trackIndex: processedTracks, tick: trackCurrentTick }
            )
          );
          break;
        }

        if (messageType === 0x80 || (messageType === 0x90 && bytes[offset + 1]! === 0)) {
          const pitch = bytes[offset++]!;
          offset++; // velocity
          const noteKey = `${channel}_${pitch}`;
          const queue = activeNotes.get(noteKey);

          if (queue && queue.length > 0) {
            const onEvent = queue.shift()!;
            const durationMidi = Math.max(1, trackCurrentTick - onEvent.startTick);
            const durationCanonical = Math.max(1, toCanonicalTicks(durationMidi));
            completedNotes.push({
              pitch,
              velocity: onEvent.velocity,
              channel,
              startTickMidi: onEvent.startTick,
              durationTicksMidi: durationMidi,
              startTickCanonical: toCanonicalTicks(onEvent.startTick),
              durationTicksCanonical: durationCanonical,
            });
          } else {
            diagnostics.push(
              createMidiDiagnostic(
                MIDI_DIAGNOSTIC_CODES.UNMATCHED_NOTE_OFF,
                'INFO',
                `Evento Note-Off sin Note-On activo (pista ${processedTracks}, canal ${channel}, pitch ${pitch}, tick ${trackCurrentTick}).`,
                undefined,
                { trackIndex: processedTracks, channel, pitch, tick: trackCurrentTick }
              )
            );
          }
        } else if (messageType === 0x90) {
          const pitch = bytes[offset++]!;
          const velocity = bytes[offset++]!;
          const noteKey = `${channel}_${pitch}`;
          let queue = activeNotes.get(noteKey);
          if (!queue) {
            queue = [];
            activeNotes.set(noteKey, queue);
          }
          queue.push({ startTick: trackCurrentTick, velocity });
        } else if (messageType === 0xc0) {
          detectedProgram = bytes[offset++]!;
        } else if (messageType === 0xd0) {
          offset++;
          aftertouchCount++;
          if (firstAftertouchTick < 0) firstAftertouchTick = trackCurrentTick;
        } else if (messageType === 0xa0) {
          offset += 2;
          aftertouchCount++;
          if (firstAftertouchTick < 0) firstAftertouchTick = trackCurrentTick;
        } else if (messageType === 0xb0) {
          const cc = bytes[offset++]!;
          offset++;
          controllerCount++;
          unsupportedControllers.add(cc);
        } else if (messageType === 0xe0) {
          offset += 2;
          pitchBendCount++;
          if (firstPitchBendTick < 0) firstPitchBendTick = trackCurrentTick;
        }
      }

      // Cerrar notas abiertas al final de pista sin inventar duración arbitraria
      for (const [noteKey, queue] of activeNotes.entries()) {
        const parts = noteKey.split('_');
        const ch = Number.parseInt(parts[0]!, 10);
        const pitch = Number.parseInt(parts[1]!, 10);
        for (const onEvent of queue) {
          const durationMidi = Math.max(1, trackCurrentTick - onEvent.startTick);
          const durationCanonical = Math.max(1, toCanonicalTicks(durationMidi));
          completedNotes.push({
            pitch,
            velocity: onEvent.velocity,
            channel: ch,
            startTickMidi: onEvent.startTick,
            durationTicksMidi: durationMidi,
            startTickCanonical: toCanonicalTicks(onEvent.startTick),
            durationTicksCanonical: durationCanonical,
            unmatchedNoteOn: true,
          });
          diagnostics.push(
            createMidiDiagnostic(
              MIDI_DIAGNOSTIC_CODES.UNMATCHED_NOTE_ON,
              'WARNING',
              `Nota sin Note-Off al final de pista ${processedTracks} (pitch ${pitch}, tick ${onEvent.startTick}); se preserva duración hasta fin de pista (${durationMidi} ticks MIDI).`,
              undefined,
              { trackIndex: processedTracks, pitch, startTick: onEvent.startTick }
            )
          );
        }
      }

      if (sysexCount > 0) {
        diagnostics.push(
          createMidiDiagnostic(
            MIDI_DIAGNOSTIC_CODES.UNSUPPORTED_SYSEX,
            'INFO',
            `Pista ${processedTracks}: ${sysexCount} evento(s) SysEx omitidos explícitamente (primer evento en tick ${firstSysexTick}).`,
            undefined,
            { trackIndex: processedTracks, count: sysexCount, firstTick: firstSysexTick }
          )
        );
      }
      if (pitchBendCount > 0) {
        diagnostics.push(
          createMidiDiagnostic(
            MIDI_DIAGNOSTIC_CODES.UNSUPPORTED_PITCH_BEND,
            'INFO',
            `Pista ${processedTracks}: ${pitchBendCount} evento(s) Pitch Bend no representables en el modelo canónico de alturas discretas (primer evento en tick ${firstPitchBendTick}).`,
            undefined,
            { trackIndex: processedTracks, count: pitchBendCount, firstTick: firstPitchBendTick }
          )
        );
      }
      if (controllerCount > 0) {
        diagnostics.push(
          createMidiDiagnostic(
            MIDI_DIAGNOSTIC_CODES.UNSUPPORTED_CONTROLLER,
            'INFO',
            `Pista ${processedTracks}: ${controllerCount} evento(s) Control Change (CC: ${Array.from(unsupportedControllers).sort((a, b) => a - b).join(', ')}) registrados pero omitidos de la partitura.`,
            undefined,
            {
              trackIndex: processedTracks,
              count: controllerCount,
              controllers: Array.from(unsupportedControllers).sort((a, b) => a - b),
            }
          )
        );
      }
      if (aftertouchCount > 0) {
        diagnostics.push(
          createMidiDiagnostic(
            MIDI_DIAGNOSTIC_CODES.UNSUPPORTED_AFTERTOUCH,
            'INFO',
            `Pista ${processedTracks}: ${aftertouchCount} evento(s) de Aftertouch/Presión omitidos explícitamente (primer evento en tick ${firstAftertouchTick}).`,
            undefined,
            { trackIndex: processedTracks, count: aftertouchCount, firstTick: firstAftertouchTick }
          )
        );
      }
      if (unsupportedMetaTypes.size > 0) {
        diagnostics.push(
          createMidiDiagnostic(
            MIDI_DIAGNOSTIC_CODES.UNSUPPORTED_META_EVENT,
            'INFO',
            `Pista ${processedTracks}: meta-evento(s) MIDI no manejados (${Array.from(unsupportedMetaTypes).map((m) => `0x${m.toString(16)}`).join(', ')}) omitidos explícitamente.`,
            undefined,
            { trackIndex: processedTracks, metaTypes: Array.from(unsupportedMetaTypes) }
          )
        );
      }

      completedNotes.sort((a, b) => a.startTickCanonical - b.startTickCanonical || a.pitch - b.pitch);

      tracks.push({
        trackIndex: processedTracks,
        trackName,
        ...(instrumentName ? { instrumentName } : {}),
        ...(detectedChannel !== undefined ? { channel: detectedChannel } : {}),
        ...(detectedProgram !== undefined ? { programNumber: detectedProgram } : {}),
        notes: completedNotes,
        totalTicksMidi: trackCurrentTick,
        totalTicksCanonical: toCanonicalTicks(trackCurrentTick),
      });

      offset = trackEnd;
    }

    tempoEvents.sort((a, b) => a.tickCanonical - b.tickCanonical);
    timeSignatures.sort((a, b) => a.tickCanonical - b.tickCanonical);
    keySignatures.sort((a, b) => a.tickCanonical - b.tickCanonical);

    const defaultBpm = tempoEvents.length > 0 ? tempoEvents[0]!.bpm : null;
    const defaultTimeSignature =
      timeSignatures.length > 0
        ? { numerator: timeSignatures[0]!.numerator, denominator: timeSignatures[0]!.denominator }
        : null;
    const defaultKey = keySignatures.length > 0 ? keySignatures[0]!.keyName : null;

    const maxTrackTicks = tracks.reduce((max, t) => Math.max(max, t.totalTicksCanonical), 0);
    const maxNoteEndTicks = tracks.reduce((max, t) => {
      for (const n of t.notes) {
        const end = n.startTickCanonical + n.durationTicksCanonical;
        if (end > max) max = end;
      }
      return max;
    }, 0);

    return {
      ok: true,
      data: {
        format,
        trackCount: tracks.length,
        division,
        tracks,
        tempoEvents,
        timeSignatures,
        keySignatures,
        defaultBpm,
        defaultTimeSignature,
        defaultKey,
        totalDurationTicksCanonical: Math.max(maxTrackTicks, maxNoteEndTicks),
      },
      diagnostics,
    };
  }

  /**
   * Importa y normaliza un buffer binario SMF hacia CanonicalMusicPayload (480 TPQN).
   */
  public static importBytes(bytes: Uint8Array, options?: MidiImportOptions): IngestionResult {
    const filename = options?.sourceName;
    const parsed = this.parse(bytes);
    const diagnostics: Diagnostic[] = [...parsed.diagnostics];

    if (!parsed.ok || !parsed.data) {
      return new IngestionResult({
        status: 'FAILED',
        provenance: ProvenanceManager.create({
          sourceFormat: 'MIDI',
          sourceName: filename,
          importer: this.IMPORTER_NAME,
          importerVersion: this.IMPORTER_VERSION,
        }),
        diagnostics,
      });
    }

    const data = parsed.data;
    const totalNotes = data.tracks.reduce((sum, t) => sum + t.notes.length, 0);

    if (totalNotes === 0) {
      diagnostics.push(
        createMidiDiagnostic(
          MIDI_DIAGNOSTIC_CODES.NO_NOTES_FOUND,
          'WARNING',
          'El archivo MIDI no contiene eventos de nota (Note-On/Note-Off).'
        )
      );
    }

    // Título: preferir nombre de pista significativa o nombre de archivo
    const candidateTrackName = data.tracks.find(
      (t) => t.trackName && !/^Pista \d+$/i.test(t.trackName)
    )?.trackName;
    const title =
      candidateTrackName ||
      (filename ? filename.replace(/\.[^.]+$/, '') : '') ||
      'Secuencia MIDI';

    // TempoMap (CERO invención si no hay evento 0x51)
    const tempoMap = new TempoMap(
      data.tempoEvents.map((t) => new TempoEvent(t.tickCanonical, t.bpm))
    );
    if (data.tempoEvents.length === 0) {
      diagnostics.push(
        createMidiDiagnostic(
          MIDI_DIAGNOSTIC_CODES.MISSING_TEMPO,
          'INFO',
          'El archivo MIDI no declara eventos de tempo (0x51); permanece sin resolver (Cero Fabricación).'
        )
      );
    }

    // KeySignature lookup por tick
    const resolveKeyRefAtTick = (tick: number): KeySignatureReference | null => {
      if (data.keySignatures.length === 0) return null;
      let active = data.keySignatures[0]!;
      for (const ks of data.keySignatures) {
        if (ks.tickCanonical <= tick) active = ks;
        else break;
      }
      try {
        const parsedKey = MusicalKey.parse(active.keyName);
        return KeySignatureReference.fromMusicalKey(parsedKey);
      } catch {
        const mode: KeyMode = active.isMinor ? 'NATURAL_MINOR' : 'MAJOR';
        const keySig = new KeySignature(active.sharpsFlats);
        return new KeySignatureReference(NoteName.C, mode, keySig);
      }
    };

    if (data.keySignatures.length === 0) {
      diagnostics.push(
        createMidiDiagnostic(
          MIDI_DIAGNOSTIC_CODES.MISSING_KEY_SIGNATURE,
          'INFO',
          'El archivo MIDI no declara armadura tonal (0x59); permanece nula (Cero Fabricación).'
        )
      );
    }

    // Asignación de pistas instrumentales y voces polifónicas sin colisiones
    const tracksWithNotes = data.tracks.filter((t) => t.notes.length > 0);
    const effectiveTracks = tracksWithNotes.length > 0 ? tracksWithNotes : data.tracks.slice(0, 1);

    const instrumentTracks: InstrumentTrack[] = [];
    const midiPrograms: Record<string, number> = {};
    const allLaneNotes: TrackLaneNote[] = [];
    let nextVoiceId = 1;

    for (const tr of effectiveTracks) {
      const trackId = `track-midi-${tr.trackIndex}`;
      const family = detectInstrumentFamily(
        tr.instrumentName ?? tr.trackName,
        tr.channel,
        tr.programNumber
      );

      // Agrupar notas simultáneas en el mismo tick inicial como acordes polifónicos
      const groupedByStart = new Map<number, MidiParsedNote[]>();
      for (const n of tr.notes) {
        let arr = groupedByStart.get(n.startTickCanonical);
        if (!arr) {
          arr = [];
          groupedByStart.set(n.startTickCanonical, arr);
        }
        arr.push(n);
      }

      const sortedStarts = Array.from(groupedByStart.keys()).sort((a, b) => a - b);
      const laneEndTicks: number[] = [];
      const trackVoiceIds = new Set<number>();

      if (sortedStarts.length === 0) {
        trackVoiceIds.add(nextVoiceId++);
      } else {
        const baseVoiceForTrack = nextVoiceId;
        for (const startTick of sortedStarts) {
          const group = groupedByStart.get(startTick)!;
          group.sort((a, b) => a.pitch - b.pitch);
          const maxEnd = group.reduce(
            (m, n) => Math.max(m, n.startTickCanonical + n.durationTicksCanonical),
            startTick
          );

          let laneIdx = laneEndTicks.findIndex((endTick) => endTick <= startTick);
          if (laneIdx === -1) {
            laneIdx = laneEndTicks.length;
            laneEndTicks.push(maxEnd);
          } else {
            laneEndTicks[laneIdx] = maxEnd;
          }

          const voiceId = baseVoiceForTrack + laneIdx;
          trackVoiceIds.add(voiceId);
          const chordId =
            group.length > 1 ? `midi_chord_t${tr.trackIndex}_s${startTick}` : undefined;

          for (const n of group) {
            allLaneNotes.push({
              pitch: n.pitch,
              velocity: n.velocity,
              channel: n.channel,
              startTick: n.startTickCanonical,
              durationTicks: n.durationTicksCanonical,
              voiceId,
              chordId,
            });
          }
        }
        nextVoiceId += Math.max(1, laneEndTicks.length);
      }

      if (tr.programNumber !== undefined) {
        midiPrograms[trackId] = tr.programNumber;
      }

      const trackInit: {
        id: string;
        name: string;
        family: InstrumentFamily;
        voiceIds: number[];
        channel?: number;
        isPercussion?: boolean;
      } = {
        id: trackId,
        name: tr.instrumentName || tr.trackName || `Pista ${tr.trackIndex}`,
        family,
        voiceIds: Array.from(trackVoiceIds).sort((a, b) => a - b),
      };
      if (tr.channel !== undefined) {
        trackInit.channel = tr.channel;
        if (tr.channel === 9) trackInit.isPercussion = true;
      }
      instrumentTracks.push(new InstrumentTrack(trackInit));
    }

    // Fronteras de compás (sin inventar 4/4 si no hay 0x58)
    const hasDeclaredMeter = data.timeSignatures.length > 0;
    const totalRawTicks = data.totalDurationTicksCanonical;
    const measureBoundaries: MeasureBoundary[] = [];

    if (!hasDeclaredMeter) {
      diagnostics.push(
        createMidiDiagnostic(
          MIDI_DIAGNOSTIC_CODES.UNMETERED_TIMELINE,
          'INFO',
          'La secuencia MIDI no declara métrica (0x58); se preserva como línea temporal no medida sin fabricar 4/4.'
        )
      );
      measureBoundaries.push({
        number: 1,
        startTick: 0,
        durationTicks: Math.max(0, totalRawTicks),
        timeSignature: null,
      });
    } else {
      const getTimeSigAtTick = (tick: number): TimeSignature => {
        let active = data.timeSignatures[0]!;
        for (const ts of data.timeSignatures) {
          if (ts.tickCanonical <= tick) active = ts;
          else break;
        }
        return new TimeSignature(active.numerator, active.denominator);
      };

      let curTick = 0;
      let mNum = 1;
      while (curTick < totalRawTicks || (mNum === 1 && totalRawTicks === 0)) {
        const ts = getTimeSigAtTick(curTick);
        const mDur = ts.calculateMeasureDurationTicks();
        measureBoundaries.push({
          number: mNum++,
          startTick: curTick,
          durationTicks: mDur,
          timeSignature: ts,
        });
        curTick += mDur;
      }
    }

    // Distribuir notas en compases (dividiendo con ligaduras cuando cruzan fronteras métricas)
    const measureVoiceNotes = new Map<string, Note[]>();
    let noteIdSeq = 1;

    for (const laneNote of allLaneNotes) {
      const comp = midiPitchToComponents(laneNote.pitch);
      const pitchObj = new Pitch(
        new NoteName(comp.letter, Accidental.fromSemitones(comp.semitones)),
        comp.octave
      );
      const noteStart = laneNote.startTick;
      const noteEnd = noteStart + laneNote.durationTicks;

      if (!hasDeclaredMeter) {
        const mvKey = `1_${laneNote.voiceId}`;
        let arr = measureVoiceNotes.get(mvKey);
        if (!arr) {
          arr = [];
          measureVoiceNotes.set(mvKey, arr);
        }
        const meta: Record<string, unknown> = { midiChannel: laneNote.channel };
        if (laneNote.chordId) meta['chordId'] = laneNote.chordId;
        arr.push(
          new Note({
            id: `midi_n_${noteIdSeq++}`,
            pitch: pitchObj,
            startTick: noteStart,
            durationTicks: Math.max(1, laneNote.durationTicks),
            voice: laneNote.voiceId,
            staff: 1,
            velocity: laneNote.velocity,
            tie: 'NONE',
            notationMetadata: meta,
          })
        );
        continue;
      }

      const overlapping = measureBoundaries.filter(
        (mb) => noteStart < mb.startTick + mb.durationTicks && noteEnd > mb.startTick
      );
      for (const mb of overlapping) {
        const segStart = Math.max(noteStart, mb.startTick);
        const segEnd = Math.min(noteEnd, mb.startTick + mb.durationTicks);
        const segDur = segEnd - segStart;
        if (segDur <= 0) continue;

        const isFirst = segStart === noteStart;
        const isLast = segEnd === noteEnd;
        let tie: TieType = 'NONE';
        if (overlapping.length > 1) {
          if (isFirst && !isLast) tie = 'START';
          else if (!isFirst && !isLast) tie = 'CONTINUE';
          else if (!isFirst && isLast) tie = 'STOP';
        }

        const mvKey = `${mb.number}_${laneNote.voiceId}`;
        let arr = measureVoiceNotes.get(mvKey);
        if (!arr) {
          arr = [];
          measureVoiceNotes.set(mvKey, arr);
        }
        const meta: Record<string, unknown> = { midiChannel: laneNote.channel };
        if (laneNote.chordId) meta['chordId'] = laneNote.chordId;
        arr.push(
          new Note({
            id: `midi_n_${noteIdSeq++}`,
            pitch: pitchObj,
            startTick: segStart,
            durationTicks: segDur,
            voice: laneNote.voiceId,
            staff: 1,
            velocity: laneNote.velocity,
            tie,
            notationMetadata: meta,
          })
        );
      }
    }

    // Ensamblar compases rellenando huecos reales en voces activas con Rest explícitos
    // para que la validación temporal estricta (MidiExportGatekeeper / MusicXML) sea 100% consistente.
    const measures: Measure[] = [];
    let restIdSeq = 1;

    for (const mb of measureBoundaries) {
      const mEnd = mb.startTick + mb.durationTicks;
      const voices: Voice[] = [];

      const activeVoiceIds = Array.from(
        new Set(
          instrumentTracks.flatMap((t) => [...t.voiceIds])
        )
      ).sort((a, b) => a - b);

      for (const voiceId of activeVoiceIds) {
        const notes = measureVoiceNotes.get(`${mb.number}_${voiceId}`) ?? [];
        if (notes.length === 0) continue;

        notes.sort(
          (a, b) =>
            (a.startTick ?? 0) - (b.startTick ?? 0) ||
            a.pitch.midiNumber - b.pitch.midiNumber
        );

        const events: Array<Note | Rest> = [];
        let cursor = mb.startTick;

        for (const note of notes) {
          const nStart = note.startTick ?? mb.startTick;
          const nDur = note.durationTicks ?? 1;
          if (nStart > cursor) {
            events.push(
              new Rest({
                id: `midi_r_${restIdSeq++}`,
                startTick: cursor,
                durationTicks: nStart - cursor,
                voice: voiceId,
                staff: 1,
              })
            );
          }
          events.push(note);
          if (nStart + nDur > cursor) {
            cursor = nStart + nDur;
          }
        }

        if (mb.durationTicks > 0 && cursor < mEnd) {
          events.push(
            new Rest({
              id: `midi_r_${restIdSeq++}`,
              startTick: cursor,
              durationTicks: mEnd - cursor,
              voice: voiceId,
              staff: 1,
            })
          );
        }

        voices.push(new Voice(voiceId, events));
      }

      const measureDuration = mb.durationTicks > 0 ? mb.durationTicks : null;
      measures.push(
        new Measure({
          number: mb.number,
          timeSignature: mb.timeSignature,
          keySignature: resolveKeyRefAtTick(mb.startTick),
          startTick: mb.startTick,
          durationTicks: measureDuration,
          voices,
        })
      );
    }

    const timelineDurationTicks = measures.every((m) => m.durationTicks !== null)
      ? measures.reduce((sum, m) => sum + (m.durationTicks ?? 0), 0)
      : null;

    const timeline = new Timeline({
      totalDurationTicks: timelineDurationTicks,
      tempoMap,
      measureCount: measures.length,
      isUnmetered: !hasDeclaredMeter,
    });

    const payload = new CanonicalMusicPayload({
      title,
      timeline,
      measures,
      instrumentTracks,
      metadata: {
        sourceFormat: 'MIDI',
        midiFormat: data.format,
        midiDivision: data.division,
        midiPrograms,
        trackDetails: data.tracks.map((t) => ({
          trackIndex: t.trackIndex,
          trackName: t.trackName,
          ...(t.instrumentName ? { instrumentName: t.instrumentName } : {}),
          ...(t.channel !== undefined ? { channel: t.channel } : {}),
          ...(t.programNumber !== undefined ? { programNumber: t.programNumber } : {}),
          noteCount: t.notes.length,
        })),
        isUnmetered: !hasDeclaredMeter,
      },
    });

    const hasWarnings = diagnostics.some((d) => d.severity === 'WARNING');
    const statistics: ImportStatistics = {
      measureCount: payload.measures.length,
      noteCount: payload.getAllNotes().length,
      restCount: payload.getAllRests().length,
      chordCount: payload.getAllChords().length,
      lyricCount: payload.getAllLyrics().length,
      sectionCount: payload.sections.length,
      trackCount: payload.instrumentTracks.length,
      durationTicks: payload.timeline.totalDurationTicks,
      durationSeconds: payload.timeline.totalDurationSeconds,
    };

    return new IngestionResult({
      status: hasWarnings ? 'SUCCESS_WITH_WARNINGS' : 'SUCCESS',
      payload,
      provenance: ProvenanceManager.create({
        sourceFormat: 'MIDI',
        sourceName: filename,
        importer: this.IMPORTER_NAME,
        importerVersion: this.IMPORTER_VERSION,
        inputMetadata: {
          midiFormat: data.format,
          division: data.division,
          trackCount: data.trackCount,
          midiPrograms,
        },
      }),
      diagnostics,
      statistics,
    });
  }

  private static decodeBase64Pure(b64: string): Uint8Array {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const cleaned = b64.replace(/[\r\n\s=]/g, '');
    const out = new Uint8Array(Math.floor((cleaned.length * 3) / 4));
    let outIdx = 0;
    for (let i = 0; i < cleaned.length; i += 4) {
      const c1 = alphabet.indexOf(cleaned[i] ?? 'A');
      const c2 = alphabet.indexOf(cleaned[i + 1] ?? 'A');
      const c3 = i + 2 < cleaned.length ? alphabet.indexOf(cleaned[i + 2]!) : -1;
      const c4 = i + 3 < cleaned.length ? alphabet.indexOf(cleaned[i + 3]!) : -1;
      if (c1 < 0 || c2 < 0) break;
      const triple = (c1 << 18) | (c2 << 12) | ((c3 >= 0 ? c3 : 0) << 6) | (c4 >= 0 ? c4 : 0);
      out[outIdx++] = (triple >> 16) & 0xff;
      if (c3 >= 0) out[outIdx++] = (triple >> 8) & 0xff;
      if (c4 >= 0) out[outIdx++] = triple & 0xff;
    }
    return out.subarray(0, outIdx);
  }

  public import(source: Uint8Array | string, options?: MidiImportOptions): IngestionResult {
    if (source instanceof Uint8Array) {
      return MidiImporter.importBytes(source, options);
    }

    if (source.startsWith('data:audio/midi;base64,') || source.startsWith('data:audio/mid;base64,')) {
      const b64 = source.slice(source.indexOf(',') + 1);
      return MidiImporter.importBytes(MidiImporter.decodeBase64Pure(b64), options);
    }

    if (source.includes('\uFFFD')) {
      return new IngestionResult({
        status: 'FAILED',
        provenance: ProvenanceManager.create({
          sourceFormat: 'MIDI',
          sourceName: options?.sourceName,
          importer: MidiImporter.IMPORTER_NAME,
          importerVersion: MidiImporter.IMPORTER_VERSION,
        }),
        diagnostics: [
          {
            code: 'MIDI_BINARY_CORRUPTED',
            severity: 'ERROR',
            message:
              'El archivo MIDI binario fue decodificado como texto UTF-8 antes de la ingesta. Use importBinarySource / Uint8Array sin decodificación textual.',
          },
        ],
      });
    }

    const bytes = new Uint8Array(source.length);
    for (let i = 0; i < source.length; i++) {
      bytes[i] = source.charCodeAt(i) & 0xff;
    }
    return MidiImporter.importBytes(bytes, options);
  }
}
