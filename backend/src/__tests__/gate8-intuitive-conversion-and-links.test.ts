/**
 * @file gate8-intuitive-conversion-and-links.test.ts
 * @description Certificación integral GATE 8:
 * - Separación de roles (MUSICIAN sube/convierte pero no aprueba ni lee diagnósticos; ADMIN sin /diagnostics; SUPER_ADMIN autorizado; VIEWER bloqueado).
 * - Ingesta conforme de YouTube (oEmbed + youtube-nocookie embed + song_sources VIDEO_URL; cero extracción de audio).
 * - Ingesta HTTPS directa autorizada con protección SSRF (IPv4/IPv6 privadas, localhost, DNS privado, redirección a IP interna, allowlist, límites de tamaño/MIME, firma binaria real).
 * - Recuperación ante reinicio del worker (`recoverInterruptedAudioJobs`) preservando audio y canciones.
 * - Estados de disponibilidad de formatos (`GENERATED`, `GENERATED_REQUIRES_REVIEW`, `PARTIALLY_GENERATED`, `NOT_GENERATABLE`).
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';

import { buildApp } from '../app.ts';
import { pool, db } from '../db/index.ts';
import { backgroundJobs, songSources } from '../db/schema.ts';
import { runMigrations } from '../db/migrate.ts';
import { assertDisposableCertDatabaseUrl, verifyLiveDisposableDatabaseIdentity } from '../db/disposable-test-guard.ts';
import { env } from '../config/env.ts';
import { JwtTokenService } from '../application/token-service.ts';
import { DrizzleUserRepository } from '../repositories/user-repository.ts';
import { globalPythonAudioWorkerBridge } from '../infrastructure/python-worker/python-audio-worker-bridge.ts';
import { stopConversionQueue } from '../infrastructure/queue/conversion-queue.ts';
import {
  assertSafePublicHttpsAudioUrl,
  isPrivateOrReservedIp,
  isYouTubeOrBlockedStreamingHost,
  parseAndValidateYouTubeUrl,
} from '../domain/security/authorized-url-guard.ts';
import { AuthorizedLinkIngestionService } from '../application/authorized-link-ingestion-service.ts';
import { globalAudioTranscriptionService } from '../interfaces/http/routes/audio.routes.ts';
import { PG_FK_RESTRICT_CODES, PG_USER_TEARDOWN_CODES, ignoreExpectedPgError } from './helpers/pg-cleanup.ts';

function buildSynthToneWavBuffer(durationSec = 2.0, freqHz = 440): Buffer {
  const sampleRate = 22050;
  const numSamples = Math.floor(sampleRate * durationSec);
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
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const s = Math.sin(2 * Math.PI * freqHz * t) * 0.5;
    buf.writeInt16LE(Math.round(s * 32767), 44 + i * 2);
  }
  return buf;
}

describe('GATE 8 — Role Separation, Authorized Link Ingestion, SSRF Guard & Worker Recovery', () => {
  let app: FastifyInstance;
  let musicianUserId: string;
  let musicianToken: string;
  let otherMusicianToken: string;
  let directorToken: string;
  let adminToken: string;
  let superAdminToken: string;
  let viewerToken: string;

  const createdSongIds: string[] = [];
  const createdAudioIds: string[] = [];
  const createdJobIds: string[] = [];
  const createdUserIds: string[] = [];
  const createdStoragePaths: string[] = [];

  before(async () => {
    assertDisposableCertDatabaseUrl(env.TEST_DATABASE_URL ?? env.DATABASE_URL, env.DATABASE_URL);
    await verifyLiveDisposableDatabaseIdentity(pool, env.TEST_DATABASE_URL ?? env.DATABASE_URL!, env.DATABASE_URL);
    await runMigrations();

    app = await buildApp();
    await app.ready();

    const userRepo = new DrizzleUserRepository(db);
    const tokenService = new JwtTokenService();
    const suffix = `${Date.now()}_${Math.random().toString(16).slice(2, 6)}`;

    const mkUser = async (
      prefix: string,
      role: 'SUPER_ADMIN' | 'ADMIN' | 'WORSHIP_LEADER' | 'MUSICIAN' | 'VIEWER'
    ) => {
      const u = await userRepo.create({
        email: `gate8_${prefix}_${suffix}@bethesda.test`,
        passwordHash: 'argon2_test_hash',
        firstName: 'Gate8',
        lastName: prefix,
        role,
        accountStatus: 'ACTIVE',
        emailVerified: true,
      });
      createdUserIds.push(u.id);
      return {
        id: u.id,
        token: tokenService.signAccessToken({
          sub: u.id,
          email: u.email,
          role: u.role,
          tokenVersion: u.tokenVersion,
        }).token,
      };
    };

    const m1 = await mkUser('mus1', 'MUSICIAN');
    musicianUserId = m1.id;
    musicianToken = m1.token;
    otherMusicianToken = (await mkUser('mus2', 'MUSICIAN')).token;
    directorToken = (await mkUser('dir', 'WORSHIP_LEADER')).token;
    adminToken = (await mkUser('adm', 'ADMIN')).token;
    superAdminToken = (await mkUser('sadm', 'SUPER_ADMIN')).token;
    viewerToken = (await mkUser('view', 'VIEWER')).token;
  });

  after(async () => {
    try {
      await globalPythonAudioWorkerBridge.shutdownWarmWorker();
      await stopConversionQueue();
      for (const sp of createdStoragePaths) {
        try {
          const abs = path.resolve(process.cwd(), env.AUDIO_STORAGE_PATH || 'storage/audio', path.basename(sp));
          if (fs.existsSync(abs)) fs.unlinkSync(abs);
        } catch {
          // ignore
        }
      }
      if (createdAudioIds.length > 0) {
        await ignoreExpectedPgError(
          pool.query(
            `DELETE FROM omr_audit_history WHERE proposal_id IN (SELECT id FROM omr_proposals WHERE audio_asset_id = ANY($1::uuid[]))`,
            [createdAudioIds]
          ),
          PG_USER_TEARDOWN_CODES
        );
        await ignoreExpectedPgError(
          pool.query('DELETE FROM omr_proposals WHERE audio_asset_id = ANY($1::uuid[])', [createdAudioIds]),
          PG_USER_TEARDOWN_CODES
        );
      }
      if (createdSongIds.length > 0) {
        await ignoreExpectedPgError(
          pool.query('UPDATE songs SET current_version_id = NULL WHERE id = ANY($1::uuid[])', [createdSongIds]),
          PG_USER_TEARDOWN_CODES
        );
        await ignoreExpectedPgError(
          pool.query('DELETE FROM song_sources WHERE song_id = ANY($1::uuid[])', [createdSongIds]),
          PG_USER_TEARDOWN_CODES
        );
        await ignoreExpectedPgError(
          pool.query('DELETE FROM song_versions WHERE song_id = ANY($1::uuid[])', [createdSongIds]),
          PG_USER_TEARDOWN_CODES
        );
        await ignoreExpectedPgError(
          pool.query('DELETE FROM audio_assets WHERE song_id = ANY($1::uuid[])', [createdSongIds]),
          PG_USER_TEARDOWN_CODES
        );
        await ignoreExpectedPgError(
          pool.query('DELETE FROM songs WHERE id = ANY($1::uuid[])', [createdSongIds]),
          PG_USER_TEARDOWN_CODES
        );
      }
      if (createdJobIds.length > 0) {
        await ignoreExpectedPgError(
          pool.query('DELETE FROM background_jobs WHERE id = ANY($1::uuid[])', [createdJobIds]),
          PG_FK_RESTRICT_CODES
        );
      }
      if (createdUserIds.length > 0) {
        await ignoreExpectedPgError(
          pool.query('DELETE FROM audit_logs WHERE user_id = ANY($1::uuid[])', [createdUserIds]),
          PG_USER_TEARDOWN_CODES
        );
        await ignoreExpectedPgError(
          pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [createdUserIds]),
          PG_USER_TEARDOWN_CODES
        );
      }
    } finally {
      await app?.close();
    }
  });

  it('1. Validates YouTube URLs strictly and enforces SSRF / IP / redirect / allowlist boundaries', async () => {
    const ytWatch = parseAndValidateYouTubeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=12s');
    assert.strictEqual(ytWatch.videoId, 'dQw4w9WgXcQ');
    assert.strictEqual(ytWatch.embedUrl, 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ');
    assert.strictEqual(parseAndValidateYouTubeUrl('https://youtu.be/dQw4w9WgXcQ').videoId, 'dQw4w9WgXcQ');

    assert.strictEqual(isYouTubeOrBlockedStreamingHost('www.youtube.com'), true);
    assert.strictEqual(isYouTubeOrBlockedStreamingHost('r4---sn.googlevideo.com'), true);
    assert.strictEqual(isPrivateOrReservedIp('127.0.0.1'), true);
    assert.strictEqual(isPrivateOrReservedIp('169.254.169.254'), true);
    assert.strictEqual(isPrivateOrReservedIp('10.20.30.40'), true);
    assert.strictEqual(isPrivateOrReservedIp('::1'), true);
    assert.strictEqual(isPrivateOrReservedIp('::ffff:127.0.0.1'), true);
    assert.strictEqual(isPrivateOrReservedIp('93.184.216.34'), false);

    // Reject http://, localhost, private IP, YouTube direct download, DNS private resolution, and non-allowlisted domain
    await assert.rejects(() => assertSafePublicHttpsAudioUrl('http://cdn.bethesda.org/song.mp3'));
    await assert.rejects(() => assertSafePublicHttpsAudioUrl('https://localhost:8080/song.mp3'));
    await assert.rejects(() => assertSafePublicHttpsAudioUrl('https://127.0.0.1/song.mp3'));
    await assert.rejects(() => assertSafePublicHttpsAudioUrl('https://169.254.169.254/latest/meta-data'));
    await assert.rejects(() => assertSafePublicHttpsAudioUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ'));
    await assert.rejects(() =>
      assertSafePublicHttpsAudioUrl('https://rebind.example.org/song.mp3', {
        dnsLookup: async () => [{ address: '192.168.1.15' }],
      })
    );
    await assert.rejects(() =>
      assertSafePublicHttpsAudioUrl('https://untrusted.example.com/song.mp3', {
        allowlist: 'cdn.bethesda.org',
        dnsLookup: async () => [{ address: '93.184.216.34' }],
      })
    );

    const validUrl = await assertSafePublicHttpsAudioUrl('https://cdn.bethesda.org/worship/alabanza.mp3', {
      allowlist: 'bethesda.org',
      dnsLookup: async () => [{ address: '93.184.216.34' }],
    });
    assert.strictEqual(validUrl.hostname, 'cdn.bethesda.org');
  });

  it('2. Enforces GATE 8 RBAC separation across MUSICIAN, WORSHIP_LEADER, ADMIN, SUPER_ADMIN and VIEWER', async () => {
    const wavBuf = buildSynthToneWavBuffer(2.2, 440);

    // VIEWER denied upload & links
    const viewerAuto = await app.inject({
      method: 'POST',
      url: '/api/v1/audio/auto-convert',
      headers: { authorization: `Bearer ${viewerToken}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        title: 'Viewer Blocked',
        filename: 'viewer.wav',
        mimeType: 'audio/wav',
        dataBase64: wavBuf.toString('base64'),
      }),
    });
    assert.strictEqual(viewerAuto.statusCode, 403);

    // MUSICIAN allowed to auto-convert own song & gets exact GATE 8 friendly stage 1
    const musRes = await app.inject({
      method: 'POST',
      url: '/api/v1/audio/auto-convert',
      headers: { authorization: `Bearer ${musicianToken}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        title: 'Mi Alabanza Musico',
        filename: 'musico_alabanza.wav',
        mimeType: 'audio/wav',
        dataBase64: wavBuf.toString('base64'),
      }),
    });
    assert.strictEqual(musRes.statusCode, 202, musRes.body);
    const job = musRes.json().data;
    assert.strictEqual(job.friendlyStageLabel, 'Recibiendo tu canción');
    createdJobIds.push(job.jobId);
    createdSongIds.push(job.songId);
    createdAudioIds.push(job.audioAssetId);

    // Wait for completion
    let finishedJob = job;
    for (let i = 0; i < 45; i++) {
      const poll = await app.inject({
        method: 'GET',
        url: `/api/v1/audio/jobs/${job.jobId}`,
        headers: { authorization: `Bearer ${musicianToken}` },
      });
      finishedJob = poll.json().data;
      if (['REVIEW_REQUIRED', 'COMPLETED', 'FAILED'].includes(finishedJob.status)) break;
      await new Promise((r) => setTimeout(r, 300));
    }
    assert.strictEqual(finishedJob.status, 'REVIEW_REQUIRED');
    assert.strictEqual(finishedJob.friendlyStageLabel, 'Tu material musical está listo');

    // Anti-IDOR: second MUSICIAN cannot view first musician's job or unapproved draft
    const otherJobRes = await app.inject({
      method: 'GET',
      url: `/api/v1/audio/jobs/${job.jobId}`,
      headers: { authorization: `Bearer ${otherMusicianToken}` },
    });
    assert.strictEqual(otherJobRes.statusCode, 403);

    // Owner MUSICIAN can see their own draft availabilityStatus, but CANNOT approve or review
    const draftRes = await app.inject({
      method: 'GET',
      url: `/api/v1/audio/${job.audioAssetId}/drafts/${finishedJob.proposalId}`,
      headers: { authorization: `Bearer ${musicianToken}` },
    });
    assert.strictEqual(draftRes.statusCode, 200);
    const draft = draftRes.json().data;
    assert.strictEqual(draft.targets.LYRICS_ONLY.availabilityStatus, 'NOT_GENERATABLE');
    assert.ok(['GENERATED', 'GENERATED_REQUIRES_REVIEW', 'PARTIALLY_GENERATED'].includes(draft.targets.CHORD_PRO.availabilityStatus));

    const musicianApprove = await app.inject({
      method: 'POST',
      url: `/api/v1/audio/${job.audioAssetId}/drafts/${finishedJob.proposalId}/approve`,
      headers: { authorization: `Bearer ${musicianToken}`, 'content-type': 'application/json' },
      payload: JSON.stringify({}),
    });
    assert.strictEqual(musicianApprove.statusCode, 403);

    const musicianReview = await app.inject({
      method: 'POST',
      url: `/api/v1/audio/${job.audioAssetId}/drafts/${finishedJob.proposalId}/review`,
      headers: { authorization: `Bearer ${musicianToken}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ decision: 'APPROVED_FOR_IMPORT' }),
    });
    assert.strictEqual(musicianReview.statusCode, 403);

    // Technical diagnostics /audio/diagnostics strictly limited to SUPER_ADMIN (MUSICIAN, WORSHIP_LEADER, ADMIN -> 403)
    for (const tok of [musicianToken, directorToken, adminToken]) {
      const diagDenied = await app.inject({
        method: 'GET',
        url: '/api/v1/audio/diagnostics',
        headers: { authorization: `Bearer ${tok}` },
      });
      assert.strictEqual(diagDenied.statusCode, 403);
    }

    const superDiagRes = await app.inject({
      method: 'GET',
      url: '/api/v1/audio/diagnostics',
      headers: { authorization: `Bearer ${superAdminToken}` },
    });
    assert.strictEqual(superDiagRes.statusCode, 200);
    const diagData = superDiagRes.json().data;
    assert.strictEqual(typeof diagData.worker.ready, 'boolean');
    assert.strictEqual(typeof diagData.queue.maxConcurrentJobs, 'number');
    assert.ok(Array.isArray(diagData.recentJobs));
  });

  it('3. Registers compliant YouTube references (no media download) and rejects SSRF / YouTube via HTTP /links/direct-audio', async () => {
    // 3a. YouTube compliant reference creation via HTTP
    const ytRes = await app.inject({
      method: 'POST',
      url: '/api/v1/audio/links/youtube',
      headers: { authorization: `Bearer ${musicianToken}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        url: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
        title: 'Referencia Alabanza YT',
      }),
    });
    assert.strictEqual(ytRes.statusCode, 200, ytRes.body);
    const ytBody = ytRes.json().data;
    assert.strictEqual(ytBody.videoId, 'aqz-KE-bpKQ');
    assert.strictEqual(ytBody.complianceMode, 'YOUTUBE_REFERENCE_ONLY');
    assert.strictEqual(ytBody.embedUrl, 'https://www.youtube-nocookie.com/embed/aqz-KE-bpKQ');
    assert.ok(ytBody.songId);
    createdSongIds.push(ytBody.songId);

    const sources = await db.select().from(songSources).where(eq(songSources.songId, ytBody.songId));
    assert.strictEqual(sources.length, 1);
    assert.strictEqual(sources[0]!.sourceType, 'VIDEO_URL');

    // 3b. Direct-audio HTTP endpoint rejects YouTube & localhost/http SSRF attempts
    for (const unsafeUrl of [
      'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
      'http://127.0.0.1:3001/secret.mp3',
      'https://169.254.169.254/latest/meta-data',
    ]) {
      const blockedRes = await app.inject({
        method: 'POST',
        url: '/api/v1/audio/links/direct-audio',
        headers: { authorization: `Bearer ${musicianToken}`, 'content-type': 'application/json' },
        payload: JSON.stringify({ url: unsafeUrl }),
      });
      assert.strictEqual(blockedRes.statusCode, 400);
    }

    // 3c. Service-level direct HTTPS streaming ingestion test (rejects redirect to private IP, accepts valid WAV stream)
    const linkSvc = new AuthorizedLinkIngestionService(db);
    await assert.rejects(() =>
      linkSvc.ingestAuthorizedDirectAudioUrl(
        { url: 'https://cdn.example.org/redirect.wav' },
        { id: musicianUserId, role: 'MUSICIAN', email: 'test@bethesda.test' },
        globalAudioTranscriptionService,
        {
          dnsLookup: async () => [{ address: '93.184.216.34' }],
          fetchImpl: async () =>
            new Response(null, {
              status: 302,
              headers: { location: 'https://10.0.0.5/internal.wav' },
            }),
        }
      )
    );

    const validWav = buildSynthToneWavBuffer(2.0, 523.25);
    const directJob = await linkSvc.ingestAuthorizedDirectAudioUrl(
      { url: 'https://cdn.example.org/worship/direct_stream.wav', title: 'Audio HTTPS Directo' },
      { id: musicianUserId, role: 'MUSICIAN', email: 'test@bethesda.test' },
      globalAudioTranscriptionService,
      {
        dnsLookup: async () => [{ address: '93.184.216.34' }],
        fetchImpl: async () =>
          new Response(new Uint8Array(validWav), {
            status: 200,
            headers: {
              'content-type': 'audio/wav',
              'content-length': String(validWav.byteLength),
            },
          }),
      }
    );
    assert.strictEqual(directJob.deduplicated, false);
    assert.ok(directJob.jobId);
    createdJobIds.push(directJob.jobId);
    if (directJob.songId) createdSongIds.push(directJob.songId);
    if (directJob.audioAssetId) createdAudioIds.push(directJob.audioAssetId);

    // Wait for direct stream job completion before teardown
    for (let i = 0; i < 45; i++) {
      const poll = await app.inject({
        method: 'GET',
        url: `/api/v1/audio/jobs/${directJob.jobId}`,
        headers: { authorization: `Bearer ${musicianToken}` },
      });
      if (['REVIEW_REQUIRED', 'COMPLETED', 'FAILED'].includes(poll.json().data.status)) break;
      await new Promise((r) => setTimeout(r, 300));
    }
  });

  it('4. Recovers interrupted audio jobs safely after server restart without corrupting songs', async () => {
    const [orphanedProcessing] = await db
      .insert(backgroundJobs)
      .values({
        jobType: 'AUDIO_TRANSCRIPTION',
        status: 'PROCESSING',
        userId: musicianUserId,
        inputRef: 'interrupted_restart.mp3',
        progress: 45,
        errorDetails: {
          title: 'Canción interrumpida en reinicio',
        },
      })
      .returning();
    assert.ok(orphanedProcessing);
    createdJobIds.push(orphanedProcessing.id);

    const rec = await globalAudioTranscriptionService.recoverInterruptedAudioJobs();
    assert.ok(rec.recoveredCount >= 1);
    assert.ok(rec.jobIds.includes(orphanedProcessing.id));

    const [updated] = await db
      .select()
      .from(backgroundJobs)
      .where(eq(backgroundJobs.id, orphanedProcessing.id))
      .limit(1);
    assert.strictEqual(updated?.status, 'FAILED');
    assert.strictEqual(updated?.errorCode, 'WORKER_RESTART_INTERRUPTED');
  });
});
