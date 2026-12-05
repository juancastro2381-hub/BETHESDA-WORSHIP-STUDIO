/**
 * @file unified-importer.ts
 * @description Fachada unificada de ingesta musical (UnifiedMusicImporter).
 * Detecta automáticamente el formato (MusicXML, MIDI, ChordPro, Tablatura ASCII, TXT Letra) y orquesta
 * la normalización hacia CanonicalMusicPayload preservando independencia total del resto de la aplicación.
 */

import { ChordProImporter } from './chordpro/chordpro-importer.ts';
import { IngestionResult, type MusicImporter } from './importer-contract.ts';
import { MidiImporter } from './midi/midi-importer.ts';
import { MusicXmlImporter } from './musicxml/musicxml-importer.ts';
import { AsciiTabImporter } from '../tablature/ascii-tab-importer.ts';
import { TxtLyricsImporter } from './txt/txt-lyrics-importer.ts';
import { ProvenanceManager } from './provenance.ts';
import { type ImportFormat, type ImportOptions } from './types.ts';

export class UnifiedMusicImporter {
  private readonly _importers: MusicImporter[];

  public constructor(customImporters?: MusicImporter[]) {
    this._importers =
      customImporters ?? [
        new MidiImporter(),
        new MusicXmlImporter(),
        new AsciiTabImporter(),
        new ChordProImporter(),
        new TxtLyricsImporter(),
      ];
  }

  /**
   * Importa contenido binario puro (ej. Standard MIDI File) sin pasar por decodificación UTF-8 destructiva.
   */
  public importBytes(
    bytes: Uint8Array,
    filenameOrOptions?: string | ImportOptions,
    options?: ImportOptions
  ): IngestionResult {
    let filename: string | undefined;
    let effectiveOptions: ImportOptions | undefined;

    if (typeof filenameOrOptions === 'string') {
      filename = filenameOrOptions;
      effectiveOptions = options;
    } else if (filenameOrOptions && typeof filenameOrOptions === 'object') {
      effectiveOptions = filenameOrOptions;
      filename = filenameOrOptions.sourceName;
    }

    if (!bytes || bytes.byteLength === 0) {
      return new IngestionResult({
        status: 'FAILED',
        provenance: ProvenanceManager.create({
          sourceFormat: 'MIDI',
          sourceName: filename,
          importer: 'UnifiedMusicImporter',
          importerVersion: '1.1.0',
        }),
        diagnostics: [
          {
            code: 'EMPTY_SOURCE',
            severity: 'ERROR',
            message: 'El archivo binario proporcionado está vacío.',
          },
        ],
      });
    }

    if (MidiImporter.isMidiFile(bytes) || filename?.toLowerCase().endsWith('.mid') || filename?.toLowerCase().endsWith('.midi')) {
      return MidiImporter.importBytes(bytes, {
        sourceName: filename,
        ...effectiveOptions,
      });
    }

    const decodedText = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    return this.import(decodedText, filename, effectiveOptions);
  }

  /**
   * Importa cualquier formato textual soportado detectándolo automáticamente.
   */
  public import(
    source: string,
    filenameOrOptions?: string | ImportOptions,
    options?: ImportOptions
  ): IngestionResult {
    let filename: string | undefined;
    let effectiveOptions: ImportOptions | undefined;

    if (typeof filenameOrOptions === 'string') {
      filename = filenameOrOptions;
      effectiveOptions = options;
    } else if (filenameOrOptions && typeof filenameOrOptions === 'object') {
      effectiveOptions = filenameOrOptions;
      filename = filenameOrOptions.sourceName;
    }

    if (!source || !source.trim()) {
      return new IngestionResult({
        status: 'FAILED',
        provenance: ProvenanceManager.create({
          sourceFormat: 'CHORD_PRO',
          sourceName: filename,
          importer: 'UnifiedMusicImporter',
          importerVersion: '1.1.0',
        }),
        diagnostics: [
          {
            code: 'EMPTY_SOURCE',
            severity: 'ERROR',
            message: 'El contenido musical proporcionado está vacío.',
          },
        ],
      });
    }

    // Buscar importador compatible evitando que .pdf / .png / XML genérico caiga por error en TxtLyricsImporter
    const lowerFilename = filename?.toLowerCase().trim() ?? '';
    const isBinaryDocumentExt =
      lowerFilename.endsWith('.pdf') ||
      lowerFilename.endsWith('.png') ||
      lowerFilename.endsWith('.jpg') ||
      lowerFilename.endsWith('.jpeg') ||
      lowerFilename.endsWith('.webp') ||
      lowerFilename.endsWith('.tiff') ||
      lowerFilename.endsWith('.tif') ||
      lowerFilename.endsWith('.xml');

    for (const importer of this._importers) {
      if (importer.format === 'TXT_LYRICS' && isBinaryDocumentExt) {
        continue;
      }
      if (importer.canHandle(source, filename)) {
        const opts: ImportOptions = {
          sourceName: filename,
          ...effectiveOptions,
        };
        return importer.import(source, opts);
      }
    }

    return new IngestionResult({
      status: 'FAILED',
      provenance: ProvenanceManager.create({
        sourceFormat: 'CHORD_PRO',
        sourceName: filename,
        importer: 'UnifiedMusicImporter',
        importerVersion: '1.1.0',
      }),
      diagnostics: [
        {
          code: 'UNSUPPORTED_FORMAT',
          severity: 'ERROR',
          message: `Formato no soportado para el archivo "${filename ?? 'sin_nombre'}". Se admiten partituras MusicXML, archivos MIDI (.mid/.midi), cifrados ChordPro, tablaturas ASCII (.tab/.txt), letras (.txt), documentos PDF e imágenes.`,
        },
      ],
    });
  }

  public getImporter(format: ImportFormat): MusicImporter | undefined {
    return this._importers.find((imp) => imp.format === format);
  }
}
