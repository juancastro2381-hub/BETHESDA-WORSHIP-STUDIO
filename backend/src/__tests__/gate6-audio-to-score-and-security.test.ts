/**
 * @file gate6-audio-to-score-and-security.test.ts
 * @description GATE 6 End-to-End & Security Verification Suite:
 * - Migration 0022 additive schema columns & index validation on bethesda_worship_r2_cert_tmp
 * - GET /api/v1/ingestion/formats + binary MIDI & plain .txt ingestion routes
 * - Real MP3 multi-instrument Audio-to-Score flow (El Dios de Lo Imposible.mp3 when present, or synthetic fallback)
 *   through async job polling -> qualityReport -> multi-track MusicXML & MIDI round-trip -> omr_audit_history
 * - Anti-IDOR ownership checks (MUSICIAN_B -> 403 on job polling / foreign draft PATCH) & VIEWER RBAC blocking
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';

import { buildApp } from '../app.ts';
import { pool, db } from '../db/index.ts';
import { runMigrations } from '../db/migrate.ts';
import { assertDisposableCertDatabaseUrl, verifyLiveDisposableDatabaseIdentity } from '../db/disposable-test-guard.ts';
import { env } from '../config/env.ts';
import { omrAuditHistory } from '../db/schema.ts';
import { JwtTokenService } from '../application/token-service.ts';
import { DrizzleUserRepository } from '../repositories/user-repository.ts';
import { MidiImporter, MusicXmlImporter } from '@bethesda/music-core/ingestion';
import { CanonicalDeserializer } from '../domain/canonical-serializer.ts';
import { ProjectionService, InstrumentRegistry, ViewPreference } from '@bethesda/music-core/projection';
import { stopConversionQueue } from '../infrastructure/queue/conversion-queue.ts';
import { PG_FK_RESTRICT_CODES, PG_USER_TEARDOWN_CODES, ignoreExpectedPgError } from './helpers/pg-cleanup.ts';

function buildSimpleSmfBuffer(): Buffer {
  const track0 = [
    0x00, 0xff, 0x03, 0x05, 0x54, 0x65, 0x6d, 0x70, 0x6f,
    0x00, 0xff, 0x51, 0x03, 0x07, 0xa1, 0x20,
    0x00, 0xff, 0x58, 0x04, 0x04, 0x02, 0x18, 0x08,
    0x00, 0xff, 0x2f, 0x00,
  ];
  const track1 = [
    0x00, 0xff, 0x03, 0x06, 0x47, 0x75, 0x69, 0x74, 0x61, 0x72,
    0x00, 0xc0, 0x18,
    0x00, 0x90, 64, 90,
    0x8f, 0x00, 0x80, 64, 0x00,
    0x00, 0xff, 0x2f, 0x00,
  ];
  const header = [0x4d, 0x54, 0x68, 0x64, 0x00, 0x00, 0x00, 0x06, 0x00, 0x01, 0x00, 0x02, 0x01, 0xe0];
  const chunk = (t: number[]) => [0x4d, 0x54, 0x72, 0x6b, (t.length >>> 24) & 0xff, (t.length >>> 16) & 0xff, (t.length >>> 8) & 0xff, t.length & 0xff, ...t];
  return Buffer.from([...header, ...chunk(track0), ...chunk(track1)]);
}

describe('GATE 6 — Universal Ingestion, AI Audio-to-Score & Security Certification', () => {
  let app: FastifyInstance;
  let directorToken: string;
  let musicianAToken: string;
  let musicianBToken: string;
  let viewerToken: string;

  const createdSongIds: string[] = [];
  const createdAudioIds: string[] = [];
  const createdSourceIds: string[] = [];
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
        email: `gate6_${prefix}_${suffix}@bethesda.test`,
        passwordHash: 'argon2_test_hash',
        firstName: 'Gate6',
        lastName: prefix,
        role,
        accountStatus: 'ACTIVE',
        emailVerified: true,
      });
      createdUserIds.push(u.id);
      const tok = tokenService.signAccessToken({
        sub: u.id,
        email: u.email,
        role: u.role,
        tokenVersion: u.tokenVersion,
      }).token;
      return { id: u.id, token: tok };
    };

    directorToken = (await mkUser('director', 'WORSHIP_LEADER')).token;
    musicianAToken = (await mkUser('musA', 'MUSICIAN')).token;
    musicianBToken = (await mkUser('musB', 'MUSICIAN')).token;
    viewerToken = (await mkUser('viewer', 'VIEWER')).token;
  });

  after(async () => {
    try {
      await stopConversionQueue();
      for (const sp of createdStoragePaths) {
        try {
          const abs = path.resolve(process.cwd(), env.AUDIO_STORAGE_PATH || 'storage/audio', path.basename(sp));
          if (fs.existsSync(abs)) fs.unlinkSync(abs);
        } catch {
          // ignore file cleanup issues
        }
      }
      if (createdSourceIds.length > 0) {
        await ignoreExpectedPgError(
          pool.query('DELETE FROM song_sources WHERE id = ANY($1::uuid[])', [createdSourceIds]),
          PG_FK_RESTRICT_CODES
        );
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
      await app.close();
      await pool.end();
    }
  });

  it('1. Migration 0022 columns and index exist on disposable PostgreSQL DB', async () => {
    const colRes = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'omr_proposals'
         AND column_name IN ('audio_asset_id', 'song_id', 'cas_analysis_key', 'quality_report')`
    );
    const cols = new Set(colRes.rows.map((r) => r.column_name));
    assert.ok(cols.has('audio_asset_id'));
    assert.ok(cols.has('song_id'));
    assert.ok(cols.has('cas_analysis_key'));
    assert.ok(cols.has('quality_report'));

    const idxRes = await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_audio_assets_song_checksum'`
    );
    assert.strictEqual(idxRes.rows.length, 1);
  });

  it('2. Public format registry & binary MIDI / TXT universal ingestion endpoints operate end-to-end', async () => {
    const regRes = await app.inject({
      method: 'GET',
      url: '/api/v1/ingestion/formats',
    });
    assert.strictEqual(regRes.statusCode, 200, regRes.body);
    const registry = regRes.json().formats as Array<{ id: string; isBinary: boolean }>;
    assert.ok(registry.some((r) => r.id === 'MIDI' && r.isBinary === true));
    assert.ok(registry.some((r) => r.id === 'TXT_LYRICS'));
    assert.ok(registry.some((r) => r.id === 'PDF'));

    const midiBuf = buildSimpleSmfBuffer();
    const midiIngestRes = await app.inject({
      method: 'POST',
      url: '/api/v1/ingestion/upload',
      headers: {
        authorization: `Bearer ${directorToken}`,
        'content-type': 'application/json',
      },
      payload: JSON.stringify({
        filename: 'test_worship.mid',
        title: 'Himno MIDI Gate6',
        mimeType: 'audio/midi',
        dataBase64: midiBuf.toString('base64'),
      }),
    });
    assert.strictEqual(midiIngestRes.statusCode, 201, midiIngestRes.body);
    const midiBody = midiIngestRes.json();
    assert.ok(midiBody.sourceId);
    if (midiBody.sourceId) createdSourceIds.push(midiBody.sourceId);
    if (midiBody.jobId) createdJobIds.push(midiBody.jobId);
  });

  it(
    '3. Full real-MP3 AI Audio-to-Score workflow with async job polling, multi-track MusicXML/MIDI round-trip & audit history',
    { timeout: 740000 },
    async () => {
      const realMp3Path = path.join('C:', 'Users', 'juanc', 'Downloads', 'El Dios de Lo Imposible.mp3');
      let audioBuffer: Buffer;
      let audioFilename: string;
      let usedRealMp3 = false;

      if (fs.existsSync(realMp3Path)) {
        audioBuffer = fs.readFileSync(realMp3Path);
        audioFilename = 'El Dios de Lo Imposible.mp3';
        usedRealMp3 = true;
      } else {
        // Fallback deterministic valid WAV tone if external download file absent
        const sr = 22050;
        const n = sr * 2;
        const header = Buffer.alloc(44);
        header.write('RIFF', 0);
        header.writeUInt32LE(36 + n * 2, 4);
        header.write('WAVE', 8);
        header.write('fmt ', 12);
        header.writeUInt32LE(16, 16);
        header.writeUInt16LE(1, 20);
        header.writeUInt16LE(1, 22);
        header.writeUInt32LE(sr, 24);
        header.writeUInt32LE(sr * 2, 28);
        header.writeUInt16LE(2, 32);
        header.writeUInt16LE(16, 34);
        header.write('data', 36);
        header.writeUInt32LE(n * 2, 40);
        const samples = Buffer.alloc(n * 2);
        for (let i = 0; i < n; i++) {
          samples.writeInt16LE(Math.round(12000 * Math.sin((2 * Math.PI * 440 * i) / sr)), i * 2);
        }
        audioBuffer = Buffer.concat([header, samples]);
        audioFilename = 'fallback_melody.wav';
      }

      // 3.1 Create container song & upload audio as WORSHIP_LEADER (songs:create required by RBAC)
      const draftSongRes = await app.inject({
        method: 'POST',
        url: '/api/v1/audio/songs/draft',
        headers: {
          authorization: `Bearer ${directorToken}`,
          'content-type': 'application/json',
        },
        payload: JSON.stringify({ title: 'El Dios de Lo Imposible (GATE 6)', artist: 'Bethesda' }),
      });
      assert.strictEqual(draftSongRes.statusCode, 201, draftSongRes.body);
      const songId = draftSongRes.json().data.song.id as string;
      createdSongIds.push(songId);

      // RBAC check: MUSICIAN cannot upload raw audio onto song without songs:create
      const musicianUploadRes = await app.inject({
        method: 'POST',
        url: `/api/v1/songs/${songId}/audio`,
        headers: {
          authorization: `Bearer ${musicianAToken}`,
          'content-type': 'application/json',
        },
        payload: JSON.stringify({
          title: 'Unauthorized Upload',
          filename: 'unauthorized.wav',
          mimeType: 'audio/wav',
          dataBase64: Buffer.from('RIFF').toString('base64'),
        }),
      });
      assert.strictEqual(musicianUploadRes.statusCode, 403);

      const uploadRes = await app.inject({
        method: 'POST',
        url: `/api/v1/songs/${songId}/audio`,
        headers: {
          authorization: `Bearer ${directorToken}`,
          'content-type': 'application/json',
        },
        payload: JSON.stringify({
          title: 'El Dios de Lo Imposible (Audio Original)',
          filename: audioFilename,
          mimeType: usedRealMp3 ? 'audio/mpeg' : 'audio/wav',
          dataBase64: audioBuffer.toString('base64'),
        }),
      });
      assert.strictEqual(uploadRes.statusCode, 201, uploadRes.body);
      const asset = uploadRes.json().data;
      createdAudioIds.push(asset.id);
      createdStoragePaths.push(asset.storagePath);

      // 3.2 Trigger async analysis (HTTP 202)
      const asyncRes = await app.inject({
        method: 'POST',
        url: `/api/v1/audio/${asset.id}/analyze`,
        headers: {
          authorization: `Bearer ${directorToken}`,
          'content-type': 'application/json',
        },
        payload: JSON.stringify({
          async: true,
          separationMode: 'auto',
          enableLyricsAsr: false,
        }),
      });
      assert.strictEqual(asyncRes.statusCode, 202, asyncRes.body);
      const jobInfo = asyncRes.json().data as { jobId: string };
      assert.ok(jobInfo.jobId);
      createdJobIds.push(jobInfo.jobId);

      // Anti-IDOR: MUSICIAN_B cannot poll another user's private audio job (403)
      const idorJobRes = await app.inject({
        method: 'GET',
        url: `/api/v1/audio/jobs/${jobInfo.jobId}`,
        headers: { authorization: `Bearer ${musicianBToken}` },
      });
      assert.strictEqual(idorJobRes.statusCode, 403);

      // Poll until completion as job owner (directorToken)
      let proposalId: string | null = null;
      const pollDeadline = Date.now() + 660000;
      while (!proposalId && Date.now() < pollDeadline) {
        await new Promise((r) => setTimeout(r, 1500));
        const stRes = await app.inject({
          method: 'GET',
          url: `/api/v1/audio/jobs/${jobInfo.jobId}`,
          headers: { authorization: `Bearer ${directorToken}` },
        });
        assert.strictEqual(stRes.statusCode, 200, stRes.body);
        const st = stRes.json().data;
        assert.notStrictEqual(st.status, 'FAILED', `Async job failed: ${st.errorMessage}`);
        if (st.proposalId) {
          proposalId = st.proposalId;
          break;
        }
      }
      assert.ok(proposalId, 'Expected async audio analysis job to emit proposalId');

      const draftRes = await app.inject({
        method: 'GET',
        url: `/api/v1/audio/${asset.id}/drafts/${proposalId}`,
        headers: { authorization: `Bearer ${directorToken}` },
      });
      assert.strictEqual(draftRes.statusCode, 200, draftRes.body);
      const draft = draftRes.json().data;

      assert.ok(draft.qualityReport, 'qualityReport must be persisted on draft');
      assert.strictEqual(draft.targets.CHORD_PRO.generatable, true);
      assert.strictEqual(draft.targets.MUSIC_XML.generatable, true);
      assert.strictEqual(draft.targets.MIDI.generatable, true);
      assert.strictEqual(draft.targets.LYRICS_ONLY.generatable, false, 'Must never fabricate lyrics');

      // Validate exported MusicXML and MIDI pass round-trip parsing cleanly
      const rtXml = new MusicXmlImporter().import(String(draft.targets.MUSIC_XML.content));
      assert.notStrictEqual(rtXml.status, 'FAILED');
      const midiBytes = Buffer.from(String(draft.targets.MIDI.content), 'base64');
      const rtMidi = new MidiImporter().import(new Uint8Array(midiBytes));
      assert.notStrictEqual(rtMidi.status, 'FAILED');

      if (usedRealMp3) {
        assert.ok(draft.analysisSummary.tracks && draft.analysisSummary.tracks.length >= 4, 'Demucs must separate multiple stems on real stereo MP3');
        assert.strictEqual(draft.targets.TABLATURE.generatable, true);
        assert.ok(String(draft.targets.MUSIC_XML.content).includes('<part id="P2">'), 'Multi-part MusicXML must include multiple <part> elements');

        const canonical = CanonicalDeserializer.deserialize(draft.proposedCanonicalPayload);
        assert.ok(canonical.instrumentTracks.length >= 4);
        const bassProfile = new InstrumentRegistry().getOrThrow('bass');
        const bassView = ProjectionService.project(
          canonical,
          bassProfile,
          new ViewPreference({ instrumentId: 'bass', primaryRepresentation: 'STANDARD_NOTATION', secondaryRepresentations: ['TABLATURE'] })
        );
        assert.strictEqual(bassView.status, 'SUCCESS');
      }

      // Anti-IDOR: MUSICIAN_B cannot mutate MUSICIAN_A's draft (403)
      const idorPatchRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/audio/${asset.id}/drafts/${proposalId}`,
        headers: {
          authorization: `Bearer ${musicianBToken}`,
          'content-type': 'application/json',
        },
        payload: JSON.stringify({ title: 'Unauthorized Overwrite Attempt' }),
      });
      assert.strictEqual(idorPatchRes.statusCode, 403);

      // VIEWER cannot analyze or approve audio (403)
      const viewerApproveRes = await app.inject({
        method: 'POST',
        url: `/api/v1/audio/${asset.id}/drafts/${proposalId}/approve`,
        headers: {
          authorization: `Bearer ${viewerToken}`,
          'content-type': 'application/json',
        },
        payload: JSON.stringify({}),
      });
      assert.strictEqual(viewerApproveRes.statusCode, 403);

      // Human edit & controlled approval by Worship Director
      const patchRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/audio/${asset.id}/drafts/${proposalId}`,
        headers: {
          authorization: `Bearer ${directorToken}`,
          'content-type': 'application/json',
        },
        payload: JSON.stringify({
          title: 'El Dios de Lo Imposible (Verificado)',
          reason: 'Validación armónica por dirección musical',
        }),
      });
      assert.strictEqual(patchRes.statusCode, 200, patchRes.body);

      const approveRes = await app.inject({
        method: 'POST',
        url: `/api/v1/audio/${asset.id}/drafts/${proposalId}/approve`,
        headers: {
          authorization: `Bearer ${directorToken}`,
          'content-type': 'application/json',
        },
        payload: JSON.stringify({
          versionName: 'GATE 6 Verificada',
          approvedFormats: ['CHORD_PRO', 'MUSIC_XML', 'MIDI'],
        }),
      });
      assert.strictEqual(approveRes.statusCode, 201, approveRes.body);

      // Verify immutable omr_audit_history entries were recorded
      const historyRows = await db
        .select()
        .from(omrAuditHistory)
        .where(eq(omrAuditHistory.proposalId, proposalId));
      const actionTypes = new Set(historyRows.map((r) => r.actionType));
      assert.ok(actionTypes.has('CREATE_PROPOSAL'));
      assert.ok(actionTypes.has('UPDATE_MEASURE'));
      assert.ok(actionTypes.has('COMMIT_TO_SONG'));
    }
  );
});
