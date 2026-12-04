/**
 * @file visual-document-repository.ts
 * @description Repositorio PostgreSQL durable para el registro y propiedad de documentos visuales
 * (`visual_documents`, Migration 0021) mediante Drizzle ORM.
 */

import { desc, eq } from 'drizzle-orm';
import { db as defaultDb, type Database } from '../db/index.ts';
import { visualDocuments, type VisualDocumentRow } from '../db/schema.ts';
import { PersistenceError } from '../domain/errors.ts';

export interface CreateVisualDocumentInput {
  readonly id?: string | undefined;
  readonly storageKey: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly fileSizeBytes: number;
  readonly checksumSha256: string;
  readonly detectedFormat: string;
  readonly pageCount?: number | null | undefined;
  readonly uploadedByUserId?: string | null | undefined;
  readonly songId?: string | null | undefined;
}

export interface IVisualDocumentRepository {
  create(input: CreateVisualDocumentInput): Promise<VisualDocumentRow>;
  findById(id: string): Promise<VisualDocumentRow | null>;
  findByStorageKey(storageKey: string): Promise<VisualDocumentRow | null>;
  linkToSong(storageKey: string, songId: string): Promise<VisualDocumentRow | null>;
  deleteByStorageKey(storageKey: string): Promise<boolean>;
  findByUploadedByUserId(userId: string): Promise<VisualDocumentRow[]>;
}

export class DrizzleVisualDocumentRepository implements IVisualDocumentRepository {
  public constructor(private readonly database: Database = defaultDb) {}

  public async create(input: CreateVisualDocumentInput): Promise<VisualDocumentRow> {
    try {
      const [created] = await this.database
        .insert(visualDocuments)
        .values({
          ...(input.id ? { id: input.id } : {}),
          storageKey: input.storageKey,
          filename: input.filename,
          mimeType: input.mimeType,
          fileSizeBytes: input.fileSizeBytes,
          checksumSha256: input.checksumSha256,
          detectedFormat: input.detectedFormat,
          pageCount: input.pageCount ?? null,
          uploadedByUserId: input.uploadedByUserId ?? null,
          songId: input.songId ?? null,
        })
        .returning();

      if (!created) {
        throw new PersistenceError('No se recibió el registro creado de visual_documents.');
      }
      return created;
    } catch (error) {
      if (error instanceof PersistenceError) throw error;
      throw new PersistenceError(
        `Error al persistir documento visual '${input.storageKey}': ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }

  public async findById(id: string): Promise<VisualDocumentRow | null> {
    try {
      const rows = await this.database
        .select()
        .from(visualDocuments)
        .where(eq(visualDocuments.id, id))
        .limit(1);
      return rows[0] ?? null;
    } catch (error) {
      throw new PersistenceError(
        `Error al consultar documento visual por id '${id}': ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }

  public async findByStorageKey(storageKey: string): Promise<VisualDocumentRow | null> {
    try {
      const rows = await this.database
        .select()
        .from(visualDocuments)
        .where(eq(visualDocuments.storageKey, storageKey))
        .limit(1);
      return rows[0] ?? null;
    } catch (error) {
      throw new PersistenceError(
        `Error al consultar documento visual por storageKey '${storageKey}': ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }

  public async linkToSong(storageKey: string, songId: string): Promise<VisualDocumentRow | null> {
    try {
      const [updated] = await this.database
        .update(visualDocuments)
        .set({
          songId,
          updatedAt: new Date(),
        })
        .where(eq(visualDocuments.storageKey, storageKey))
        .returning();
      return updated ?? null;
    } catch (error) {
      throw new PersistenceError(
        `Error al vincular documento visual '${storageKey}' con canción '${songId}': ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }

  public async deleteByStorageKey(storageKey: string): Promise<boolean> {
    try {
      const deleted = await this.database
        .delete(visualDocuments)
        .where(eq(visualDocuments.storageKey, storageKey))
        .returning({ id: visualDocuments.id });
      return deleted.length > 0;
    } catch (error) {
      throw new PersistenceError(
        `Error al eliminar documento visual '${storageKey}': ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }

  public async findByUploadedByUserId(userId: string): Promise<VisualDocumentRow[]> {
    try {
      return await this.database
        .select()
        .from(visualDocuments)
        .where(eq(visualDocuments.uploadedByUserId, userId))
        .orderBy(desc(visualDocuments.createdAt));
    } catch (error) {
      throw new PersistenceError(
        `Error al listar documentos visuales del usuario '${userId}': ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }
}
