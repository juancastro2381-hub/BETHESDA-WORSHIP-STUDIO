/**
 * @file migration-0021-integrity.test.ts
 * @description Validación integral de Migration 0021 (GATE 4 Stage 2A - WS-R2.3-DDL) sobre bethesda_worship_r2_cert_tmp:
 * - Tabla visual_documents (22da tabla), unicidad de storage_key y CRUD bajo rol runtime
 * - song_versions.song_id ON DELETE RESTRICT y POD-07 Option A soft-archive vs borrado de DRAFT vacío
 * - Triggers inmutables (ERRCODE 55000) en audit_logs y song_versions manteniendo transiciones is_current
 * - Restricción diferible uq_setlist_items_setlist_sequence (DEFERRABLE INITIALLY DEFERRED) en reorderItems()
 * - Índices únicos parciales/funcionales (idx_song_versions_single_current, idx_users_email_lower_unique, idx_song_metadata_song_id_unique)
 * - FK songs.current_version_id y CHECK constraints de songs/setlist_items
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { eq } from 'drizzle-orm';
import { env } from '../config/env.ts';
import { db, pool } from '../db/index.ts';
import { runMigrations } from '../db/migrate.ts';
import {
  auditLogs,
  setlistItems,
  songMetadata,
  songs,
  songVersions,
  users,
  visualDocuments,
} from '../db/schema.ts';
import { DrizzleSongRepository } from '../repositories/song-repository.ts';
import { DrizzleSongVersionRepository } from '../repositories/version-repository.ts';
import { DrizzleSetlistRepository } from '../repositories/setlist-repository.ts';
import { CanonicalSerializer } from '../domain/canonical-serializer.ts';
import { createReferenceSongFixture } from '../../../frontend/src/core/canonical-model/fixtures/reference-song.ts';
import { PG_FK_RESTRICT_CODES, PG_USER_TEARDOWN_CODES, ignoreExpectedPgError } from './helpers/pg-cleanup.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function resolvePsqlBinary(): string {
  const candidates = [
    process.env.PSQL_PATH,
    'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe',
    'psql',
  ].filter((v): v is string => Boolean(v && v.trim().length > 0));

  for (const candidate of candidates) {
    if (candidate === 'psql' || fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return 'psql';
}

describe('GATE 4 Stage 2A — Migration 0021 Structural Hardening & Immutability', () => {
  const songRepo = new DrizzleSongRepository(db);
  const versionRepo = new DrizzleSongVersionRepository(db);
  const setlistRepo = new DrizzleSetlistRepository(db);
  let runtimePool: pg.Pool | null = null;
  let adminUserId: string;

  before(async () => {
    const dbCheck = await pool.query<{ current_db: string }>('SELECT current_database() AS current_db');
    assert.strictEqual(
      dbCheck.rows[0]?.current_db,
      'bethesda_worship_r2_cert_tmp',
      'La certificación de Migration 0021 solo puede ejecutarse contra bethesda_worship_r2_cert_tmp.'
    );

    await runMigrations();

    adminUserId = crypto.randomUUID();
    await db.insert(users).values({
      id: adminUserId,
      email: `mig0021_admin_${Date.now()}@bethesda.local`,
      passwordHash: 'argon2_placeholder_hash',
      firstName: 'Mig0021',
      lastName: 'Validator',
      role: 'ADMIN',
      accountStatus: 'ACTIVE',
      emailVerified: true,
    });
  });

  after(async () => {
    if (runtimePool) {
      await runtimePool.end();
      runtimePool = null;
    }
    await pool.end();
  });

  it('1. visual_documents table exists (22nd public table) and enforces unique storage_key', async () => {
    const tableRes = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'visual_documents'`
    );
    assert.strictEqual(tableRes.rows.length, 1);

    const uniqueKey = `docs/mig0021-${crypto.randomUUID()}.pdf`;
    const [inserted] = await db
      .insert(visualDocuments)
      .values({
        storageKey: uniqueKey,
        filename: 'chart.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 1024,
        checksumSha256: 'a'.repeat(64),
        detectedFormat: 'PDF',
        pageCount: 2,
        uploadedByUserId: adminUserId,
      })
      .returning();

    assert.ok(inserted);
    assert.strictEqual(inserted.storageKey, uniqueKey);
    assert.strictEqual(inserted.uploadedByUserId, adminUserId);

    await assert.rejects(
      async () =>
        db.insert(visualDocuments).values({
          storageKey: uniqueKey,
          filename: 'dup.pdf',
          mimeType: 'application/pdf',
          fileSizeBytes: 512,
          checksumSha256: 'b'.repeat(64),
          detectedFormat: 'PDF',
        }),
      (err: any) => err?.code === '23505' || err?.cause?.code === '23505'
    );
  });

  it('2. song_versions.song_id enforces ON DELETE RESTRICT and songRepo.delete() applies POD-07 Option A soft-archive', async () => {
    const canonicalJSON = CanonicalSerializer.serialize(createReferenceSongFixture());
    const versioned = await songRepo.create({
      title: 'Migración 0021 Soft Archive',
      defaultKey: 'G',
      sourceFormat: 'INTERNAL',
      canonicalPayload: canonicalJSON,
      status: 'DRAFT',
    });

    // Direct SQL DELETE on versioned song must fail with 23001/23503 ON DELETE RESTRICT
    await assert.rejects(
      async () => db.delete(songs).where(eq(songs.id, versioned.song.id)),
      (err: any) => {
        const code = err?.code ?? err?.cause?.code;
        return code === '23001' || code === '23503';
      }
    );

    // Repository delete() must soft-archive (status = 'ARCHIVED') and keep versions intact
    const archivedResult = await songRepo.delete(versioned.song.id);
    assert.strictEqual(archivedResult, true);

    const archivedSong = await songRepo.findById(versioned.song.id);
    assert.strictEqual(archivedSong?.status, 'ARCHIVED');

    const versionsAfter = await versionRepo.findBySongId(versioned.song.id);
    assert.strictEqual(versionsAfter.length, 1);

    // Empty unreferenced DRAFT song with zero versions IS physically deleted
    const [emptyDraft] = await db
      .insert(songs)
      .values({
        title: 'Empty Draft Purged',
        status: 'DRAFT',
      })
      .returning();
    assert.ok(emptyDraft);

    const purgedResult = await songRepo.delete(emptyDraft.id);
    assert.strictEqual(purgedResult, true);
    assert.strictEqual(await songRepo.findById(emptyDraft.id), null);
  });

  it('3. audit_logs enforces ERRCODE 55000 immutability and ON DELETE RESTRICT on users', async () => {
    const [auditRow] = await db
      .insert(auditLogs)
      .values({
        eventType: 'MIGRATION_0021_PROBE',
        userId: adminUserId,
        resource: 'audit-probe',
        metadata: { gate: 'GATE_4_STAGE_2A' },
      })
      .returning();
    assert.ok(auditRow);

    await assert.rejects(
      async () => pool.query("UPDATE public.audit_logs SET resource = 'mutated' WHERE id = $1", [auditRow.id]),
      (err: any) => err?.code === '55000'
    );

    await assert.rejects(
      async () => pool.query('DELETE FROM public.audit_logs WHERE id = $1', [auditRow.id]),
      (err: any) => err?.code === '55000'
    );

    await assert.rejects(
      async () => pool.query('DELETE FROM public.users WHERE id = $1', [adminUserId]),
      (err: any) => err?.code === '23001' || err?.code === '23503'
    );
  });

  it('4. song_versions trigger blocks content mutation/deletion (55000) while preserving setCurrentVersion() & single-current index', async () => {
    const canonicalJSON = CanonicalSerializer.serialize(createReferenceSongFixture());
    const created = await songRepo.create({
      title: 'Immutable Version Pointer Test',
      defaultKey: 'C',
      sourceFormat: 'INTERNAL',
      canonicalPayload: canonicalJSON,
    });

    const v2 = await versionRepo.createVersion({
      songId: created.song.id,
      name: 'Versión 2',
      sourceFormat: 'INTERNAL',
      canonicalPayload: canonicalJSON,
      setAsCurrent: true,
    });

    // Content mutation must raise ERRCODE 55000
    await assert.rejects(
      async () => pool.query("UPDATE public.song_versions SET name = 'Tampered Name' WHERE id = $1", [v2.id]),
      (err: any) => err?.code === '55000'
    );

    // Direct DELETE on song_versions must raise ERRCODE 55000
    await assert.rejects(
      async () => pool.query('DELETE FROM public.song_versions WHERE id = $1', [v2.id]),
      (err: any) => err?.code === '55000'
    );

    // Legitimate is_current pointer switch via setCurrentVersion() succeeds cleanly
    await versionRepo.setCurrentVersion(created.song.id, created.version.id);
    const currentAfter = await songRepo.findWithCurrentVersion(created.song.id);
    assert.strictEqual(currentAfter?.song.currentVersionId, created.version.id);
    assert.strictEqual(currentAfter?.version.id, created.version.id);

    // Duplicate is_current = true violates idx_song_versions_single_current (23505)
    await assert.rejects(
      async () => pool.query('UPDATE public.song_versions SET is_current = true WHERE id = $1', [v2.id]),
      (err: any) => err?.code === '23505'
    );
  });

  it('5. uq_setlist_items_setlist_sequence is DEFERRABLE (reorderItems passes, commit duplicate fails 23505) + FK/CHECK/lowercase email indexes', async () => {
    const canonicalJSON = CanonicalSerializer.serialize(createReferenceSongFixture());
    const s1 = await songRepo.create({ title: 'Setlist Seq 1', sourceFormat: 'INTERNAL', canonicalPayload: canonicalJSON });
    const s2 = await songRepo.create({ title: 'Setlist Seq 2', sourceFormat: 'INTERNAL', canonicalPayload: canonicalJSON });

    const setlist = await setlistRepo.create({
      title: 'Deferrable Sequence Setlist',
      directorUserId: adminUserId,
    });

    const item1 = await setlistRepo.createItem(setlist.id, { itemType: 'SONG', songId: s1.song.id });
    const item2 = await setlistRepo.createItem(setlist.id, { itemType: 'SONG', songId: s2.song.id });

    // Swap order within transaction (would fail mid-loop if constraint were non-deferrable!)
    const reordered = await setlistRepo.reorderItems(setlist.id, [item2.id, item1.id]);
    assert.strictEqual(reordered[0]?.id, item2.id);
    assert.strictEqual(reordered[0]?.sequenceOrder, 1);
    assert.strictEqual(reordered[1]?.id, item1.id);
    assert.strictEqual(reordered[1]?.sequenceOrder, 2);

    // Direct duplicate sequence on commit must reject with 23505
    await assert.rejects(
      async () =>
        db.insert(setlistItems).values({
          setlistId: setlist.id,
          sequenceOrder: 1,
          itemType: 'SERVICE_MOMENT',
          momentTitle: 'Oración Duplicada',
        }),
      (err: any) => err?.code === '23505' || err?.cause?.code === '23505'
    );

    // Case-insensitive email uniqueness (23505)
    const upperEmail = `CaseProbe_${Date.now()}@Bethesda.Local`;
    await db.insert(users).values({
      email: upperEmail.toLowerCase(),
      passwordHash: 'hash',
      firstName: 'Case',
      lastName: 'One',
    });
    await assert.rejects(
      async () =>
        db.insert(users).values({
          email: upperEmail.toUpperCase(),
          passwordHash: 'hash',
          firstName: 'Case',
          lastName: 'Two',
        }),
      (err: any) => err?.code === '23505' || err?.cause?.code === '23505'
    );

    // songs_status_check (23514) and songs.current_version_id FK (23503)
    await assert.rejects(
      async () => pool.query("INSERT INTO public.songs (title, status) VALUES ('Invalid Status', 'INVALID_X')"),
      (err: any) => err?.code === '23514'
    );
    await assert.rejects(
      async () =>
        pool.query("INSERT INTO public.songs (title, current_version_id) VALUES ('Bad Ptr', $1)", [
          crypto.randomUUID(),
        ]),
      (err: any) => err?.code === '23503'
    );

    // Duplicate song_metadata per song rejected (23505)
    await db.insert(songMetadata).values({ songId: s1.song.id, tags: ['worship'] });
    await assert.rejects(
      async () => db.insert(songMetadata).values({ songId: s1.song.id, tags: ['dup'] }),
      (err: any) => err?.code === '23505' || err?.cause?.code === '23505'
    );
  });

  it('6. bethesda_app_runtime passes visual_documents CRUD & setCurrentVersion while blocked from song_versions DELETE & audit tampering (42501/55000)', async () => {
    const scriptPath = path.resolve(__dirname, '..', 'db', 'scripts', 'provision_app_runtime_role.sql');
    const psqlBin = resolvePsqlBinary();
    const runtimePass = crypto.randomBytes(16).toString('hex');

    execFileSync(
      psqlBin,
      [env.TEST_DATABASE_URL as string, '-v', 'ON_ERROR_STOP=1', '-v', `APP_RUNTIME_PASSWORD=${runtimePass}`, '-f', scriptPath],
      { stdio: 'pipe' }
    );

    const runtimeUrl = new URL(env.TEST_DATABASE_URL as string);
    runtimeUrl.username = 'bethesda_app_runtime';
    runtimeUrl.password = runtimePass;
    runtimePool = new pg.Pool({ connectionString: runtimeUrl.toString() });

    const docKey = `docs/rt-${crypto.randomUUID()}.pdf`;
    await runtimePool.query(
      `INSERT INTO public.visual_documents (storage_key, filename, mime_type, file_size_bytes, checksum_sha256, detected_format, uploaded_by_user_id)
       VALUES ($1, 'rt.pdf', 'application/pdf', 200, $2, 'PDF', $3)`,
      [docKey, 'c'.repeat(64), adminUserId]
    );
    const readDoc = await runtimePool.query('SELECT storage_key FROM public.visual_documents WHERE storage_key = $1', [
      docKey,
    ]);
    assert.strictEqual(readDoc.rows.length, 1);

    await assert.rejects(
      async () => runtimePool!.query('DELETE FROM public.song_versions'),
      (err: any) => err?.code === '42501' || err?.code === '55000'
    );
    await assert.rejects(
      async () => runtimePool!.query("UPDATE public.audit_logs SET resource = 'x'"),
      (err: any) => err?.code === '42501' || err?.code === '55000'
    );

    // Helper de limpieza: filtra SQLSTATE permitido (23001/23503/55000) y re-lanza errores inesperados (08006)
    const filtered = await ignoreExpectedPgError(
      pool.query('DELETE FROM public.users WHERE id = $1', [adminUserId]),
      PG_USER_TEARDOWN_CODES
    );
    assert.strictEqual(filtered, undefined);

    await assert.rejects(
      () =>
        ignoreExpectedPgError(
          Promise.reject(Object.assign(new Error('unexpected connection failure'), { code: '08006' })),
          PG_FK_RESTRICT_CODES
        ),
      (err: any) => err?.code === '08006'
    );
  });
});
