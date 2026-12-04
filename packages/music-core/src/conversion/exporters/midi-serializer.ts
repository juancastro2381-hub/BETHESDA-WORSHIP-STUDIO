/**
 * @file midi-serializer.ts
 * @description Serializador determinista y fidedigno de CanonicalMusicPayload hacia Standard MIDI File (SMF Formato 1).
 *
 * Principios de Fase 2A:
 * 1. CERO invención de notas: Si la obra no contiene notas melódicas (ej. viene de un cifrado ChordPro puro),
 *    SE RECHAZA la generación de MIDI con un diagnóstico de error explícito en vez de inventar notas o acordes falsos.
 * 2. CERO invención de tempo: Si no existe tempo especificado en el timeline o metadatos, se omite el meta-evento 0x51.
 * 3. CERO invención de métrica o armadura: Si son nulas, se omiten los meta-eventos 0x58 y 0x59.
 * 4. Resolución canónica exacta: 480 ticks por negra (CANONICAL_TPQN = 480).
 * 5. SMF Formato 1 con Pista 0 Conductor (título, tempo, métrica, armadura) y Pistas 1..N para notas/voces.
 */

import { type CanonicalMusicPayload } from '../../canonical-model/canonical-music-payload.ts';
import { type Note } from '../../canonical-model/musical-event.ts';
import { CANONICAL_TPQN } from '../../canonical-model/types.ts';
import { MidiExportGatekeeper } from '../../canonical-model/midi-export-gatekeeper.ts';
import {
  type ConversionDiagnostic,
  type ConversionExportResult,
} from '../types.ts';

export interface MidiExportOptions {
  trackName?: string;
  defaultChannel?: number; // 0..15 (default 0)
}

interface RawMidiTimedEvent {
  tick: number;
  priority: number; // 0: NoteOff, 1: Program/Meta, 2: NoteOn (NoteOff executes first at the same tick)
  channel: number;
  pitch: number;
  bytes: number[];
}

interface ConductorTimedEvent {
  tick: number;
  priority: number; // 0: TrackName, 1: Tempo, 2: TimeSig, 3: KeySig
  bytes: number[];
}

export class CanonicalToMidiSerializer {
  /**
   * Serializa un CanonicalMusicPayload a un archivo binario Standard MIDI File (SMF Formato 1).
   */
  public static serialize(
    payload: CanonicalMusicPayload,
    options?: MidiExportOptions
  ): ConversionExportResult {
    const diagnostics: ConversionDiagnostic[] = [];

    if (!payload || !payload.title) {
      throw new Error('No se puede serializar un CanonicalMusicPayload inválido o sin título.');
    }

    const allNotes = payload.getAllNotes();

    // Guardián Multi-Factor de Exportación MIDI (Fase 2B.2)
    const gateResult = MidiExportGatekeeper.isEligible(payload);
    if (!gateResult.eligible) {
      const issues = gateResult.issues ?? [];
      const errorDiagnostics: ConversionDiagnostic[] = issues.map((iss) => ({
        code: iss.code,
        severity: 'ERROR',
        message: iss.message,
        measureNumber: iss.measureNumber,
      }));
      if (errorDiagnostics.length === 0) {
        errorDiagnostics.push({
          code:
            allNotes.length === 0
              ? 'CANNOT_EXPORT_MIDI_WITHOUT_NOTES'
              : gateResult.code || 'MIDI_EXPORT_INELIGIBLE',
          severity: 'ERROR',
          message:
            gateResult.reason ||
            'El documento canónico no es elegible para exportación MIDI (Fail-Closed Gatekeeper).',
        });
      }
      return {
        success: false,
        targetFormat: 'MIDI',
        filename: `${this.sanitizeFilename(payload.title)}.mid`,
        mimeType: 'audio/midi',
        content: new Uint8Array(0),
        canonicalPayload: payload,
        diagnostics: errorDiagnostics,
      };
    }

    // Pista 0: Pista Conductor (Metadatos globales, Tempo, TimeSig, KeySig)
    const conductorTrackBytes = this.buildConductorTrack(payload, diagnostics);

    // Pistas 1..N: Pistas de notas
    const musicTracksBytes = this.buildMusicTracks(payload, options, diagnostics);

    // Principio de Cero-Fabricación: Si ocurrieron errores de integridad (alturas fuera de rango o duraciones inválidas),
    // se prohíbe generar un archivo MIDI corrupto o clamped.
    const hasIntegrityErrors = diagnostics.some((d) => d.severity === 'ERROR');
    if (hasIntegrityErrors) {
      return {
        success: false,
        targetFormat: 'MIDI',
        filename: `${this.sanitizeFilename(payload.title)}.mid`,
        mimeType: 'audio/midi',
        content: new Uint8Array(0),
        canonicalPayload: payload,
        diagnostics,
      };
    }

    const totalTracks = 1 + musicTracksBytes.length;

    // Cabecera MThd (14 bytes):
    // 'MThd' (4) + length 00 00 00 06 (4) + format 00 01 (2) + numTracks (2) + division CANONICAL_TPQN (2)
    const headerBytes: number[] = [
      0x4d, 0x54, 0x68, 0x64, // 'MThd'
      0x00, 0x00, 0x00, 0x06, // length 6
      0x00, 0x01,             // Format 1 (multi-track synchronous)
      (totalTracks >> 8) & 0xff,
      totalTracks & 0xff,
      (CANONICAL_TPQN >> 8) & 0xff,
      CANONICAL_TPQN & 0xff,
    ];

    // Ensamblar archivo MIDI completo
    const finalBufferLength =
      headerBytes.length +
      conductorTrackBytes.length +
      musicTracksBytes.reduce((acc, trk) => acc + trk.length, 0);

    const midiBuffer = new Uint8Array(finalBufferLength);
    let offset = 0;

    midiBuffer.set(headerBytes, offset);
    offset += headerBytes.length;

    midiBuffer.set(conductorTrackBytes, offset);
    offset += conductorTrackBytes.length;

    for (const trackBytes of musicTracksBytes) {
      midiBuffer.set(trackBytes, offset);
      offset += trackBytes.length;
    }

    return {
      success: true,
      targetFormat: 'MIDI',
      filename: `${this.sanitizeFilename(payload.title)}.mid`,
      mimeType: 'audio/midi',
      content: midiBuffer,
      canonicalPayload: payload,
      diagnostics,
    };
  }

  /**
   * Construye el chunk MTrk para la Pista Conductor (Track 0).
   */
  private static buildConductorTrack(
    payload: CanonicalMusicPayload,
    diagnostics: ConversionDiagnostic[]
  ): Uint8Array {
    const timedEvents: ConductorTimedEvent[] = [];

    // 1. Nombre de la Pista (Título de la obra)
    const titleBytes = new TextEncoder().encode(payload.title);
    timedEvents.push({
      tick: 0,
      priority: 0,
      bytes: [0xff, 0x03, ...this.encodeVLQ(titleBytes.length), ...titleBytes],
    });

    // 2. Tempo Map: preservar todos los cambios de tempo en su tick exacto (CERO invención)
    const tempoEvents = this.extractTempoEvents(payload);
    if (tempoEvents.length > 0) {
      for (const tEv of tempoEvents) {
        const microsecondsPerQuarter = Math.round(60_000_000 / tEv.bpm);
        timedEvents.push({
          tick: Math.max(0, Math.round(tEv.tick)),
          priority: 1,
          bytes: [
            0xff,
            0x51,
            0x03,
            (microsecondsPerQuarter >> 16) & 0xff,
            (microsecondsPerQuarter >> 8) & 0xff,
            microsecondsPerQuarter & 0xff,
          ],
        });
      }
    } else {
      diagnostics.push({
        code: 'MIDI_NO_TEMPO_SPECIFIED',
        severity: 'INFO',
        message: 'No se especificó tempo en el modelo canónico. Se omite meta-evento 0x51 (Cero Fabricación).',
      });
    }

    // 3. Métrica (0x58) y Armadura (0x59) a lo largo de todos los compases cuando se declaran o cambian
    let prevTimeSigKey: string | null = null;
    let prevKeySigKey: string | null = null;
    let runningTick = 0;

    for (const measure of payload.measures) {
      const mTick = measure.startTick !== null ? Math.max(0, Math.round(measure.startTick)) : runningTick;

      if (measure.timeSignature) {
        const tsKey = `${measure.timeSignature.numerator}/${measure.timeSignature.denominator}`;
        if (tsKey !== prevTimeSigKey) {
          const dd = Math.max(0, Math.round(Math.log2(measure.timeSignature.denominator)));
          timedEvents.push({
            tick: mTick,
            priority: 2,
            bytes: [
              0xff,
              0x58,
              0x04,
              measure.timeSignature.numerator & 0xff,
              dd & 0xff,
              24, // 24 relojes MIDI por click de metrónomo
              8,  // 8 notas de 32avos por negra
            ],
          });
          prevTimeSigKey = tsKey;
        }
      }

      if (measure.keySignature) {
        const sf = measure.keySignature.keySignature.accidentalCount;
        const mi = measure.keySignature.mode === 'NATURAL_MINOR' ? 1 : 0;
        const ksKey = `${sf}_${mi}`;
        if (ksKey !== prevKeySigKey) {
          timedEvents.push({
            tick: mTick,
            priority: 3,
            bytes: [0xff, 0x59, 0x02, sf & 0xff, mi & 0xff],
          });
          prevKeySigKey = ksKey;
        }
      }

      if (measure.durationTicks !== null && measure.durationTicks > 0) {
        runningTick = mTick + measure.durationTicks;
      } else if (measure.timeSignature) {
        runningTick = mTick + measure.timeSignature.calculateMeasureDurationTicks();
      }
    }

    timedEvents.sort((a, b) => a.tick - b.tick || a.priority - b.priority);

    const trackEventsData: number[] = [];
    let lastTick = 0;
    for (const ev of timedEvents) {
      const delta = Math.max(0, ev.tick - lastTick);
      lastTick = Math.max(lastTick, ev.tick);
      trackEventsData.push(...this.encodeVLQ(delta));
      trackEventsData.push(...ev.bytes);
    }

    // 5. Fin de Pista (End of Track): Delta 0, FF 2F 00
    trackEventsData.push(0x00, 0xff, 0x2f, 0x00);

    return this.wrapTrackChunk(trackEventsData);
  }

  /**
   * Construye las pistas MTrk para las notas.
   * `note.startTick` se almacena como tick absoluto de la obra en todo el modelo canónico.
   */
  private static buildMusicTracks(
    payload: CanonicalMusicPayload,
    options: MidiExportOptions | undefined,
    diagnostics: ConversionDiagnostic[]
  ): Uint8Array[] {
    const midiPrograms = (payload.metadata?.['midiPrograms'] ?? {}) as Record<string, unknown>;
    const useMultiTrack = payload.instrumentTracks.length > 1 && !options?.trackName;

    interface TrackBucket {
      name: string;
      channel: number;
      programNumber: number | null;
      voiceSet: Set<number> | null;
      events: RawMidiTimedEvent[];
    }

    const buckets: TrackBucket[] = [];

    if (useMultiTrack) {
      let nextChannel = 0;
      const usedChannels = new Set<number>();
      for (const tr of payload.instrumentTracks) {
        let ch: number;
        if (tr.channel !== undefined && Number.isInteger(tr.channel) && tr.channel >= 0 && tr.channel <= 15) {
          ch = tr.channel;
        } else if (tr.isPercussion || tr.family === 'DRUMS') {
          ch = 9;
        } else {
          while (nextChannel === 9 || usedChannels.has(nextChannel)) {
            nextChannel = (nextChannel + 1) & 0x0f;
            if (usedChannels.size >= 15) break;
          }
          ch = nextChannel;
        }
        usedChannels.add(ch);
        const rawProg = midiPrograms[tr.id];
        const programNumber =
          typeof rawProg === 'number' && Number.isInteger(rawProg) && rawProg >= 0 && rawProg <= 127
            ? rawProg
            : null;
        buckets.push({
          name: tr.name || `Pista ${buckets.length + 1}`,
          channel: ch & 0x0f,
          programNumber,
          voiceSet: new Set(tr.voiceIds),
          events: [],
        });
      }
    } else {
      const firstTrack = payload.instrumentTracks[0];
      const ch = (options?.defaultChannel ?? firstTrack?.channel ?? (firstTrack?.isPercussion ? 9 : 0)) & 0x0f;
      const rawProg = firstTrack ? midiPrograms[firstTrack.id] : midiPrograms['default'];
      const programNumber =
        typeof rawProg === 'number' && Number.isInteger(rawProg) && rawProg >= 0 && rawProg <= 127
          ? rawProg
          : null;
      buckets.push({
        name: options?.trackName ?? firstTrack?.name ?? 'Partitura Principal',
        channel: ch,
        programNumber,
        voiceSet: null,
        events: [],
      });
    }

    for (const measure of payload.measures) {
      for (const voice of measure.voices) {
        const targetBucket =
          buckets.find((b) => b.voiceSet === null || b.voiceSet.has(voice.id)) ?? buckets[0]!;
        const channel = targetBucket.channel;

        for (const event of voice.events) {
          if (!event.isRest) {
            const note = event as Note;
            // Principio de Cero-Fabricación: Validar duración fidedigna sin inventar 1 tick con Math.max
            if (note.durationTicks === null || !Number.isFinite(note.durationTicks) || note.durationTicks <= 0) {
              diagnostics.push({
                code: 'MIDI_INVALID_NOTE_DURATION',
                severity: 'ERROR',
                message: `Duración de nota inválida (${note.durationTicks} ticks) en compás ${measure.number}. CERO fabricación: se prohíbe inventar duraciones arbitrarias.`,
                measureNumber: measure.number,
              });
              continue;
            }

            if (note.startTick === null || !Number.isFinite(note.startTick) || note.startTick < 0) {
              diagnostics.push({
                code: 'MIDI_INVALID_NOTE_TIMING',
                severity: 'ERROR',
                message: `Tick inicial de nota inválido (${note.startTick}) en compás ${measure.number}. No es posible generar MIDI sin timing resuelto (>= 0).`,
                measureNumber: measure.number,
              });
              continue;
            }

            // note.startTick ya es absoluto respecto al inicio de la obra (480 TPQN).
            const startTick = Math.round(note.startTick);
            const duration = Math.round(note.durationTicks);
            const endTick = startTick + duration;

            const pitchNum = note.pitch.midiNumber;
            // Principio de Cero-Fabricación: Prohibido clamping que modifique notas (ej. C-1 a C0 o G9 a G8)
            if (pitchNum < 0 || pitchNum > 127) {
              diagnostics.push({
                code: 'MIDI_PITCH_OUT_OF_RANGE',
                severity: 'ERROR',
                message: `Tono MIDI ${pitchNum} fuera del rango físico representable (0-127) en compás ${measure.number}. CERO fabricación: se prohíbe el clamping que alteraría la altura musical.`,
                measureNumber: measure.number,
              });
              continue;
            }

            const velocity = Math.max(1, Math.min(127, note.velocity ?? 80));

            // Note On
            targetBucket.events.push({
              tick: startTick,
              priority: 2, // On runs after Off and ProgramChange at identical tick
              channel,
              pitch: pitchNum,
              bytes: [0x90 | channel, pitchNum, velocity],
            });

            // Note Off
            targetBucket.events.push({
              tick: endTick,
              priority: 0, // Off runs first
              channel,
              pitch: pitchNum,
              bytes: [0x80 | channel, pitchNum, 0x40],
            });
          }
        }
      }
    }

    const activeBuckets = useMultiTrack
      ? buckets.filter((b) => b.events.length > 0)
      : buckets;

    const finalBuckets = activeBuckets.length > 0 ? activeBuckets : [buckets[0]!];

    return finalBuckets.map((bucket) => {
      // Ordenar eventos cronológicamente:
      // 1. tick ascendente
      // 2. si tick coincide, priority ascendente (NoteOff antes que NoteOn)
      // 3. channel y pitch ascendentes para orden determinista en acordes polifónicos simultáneos
      bucket.events.sort((a, b) => {
        if (a.tick !== b.tick) return a.tick - b.tick;
        if (a.priority !== b.priority) return a.priority - b.priority;
        if (a.channel !== b.channel) return a.channel - b.channel;
        return a.pitch - b.pitch;
      });

      const trackBytes: number[] = [];

      // Nombre de pista (delta 0)
      const trackNameBytes = new TextEncoder().encode(bucket.name);
      trackBytes.push(0x00, 0xff, 0x03);
      trackBytes.push(...this.encodeVLQ(trackNameBytes.length));
      for (let i = 0; i < trackNameBytes.length; i++) {
        trackBytes.push(trackNameBytes[i]!);
      }

      // Program Change (delta 0) si se conoce el programa GM explícito
      if (bucket.programNumber !== null) {
        trackBytes.push(0x00, 0xc0 | bucket.channel, bucket.programNumber & 0x7f);
      }

      let lastTick = 0;
      for (const event of bucket.events) {
        const safeTick = Math.max(0, event.tick);
        const delta = Math.max(0, safeTick - lastTick);
        lastTick = Math.max(lastTick, safeTick);
        trackBytes.push(...this.encodeVLQ(delta));
        trackBytes.push(...event.bytes);
      }

      // End of Track
      trackBytes.push(0x00, 0xff, 0x2f, 0x00);

      return this.wrapTrackChunk(trackBytes);
    });
  }

  /**
   * Envuelve los bytes de eventos con la cabecera MTrk y su longitud de 4 bytes big-endian.
   */
  private static wrapTrackChunk(eventData: number[]): Uint8Array {
    const chunkLength = eventData.length;
    const chunkHeader = [
      0x4d, 0x54, 0x72, 0x6b, // 'MTrk'
      (chunkLength >> 24) & 0xff,
      (chunkLength >> 16) & 0xff,
      (chunkLength >> 8) & 0xff,
      chunkLength & 0xff,
    ];

    const result = new Uint8Array(chunkHeader.length + chunkLength);
    result.set(chunkHeader, 0);
    for (let i = 0; i < chunkLength; i++) {
      result[chunkHeader.length + i] = eventData[i]!;
    }
    return result;
  }

  /**
   * Codifica un entero positivo en Variable-Length Quantity (VLQ) de MIDI (1 a 4 bytes).
   */
  public static encodeVLQ(value: number): number[] {
    let v = Math.max(0, Math.floor(value));
    const bytes: number[] = [v & 0x7f];
    while ((v >>= 7) > 0) {
      bytes.unshift((v & 0x7f) | 0x80);
    }
    return bytes;
  }

  private static extractTempoEvents(payload: CanonicalMusicPayload): Array<{ tick: number; bpm: number }> {
    if (
      payload.timeline?.tempoMap &&
      !payload.timeline.tempoMap.isUnresolved &&
      payload.timeline.tempoMap.events.length > 0
    ) {
      const valid = payload.timeline.tempoMap.events
        .filter((ev) => typeof ev.bpm === 'number' && Number.isFinite(ev.bpm) && ev.bpm > 0)
        .map((ev) => ({ tick: Math.max(0, ev.tick), bpm: ev.bpm }));
      if (valid.length > 0) {
        return valid;
      }
    }
    const metaBpm = payload.metadata?.['bpm'];
    if (typeof metaBpm === 'number' && Number.isFinite(metaBpm) && metaBpm > 0) {
      return [{ tick: 0, bpm: metaBpm }];
    }
    return [];
  }

  private static calculateSharpsFlats(root: string, mode: 'MAJOR' | 'MINOR'): number {
    const cleanRoot = root.toUpperCase().replace(/\s+/g, '');
    const majorMap: Record<string, number> = {
      CB: -7, GB: -6, DB: -5, AB: -4, EB: -3, BB: -2, F: -1,
      C: 0, G: 1, D: 2, A: 3, E: 4, B: 5, 'F#': 6, 'C#': 7,
    };
    const minorMap: Record<string, number> = {
      AB: -7, EB: -6, BB: -5, F: -4, C: -3, G: -2, D: -1,
      A: 0, E: 1, B: 2, 'F#': 3, 'C#': 4, 'G#': 5, 'D#': 6, 'A#': 7,
    };

    if (mode === 'MINOR') {
      return minorMap[cleanRoot] ?? 0;
    }
    return majorMap[cleanRoot] ?? 0;
  }

  private static sanitizeFilename(title: string): string {
    return title.toLowerCase().replace(/[^a-z0-9_-]/g, '_').replace(/_+/g, '_').slice(0, 50) || 'conversion';
  }
}
