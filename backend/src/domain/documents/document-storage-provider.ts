/**
 * @file document-storage-provider.ts
 * @description Proveedor de almacenamiento físico seguro para documentos de partituras (PDF e imágenes) (Fase B).
 * Implementa aislamiento en el sistema de archivos, prevención estricta de path traversal y escapes por symlinks,
 * escrituras atómicas, lista blanca de extensiones y cálculo criptográfico SHA-256.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { type DocumentSaveResult, DEFAULT_MAX_DOCUMENT_FILE_SIZE_BYTES } from './document-types.ts';
import { ValidationError } from '../errors.ts';
import { canonicalizeStorageBaseDir, resolveContainedStorageKeyPath } from '../storage/safe-path.ts';

const ALLOWED_DOCUMENT_EXTENSIONS = new Set([
  '.pdf',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.tif',
  '.tiff',
]);

export interface IDocumentStorageProvider {
  save(filename: string, buffer: Buffer): Promise<DocumentSaveResult>;
  getBuffer(storageKey: string): Promise<Buffer>;
  getStream(storageKey: string, start?: number, end?: number): Promise<{ stream: NodeJS.ReadableStream; totalSize: number }>;
  delete(storageKey: string): Promise<boolean>;
  exists(storageKey: string): Promise<boolean>;
  resolveSafePath(storageKey: string): string;
}

export class LocalFileSystemDocumentStorageProvider implements IDocumentStorageProvider {
  private readonly baseDir: string;
  private readonly maxSizeBytes: number;

  public constructor(
    baseDir: string = 'storage/documents',
    maxSizeBytes: number = DEFAULT_MAX_DOCUMENT_FILE_SIZE_BYTES
  ) {
    this.baseDir = canonicalizeStorageBaseDir(baseDir);
    this.maxSizeBytes = maxSizeBytes;
  }

  /**
   * Resuelve y valida una clave contra ataques de Path Traversal, bytes nulos,
   * separadores de directorio y escapes por enlaces simbólicos (symlinks).
   */
  public resolveSafePath(storageKey: string): string {
    return resolveContainedStorageKeyPath(this.baseDir, storageKey);
  }

  /**
   * Guarda un buffer de documento validando extensión y límites, escribiendo de forma atómica
   * (archivo temporal + rename) y calculando checksum SHA-256.
   */
  public async save(filename: string, buffer: Buffer): Promise<DocumentSaveResult> {
    if (buffer.length > this.maxSizeBytes) {
      throw new ValidationError(
        `El documento (${buffer.length} bytes) excede el tamaño máximo permitido de ${this.maxSizeBytes} bytes.`
      );
    }

    if (buffer.length === 0) {
      throw new ValidationError('El archivo de documento no puede estar vacío.');
    }

    const ext = path.extname(filename).toLowerCase();
    if (!ext || !ALLOWED_DOCUMENT_EXTENSIONS.has(ext)) {
      throw new ValidationError(
        `Extensión de documento no permitida: "${ext || '(sin extensión)'}". Permitidas: .pdf, .png, .jpg, .jpeg, .webp, .tif, .tiff.`
      );
    }

    const uniqueKey = `${crypto.randomUUID()}${ext}`;
    const targetPath = this.resolveSafePath(uniqueKey);
    const tempPath = `${targetPath}.tmp.${crypto.randomUUID()}`;

    const hash = crypto.createHash('sha256').update(buffer).digest('hex');

    try {
      await fs.promises.writeFile(tempPath, buffer);
      await fs.promises.rename(tempPath, targetPath);
    } catch (err) {
      if (fs.existsSync(tempPath)) {
        await fs.promises.unlink(tempPath).catch(() => {});
      }
      throw err;
    }

    return {
      storageKey: uniqueKey,
      checksumSha256: hash,
      fileSizeBytes: buffer.length,
    };
  }

  /**
   * Lee el buffer completo de un documento almacenado.
   */
  public async getBuffer(storageKey: string): Promise<Buffer> {
    const filePath = this.resolveSafePath(storageKey);
    return await fs.promises.readFile(filePath);
  }

  /**
   * Retorna un Readable stream del documento.
   */
  public async getStream(
    storageKey: string,
    start?: number,
    end?: number
  ): Promise<{ stream: NodeJS.ReadableStream; totalSize: number }> {
    const filePath = this.resolveSafePath(storageKey);
    const stat = await fs.promises.stat(filePath);

    const stream = fs.createReadStream(filePath, {
      start: typeof start === 'number' ? start : undefined,
      end: typeof end === 'number' ? end : undefined,
    });

    return {
      stream,
      totalSize: stat.size,
    };
  }

  /**
   * Elimina un documento del sistema de archivos.
   */
  public async delete(storageKey: string): Promise<boolean> {
    try {
      const filePath = this.resolveSafePath(storageKey);
      if (fs.existsSync(filePath)) {
        await fs.promises.unlink(filePath);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  /**
   * Comprueba si un documento existe físicamente.
   */
  public async exists(storageKey: string): Promise<boolean> {
    try {
      const filePath = this.resolveSafePath(storageKey);
      return fs.existsSync(filePath);
    } catch {
      return false;
    }
  }
}
