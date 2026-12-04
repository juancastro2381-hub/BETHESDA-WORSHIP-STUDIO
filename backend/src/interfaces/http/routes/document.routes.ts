/**
 * @file document.routes.ts
 * @description Endpoints RESTful para la inspección, almacenamiento y persistencia de documentos visuales (PDF e imágenes) (Fase B).
 * Protegido con persistencia durable `visual_documents` y control estricto Anti-IDOR por propietario/rol.
 */

import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { env } from '../../../config/env.ts';
import { DrizzleSongRepository } from '../../../repositories/song-repository.ts';
import { DrizzleSongVersionRepository } from '../../../repositories/version-repository.ts';
import { DrizzleUserRepository } from '../../../repositories/user-repository.ts';
import { DrizzleVisualDocumentRepository } from '../../../repositories/visual-document-repository.ts';
import { LocalFileSystemDocumentStorageProvider } from '../../../domain/documents/document-storage-provider.ts';
import { DocumentService, type DocumentActor } from '../../../application/document-service.ts';
import { SongService } from '../../../application/song-service.ts';
import { AuthGuard } from '../middlewares/auth-middleware.ts';
import { JwtTokenService } from '../../../application/token-service.ts';

import { ForbiddenError, UnauthorizedError, ValidationError } from '../../../domain/errors.ts';
import { ROLE_PERMISSIONS, type UserRole } from '../../../domain/auth-types.ts';
import { globalStreamTicketService } from '../../../application/stream-ticket-service.ts';

const MAX_DOCUMENT_BASE64_LENGTH = 20_971_524; // ~15 MiB codificados en Base64
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const InspectDocumentBodySchema = z.object({
  filename: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(64),
  dataBase64: z.string().min(1, 'El contenido del documento en base64 no puede estar vacío'),
});

const ImportVisualSongBodySchema = z.object({
  storageKey: z.string().min(1),
  filename: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(64),
  title: z.string().max(255).optional(),
  artist: z.string().max(255).optional(),
});

const StorageKeyParamSchema = z.object({
  storageKey: z.string().min(1),
});

const ConvertSongBodySchema = z.object({
  pageNumber: z.number().int().min(1).default(1),
  title: z.string().min(1).max(255),
  artist: z.string().max(255).optional(),
  key: z.string().max(16).default('C'),
  targetFormat: z.enum(['SHEET_MUSIC', 'CHORDS_WITH_LYRICS', 'LYRICS_ONLY', 'TABLATURE']),
  chordProContent: z.string().min(1),
  lyricsOnlyContent: z.string().optional(),
});

function assertValidDocumentBase64(dataBase64: string): void {
  if (dataBase64.length > MAX_DOCUMENT_BASE64_LENGTH) {
    throw new ValidationError(
      `El contenido Base64 excede el límite máximo permitido (${MAX_DOCUMENT_BASE64_LENGTH} caracteres para 15 MiB).`
    );
  }
  if (dataBase64.length === 0 || dataBase64.length % 4 !== 0 || !STRICT_BASE64_RE.test(dataBase64)) {
    throw new ValidationError('El campo "dataBase64" no tiene un formato Base64 estándar válido.');
  }
}

export const documentRoutes: FastifyPluginAsync = async (fastify) => {
  const tokenService = new JwtTokenService(env.JWT_SECRET, env.JWT_ACCESS_EXPIRES_IN);
  const userRepo = new DrizzleUserRepository();
  const authGuard = new AuthGuard(tokenService, userRepo);

  const songRepo = new DrizzleSongRepository();
  const versionRepo = new DrizzleSongVersionRepository();
  const songService = new SongService(songRepo, versionRepo);

  const storageProvider = new LocalFileSystemDocumentStorageProvider();
  const visualDocRepo = new DrizzleVisualDocumentRepository();
  const documentService = new DocumentService(storageProvider, songService, undefined, visualDocRepo);

  // 1. POST /api/v1/documents/inspect - Inspeccionar y almacenar documento de forma durable
  fastify.post(
    '/inspect',
    {
      preHandler: [authGuard.requirePermission('songs:create', true)],
    },
    async (request, reply) => {
      const body = InspectDocumentBodySchema.parse(request.body);
      assertValidDocumentBase64(body.dataBase64);

      const buffer = Buffer.from(body.dataBase64, 'base64');
      const userId = request.user!.sub;

      const result = await documentService.inspectAndStoreDocument({
        buffer,
        filename: body.filename,
        mimeType: body.mimeType,
        userId,
      });

      return reply.status(201).send({
        data: result,
      });
    }
  );

  // 2. POST /api/v1/documents/import-song - Persistir canción canónica en modo visual (Anti-IDOR)
  fastify.post(
    '/import-song',
    {
      preHandler: [authGuard.requirePermission('songs:create', true)],
    },
    async (request, reply) => {
      const body = ImportVisualSongBodySchema.parse(request.body);
      const user = request.user!;

      const created = await documentService.importVisualDocumentSong({
        storageKey: body.storageKey,
        filename: body.filename,
        mimeType: body.mimeType,
        title: body.title,
        artist: body.artist,
        userId: user.sub,
        actor: { sub: user.sub, role: user.role },
      });

      return reply.status(201).send({
        data: created,
      });
    }
  );

  // 3a. POST /api/v1/documents/:storageKey/ticket - Emitir ticket temporal para visualización (Anti-IDOR)
  fastify.post(
    '/:storageKey/ticket',
    {
      preHandler: [authGuard.requirePermission('songs:read', true)],
    },
    async (request, reply) => {
      const { storageKey } = StorageKeyParamSchema.parse(request.params);
      const user = request.user!;
      const actor: DocumentActor = { sub: user.sub, role: user.role };

      // Validar existencia y propiedad Anti-IDOR antes de emitir el ticket
      await documentService.getDocumentFile(storageKey, actor);

      const ticket = globalStreamTicketService.issueTicket({
        userId: user.sub,
        role: user.role,
        resourceId: storageKey,
        purpose: 'DOCUMENT_VIEW',
      });

      return reply.status(200).send({
        data: {
          ticket,
          expiresInSeconds: 60,
        },
      });
    }
  );

  // 3b. GET /api/v1/documents/:storageKey/file - Descargar / Visualizar documento físico seguro (Ticket o Bearer + Anti-IDOR)
  fastify.get(
    '/:storageKey/file',
    async (request, reply) => {
      const { storageKey } = StorageKeyParamSchema.parse(request.params);
      const ticketQuery = (request.query as Record<string, unknown> | undefined)?.ticket as string | undefined;

      let actor: DocumentActor | null = null;

      if (ticketQuery) {
        // Validar ticket multimedia acotado por TTL (60s) y cuota máxima (25 peticiones)
        const ticketData = globalStreamTicketService.consumeTicket(
          {
            ticket: ticketQuery,
            resourceId: storageKey,
            purpose: 'DOCUMENT_VIEW',
          },
          false
        );

        // Defensa en profundidad: Validar que el rol del ticket conserve el permiso songs:read
        const permissions = ROLE_PERMISSIONS[ticketData.role as UserRole] || [];
        if (!permissions.includes('songs:read')) {
          throw new UnauthorizedError(
            'El rol del usuario en el ticket no tiene permisos para visualizar documentos.'
          );
        }

        // Validar estado autoritativo y rol vigente del usuario contra PostgreSQL
        const dbUser = await userRepo.findById(ticketData.userId);
        if (!dbUser) {
          globalStreamTicketService.revokeTicketsForUser(ticketData.userId);
          throw new UnauthorizedError('Usuario no encontrado o dado de baja en la base de datos.');
        }
        if (dbUser.accountStatus !== 'ACTIVE') {
          globalStreamTicketService.revokeTicketsForUser(ticketData.userId);
          throw new ForbiddenError(
            `Su cuenta se encuentra en estado '${dbUser.accountStatus}'. Operación denegada.`
          );
        }
        if (dbUser.lockoutUntil && dbUser.lockoutUntil.getTime() > Date.now()) {
          globalStreamTicketService.revokeTicketsForUser(ticketData.userId);
          throw new ForbiddenError('La cuenta se encuentra temporalmente bloqueada por seguridad.');
        }
        const dbPermissions = ROLE_PERMISSIONS[dbUser.role as UserRole] || [];
        if (!dbPermissions.includes('songs:read')) {
          globalStreamTicketService.revokeTicketsForUser(ticketData.userId);
          throw new ForbiddenError(
            `El rol actual en base de datos (${dbUser.role}) no autoriza el permiso requerido (songs:read).`
          );
        }

        // Si además se envió un Bearer token en la petición, verificar coincidencia o privilegio administrativo
        if (request.user) {
          const isRequesterAdmin = request.user.role === 'ADMIN' || request.user.role === 'SUPER_ADMIN';
          if (request.user.sub !== ticketData.userId && !isRequesterAdmin) {
            throw new ForbiddenError('El ticket de visualización no pertenece al usuario autenticado.');
          }
        }

        actor = { sub: ticketData.userId, role: dbUser.role };
      } else {
        await authGuard.requirePermission('songs:read', true)(request, reply);
        actor = { sub: request.user!.sub, role: request.user!.role };
      }

      if (!actor) {
        throw new UnauthorizedError(
          'Autenticación requerida para acceder al documento. Provea un ticket de visualización o encabezado Bearer.'
        );
      }

      const fileData = await documentService.getDocumentFile(storageKey, actor);

      // Determinar Content-Type según extensión o por defecto
      const ext = storageKey.slice(storageKey.lastIndexOf('.')).toLowerCase();
      let contentType = 'application/octet-stream';
      if (ext === '.pdf') contentType = 'application/pdf';
      else if (ext === '.png') contentType = 'image/png';
      else if (ext === '.jpg' || ext === '.jpeg') contentType = 'image/jpeg';
      else if (ext === '.webp') contentType = 'image/webp';
      else if (ext === '.tiff' || ext === '.tif') contentType = 'image/tiff';

      reply.header('Content-Type', contentType);
      reply.header('Content-Length', fileData.fileSizeBytes);
      reply.header('Content-Disposition', `inline; filename="${encodeURIComponent(storageKey)}"`);
      // F-01: Evitar exposición de credenciales y fuga de URLs temporales
      reply.header('Cache-Control', 'private, no-cache, no-store, must-revalidate');
      reply.header('Pragma', 'no-cache');
      reply.header('Referrer-Policy', 'no-referrer');
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('X-Checksum-Sha256', fileData.checksumSha256);
      reply.header('ETag', `"${fileData.checksumSha256}"`);

      return reply.status(200).send(fileData.buffer);
    }
  );

  // 4. POST /api/v1/documents/:storageKey/analyze - Analizar documento y extraer canciones/acordes/letras (Anti-IDOR)
  fastify.post(
    '/:storageKey/analyze',
    {
      preHandler: [authGuard.requirePermission('songs:read', true)],
    },
    async (request, reply) => {
      const { storageKey } = StorageKeyParamSchema.parse(request.params);
      const user = request.user!;
      const result = await documentService.analyzeDocument(storageKey, {
        sub: user.sub,
        role: user.role,
      });
      return reply.status(200).send({ data: result });
    }
  );

  // 5. POST /api/v1/documents/:storageKey/convert-song - Convertir y persistir canción en formato de atril (Anti-IDOR)
  fastify.post(
    '/:storageKey/convert-song',
    {
      preHandler: [authGuard.requirePermission('songs:create', true)],
    },
    async (request, reply) => {
      const { storageKey } = StorageKeyParamSchema.parse(request.params);
      const body = ConvertSongBodySchema.parse(request.body);
      const user = request.user!;

      const created = await documentService.convertAndSaveSong({
        storageKey,
        pageNumber: body.pageNumber,
        title: body.title,
        artist: body.artist,
        key: body.key,
        targetFormat: body.targetFormat,
        chordProContent: body.chordProContent,
        lyricsOnlyContent: body.lyricsOnlyContent,
        userId: user.sub,
        actor: { sub: user.sub, role: user.role },
      });

      return reply.status(201).send({ data: created });
    }
  );

  // 6. DELETE /api/v1/documents/:storageKey - Eliminar documento visual (Permiso + Propiedad Anti-IDOR)
  fastify.delete(
    '/:storageKey',
    {
      preHandler: [authGuard.requirePermission('songs:update_draft', true)],
    },
    async (request, reply) => {
      const { storageKey } = StorageKeyParamSchema.parse(request.params);
      const user = request.user!;

      await documentService.deleteDocument(storageKey, {
        sub: user.sub,
        role: user.role,
      });

      return reply.status(204).send();
    }
  );
};
