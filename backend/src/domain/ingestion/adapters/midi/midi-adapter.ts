/**
 * @file midi-adapter.ts
 * @description Adaptador universal para ingesta de archivos MIDI (SMF 0 y 1) hacia CanonicalMusicPayload.
 *
 * Principios (Fase 1B-R):
 * 1. Conversión de ticks MIDI a ticks canónicos (480 TPQN).
 * 2. CERO truncamiento de notas en fronteras de compás: las notas que cruzan compases se dividen con ligaduras canónicas (tie: START/BOTH/STOP).
 * 3. CERO duración mínima arbitraria de 15 ticks (se respeta la duración exacta >= 1 tick).
 * 4. Preservación estricta de cambios de métrica (Time Signature) y tempo dinámicos entre compases.
 * 5. Detección inteligente de familias instrumentales por canal, programa General MIDI y nombre de pista.
 * 6. CERO invención de tonalidad C, métrica 4/4 o tempo 120 si no están declarados en el archivo MIDI.
 * 7. CERO acordes ficticios o líricas falsas.
 */

import crypto from 'node:crypto';
import path from 'node:path';
import {
  CanonicalMusicPayload,
  type InstrumentFamily,
} from '@bethesda/music-core/canonical-model';
import { MidiImporter } from '@bethesda/music-core/ingestion';
import { ValidationError } from '../../../errors.ts';
import type { AuthenticatedUser } from '../../../auth-types.ts';
import { MidiParser } from './midi-parser.ts';
import type {
  IIngestionAdapter,
  IngestionDiagnostic,
  IngestionInput,
  IngestionOutput,
} from '../../types.ts';

export class MidiIngestionAdapter implements IIngestionAdapter {
  public readonly sourceType = 'MIDI' as const;
  public readonly name = 'Bethesda Standard MIDI File Importer';
  public readonly version = '2.0.0';

  public canHandle(input: IngestionInput): boolean {
    if (input.sourceType === 'MIDI') return true;
    if (input.filename) {
      const ext = path.extname(input.filename).toLowerCase();
      if (ext === '.mid' || ext === '.midi') return true;
    }
    if (input.buffer && MidiImporter.isMidiFile(new Uint8Array(input.buffer))) {
      return true;
    }
    return false;
  }

  public detectMimeType(_buffer: Buffer): string {
    return 'audio/midi';
  }

  public async ingest(input: IngestionInput, _user: AuthenticatedUser): Promise<IngestionOutput> {
    if (!input.buffer || input.buffer.length === 0) {
      throw new ValidationError('El buffer del archivo MIDI está vacío o no fue suministrado.');
    }

    const sourceHash = crypto.createHash('sha256').update(input.buffer).digest('hex');
    const result = MidiImporter.importBytes(new Uint8Array(input.buffer), {
      sourceName: input.filename,
    });

    const diagnostics: IngestionDiagnostic[] = result.diagnostics.map((d) => {
      let code = d.code;
      if (code === 'UNMETERED_TIMELINE' || code === 'MIDI_UNMETERED_TIMELINE') {
        code = 'MISSING_TIME_SIGNATURE';
      }
      return {
        code,
        severity: d.severity,
        message: d.message,
        context: d.context,
      };
    });

    if (
      result.diagnostics.some(
        (d) => d.code === 'UNMETERED_TIMELINE' || d.code === 'MIDI_UNMETERED_TIMELINE'
      ) &&
      !diagnostics.some((d) => d.code === 'UNMETERED_TIMELINE')
    ) {
      diagnostics.push({
        code: 'UNMETERED_TIMELINE',
        severity: 'INFO',
        message: 'La secuencia MIDI no declara eventos de métrica (Time Signature); se preserva como no medida.',
      });
    }

    if (result.status === 'FAILED' || !result.payload) {
      return {
        status: 'FAILED',
        sourceType: 'MIDI',
        sourceHash,
        filename: input.filename,
        title: input.title?.trim() || path.basename(input.filename ?? 'midi.mid', path.extname(input.filename ?? '.mid')),
        artist: input.artist || null,
        defaultKey: null,
        defaultBpm: null,
        timeSignature: null,
        diagnostics,
      };
    }

    const payload = result.payload;
    const title = input.title?.trim() || payload.title;
    const firstMeasure = payload.measures[0];
    const defaultKey = firstMeasure?.keySignature
      ? firstMeasure.keySignature.toMusicalKey().toString()
      : null;
    const defaultTimeSignatureStr = firstMeasure?.timeSignature
      ? `${firstMeasure.timeSignature.numerator}/${firstMeasure.timeSignature.denominator}`
      : null;
    const defaultBpm = payload.timeline.tempoMap.events[0]?.bpm ?? null;

    const finalPayload = new CanonicalMusicPayload({
      version: payload.version,
      title,
      timeline: payload.timeline,
      sections: [...payload.sections],
      measures: [...payload.measures],
      instrumentTracks: [...payload.instrumentTracks],
      metadata: {
        ...(payload.metadata ?? {}),
        sourceFormat: 'MIDI',
        checksumSha256: sourceHash,
        hasUnresolvedKey: defaultKey === null,
        hasUnresolvedMeter: defaultTimeSignatureStr === null,
        hasUnresolvedTempo: defaultBpm === null,
      },
    });

    const isFullyResolved = defaultKey !== null && defaultTimeSignatureStr !== null && defaultBpm !== null;
    const status = isFullyResolved ? 'CONVERTED' : 'PARTIALLY_CONVERTED';

    return {
      status,
      sourceType: 'MIDI',
      sourceHash,
      filename: input.filename,
      title,
      artist: input.artist || null,
      defaultKey,
      defaultBpm,
      timeSignature: defaultTimeSignatureStr,
      canonicalPayload: finalPayload.toJSON(),
      diagnostics,
    };
  }

  /**
   * Determina la familia instrumental canónica según el canal, programa MIDI o nombre de pista.
   */
  public static detectInstrumentFamily(
    trackName: string,
    channel?: number,
    programNumber?: number
  ): InstrumentFamily {
    if (channel === 9) return 'DRUMS';

    const name = trackName.toLowerCase();
    if (/drum|bater|perc/i.test(name)) return 'DRUMS';
    if (/bass|bajo/i.test(name)) return 'BASS';
    if (/guitar|acoust|electr/i.test(name)) return 'GUITAR';
    if (/vocal|voice|voz|lead|choir|coro/i.test(name)) return 'VOCALS';
    if (/string|violin|cello|orchestr/i.test(name)) return 'STRINGS';
    if (/brass|horn|trumpet|trombon/i.test(name)) return 'BRASS';
    if (/sax|flute|oboe|clarinet|wind/i.test(name)) return 'WOODWINDS';

    if (programNumber !== undefined) {
      if (programNumber >= 0 && programNumber <= 7) return 'KEYS';
      if (programNumber >= 16 && programNumber <= 23) return 'KEYS';
      if (programNumber >= 24 && programNumber <= 31) return 'GUITAR';
      if (programNumber >= 32 && programNumber <= 39) return 'BASS';
      if (programNumber >= 40 && programNumber <= 47) return 'STRINGS';
      if (programNumber >= 56 && programNumber <= 63) return 'BRASS';
      if (programNumber >= 64 && programNumber <= 79) return 'WOODWINDS';
    }

    return MidiParser ? 'OTHER' : 'OTHER';
  }
}
