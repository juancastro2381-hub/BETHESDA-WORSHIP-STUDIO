/**
 * @file ingestion-service.ts
 * @description Fachada de alto nivel para el subsistema de ingesta y normalización musical (GATE 6).
 *
 * Responsabilidades:
 * 1. Validación previa de seguridad, firmas y límites mediante IngestionValidator.
 * 2. Ingesta binaria segura para MIDI (.mid/.midi) y textual para MusicXML, ChordPro, TAB y Letra (.txt).
 * 3. Normalización estricta hacia CanonicalMusicPayload a 480 TPQN.
 * 4. Preservación de documentos visuales (PDF / Imágenes) sin fabricación de notas.
 */

import { CanonicalMusicPayload } from '../canonical-model/canonical-music-payload.ts';
import { Timeline } from '../canonical-model/timeline.ts';
import { CanonicalModelValidator } from '../canonical-model/validator.ts';
import { IngestionResult } from './importer-contract.ts';
import { ProvenanceManager } from './provenance.ts';
import { type Diagnostic, type ImportOptions } from './types.ts';
import { UnifiedMusicImporter } from './unified-importer.ts';
import { IngestionValidator, MAX_SAFE_FILE_SIZE_BYTES, MAX_DOCUMENT_FILE_SIZE_BYTES } from './validation.ts';

export class IngestionService {
  private readonly unifiedImporter: UnifiedMusicImporter;

  public constructor(customImporter?: UnifiedMusicImporter) {
    this.unifiedImporter = customImporter ?? new UnifiedMusicImporter();
  }

  /**
   * Importa contenido musical textual validando seguridad, formato y modelo canónico.
   */
  public importSource(source: string, filename?: string, options?: ImportOptions): IngestionResult {
    const validation = IngestionValidator.validateSource(source, filename);
    if (!validation.valid && validation.diagnostic) {
      return new IngestionResult({
        status: 'FAILED',
        provenance: ProvenanceManager.create({
          sourceFormat: validation.format ?? 'CHORD_PRO',
          sourceName: filename,
          importer: 'IngestionService',
          importerVersion: '1.1.0',
        }),
        diagnostics: [validation.diagnostic],
      });
    }

    try {
      const result = this.unifiedImporter.import(source, filename, options);
      return this.finalizeCanonicalValidation(result, filename);
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      const isXml = validation.format === 'MUSIC_XML';

      return new IngestionResult({
        status: 'FAILED',
        provenance: ProvenanceManager.create({
          sourceFormat: validation.format ?? 'CHORD_PRO',
          sourceName: filename,
          importer: 'IngestionService',
          importerVersion: '1.1.0',
        }),
        diagnostics: [
          {
            code: isXml ? 'MALFORMED_MUSICXML' : 'MALFORMED_CHORDPRO',
            severity: 'ERROR',
            message: `Fallo durante el procesamiento del archivo: ${errorMsg}`,
          },
        ],
      });
    }
  }

  /**
   * Importa fuentes binarias (ej. MIDI .mid/.midi o documentos visuales) validando firma real y sin corrupción UTF-8.
   */
  public importBinarySource(bytes: Uint8Array, filename?: string, options?: ImportOptions): IngestionResult {
    const validation = IngestionValidator.validateBytes(bytes, filename);
    if (!validation.valid && validation.diagnostic) {
      return new IngestionResult({
        status: 'FAILED',
        provenance: ProvenanceManager.create({
          sourceFormat: validation.format ?? 'MIDI',
          sourceName: filename,
          importer: 'IngestionService',
          importerVersion: '1.1.0',
        }),
        diagnostics: [validation.diagnostic],
      });
    }

    if (validation.format === 'PDF' || validation.format === 'IMAGE') {
      const baseName = (filename ?? 'Partitura Visual').replace(/\.[^/.]+$/, '');
      const payload = new CanonicalMusicPayload({
        title: baseName || 'Partitura Visual',
        timeline: new Timeline({ totalDurationTicks: 0, measureCount: 0 }),
        measures: [],
        sections: [],
        instrumentTracks: [],
        metadata: {
          isVisualOnly: true,
          sourceFormat: validation.format,
          filename,
          mimeType: validation.format === 'PDF' ? 'application/pdf' : 'image/png',
        },
      });
      return new IngestionResult({
        status: 'SUCCESS',
        provenance: ProvenanceManager.create({
          sourceFormat: validation.format,
          sourceName: filename,
          importer: 'IngestionService',
          importerVersion: '1.1.0',
        }),
        diagnostics: [],
        payload,
      });
    }

    const result = this.unifiedImporter.importBytes(bytes, filename, options);
    return this.finalizeCanonicalValidation(result, filename);
  }

  private finalizeCanonicalValidation(result: IngestionResult, filename?: string): IngestionResult {
    if (result.status === 'FAILED') {
      const sourceFormat = result.provenance.sourceFormat;
      const diagnostics: Diagnostic[] = result.diagnostics.map((d) => {
        if (
          sourceFormat === 'MUSIC_XML' &&
          (d.code === 'XML_PARSE_ERROR' ||
            d.code === 'INVALID_ROOT_ELEMENT' ||
            d.code === 'MUSICXML_PARSING_FAILED')
        ) {
          return { ...d, code: 'MALFORMED_MUSICXML' };
        }
        if (
          sourceFormat === 'CHORD_PRO' &&
          (d.code === 'CHORDPRO_PARSE_ERROR' ||
            d.code === 'INVALID_DIRECTIVE' ||
            d.code === 'CHORDPRO_PARSING_FAILED')
        ) {
          return { ...d, code: 'MALFORMED_CHORDPRO' };
        }
        return d;
      });

      return new IngestionResult({
        status: 'FAILED',
        provenance: result.provenance,
        diagnostics,
      });
    }

    if (result.payload) {
      if (result.payload.measures.length === 0) {
        return new IngestionResult({
          status: 'FAILED',
          provenance: result.provenance,
          diagnostics: [
            ...result.diagnostics,
            {
              code: 'EMPTY_MUSIC_DOCUMENT',
              severity: 'ERROR',
              message: `El documento musical "${filename ?? 'archivo'}" no contiene compases válidos.`,
            },
          ],
        });
      }

      const modelValidation = CanonicalModelValidator.validate(result.payload);
      if (!modelValidation.isValid) {
        const validationDiagnostics: Diagnostic[] = modelValidation.errors.map((err) => ({
          code: 'NORMALIZATION_FAILED',
          severity: 'ERROR',
          message: `Error de integridad en el modelo canónico normalizado: ${err}`,
        }));

        return new IngestionResult({
          status: 'FAILED',
          provenance: result.provenance,
          diagnostics: [...result.diagnostics, ...validationDiagnostics],
        });
      }
    }

    return result;
  }

  /**
   * Importa un archivo File provisto por la API del navegador (drag-and-drop o input file).
   */
  public async importBrowserFile(file: File, options?: ImportOptions): Promise<IngestionResult> {
    const detectedFormat = IngestionValidator.detectFormat('', file.name);
    const isVisualDoc = detectedFormat === 'PDF' || detectedFormat === 'IMAGE';
    const maxLimit = isVisualDoc ? MAX_DOCUMENT_FILE_SIZE_BYTES : MAX_SAFE_FILE_SIZE_BYTES;

    if (file.size > maxLimit) {
      const maxMb = (maxLimit / (1024 * 1024)).toFixed(0);
      return new IngestionResult({
        status: 'FAILED',
        provenance: ProvenanceManager.create({
          sourceFormat: detectedFormat !== 'UNKNOWN' ? detectedFormat : 'CHORD_PRO',
          sourceName: file.name,
          importer: 'IngestionService',
          importerVersion: '1.1.0',
        }),
        diagnostics: [
          {
            code: 'INVALID_SOURCE',
            severity: 'ERROR',
            message: `El archivo "${file.name}" excede el límite máximo permitido de ${maxMb} MB (${(file.size / (1024 * 1024)).toFixed(2)} MB).`,
            context: { filename: file.name, size: file.size, limit: maxLimit },
          },
        ],
      });
    }

    if (isVisualDoc) {
      const baseName = file.name.replace(/\.[^/.]+$/, '');
      const timeline = new Timeline({
        totalDurationTicks: 0,
        measureCount: 0,
      });

      const payload = new CanonicalMusicPayload({
        title: baseName || 'Partitura Visual',
        timeline,
        measures: [],
        sections: [],
        instrumentTracks: [],
        metadata: {
          isVisualOnly: true,
          sourceFormat: detectedFormat,
          filename: file.name,
          mimeType: file.type || (detectedFormat === 'PDF' ? 'application/pdf' : 'image/png'),
        },
      });

      return new IngestionResult({
        status: 'SUCCESS',
        provenance: ProvenanceManager.create({
          sourceFormat: detectedFormat,
          sourceName: file.name,
          importer: 'IngestionService',
          importerVersion: '1.1.0',
          inputMetadata: {
            isVisualOnly: true,
            fileSize: file.size,
            mimeType: file.type || (detectedFormat === 'PDF' ? 'application/pdf' : 'image/png'),
          },
        }),
        diagnostics: [],
        payload,
      });
    }

    try {
      if (detectedFormat === 'MIDI') {
        const buffer = await file.arrayBuffer();
        return this.importBinarySource(new Uint8Array(buffer), file.name, options);
      }

      // Leer bytes para detectar si el usuario subió un MIDI/PDF/Audio renombrado
      const rawBuf = await file.arrayBuffer();
      const bytes = new Uint8Array(rawBuf);
      if (IngestionValidator.hasMidiSignature(bytes)) {
        return this.importBinarySource(bytes, file.name, options);
      }

      const content = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
      return this.importSource(content, file.name, options);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return new IngestionResult({
        status: 'FAILED',
        provenance: ProvenanceManager.create({
          sourceFormat: detectedFormat !== 'UNKNOWN' ? detectedFormat : 'CHORD_PRO',
          sourceName: file.name,
          importer: 'IngestionService',
          importerVersion: '1.1.0',
        }),
        diagnostics: [
          {
            code: 'INVALID_SOURCE',
            severity: 'ERROR',
            message: `No se pudo leer el archivo "${file.name}": ${msg}`,
          },
        ],
      });
    }
  }
}
