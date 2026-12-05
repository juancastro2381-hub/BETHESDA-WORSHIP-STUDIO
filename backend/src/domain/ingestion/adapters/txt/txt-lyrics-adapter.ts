/**
 * @file txt-lyrics-adapter.ts
 * @description Adaptador backend para ingesta de letras en texto plano (.txt) delegando en TxtLyricsImporter (GATE 6).
 */

import crypto from 'node:crypto';
import path from 'node:path';
import { TxtLyricsImporter } from '@bethesda/music-core/ingestion';
import { ValidationError } from '../../../errors.ts';
import type { AuthenticatedUser } from '../../../auth-types.ts';
import type {
  IIngestionAdapter,
  IngestionDiagnostic,
  IngestionInput,
  IngestionOutput,
} from '../../types.ts';

export class TxtLyricsIngestionAdapter implements IIngestionAdapter {
  public readonly sourceType = 'TXT_LYRICS' as const;
  public readonly name = 'Bethesda Plain Text Lyrics Ingestion Adapter';
  public readonly version = '1.0.0';

  private readonly importer = new TxtLyricsImporter();

  public canHandle(input: IngestionInput): boolean {
    if (input.sourceType === 'TXT_LYRICS') return true;
    const raw =
      input.rawText ??
      (input.buffer ? input.buffer.toString('utf-8') : '');
    if (!raw || !raw.trim()) return false;
    if (input.filename) {
      const ext = path.extname(input.filename).toLowerCase();
      if (ext === '.txt') {
        return this.importer.canHandle(raw, input.filename);
      }
    }
    return false;
  }

  public detectMimeType(_buffer: Buffer): string {
    return 'text/plain';
  }

  public async ingest(input: IngestionInput, _user: AuthenticatedUser): Promise<IngestionOutput> {
    const rawText = input.rawText ?? (input.buffer ? input.buffer.toString('utf-8') : '');
    if (!rawText.trim()) {
      throw new ValidationError('El contenido del archivo .txt está vacío.');
    }

    const sourceHash = crypto.createHash('sha256').update(Buffer.from(rawText, 'utf-8')).digest('hex');
    const result = this.importer.import(rawText, { sourceName: input.filename });

    const diagnostics: IngestionDiagnostic[] = result.diagnostics.map((d) => ({
      code: d.code,
      severity: d.severity,
      message: d.message,
      context: d.context,
    }));

    if (result.status === 'FAILED' || !result.payload) {
      return {
        status: 'FAILED',
        sourceType: 'TXT_LYRICS',
        sourceHash,
        filename: input.filename,
        title: input.title ?? input.filename ?? 'Letra sin Título',
        artist: input.artist ?? null,
        defaultKey: null,
        defaultBpm: null,
        timeSignature: null,
        diagnostics,
      };
    }

    return {
      status: 'PARTIALLY_CONVERTED',
      sourceType: 'TXT_LYRICS',
      sourceHash,
      filename: input.filename,
      title: input.title?.trim() || result.payload.title,
      artist: input.artist ?? null,
      defaultKey: null,
      defaultBpm: null,
      timeSignature: null,
      canonicalPayload: result.payload.toJSON(),
      diagnostics,
    };
  }
}
