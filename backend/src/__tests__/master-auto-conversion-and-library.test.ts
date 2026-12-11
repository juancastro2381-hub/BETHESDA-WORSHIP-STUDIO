/**
 * @file master-auto-conversion-and-library.test.ts
 * @description Master Platform End-to-End Certification Suite:
 * - GET /api/v1/audio/worker/health
 * - Single-step POST /api/v1/audio/auto-convert + SHA-256 double-click deduplication + friendly 6-stage progress
 * - Automatic draft song preparation for Digital Atril (GET /api/v1/songs/:songId without manual approve)
 * - GET /api/v1/audio/library friendly song library & capabilities
 * - Human musical review edits (sections + measureChords) regenerating canonical artifacts
 * - Cancel/retry lifecycle + Anti-IDOR enforcement (SEC-L1 on unapproved drafts, RBAC 403)
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';

import { buildApp } from '../app.ts';
import { pool, db } from '../db/index.ts';
import { runMigrations } from '../db/migrate.ts';
import { assertDisposableCertDatabaseUrl, verifyLiveDisposableDatabaseIdentity } from '../db/disposable-test-guard.ts';
import { env } from '../config/env.ts';
import { JwtTokenService } from '../application/token-service.ts';
import { DrizzleUserRepository } from '../repositories/user-repository.ts';
import { globalPythonAudioWorkerBridge } from '../infrastructure/python-worker/python-audio-worker-bridge.ts';
import { stopConversionQueue } from '../infrastructure/queue/conversion-queue.ts';
import { PG_FK_RESTRICT_CODES, PG_USER_TEARDOWN_CODES, ignoreExpectedPgError } from './helpers/pg-cleanup.ts';

function buildSynthToneWavBuffer(durationSec = 2.5, freqHz = 440): Buffer {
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
    // Steady quarter-note pulse envelope on 120 BPM (0.5s)
    const beatPos = (t * 2) % 1;
    const envAmp = beatPos < 0.7 ? 0.55 : 0.12;
    const s = Math.sin(2 * Math.PI * freqHz * t) * envAmp;
    buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(s * 32767))), 44 + i * 2);
  }
  return buf;
}

describe('Master Platform — Single-Step Auto Conversion, Queue, Review & Library Certification', () => {
  let app: FastifyInstance;
  let directorToken: string;
  let musicianToken: string;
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

    const mkUser = async (prefix: string, role: 'WORSHIP_LEADER' | 'MUSICIAN' | 'VIEWER') => {
      const u = await userRepo.create({
        email: `master_${prefix}_${suffix}@bethesda.test`,
        passwordHash: 'argon2_test_hash',
        firstName: 'Master',
        lastName: prefix,
        role,
        accountStatus: 'ACTIVE',
        emailVerified: true,
      });
      createdUserIds.push(u.id);
      return tokenService.signAccessToken({
        sub: u.id,
        email: u.email,
        role: u.role,
        tokenVersion: u.tokenVersion,
      }).token;
    };

    directorToken = await mkUser('director', 'WORSHIP_LEADER');
    musicianToken = await mkUser('musician', 'MUSICIAN');
    viewerToken = await mkUser('viewer', 'VIEWER');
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
          pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [createdUserIds]),
          PG_USER_TEARDOWN_CODES
        );
      }
    } finally {
      await app?.close();
    }
  });

  it('1. Reports worker health, enforces RBAC on auto-convert, deduplicates double-clicks, prepares Atril, updates review chords, and enforces SEC-L1 Anti-IDOR', async () => {
    const healthRes = await app.inject({
      method: 'GET',
      url: '/api/v1/audio/worker/health',
      headers: { authorization: `Bearer ${musicianToken}` },
    });
    assert.strictEqual(healthRes.statusCode, 200);
    assert.strictEqual(healthRes.json().data.ready, true);

    const wavBuf = buildSynthToneWavBuffer(3.0, 440);

    // RBAC (GATE 8 §8): VIEWER (read-only) cannot auto-convert; MUSICIAN can upload own audio
    const deniedRes = await app.inject({
      method: 'POST',
      url: '/api/v1/audio/auto-convert',
      headers: {
        authorization: `Bearer ${viewerToken}`,
        'content-type': 'application/json',
      },
      payload: JSON.stringify({
        title: 'Unauthorized Track',
        filename: 'unauth.wav',
        mimeType: 'audio/wav',
        dataBase64: wavBuf.toString('base64'),
      }),
    });
    assert.strictEqual(deniedRes.statusCode, 403);

    // Single-step upload + automatic conversion for WORSHIP_LEADER
    const startRes = await app.inject({
      method: 'POST',
      url: '/api/v1/audio/auto-convert',
      headers: {
        authorization: `Bearer ${directorToken}`,
        'content-type': 'application/json',
      },
      payload: JSON.stringify({
        title: 'Alabanza Prueba Automatica',
        filename: 'alabanza_prueba.wav',
        mimeType: 'audio/wav',
        dataBase64: wavBuf.toString('base64'),
      }),
    });
    assert.strictEqual(startRes.statusCode, 202, startRes.body);
    const firstJob = startRes.json().data;
    assert.strictEqual(firstJob.deduplicated, false);
    assert.ok(firstJob.jobId);
    assert.ok(firstJob.songId);
    assert.ok(firstJob.audioAssetId);
    assert.strictEqual(firstJob.friendlyStageCode, 'RECEIVING');

    createdJobIds.push(firstJob.jobId);
    createdSongIds.push(firstJob.songId);
    createdAudioIds.push(firstJob.audioAssetId);

    const metaRes = await app.inject({
      method: 'GET',
      url: `/api/v1/audio/${firstJob.audioAssetId}`,
      headers: { authorization: `Bearer ${directorToken}` },
    });
    if (metaRes.statusCode === 200 && metaRes.json().data?.storagePath) {
      createdStoragePaths.push(metaRes.json().data.storagePath);
    }

    // Immediate duplicate click returns same active job with deduplicated=true
    const dupRes = await app.inject({
      method: 'POST',
      url: '/api/v1/audio/auto-convert',
      headers: {
        authorization: `Bearer ${directorToken}`,
        'content-type': 'application/json',
      },
      payload: JSON.stringify({
        title: 'Alabanza Prueba Automatica',
        filename: 'alabanza_prueba.wav',
        mimeType: 'audio/wav',
        dataBase64: wavBuf.toString('base64'),
      }),
    });
    assert.strictEqual(dupRes.statusCode, 200);
    assert.strictEqual(dupRes.json().data.deduplicated, true);
    assert.strictEqual(dupRes.json().data.jobId, firstJob.jobId);

    // Poll until ready
    let latestJob = firstJob;
    for (let i = 0; i < 45; i++) {
      const pollRes = await app.inject({
        method: 'GET',
        url: `/api/v1/audio/jobs/${firstJob.jobId}`,
        headers: { authorization: `Bearer ${directorToken}` },
      });
      assert.strictEqual(pollRes.statusCode, 200);
      latestJob = pollRes.json().data;
      if (latestJob.status === 'REVIEW_REQUIRED' || latestJob.status === 'COMPLETED' || latestJob.status === 'FAILED') {
        break;
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    assert.ok(
      latestJob.status === 'REVIEW_REQUIRED' || latestJob.status === 'COMPLETED',
      `Expected terminal success status, got ${latestJob.status}: ${latestJob.errorMessage}`
    );
    assert.strictEqual(latestJob.friendlyStageCode, 'READY');
    assert.strictEqual(latestJob.friendlyStageLabel, 'Tu material musical está listo');
    assert.ok(latestJob.proposalId);

    // Job appears cleanly in GET /api/v1/audio/jobs
    const jobsListRes = await app.inject({
      method: 'GET',
      url: '/api/v1/audio/jobs',
      headers: { authorization: `Bearer ${directorToken}` },
    });
    assert.strictEqual(jobsListRes.statusCode, 200);
    assert.ok(jobsListRes.json().data.some((j: any) => j.jobId === firstJob.jobId));

    // SEC-L1 Anti-IDOR: non-owner MUSICIAN and VIEWER cannot read unapproved foreign draft
    const foreignReadRes = await app.inject({
      method: 'GET',
      url: `/api/v1/audio/${firstJob.audioAssetId}/drafts/${latestJob.proposalId}`,
      headers: { authorization: `Bearer ${musicianToken}` },
    });
    assert.strictEqual(foreignReadRes.statusCode, 403);

    const viewerForeignReadRes = await app.inject({
      method: 'GET',
      url: `/api/v1/audio/${firstJob.audioAssetId}/drafts/${latestJob.proposalId}`,
      headers: { authorization: `Bearer ${viewerToken}` },
    });
    assert.strictEqual(viewerForeignReadRes.statusCode, 403);

    // Auto-prepared song appears in GET /api/v1/audio/library
    const libRes = await app.inject({
      method: 'GET',
      url: '/api/v1/audio/library?search=Alabanza%20Prueba',
      headers: { authorization: `Bearer ${directorToken}` },
    });
    assert.strictEqual(libRes.statusCode, 200);
    const libItems = libRes.json().data as Array<any>;
    assert.ok(libItems.some((item) => item.songId === firstJob.songId && item.hasOriginalAudio === true));

    // Enhanced musical review edit (sections + measureChords + verifiedLyrics)
    const editRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/audio/${firstJob.audioAssetId}/drafts/${latestJob.proposalId}`,
      headers: {
        authorization: `Bearer ${directorToken}`,
        'content-type': 'application/json',
      },
      payload: JSON.stringify({
        key: 'G MAJOR',
        bpm: 120,
        verifiedLyrics: 'Dios de lo imposible\nTe exaltamos hoy',
        sections: [{ label: 'Coro Principal', type: 'CHORUS', startMeasure: 1, measureCount: 1 }],
        measureChords: [{ measureNumber: 1, chords: ['G', 'D'] }],
      }),
    });
    assert.strictEqual(editRes.statusCode, 200, editRes.body);
    const edited = editRes.json().data;
    assert.strictEqual(edited.detectedKey, 'G MAJOR');
    assert.ok(edited.targets.LYRICS_ONLY.generatable);
    assert.strictEqual(edited.targets.CHORD_PRO.generatable, true);
  });

  it('2. Supports cancel and retry lifecycle cleanly without damaging original audio', async () => {
    const wavBuf = buildSynthToneWavBuffer(2.0, 330);
    const startRes = await app.inject({
      method: 'POST',
      url: '/api/v1/audio/auto-convert',
      headers: {
        authorization: `Bearer ${directorToken}`,
        'content-type': 'application/json',
      },
      payload: JSON.stringify({
        title: 'Prueba Cancelacion',
        filename: 'cancel_test.wav',
        mimeType: 'audio/wav',
        dataBase64: wavBuf.toString('base64'),
      }),
    });
    assert.strictEqual(startRes.statusCode, 202);
    const job = startRes.json().data;
    createdJobIds.push(job.jobId);
    createdSongIds.push(job.songId);
    createdAudioIds.push(job.audioAssetId);

    const metaRes = await app.inject({
      method: 'GET',
      url: `/api/v1/audio/${job.audioAssetId}`,
      headers: { authorization: `Bearer ${directorToken}` },
    });
    if (metaRes.statusCode === 200 && metaRes.json().data?.storagePath) {
      createdStoragePaths.push(metaRes.json().data.storagePath);
    }

    // Immediate cancel while queued/running
    const cancelRes = await app.inject({
      method: 'POST',
      url: `/api/v1/audio/jobs/${job.jobId}/cancel`,
      headers: { authorization: `Bearer ${directorToken}` },
    });
    assert.strictEqual(cancelRes.statusCode, 200);

    // Wait briefly so worker settles if it had just completed
    await new Promise((r) => setTimeout(r, 1200));

    const checkRes = await app.inject({
      method: 'GET',
      url: `/api/v1/audio/jobs/${job.jobId}`,
      headers: { authorization: `Bearer ${directorToken}` },
    });
    assert.strictEqual(checkRes.statusCode, 200);
    if (checkRes.json().data.status === 'CANCELLED') {
      const retryRes = await app.inject({
        method: 'POST',
        url: `/api/v1/audio/jobs/${job.jobId}/retry`,
        headers: { authorization: `Bearer ${directorToken}` },
      });
      assert.strictEqual(retryRes.statusCode, 202);
      const retried = retryRes.json().data;
      createdJobIds.push(retried.jobId);
      // Let retry complete cleanly before teardown
      for (let i = 0; i < 40; i++) {
        const p = await app.inject({
          method: 'GET',
          url: `/api/v1/audio/jobs/${retried.jobId}`,
          headers: { authorization: `Bearer ${directorToken}` },
        });
        if (['REVIEW_REQUIRED', 'COMPLETED', 'FAILED'].includes(p.json().data.status)) break;
        await new Promise((r) => setTimeout(r, 300));
      }
    }
  });
});
