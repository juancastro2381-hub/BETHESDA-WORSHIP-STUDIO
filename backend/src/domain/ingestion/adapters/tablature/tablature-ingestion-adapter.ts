/**
 * @file tablature-ingestion-adapter.ts
 * @description Adaptador universal de ingesta para tablaturas ASCII (.tab / .ascii) hacia CanonicalMusicPayload.
 *
 * Principios:
 * - Delega en `AsciiTabImporter` desde `@bethesda/music-core/tablature` como fuente única de verdad.
 * - Preserva estrictamente timing `null` en notas y compases cuando la tablatura es no medida (CERO Fabricación).
 * - Preserva tonalidad, métrica y tempo en `null` si no fueron declarados explícitamente.
 */

import crypto from 'node:crypto';
import path from 'node:path';
import { AsciiTabImporter } from '@bethesda/music-core/tablature';
import { ValidationError } from '../../../errors.ts';
import type { AuthenticatedUser } from '../../../auth-types.ts';
import type {
  IIngestionAdapter,
  IngestionDiagnostic,
  IngestionInput,
  IngestionOutput,
} from '../../types.ts';

export class TablatureIngestionAdapter implements IIngestionAdapter {
  public readonly sourceType = 'TABLATURE' as const;
  public readonly name = 'Bethesda Universal ASCII Tablature Importer';
  public readonly version = '1.0.0';

  private readonly importer: AsciiTabImporter;

  public constructor() {
    this.importer = new AsciiTabImporter();
  }

  public canHandle(input: IngestionInput): boolean {
    if (input.sourceType === 'TABLATURE') return true;
    if (input.filename) {
      const ext = path.extname(input.filename).toLowerCase();
      if (ext === '.tab' || ext === '.ascii') return true;
    }

    const content = input.rawText || (input.buffer ? input.buffer.toString('utf8', 0, 1024) : '');
    if (content) {
      return this.importer.canHandle(content, input.filename);
    }
    return false;
  }

  public detectMimeType(_buffer: Buffer): string {
    return 'text/plain';
  }

  public async ingest(input: IngestionInput, _user: AuthenticatedUser): Promise<IngestionOutput> {
    const rawContent = input.rawText ?? (input.buffer ? input.buffer.toString('utf8') : '');
    if (!rawContent || rawContent.trim().length === 0) {
      throw new ValidationError('El contenido de la tablatura ASCII está vacío.');
    }

    const sourceHash = crypto.createHash('sha256').update(rawContent, 'utf-8').digest('hex');

    const result = this.importer.import(rawContent, {
      sourceName: input.filename,
    });

    if (result.status === 'FAILED' || !result.payload) {
      const errorDiag = (result.diagnostics as IngestionDiagnostic[]).find((d) => d.severity === 'ERROR');
      throw new ValidationError(
        errorDiag?.message ?? 'Fallo durante el análisis de la tablatura ASCII.'
      );
    }

    const payload = result.payload;
    const firstMeasure = payload.measures[0];

    let defaultKey: string | null = null;
    if (firstMeasure?.keySignature) {
      try {
        defaultKey = firstMeasure.keySignature.toMusicalKey().toString();
      } catch {
        defaultKey = null;
      }
    }

    const timeSignature = firstMeasure?.timeSignature
      ? `${firstMeasure.timeSignature.numerator}/${firstMeasure.timeSignature.denominator}`
      : null;

    const defaultBpm =
      payload.timeline.tempoMap.events.length > 0 && !payload.timeline.tempoMap.isUnresolved
        ? payload.timeline.tempoMap.events[0]!.bpm
        : null;

    const diagnostics: IngestionDiagnostic[] = result.diagnostics.map((d) => ({
      code: d.code,
      severity: d.severity,
      message: d.message,
      ...(d.location ? { location: d.location } : {}),
      ...(d.context ? { context: d.context } : {}),
    }));

    const isFullyResolved =
      defaultKey !== null && timeSignature !== null && defaultBpm !== null;
    const status = isFullyResolved ? 'CONVERTED' : 'PARTIALLY_CONVERTED';

    return {
      status,
      sourceType: 'TABLATURE',
      sourceHash,
      filename: input.filename,
      title: input.title?.trim() || payload.title || 'Tablatura ASCII',
      artist: input.artist || null,
      defaultKey,
      defaultBpm,
      timeSignature,
      canonicalPayload: payload.toJSON(),
      diagnostics,
    };
  }
}
