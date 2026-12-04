/**
 * @file gate5-track-a-security.test.ts
 * @description Suite certificadora de seguridad GATE 5 Track A (A1–A8):
 * - A1: Persistencia durable de `visual_documents` en PostgreSQL + rollback atómico de huérfanos
 * - A2: Control Anti-IDOR en rutas de documentos (Bearer + Ticket) y validación estricta de Base64
 * - A3: Contención estricta de rutas en File Storage (traversal, null-byte, separadores, symlink/junction escape, extensiones)
 * - A4: Aislamiento de entorno en el bridge Python Audio Worker (lista blanca sin secretos en subproceso real)
 * - A5: Autorización estricta ADMIN/SUPER_ADMIN y auditoría en `/audio/recovery/reconcile` + `ADMIN` en `DELETE /audio/:id`
 * - A6: Deshabilitación de Swagger en producción por defecto y protección RBAC ADMIN/SUPER_ADMIN con `SWAGGER_ENABLED=true`
 * - A8: Separación estricta de migraciones/runtime en producción y límite de búsqueda ascendente en `findDotenvPath()`
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';

import { buildApp } from '../app.ts';
import { env, findDotenvPath } from '../config/env.ts';
import { db, pool } from '../db/index.ts';
import { resolveMigrationDatabaseUrl } from '../db/migrate.ts';
import { auditLogs } from '../db/schema.ts';
import { CanonicalMusicPayload, Timeline } from '@bethesda/music-core/canonical-model';
import { CanonicalSerializer } from '../domain/canonical-serializer.ts';
import { DocumentService } from '../application/document-service.ts';
import { SongService } from '../application/song-service.ts';
import { JwtTokenService } from '../application/token-service.ts';
import { DrizzleSongRepository } from '../repositories/song-repository.ts';
import { DrizzleSongVersionRepository } from '../repositories/version-repository.ts';
import { DrizzleUserRepository } from '../repositories/user-repository.ts';
import {
  DrizzleVisualDocumentRepository,
  type IVisualDocumentRepository,
} from '../repositories/visual-document-repository.ts';
import { LocalFileSystemDocumentStorageProvider } from '../domain/documents/document-storage-provider.ts';
import { LocalFileSystemSourceStorageProvider } from '../domain/ingestion/source-storage-provider.ts';
import { ForbiddenError, NotFoundError, ValidationError } from '../domain/errors.ts';
import {
  buildSanitizedWorkerEnv,
  PythonAudioWorkerBridge,
} from '../infrastructure/python-worker/python-audio-worker-bridge.ts';
import { globalAudioService } from '../interfaces/http/routes/audio.routes.ts';

function makeValidPdfBuffer(label = 'Gate5A'): Buffer {
  return Buffer.from(
    `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Info (${label}) >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`,
    'utf-8'
  );
}

function makeMinimalWavBuffer(): Buffer {
  const sampleRate = 8000;
  const numSamples = 800; // 0.1s
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

describe('GATE 5 Track A — Security & Production Hardening Suite', () => {
  let app: FastifyInstance;
  const userRepo = new DrizzleUserRepository();
  const tokenService = new JwtTokenService(env.JWT_SECRET, env.JWT_ACCESS_EXPIRES_IN);
  const visualDocRepo = new DrizzleVisualDocumentRepository();

  const createdUserIds: string[] = [];
  const createdSongIds: string[] = [];
  const createdStorageKeys: string[] = [];
  const createdAudioIds: string[] = [];

  let ownerLeader: { id: string; token: string };
  let otherLeader: { id: string; token: string };
  let musicianUser: { id: string; token: string };
  let viewerUser: { id: string; token: string };
  let adminUser: { id: string; token: string };
  let superAdminUser: { id: string; token: string };

  before(async () => {
    app = await buildApp();
    await app.ready();

    const suffix = `${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
    const createAccount = async (
      prefix: string,
      role: 'WORSHIP_LEADER' | 'MUSICIAN' | 'VIEWER' | 'ADMIN' | 'SUPER_ADMIN'
    ) => {
      const user = await userRepo.create({
        email: `gate5a-${prefix}-${suffix}@bethesda.co`,
        passwordHash: 'dummy_hash',
        firstName: prefix,
        lastName: 'Gate5A',
        role,
        accountStatus: 'ACTIVE',
      });
      createdUserIds.push(user.id);
      const token = tokenService.signAccessToken({
        sub: user.id,
        email: user.email,
        role: user.role,
      }).token;
      return { id: user.id, token };
    };

    ownerLeader = await createAccount('owner-leader', 'WORSHIP_LEADER');
    otherLeader = await createAccount('other-leader', 'WORSHIP_LEADER');
    musicianUser = await createAccount('musician', 'MUSICIAN');
    viewerUser = await createAccount('viewer', 'VIEWER');
    adminUser = await createAccount('admin', 'ADMIN');
    superAdminUser = await createAccount('superadmin', 'SUPER_ADMIN');
  });

  after(async () => {
    const docStorage = new LocalFileSystemDocumentStorageProvider();
    for (const key of createdStorageKeys) {
      await visualDocRepo.deleteByStorageKey(key).catch(() => {});
      await docStorage.delete(key).catch(() => {});
    }

    for (const audioId of createdAudioIds) {
      await globalAudioService.deleteAudio(audioId, superAdminUser.id).catch(() => {});
    }

    for (const songId of createdSongIds) {
      await pool.query('DELETE FROM song_sources WHERE song_id = $1', [songId]).catch(() => {});
      await pool.query('DELETE FROM song_metadata WHERE song_id = $1', [songId]).catch(() => {});
      await pool.query('UPDATE songs SET current_version_id = NULL WHERE id = $1', [songId]).catch(() => {});
      await pool.query('DELETE FROM song_versions WHERE song_id = $1', [songId]).catch(() => {});
      await pool.query('DELETE FROM songs WHERE id = $1', [songId]).catch(() => {});
    }

    for (const uid of createdUserIds) {
      await pool.query('DELETE FROM audit_logs WHERE user_id = $1', [uid]).catch(() => {});
      await pool.query('DELETE FROM users WHERE id = $1', [uid]).catch(() => {});
    }

    if (app) {
      await app.close();
    }
    await pool.end();
  });

  // =========================================================================
  // A1: Durable PostgreSQL Persistence (`visual_documents`) + Rollback
  // =========================================================================
  describe('A1 — Durable visual_documents Persistence & Rollback', () => {
    it('1.1 persists visual_documents in PostgreSQL across DocumentService re-instantiation and links songId on import', async () => {
      const tmpStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bws-gate5a-doc-a1-'));
      try {
        const storage = new LocalFileSystemDocumentStorageProvider(tmpStorageDir);
        const songService = new SongService(new DrizzleSongRepository(), new DrizzleSongVersionRepository());
        const serviceA = new DocumentService(storage, songService, undefined, visualDocRepo);

        const pdfBuffer = makeValidPdfBuffer('DurablePersist');
        const inspected = await serviceA.inspectAndStoreDocument({
          buffer: pdfBuffer,
          filename: 'Durable_Hymn.pdf',
          mimeType: 'application/pdf',
          userId: ownerLeader.id,
        });
        createdStorageKeys.push(inspected.storageKey);

        const dbRow = await visualDocRepo.findByStorageKey(inspected.storageKey);
        assert.ok(dbRow, 'Registro debe persistirse en visual_documents');
        assert.equal(dbRow.id, inspected.documentId);
        assert.equal(dbRow.uploadedByUserId, ownerLeader.id);
        assert.equal(dbRow.songId, null);

        // Simular reinicio de instancia sin estado en memoria
        const serviceB = new DocumentService(storage, songService, undefined, new DrizzleVisualDocumentRepository());
        const loadedMeta = await serviceB.getDocumentMetadata(inspected.documentId);
        assert.ok(loadedMeta);
        assert.equal(loadedMeta.storageKey, inspected.storageKey);

        const file = await serviceB.getDocumentFile(inspected.storageKey, {
          sub: ownerLeader.id,
          role: 'WORSHIP_LEADER',
        });
        assert.deepEqual(file.buffer, pdfBuffer);

        const imported = await serviceB.importVisualDocumentSong({
          storageKey: inspected.storageKey,
          filename: inspected.filename,
          mimeType: inspected.mimeType,
          title: 'Himno Durable Gate5A',
          actor: { sub: ownerLeader.id, role: 'WORSHIP_LEADER' },
        });
        createdSongIds.push(imported.song.id);

        const linkedRow = await visualDocRepo.findByStorageKey(inspected.storageKey);
        assert.equal(linkedRow?.songId, imported.song.id, 'linkToSong debe asociar songId en visual_documents');
      } finally {
        fs.rmSync(tmpStorageDir, { recursive: true, force: true });
      }
    });

    it('1.2 removes physical file if visual_documents insert fails (zero orphan files)', async () => {
      const tmpStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bws-gate5a-doc-rollback-'));
      try {
        const storage = new LocalFileSystemDocumentStorageProvider(tmpStorageDir);
        const songService = new SongService(new DrizzleSongRepository(), new DrizzleSongVersionRepository());
        const failingRepo: IVisualDocumentRepository = {
          async create() {
            throw new Error('Simulated DB insert failure');
          },
          async findById() {
            return null;
          },
          async findByStorageKey() {
            return null;
          },
          async linkToSong() {
            return null;
          },
          async deleteByStorageKey() {
            return false;
          },
          async findByUploadedByUserId() {
            return [];
          },
        };

        const svc = new DocumentService(storage, songService, undefined, failingRepo);
        await assert.rejects(
          () =>
            svc.inspectAndStoreDocument({
              buffer: makeValidPdfBuffer('RollbackTest'),
              filename: 'Rollback.pdf',
              mimeType: 'application/pdf',
              userId: ownerLeader.id,
            }),
          /Simulated DB insert failure/
        );

        const leftoverFiles = fs.readdirSync(tmpStorageDir);
        assert.deepEqual(leftoverFiles, [], 'No deben quedar archivos huérfanos tras fallo en BD');
      } finally {
        fs.rmSync(tmpStorageDir, { recursive: true, force: true });
      }
    });
  });

  // =========================================================================
  // A2: Anti-IDOR Ownership + Base64 Payload Hardening
  // =========================================================================
  describe('A2 — Anti-IDOR Document Routes & Strict Base64 Validation', () => {
    let ownerStorageKey = '';

    it('2.1 rejects invalid Base64 and oversized Base64 payloads before decoding with 400', async () => {
      const badCharsRes = await app.inject({
        method: 'POST',
        url: '/api/v1/documents/inspect',
        headers: { authorization: `Bearer ${ownerLeader.token}` },
        payload: {
          filename: 'bad.pdf',
          mimeType: 'application/pdf',
          dataBase64: 'not!valid!base64$$$',
        },
      });
      assert.equal(badCharsRes.statusCode, 400);

      const badPaddingRes = await app.inject({
        method: 'POST',
        url: '/api/v1/documents/inspect',
        headers: { authorization: `Bearer ${ownerLeader.token}` },
        payload: {
          filename: 'badpad.pdf',
          mimeType: 'application/pdf',
          dataBase64: 'ABC',
        },
      });
      assert.equal(badPaddingRes.statusCode, 400);

      const oversizedBase64 = 'A'.repeat(20_971_528); // > 20,971,524 chars (múltiplo de 4)
      const oversizedRes = await app.inject({
        method: 'POST',
        url: '/api/v1/documents/inspect',
        headers: { authorization: `Bearer ${ownerLeader.token}` },
        payload: {
          filename: 'huge.pdf',
          mimeType: 'application/pdf',
          dataBase64: oversizedBase64,
        },
      });
      assert.equal(oversizedRes.statusCode, 400);
    });

    it('2.2 enforces Anti-IDOR ownership across all document endpoints and permits ADMIN/SUPER_ADMIN', async () => {
      const inspectRes = await app.inject({
        method: 'POST',
        url: '/api/v1/documents/inspect',
        headers: { authorization: `Bearer ${ownerLeader.token}` },
        payload: {
          filename: 'Owner_Score.pdf',
          mimeType: 'application/pdf',
          dataBase64: makeValidPdfBuffer('OwnerOnly').toString('base64'),
        },
      });
      assert.equal(inspectRes.statusCode, 201, inspectRes.body);
      ownerStorageKey = inspectRes.json().data.storageKey;
      createdStorageKeys.push(ownerStorageKey);

      // Non-owners (VIEWER, MUSICIAN, another WORSHIP_LEADER) must get 403
      for (const nonOwnerToken of [viewerUser.token, musicianUser.token, otherLeader.token]) {
        const getFileRes = await app.inject({
          method: 'GET',
          url: `/api/v1/documents/${ownerStorageKey}/file`,
          headers: { authorization: `Bearer ${nonOwnerToken}` },
        });
        assert.equal(getFileRes.statusCode, 403, `GET file must deny non-owner`);

        const ticketRes = await app.inject({
          method: 'POST',
          url: `/api/v1/documents/${ownerStorageKey}/ticket`,
          headers: { authorization: `Bearer ${nonOwnerToken}` },
        });
        assert.equal(ticketRes.statusCode, 403, `POST ticket must deny non-owner`);

        const analyzeRes = await app.inject({
          method: 'POST',
          url: `/api/v1/documents/${ownerStorageKey}/analyze`,
          headers: { authorization: `Bearer ${nonOwnerToken}` },
        });
        assert.equal(analyzeRes.statusCode, 403, `POST analyze must deny non-owner`);

        const deleteRes = await app.inject({
          method: 'DELETE',
          url: `/api/v1/documents/${ownerStorageKey}`,
          headers: { authorization: `Bearer ${nonOwnerToken}` },
        });
        assert.equal(deleteRes.statusCode, 403, `DELETE must deny non-owner`);
      }

      // Cross-user import-song & convert-song must return 403 for otherLeader
      const importOtherRes = await app.inject({
        method: 'POST',
        url: '/api/v1/documents/import-song',
        headers: { authorization: `Bearer ${otherLeader.token}` },
        payload: {
          storageKey: ownerStorageKey,
          filename: 'Owner_Score.pdf',
          mimeType: 'application/pdf',
        },
      });
      assert.equal(importOtherRes.statusCode, 403);

      const convertOtherRes = await app.inject({
        method: 'POST',
        url: `/api/v1/documents/${ownerStorageKey}/convert-song`,
        headers: { authorization: `Bearer ${otherLeader.token}` },
        payload: {
          pageNumber: 1,
          title: 'Unauthorized Convert',
          targetFormat: 'CHORDS_WITH_LYRICS',
          chordProContent: '{title: X}\n[C]Test',
        },
      });
      assert.equal(convertOtherRes.statusCode, 403);

      // Owner ticket + mismatched Bearer user -> 403
      const ownerTicketRes = await app.inject({
        method: 'POST',
        url: `/api/v1/documents/${ownerStorageKey}/ticket`,
        headers: { authorization: `Bearer ${ownerLeader.token}` },
      });
      assert.equal(ownerTicketRes.statusCode, 200);
      const ownerTicket = ownerTicketRes.json().data.ticket;

      const mismatchTicketRes = await app.inject({
        method: 'GET',
        url: `/api/v1/documents/${ownerStorageKey}/file?ticket=${encodeURIComponent(ownerTicket)}`,
        headers: { authorization: `Bearer ${viewerUser.token}` },
      });
      assert.equal(mismatchTicketRes.statusCode, 403);

      // ADMIN governance access succeeds (200)
      const adminReadRes = await app.inject({
        method: 'GET',
        url: `/api/v1/documents/${ownerStorageKey}/file`,
        headers: { authorization: `Bearer ${adminUser.token}` },
      });
      assert.equal(adminReadRes.statusCode, 200);

      // assertDocumentAccess deny-by-default when uploadedByUserId is null (unless ADMIN/SUPER_ADMIN)
      const docService = new DocumentService(
        new LocalFileSystemDocumentStorageProvider(),
        new SongService(new DrizzleSongRepository(), new DrizzleSongVersionRepository()),
        undefined,
        visualDocRepo
      );
      const nullOwnerRow = {
        ...(await visualDocRepo.findByStorageKey(ownerStorageKey))!,
        uploadedByUserId: null,
      };
      assert.throws(
        () => docService.assertDocumentAccess(nullOwnerRow, { sub: ownerLeader.id, role: 'WORSHIP_LEADER' }),
        (err: unknown) => err instanceof ForbiddenError
      );
      assert.ok(
        docService.assertDocumentAccess(nullOwnerRow, { sub: adminUser.id, role: 'ADMIN' })
      );
      assert.throws(
        () => docService.assertDocumentAccess(null, { sub: adminUser.id, role: 'ADMIN' }, 'missing.pdf'),
        (err: unknown) => err instanceof NotFoundError
      );

      // Owner deletes document -> 204 and gone
      const ownerDeleteRes = await app.inject({
        method: 'DELETE',
        url: `/api/v1/documents/${ownerStorageKey}`,
        headers: { authorization: `Bearer ${ownerLeader.token}` },
      });
      assert.equal(ownerDeleteRes.statusCode, 204);

      const afterDeleteRes = await app.inject({
        method: 'GET',
        url: `/api/v1/documents/${ownerStorageKey}/file`,
        headers: { authorization: `Bearer ${ownerLeader.token}` },
      });
      assert.equal(afterDeleteRes.statusCode, 404);
    });
  });

  // =========================================================================
  // A3: File Storage Path Security & Extension Allowlist
  // =========================================================================
  describe('A3 — Storage Path Containment, Symlink Escape & Atomic Save', () => {
    it('3.1 rejects empty, null-byte, separator, traversal, and absolute keys in Document & Source providers', async () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bws-gate5a-path-'));
      try {
        const docBase = path.join(tmpRoot, 'docs');
        const srcBase = path.join(tmpRoot, 'sources');
        const docProvider = new LocalFileSystemDocumentStorageProvider(docBase);
        const srcProvider = new LocalFileSystemSourceStorageProvider(srcBase);

        const maliciousKeys = [
          '',
          '   ',
          '.',
          '..',
          'file\0.pdf',
          '../escape.pdf',
          'sub/file.pdf',
          'sub\\file.pdf',
          '/etc/passwd',
          'C:\\Windows\\win.ini',
        ];

        for (const provider of [docProvider, srcProvider]) {
          for (const key of maliciousKeys) {
            assert.throws(
              () => provider.resolveSafePath(key),
              (err: unknown) => err instanceof ValidationError,
              `Key '${key}' debe ser rechazada`
            );
          }
        }

        // Disallowed extension in document storage
        await assert.rejects(
          () => docProvider.save('payload.html', Buffer.from('<html></html>')),
          (err: unknown) => err instanceof ValidationError
        );
        await assert.rejects(
          () => docProvider.save('noextension', Buffer.from('%PDF-1.4\n%%EOF')),
          (err: unknown) => err instanceof ValidationError
        );
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it('3.2 blocks symlink/junction escape outside baseDir via realpathSync in Document & Source providers', () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bws-gate5a-sym-'));
      try {
        const docBase = path.join(tmpRoot, 'docs');
        const srcBase = path.join(tmpRoot, 'sources');
        const outsideDir = path.join(tmpRoot, 'outside');
        fs.mkdirSync(docBase, { recursive: true });
        fs.mkdirSync(srcBase, { recursive: true });
        fs.mkdirSync(outsideDir, { recursive: true });

        const docProvider = new LocalFileSystemDocumentStorageProvider(docBase);
        const srcProvider = new LocalFileSystemSourceStorageProvider(srcBase);

        const symlinkType = process.platform === 'win32' ? 'junction' : 'dir';
        fs.symlinkSync(outsideDir, path.join(docBase, 'escaped-link.pdf'), symlinkType);
        fs.symlinkSync(outsideDir, path.join(srcBase, 'escaped-link.xml'), symlinkType);

        assert.throws(
          () => docProvider.resolveSafePath('escaped-link.pdf'),
          (err: unknown) => err instanceof ValidationError && err.message.includes('enlace simbólico')
        );
        assert.throws(
          () => srcProvider.resolveSafePath('escaped-link.xml'),
          (err: unknown) => err instanceof ValidationError && err.message.includes('enlace simbólico')
        );
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });
  });

  // =========================================================================
  // A4: Python Audio Worker Env Isolation
  // =========================================================================
  describe('A4 — Python Audio Worker Environment Allowlist Isolation', () => {
    it('4.1 buildSanitizedWorkerEnv strips all secrets and preserves only allowlist + UTF-8 vars', () => {
      const dirtyEnv: NodeJS.ProcessEnv = {
        PATH: '/usr/bin',
        SYSTEMROOT: 'C:\\Windows',
        TEMP: '/tmp',
        FFMPEG_BINARY: '/usr/bin/ffmpeg',
        JWT_SECRET: 'super-secret-jwt-value',
        COOKIE_SECRET: 'super-secret-cookie-value',
        STORAGE_SIGNING_SECRET: 'super-secret-hmac-value',
        DATABASE_URL: 'postgresql://user:pass@localhost/db',
        TEST_DATABASE_URL: 'postgresql://user:pass@localhost/test_db',
        MIGRATION_DATABASE_URL: 'postgresql://migrator:pass@localhost/db',
        INITIAL_SUPERADMIN_PASSWORD: 'admin-password-123',
        REDIS_URL: 'redis://localhost:6379',
      };

      const clean = buildSanitizedWorkerEnv(dirtyEnv);
      assert.equal(clean.PATH, '/usr/bin');
      assert.equal(clean.SYSTEMROOT, 'C:\\Windows');
      assert.equal(clean.TEMP, '/tmp');
      assert.equal(clean.FFMPEG_BINARY, '/usr/bin/ffmpeg');
      assert.equal(clean.PYTHONIOENCODING, 'utf-8');
      assert.equal(clean.PYTHONUTF8, '1');

      for (const forbidden of [
        'JWT_SECRET',
        'COOKIE_SECRET',
        'STORAGE_SIGNING_SECRET',
        'DATABASE_URL',
        'TEST_DATABASE_URL',
        'MIGRATION_DATABASE_URL',
        'INITIAL_SUPERADMIN_PASSWORD',
        'REDIS_URL',
      ]) {
        assert.equal(clean[forbidden], undefined, `${forbidden} no debe propagarse al worker`);
      }
    });

    it('4.2 real Python subprocess receives zero backend secrets in os.environ', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bws-gate5a-pyenv-'));
      const probeScript = path.join(tmpDir, 'env_probe.py');
      fs.writeFileSync(
        probeScript,
        [
          'import json, os, sys',
          '_ = sys.stdin.readline()',
          'keys = sorted(os.environ.keys())',
          'print(json.dumps({"type": "RESULT", "data": {"status": "ok", "workerVersion": "probe", "pythonVersion": sys.version, "envKeys": keys}}), flush=True)',
        ].join('\n'),
        'utf-8'
      );

      const prevSecret = process.env.GATE5A_PROBE_SECRET;
      process.env.GATE5A_PROBE_SECRET = 'must-never-leak-to-python';
      try {
        const bridge = new PythonAudioWorkerBridge(undefined, probeScript);
        const result = (await bridge.ping(10000)) as unknown as { envKeys: string[] };
        const leakedKeys = result.envKeys.map((k) => k.toUpperCase());

        for (const secretKey of [
          'JWT_SECRET',
          'COOKIE_SECRET',
          'STORAGE_SIGNING_SECRET',
          'DATABASE_URL',
          'TEST_DATABASE_URL',
          'MIGRATION_DATABASE_URL',
          'INITIAL_SUPERADMIN_PASSWORD',
          'GATE5A_PROBE_SECRET',
        ]) {
          assert.equal(leakedKeys.includes(secretKey), false, `Subproceso Python recibió ${secretKey}`);
        }
      } finally {
        if (prevSecret === undefined) {
          delete process.env.GATE5A_PROBE_SECRET;
        } else {
          process.env.GATE5A_PROBE_SECRET = prevSecret;
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  // =========================================================================
  // A5: Audio Recovery RBAC + Audit + DELETE Audio ADMIN Role
  // =========================================================================
  describe('A5 — Audio Recovery RBAC/Audit & Audio Delete ADMIN Parity', () => {
    it('5.1 enforces ADMIN/SUPER_ADMIN on POST /api/v1/audio/recovery/reconcile, requires confirmPurge, and logs audit_logs', async () => {
      for (const deniedToken of [viewerUser.token, musicianUser.token, otherLeader.token]) {
        const deniedRes = await app.inject({
          method: 'POST',
          url: '/api/v1/audio/recovery/reconcile',
          headers: { authorization: `Bearer ${deniedToken}` },
          payload: { purgeOrphanFiles: false, recoverFailedOperations: false },
        });
        assert.equal(deniedRes.statusCode, 403);
      }

      // purgeOrphanFiles: true without confirmPurge: true -> 400
      const unconfirmedPurge = await app.inject({
        method: 'POST',
        url: '/api/v1/audio/recovery/reconcile',
        headers: { authorization: `Bearer ${adminUser.token}` },
        payload: { purgeOrphanFiles: true, recoverFailedOperations: false },
      });
      assert.equal(unconfirmedPurge.statusCode, 400);

      // ADMIN succeeds and creates AUDIO_STORAGE_RECONCILED audit entry
      const adminOk = await app.inject({
        method: 'POST',
        url: '/api/v1/audio/recovery/reconcile',
        headers: { authorization: `Bearer ${adminUser.token}` },
        payload: { purgeOrphanFiles: false, recoverFailedOperations: false },
      });
      assert.equal(adminOk.statusCode, 200, adminOk.body);

      const audits = await db
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.userId, adminUser.id));
      assert.ok(
        audits.some((a) => a.eventType === 'AUDIO_STORAGE_RECONCILED'),
        'Debe registrar evento de auditoría AUDIO_STORAGE_RECONCILED'
      );
    });

    it('5.2 allows ADMIN to DELETE audio uploaded by another user while blocking MUSICIAN', async () => {
      const songService = new SongService(new DrizzleSongRepository(), new DrizzleSongVersionRepository());
      const canonicalPayload = CanonicalSerializer.serialize(
        new CanonicalMusicPayload({
          title: 'Gate5A Audio Song',
          timeline: new Timeline({ totalDurationTicks: 0, measureCount: 0 }),
          measures: [],
          sections: [],
          instrumentTracks: [],
        })
      );
      const createdSong = await songService.createSong({
        title: `Gate5A Audio Song ${Date.now()}`,
        defaultKey: 'C',
        defaultBpm: 120,
        timeSignature: '4/4',
        status: 'DRAFT',
        sourceFormat: 'CHORD_PRO',
        canonicalPayload,
      });
      createdSongIds.push(createdSong.song.id);

      const uploadRes = await app.inject({
        method: 'POST',
        url: `/api/v1/songs/${createdSong.song.id}/audio`,
        headers: { authorization: `Bearer ${ownerLeader.token}` },
        payload: {
          title: 'Track Owner',
          filename: 'track.wav',
          mimeType: 'audio/wav',
          dataBase64: makeMinimalWavBuffer().toString('base64'),
        },
      });
      assert.equal(uploadRes.statusCode, 201, uploadRes.body);
      const audioId = uploadRes.json().data.id as string;
      createdAudioIds.push(audioId);

      // MUSICIAN non-owner cannot delete -> 403
      const musicianDel = await app.inject({
        method: 'DELETE',
        url: `/api/v1/audio/${audioId}`,
        headers: { authorization: `Bearer ${musicianUser.token}` },
      });
      assert.equal(musicianDel.statusCode, 403);

      // ADMIN can delete -> 204
      const adminDel = await app.inject({
        method: 'DELETE',
        url: `/api/v1/audio/${audioId}`,
        headers: { authorization: `Bearer ${adminUser.token}` },
      });
      assert.equal(adminDel.statusCode, 204);
    });
  });

  // =========================================================================
  // A6 & A8: Production Swagger Gate, Migration/Runtime Separation & findDotenvPath
  // =========================================================================
  describe('A6 & A8 — Production Swagger Gate, Migration Separation & Dotenv Bound', () => {
    it('6.1 disables /documentation in production by default (404) and gates with ADMIN/SUPER_ADMIN when SWAGGER_ENABLED=true', async () => {
      const prodDisabledApp = await buildApp({ nodeEnv: 'production', swaggerEnabled: false });
      await prodDisabledApp.ready();
      try {
        const res = await prodDisabledApp.inject({ method: 'GET', url: '/documentation' });
        assert.equal(res.statusCode, 404);
        const jsonRes = await prodDisabledApp.inject({ method: 'GET', url: '/documentation/json' });
        assert.equal(jsonRes.statusCode, 404);
      } finally {
        await prodDisabledApp.close();
      }

      const prodGuardedApp = await buildApp({ nodeEnv: 'production', swaggerEnabled: true });
      await prodGuardedApp.ready();
      try {
        const unauthRes = await prodGuardedApp.inject({ method: 'GET', url: '/documentation' });
        assert.equal(unauthRes.statusCode, 401);

        const viewerRes = await prodGuardedApp.inject({
          method: 'GET',
          url: '/documentation',
          headers: { authorization: `Bearer ${viewerUser.token}` },
        });
        assert.equal(viewerRes.statusCode, 403);

        const leaderRes = await prodGuardedApp.inject({
          method: 'GET',
          url: '/documentation/json',
          headers: { authorization: `Bearer ${ownerLeader.token}` },
        });
        assert.equal(leaderRes.statusCode, 403);

        const adminRes = await prodGuardedApp.inject({
          method: 'GET',
          url: '/documentation/json',
          headers: { authorization: `Bearer ${adminUser.token}` },
        });
        assert.equal(adminRes.statusCode, 200);
      } finally {
        await prodGuardedApp.close();
      }
    });

    it('8.1 resolveMigrationDatabaseUrl requires distinct MIGRATION_DATABASE_URL in production', () => {
      const runtimeUrl = 'postgresql://bethesda_app_runtime:pw1@127.0.0.1:5432/bethesda_prod';

      assert.throws(
        () => resolveMigrationDatabaseUrl({ NODE_ENV: 'production', DATABASE_URL: runtimeUrl }),
        /MIGRATION_DATABASE_URL es obligatoria/
      );

      assert.throws(
        () =>
          resolveMigrationDatabaseUrl({
            NODE_ENV: 'production',
            DATABASE_URL: runtimeUrl,
            MIGRATION_DATABASE_URL: runtimeUrl,
          }),
        /debe ser distinta/
      );

      assert.throws(
        () =>
          resolveMigrationDatabaseUrl({
            NODE_ENV: 'production',
            DATABASE_URL: runtimeUrl,
            MIGRATION_DATABASE_URL: 'postgresql://bethesda_app_runtime:otherpw@localhost:5432/bethesda_prod',
          }),
        /no puede compartir el mismo destino y usuario/
      );

      const resolved = resolveMigrationDatabaseUrl({
        NODE_ENV: 'production',
        DATABASE_URL: runtimeUrl,
        MIGRATION_DATABASE_URL: 'postgresql://bethesda_migrator:dbapw@localhost:5432/bethesda_prod',
      });
      assert.equal(resolved.isDedicatedMigrationPool, true);
      assert.ok(resolved.url.includes('bethesda_migrator'));
    });

    it('8.2 findDotenvPath stops at workspace markers (package.json or .git) and ignores parent .env', () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bws-gate5a-dotenv-'));
      try {
        // Parent decoy .env outside the workspace
        fs.writeFileSync(path.join(tmpRoot, '.env'), 'JWT_SECRET=decoy\n', 'utf-8');

        const workspaceDir = path.join(tmpRoot, 'repo');
        const configDir = path.join(workspaceDir, 'backend', 'src', 'config');
        fs.mkdirSync(configDir, { recursive: true });
        fs.writeFileSync(path.join(workspaceDir, 'package.json'), '{"name":"ws"}\n', 'utf-8');

        assert.equal(
          findDotenvPath(configDir),
          null,
          'No debe escapar más allá del marcador package.json para cargar un .env padre'
        );

        // Con .git también debe detenerse
        fs.rmSync(path.join(workspaceDir, 'package.json'));
        fs.mkdirSync(path.join(workspaceDir, '.git'));
        assert.equal(
          findDotenvPath(configDir),
          null,
          'No debe escapar más allá del marcador .git'
        );
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });
  });
});
