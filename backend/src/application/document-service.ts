/**
 * @file document-service.ts
 * @description Servicio de aplicación para la gestión de documentos visuales (PDF, PNG, JPG, WEBP, TIFF) (Fase B).
 * Implementa inspección, validación, almacenamiento seguro, persistencia durable en `visual_documents`
 * y control estricto de propiedad Anti-IDOR.
 */

import crypto from 'node:crypto';
import path from 'node:path';
import { type IDocumentStorageProvider } from '../domain/documents/document-storage-provider.ts';
import {
  DEFAULT_MAX_DOCUMENT_FILE_SIZE_BYTES,
  type DocumentDetectedFormat,
  type DocumentInspectionResult,
  type DocumentMetadata,
} from '../domain/documents/document-types.ts';
import {
  sanitizeSafeFilename,
  validateDocumentFileSignature,
} from '../domain/documents/document-validation.ts';
import { extractPdfPageCount } from '../domain/documents/pdf-utils.ts';
import { ForbiddenError, NotFoundError, ValidationError } from '../domain/errors.ts';
import { type SongService } from './song-service.ts';
import { type SongWithVersion } from '../repositories/song-repository.ts';
import {
  DrizzleVisualDocumentRepository,
  type IVisualDocumentRepository,
} from '../repositories/visual-document-repository.ts';
import { type VisualDocumentRow } from '../db/schema.ts';
import { type UserRole } from '../domain/auth-types.ts';
import { CanonicalMusicPayload, Timeline } from '@bethesda/music-core/canonical-model';
import { ChordProImporter } from '@bethesda/music-core/ingestion';
import { CanonicalSerializer } from '../domain/canonical-serializer.ts';
import { PdfTextExtractor } from '../domain/documents/pdf-text-extractor.ts';

export interface DocumentActor {
  readonly sub: string;
  readonly role: UserRole | string;
}

export interface InspectDocumentParams {
  readonly buffer: Buffer;
  readonly filename: string;
  readonly mimeType: string;
  readonly userId?: string | undefined;
}

export interface ImportVisualDocumentSongParams {
  readonly documentId?: string | undefined;
  readonly storageKey: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly title?: string | undefined;
  readonly artist?: string | undefined;
  readonly userId?: string | undefined;
  readonly actor?: DocumentActor | undefined;
}

export interface ConvertSongFromDocumentParams {
  readonly storageKey: string;
  readonly pageNumber: number;
  readonly title: string;
  readonly artist?: string | null | undefined;
  readonly key?: string | undefined;
  readonly targetFormat: 'SHEET_MUSIC' | 'CHORDS_WITH_LYRICS' | 'LYRICS_ONLY' | 'TABLATURE';
  readonly chordProContent: string;
  readonly lyricsOnlyContent?: string | null | undefined;
  readonly userId?: string | undefined;
  readonly actor?: DocumentActor | undefined;
}

export class DocumentService {
  private readonly storageProvider: IDocumentStorageProvider;
  private readonly songService: SongService;
  private readonly maxFileSizeBytes: number;
  private readonly visualDocumentRepo: IVisualDocumentRepository;

  public constructor(
    storageProvider: IDocumentStorageProvider,
    songService: SongService,
    maxFileSizeBytes: number = DEFAULT_MAX_DOCUMENT_FILE_SIZE_BYTES,
    visualDocumentRepo: IVisualDocumentRepository = new DrizzleVisualDocumentRepository()
  ) {
    this.storageProvider = storageProvider;
    this.songService = songService;
    this.maxFileSizeBytes = maxFileSizeBytes;
    this.visualDocumentRepo = visualDocumentRepo;
  }

  /**
   * Guardia explícito Anti-IDOR de propiedad sobre un registro de `visual_documents`.
   * Permite acceso únicamente al propietario (`doc.uploadedByUserId === actor.sub`) o a `ADMIN` / `SUPER_ADMIN`.
   * Deniega por defecto si `uploadedByUserId` es null (salvo `ADMIN`/`SUPER_ADMIN`).
   */
  public assertDocumentAccess(
    doc: VisualDocumentRow | null | undefined,
    actor: DocumentActor | null | undefined,
    resourceIdentifier?: string
  ): VisualDocumentRow {
    if (!doc) {
      throw new NotFoundError('Documento visual', resourceIdentifier);
    }

    if (!actor || !actor.sub) {
      throw new ForbiddenError('Acceso denegado: se requiere autenticación para operar sobre este documento.');
    }

    if (actor.role === 'ADMIN' || actor.role === 'SUPER_ADMIN') {
      return doc;
    }

    if (doc.uploadedByUserId !== null && doc.uploadedByUserId === actor.sub) {
      return doc;
    }

    throw new ForbiddenError(
      'No tiene autorización para acceder o modificar un documento visual registrado por otro usuario.'
    );
  }

  private resolveActor(actor?: DocumentActor, userId?: string): DocumentActor | undefined {
    if (actor) return actor;
    if (userId) return { sub: userId, role: 'USER' };
    return undefined;
  }

  /**
   * Inspecciona, valida firmas binarias, almacena físicamente y persiste de forma durable en `visual_documents`.
   * Si la inserción en PostgreSQL falla, elimina el archivo físico recién guardado para evitar huérfanos.
   */
  public async inspectAndStoreDocument(
    params: InspectDocumentParams
  ): Promise<DocumentInspectionResult> {
    const { buffer, mimeType, filename, userId } = params;

    // 1. Validar firmas binarias y límites
    const detectedFormat = validateDocumentFileSignature(
      buffer,
      mimeType,
      this.maxFileSizeBytes
    );

    // 2. Sanear nombre original
    const safeFilename = sanitizeSafeFilename(filename);

    // 3. Almacenar físicamente con UUID único y calcular SHA-256
    const saveResult = await this.storageProvider.save(safeFilename, buffer);
    const pageCount = detectedFormat === 'PDF' ? extractPdfPageCount(buffer) : 1;

    try {
      const row = await this.visualDocumentRepo.create({
        storageKey: saveResult.storageKey,
        filename: safeFilename,
        mimeType,
        fileSizeBytes: saveResult.fileSizeBytes,
        checksumSha256: saveResult.checksumSha256,
        detectedFormat,
        pageCount,
        uploadedByUserId: userId ?? null,
      });

      return {
        documentId: row.id,
        filename: row.filename,
        storageKey: row.storageKey,
        mimeType: row.mimeType,
        fileSizeBytes: row.fileSizeBytes,
        checksumSha256: row.checksumSha256,
        detectedFormat: row.detectedFormat as DocumentDetectedFormat,
        isVisualOnly: true,
        uploadedAt: row.createdAt.toISOString(),
        pageCount: row.pageCount ?? pageCount,
      };
    } catch (error) {
      // Compensación atómica: eliminar el archivo físico si falla la persistencia en PostgreSQL
      await this.storageProvider.delete(saveResult.storageKey).catch(() => {});
      throw error;
    }
  }

  /**
   * Obtiene los metadatos persistidos de un documento por su ID registrado.
   */
  public async getDocumentMetadata(documentId: string): Promise<DocumentMetadata | undefined> {
    const row = await this.visualDocumentRepo.findById(documentId);
    if (!row) return undefined;

    return {
      documentId: row.id,
      filename: row.filename,
      storageKey: row.storageKey,
      mimeType: row.mimeType,
      fileSizeBytes: row.fileSizeBytes,
      checksumSha256: row.checksumSha256,
      detectedFormat: row.detectedFormat as DocumentDetectedFormat,
      isVisualOnly: true,
      uploadedAt: row.createdAt.toISOString(),
      uploadedByUserId: row.uploadedByUserId ?? undefined,
      pageCount: row.pageCount ?? undefined,
    };
  }

  /**
   * Obtiene el contenido binario de un documento almacenado para streaming o descarga,
   * validando propiedad Anti-IDOR cuando se proporciona `actor`.
   */
  public async getDocumentFile(
    storageKey: string,
    actor?: DocumentActor
  ): Promise<{
    buffer: Buffer;
    fileSizeBytes: number;
    checksumSha256: string;
  }> {
    this.storageProvider.resolveSafePath(storageKey);

    if (actor !== undefined) {
      const doc = await this.visualDocumentRepo.findByStorageKey(storageKey);
      this.assertDocumentAccess(doc, actor, storageKey);
    }

    const exists = await this.storageProvider.exists(storageKey);
    if (!exists) {
      throw new NotFoundError('Documento físico', storageKey);
    }

    const buffer = await this.storageProvider.getBuffer(storageKey);
    const hash = crypto.createHash('sha256').update(buffer).digest('hex');

    return {
      buffer,
      fileSizeBytes: buffer.length,
      checksumSha256: hash,
    };
  }

  /**
   * Persiste un documento visual como canción en el catálogo musical canónico y lo vincula en `visual_documents`.
   * CERO invención de notas: se inicializa un CanonicalMusicPayload limpio en modo visual.
   */
  public async importVisualDocumentSong(
    params: ImportVisualDocumentSongParams
  ): Promise<SongWithVersion> {
    const { storageKey, filename, mimeType, title, artist } = params;

    this.storageProvider.resolveSafePath(storageKey);
    const doc = await this.visualDocumentRepo.findByStorageKey(storageKey);
    if (!doc) {
      throw new NotFoundError('Archivo fuente del documento', storageKey);
    }

    const effectiveActor = this.resolveActor(params.actor, params.userId);
    this.assertDocumentAccess(doc, effectiveActor, storageKey);

    const exists = await this.storageProvider.exists(storageKey);
    if (!exists) {
      throw new NotFoundError('Archivo fuente del documento', storageKey);
    }

    const safeFilename = sanitizeSafeFilename(filename);
    const ext = path.extname(safeFilename).toLowerCase();
    const isPdf = ext === '.pdf' || mimeType === 'application/pdf';
    const sourceFormat = isPdf ? 'PDF' : 'IMAGE';

    // Determinar título
    const baseName = path.basename(safeFilename, path.extname(safeFilename));
    const finalTitle = (title && title.trim()) || baseName || 'Partitura Visual';

    // Obtener metadatos del archivo para el registro de procedencia
    const fileData = await this.getDocumentFile(storageKey, effectiveActor);
    const pageCount = isPdf ? extractPdfPageCount(fileData.buffer) : 1;

    // Crear CanonicalMusicPayload limpio (0 notas, 0 acordes inventados)
    const timeline = new Timeline({
      totalDurationTicks: 0,
      measureCount: 0,
    });

    const canonicalPayload = new CanonicalMusicPayload({
      title: finalTitle,
      timeline,
      measures: [],
      sections: [],
      instrumentTracks: [],
      metadata: {
        isVisualOnly: true,
        sourceFormat,
        storageKey,
        mimeType,
        filename: safeFilename,
        fileSizeBytes: fileData.fileSizeBytes,
        checksumSha256: fileData.checksumSha256,
        pageCount,
      },
    });

    const canonicalJSON = CanonicalSerializer.serialize(canonicalPayload);

    const sourceRecordContent = JSON.stringify({
      storageKey,
      filename: safeFilename,
      mimeType,
      fileSizeBytes: fileData.fileSizeBytes,
      checksumSha256: fileData.checksumSha256,
      isVisualOnly: true,
      pageCount,
      importedAt: new Date().toISOString(),
    });

    const created = await this.songService.createSong({
      title: finalTitle,
      artist: artist?.trim() || null,
      defaultKey: 'C',
      defaultBpm: 120,
      timeSignature: '4/4',
      status: 'APPROVED',
      versionName: isPdf ? 'Partitura Original (PDF)' : 'Partitura Original (Imagen)',
      versionDescription: `Documento visual importado desde ${safeFilename} (${(fileData.fileSizeBytes / (1024 * 1024)).toFixed(2)} MB). Lectura en atril visual.`,
      sourceFormat,
      canonicalPayload: canonicalJSON,
      sourceRecord: {
        filename: safeFilename,
        rawContent: sourceRecordContent,
        importerName: 'DocumentService',
        importerVersion: '1.0.0',
      },
      metadata: {
        notes: `Importado como documento visual. Checksum SHA-256: ${fileData.checksumSha256}.`,
        tags: ['visual-stand', sourceFormat.toLowerCase()],
      },
    });

    await this.visualDocumentRepo.linkToSong(storageKey, created.song.id);

    return created;
  }

  /**
   * Analiza un documento almacenado y extrae canciones, acordes, letras y tablaturas estructuradas.
   */
  public async analyzeDocument(
    storageKey: string,
    actor?: DocumentActor
  ): Promise<{
    storageKey: string;
    totalPages: number;
    songs: any[];
    rawPagesText: any[];
  }> {
    this.storageProvider.resolveSafePath(storageKey);
    const doc = await this.visualDocumentRepo.findByStorageKey(storageKey);
    this.assertDocumentAccess(doc, actor, storageKey);

    const fileData = await this.getDocumentFile(storageKey, actor);
    const ext = path.extname(storageKey).toLowerCase();

    if (ext === '.pdf') {
      const extracted = PdfTextExtractor.extractFromBuffer(fileData.buffer);
      return {
        storageKey,
        totalPages: extracted.totalPages,
        songs: extracted.songs,
        rawPagesText: extracted.rawPagesText,
      };
    }

    return {
      storageKey,
      totalPages: 1,
      songs: [],
      rawPagesText: [],
    };
  }

  /**
   * Convierte y persiste una canción extraída hacia el catálogo de base de datos
   * en el formato de atril seleccionado por el músico.
   */
  public async convertAndSaveSong(params: ConvertSongFromDocumentParams): Promise<SongWithVersion> {
    const { storageKey, pageNumber, title, artist, key, targetFormat, chordProContent, lyricsOnlyContent } = params;

    this.storageProvider.resolveSafePath(storageKey);
    const doc = await this.visualDocumentRepo.findByStorageKey(storageKey);
    const effectiveActor = this.resolveActor(params.actor, params.userId);
    this.assertDocumentAccess(doc, effectiveActor, storageKey);

    // Verificar existencia del archivo físico y propiedad
    await this.getDocumentFile(storageKey, effectiveActor);

    // Invariante estricto: CERO fabricación de notas. La partitura tradicional requiere pentagramas/notas melódicas
    if (targetFormat === 'SHEET_MUSIC') {
      throw new ValidationError(
        'El documento de origen es un cancionero de texto/cifrado sin pentagramas. No se puede generar una partitura tradicional de forma fidedigna sin inventar notas ficticias.'
      );
    }

    // Normalizar mediante ChordProImporter hacia CanonicalMusicPayload
    const importer = new ChordProImporter();
    const ingestionResult = importer.import(chordProContent, {
      sourceName: `${title}.chordpro`,
      defaultKey: key || 'C',
    });

    if (ingestionResult.status !== 'SUCCESS' || !ingestionResult.payload) {
      throw new ValidationError(
        `Error al normalizar la canción hacia el modelo canónico: ${ingestionResult.diagnostics.map((d) => d.message).join(', ')}`
      );
    }

    const canonicalJSON = CanonicalSerializer.serialize(ingestionResult.payload);

    const formatLabels: Record<string, string> = {
      CHORDS_WITH_LYRICS: 'Cifrado con Letra',
      LYRICS_ONLY: 'Solo Letra',
      TABLATURE: 'Tablatura y Acordes',
    };

    const created = await this.songService.createSong({
      title: title.trim(),
      artist: artist?.trim() || null,
      defaultKey: key || 'C',
      defaultBpm: 120,
      timeSignature: '4/4',
      status: 'APPROVED',
      versionName: `${formatLabels[targetFormat] || 'Versión Convertida'} (Pág. ${pageNumber})`,
      versionDescription: `Canción convertida a ${formatLabels[targetFormat] || targetFormat} desde documento ${storageKey} (Página ${pageNumber}).`,
      sourceFormat: 'CHORD_PRO',
      canonicalPayload: canonicalJSON,
      sourceRecord: {
        filename: `${title}.chordpro`,
        rawContent: chordProContent,
        importerName: 'ChordSheetConverter',
        importerVersion: '1.0.0',
      },
      metadata: {
        notes: JSON.stringify({
          originalStorageKey: storageKey,
          originalPageNumber: pageNumber,
          targetFormat,
          lyricsOnly: lyricsOnlyContent || null,
          convertedAt: new Date().toISOString(),
        }),
        tags: ['converted', targetFormat.toLowerCase(), `page-${pageNumber}`],
      },
    });

    return created;
  }

  /**
   * Alias de compatibilidad para conversión de canciones desde documentos visuales.
   */
  public async convertSongFromDocument(params: ConvertSongFromDocumentParams): Promise<SongWithVersion> {
    return this.convertAndSaveSong(params);
  }

  /**
   * Elimina un documento visual de PostgreSQL (`visual_documents`) y del almacenamiento físico
   * aplicando validación estricta de propiedad Anti-IDOR.
   */
  public async deleteDocument(storageKey: string, actor: DocumentActor): Promise<boolean> {
    this.storageProvider.resolveSafePath(storageKey);
    const doc = await this.visualDocumentRepo.findByStorageKey(storageKey);
    this.assertDocumentAccess(doc, actor, storageKey);

    const dbDeleted = await this.visualDocumentRepo.deleteByStorageKey(storageKey);
    const fileDeleted = await this.storageProvider.delete(storageKey);
    return dbDeleted || fileDeleted;
  }
}
