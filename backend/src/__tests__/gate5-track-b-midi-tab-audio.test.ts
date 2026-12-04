/**
 * @file gate5-track-b-midi-tab-audio.test.ts
 * @description GATE 5 Track B integration suite:
 * - B2: End-to-end MIDI conversion via ConversionJobService (transpileDirect + createJob + ConversionWorker)
 * - B4: ASCII Tablature (.tab / .ascii) ingestion via UniversalIngestionService + HTTP upload preserving null ticks
 * - B5: WebM fail-closed rejection across AudioService & validateAudioMagicBytes
 * - B7: Unmetered musical content completion preserving zero-fabrication null meter/duration
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.ts';
import { pool, db } from '../db/index.ts';
import { runMigrations } from '../db/migrate.ts';
import { env } from '../config/env.ts';
import { JwtTokenService } from '../application/token-service.ts';
import { DrizzleUserRepository } from '../repositories/user-repository.ts';
import { DrizzleSongRepository } from '../repositories/song-repository.ts';
import { DrizzleSongVersionRepository } from '../repositories/version-repository.ts';
import { SongService } from '../application/song-service.ts';
import { UniversalIngestionService } from '../application/universal-ingestion-service.ts';
import { ConversionJobService } from '../application/conversion-job-service.ts';
import { ConversionWorker } from '../application/conversion-worker.ts';
import { stopConversionQueue } from '../infrastructure/queue/conversion-queue.ts';
import { AudioService, validateAudioMagicBytes } from '../application/audio-service.ts';
import { DrizzleAudioRepository } from '../repositories/audio-repository.ts';
import { LocalFileSystemAudioStorageProvider } from '../domain/audio/storage-provider.ts';
import { LocalFileSystemSourceStorageProvider } from '../domain/ingestion/source-storage-provider.ts';
import { LocalFileSystemStorageProvider } from '../domain/storage/storage-provider.ts';
import { MusicalContentCompletionService } from '../application/musical-content-completion-service.ts';
import { CanonicalSerializer } from '../domain/canonical-serializer.ts';
import { CanonicalMusicPayload, ChordEvent, Measure, Timeline } from '@bethesda/music-core/canonical-model';
import { Chord } from '@bethesda/music-core/music-theory';
import { MidiImporter } from '@bethesda/music-core/ingestion';
import { PG_FK_RESTRICT_CODES, PG_USER_TEARDOWN_CODES, ignoreExpectedPgError } from './helpers/pg-cleanup.ts';

function buildTwoMeasureMidiBuffer(): Buffer {
  // SMF 1, 480 TPQN: Conductor (4/4, 120 BPM, E minor) + Track 1 (C4 at tick 0 dur 1920, E4 at tick 1920 dur 1920)
  const track0 = [
    0x00, 0xff, 0x03, 0x07, ...Buffer.from('TrackB2', 'utf8'),
    0x00, 0xff, 0x51, 0x03, 0x07, 0xa1, 0x20, // 120 BPM
    0x00, 0xff, 0x58, 0x04, 0x04, 0x02, 0x18, 0x08, // 4/4
    0x00, 0xff, 0x59, 0x02, 0x01, 0x01, // E minor (1 sharp, minor)
    0x00, 0xff, 0x2f, 0x00,
  ];
  const track1 = [
    0x00, 0xff, 0x03, 0x05, ...Buffer.from('Piano', 'utf8'),
    0x00, 0xc0, 0x00,
    0x00, 0x90, 60, 90, // C4 @ 0
    0x8f, 0x00, 0x80, 60, 0x00, // Off after 1920 ticks (VLQ 0x8F 0x00)
    0x00, 0x90, 64, 85, // E4 @ 1920
    0x8f, 0x00, 0x80, 64, 0x00, // Off after 1920 ticks
    0x00, 0xff, 0x2f, 0x00,
  ];
  const header = [
    0x4d, 0x54, 0x68, 0x64,
    0x00, 0x00, 0x00, 0x06,
    0x00, 0x01,
    0x00, 0x02,
    0x01, 0xe0,
  ];
  const wrap = (d: number[]) => [
    0x4d, 0x54, 0x72, 0x6b,
    (d.length >> 24) & 0xff,
    (d.length >> 16) & 0xff,
    (d.length >> 8) & 0xff,
    d.length & 0xff,
    ...d,
  ];
  return Buffer.from([...header, ...wrap(track0), ...wrap(track1)]);
}

describe('GATE 5 Track B — Backend Integration (MIDI, Tablature, WebM Fail-Closed, Unmetered Completion)', () => {
  let app: FastifyInstance;
  let tmpDir: string;
  let userToken: string;
  let userId: string;
  const createdSongIds: string[] = [];
  const createdUserIds: string[] = [];
  const createdJobIds: string[] = [];

  before(async () => {
    await runMigrations();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bws-gate5b-'));
    app = await buildApp();
    await app.ready();

    const userRepo = new DrizzleUserRepository();
    const tokenService = new JwtTokenService(env.JWT_SECRET, env.JWT_ACCESS_EXPIRES_IN);
    const user = await userRepo.create({
      email: `gate5b-leader-${Date.now()}@bethesda.test`,
      passwordHash: 'hash',
      firstName: 'TrackB',
      lastName: 'Tester',
      role: 'WORSHIP_LEADER',
      accountStatus: 'ACTIVE',
      emailVerified: true,
    });
    userId = user.id;
    createdUserIds.push(user.id);
    userToken = tokenService.signAccessToken({
      sub: user.id,
      email: user.email,
      role: user.role,
      tokenVersion: user.tokenVersion,
    }).token;
  });

  after(async () => {
    try {
      await stopConversionQueue();
      if (createdJobIds.length > 0) {
        await ignoreExpectedPgError(
          pool.query('DELETE FROM song_sources WHERE job_id = ANY($1::uuid[])', [createdJobIds]),
          PG_FK_RESTRICT_CODES
        );
        await ignoreExpectedPgError(
          pool.query('DELETE FROM background_jobs WHERE id = ANY($1::uuid[])', [createdJobIds]),
          PG_FK_RESTRICT_CODES
        );
      }
      if (createdSongIds.length > 0) {
        const srcRows = await pool.query<{ storage_path: string | null }>(
          'SELECT storage_path FROM song_sources WHERE song_id = ANY($1::uuid[])',
          [createdSongIds]
        );
        for (const r of srcRows.rows) {
          if (r.storage_path) {
            const p = path.resolve(process.cwd(), 'storage/sources', path.basename(r.storage_path));
            if (fs.existsSync(p)) fs.unlinkSync(p);
          }
        }
        await pool.query('DELETE FROM song_sources WHERE song_id = ANY($1::uuid[])', [createdSongIds]);
        await ignoreExpectedPgError(
          pool.query('DELETE FROM songs WHERE id = ANY($1::uuid[])', [createdSongIds]),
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
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('B2: ConversionJobService converts STRUCTURED_MIDI end-to-end (transpileDirect + persisted job + ConversionWorker)', async () => {
    const sourceStorage = new LocalFileSystemSourceStorageProvider(path.join(tmpDir, 'sources'));
    const outputStorage = new LocalFileSystemStorageProvider(path.join(tmpDir, 'outputs'));
    const songRepo = new DrizzleSongRepository();
    const versionRepo = new DrizzleSongVersionRepository();
    const songService = new SongService(songRepo, versionRepo);
    const worker = new ConversionWorker(db, sourceStorage, undefined, 'gate5b-worker', { outputStorage });
    const convService = new ConversionJobService(songService, undefined, db, sourceStorage, worker, outputStorage);

    const midiBuf = buildTwoMeasureMidiBuffer();
    const midiBase64 = midiBuf.toString('base64');

    // 1. Direct transpilation to MusicXML (check minor key + two measures)
    const xmlDirect = await convService.transpileDirect({
      filename: 'dos_compases.mid',
      targetFormat: 'MUSIC_XML',
      dataBase64: midiBase64,
    });
    assert.strictEqual(xmlDirect.success, true, JSON.stringify(xmlDirect.diagnostics));
    assert.ok(xmlDirect.data.includes('<mode>minor</mode>'));
    assert.ok(xmlDirect.data.includes('<step>C</step>'));
    assert.ok(xmlDirect.data.includes('<step>E</step>'));

    // 2. Direct transpilation to MIDI (check zero tick double-counting!)
    const midiDirect = await convService.transpileDirect({
      filename: 'dos_compases.mid',
      targetFormat: 'MIDI',
      dataBase64: midiBase64,
    });
    assert.strictEqual(midiDirect.success, true, JSON.stringify(midiDirect.diagnostics));
    const reParsed = MidiImporter.parse(new Uint8Array(Buffer.from(midiDirect.data, 'base64')));
    assert.strictEqual(reParsed.ok, true);
    const musicTrack = reParsed.data!.tracks.find((t) => t.notes.length > 0)!;
    assert.strictEqual(musicTrack.notes[1]!.startTickCanonical, 1920);

    // 3. Persisted conversion job + worker execution
    const createdJob = await convService.createJob(
      { id: userId, role: 'WORSHIP_LEADER', email: 'gate5b@bethesda.test' },
      { filename: 'dos_compases.mid', targetFormat: 'MUSIC_XML', dataBase64: midiBase64 }
    );
    createdJobIds.push(createdJob.id);

    const details = (createdJob.errorDetails ?? {}) as { storageKey: string; checksumSha256: string };
    const jobResult = await worker.processJob({
      jobId: createdJob.id,
      userId,
      tenantId: 'bethesda-default',
      storageKey: details.storageKey,
      checksumSha256: details.checksumSha256,
      filename: 'dos_compases.mid',
      targetFormat: 'MUSIC_XML',
    });
    assert.strictEqual(jobResult.success, true, JSON.stringify(jobResult.diagnostics));
    assert.ok((jobResult.content as string).includes('<mode>minor</mode>'));
  });

  it('B4: UniversalIngestionService & HTTP upload ingest .tab/.ascii preserving null ticks for unmeasured tablature', async () => {
    const sourceStorage = new LocalFileSystemSourceStorageProvider(path.join(tmpDir, 'tab-sources'));
    const songService = new SongService(new DrizzleSongRepository(), new DrizzleSongVersionRepository());
    const ingestion = new UniversalIngestionService(songService, sourceStorage);

    const unmeasuredTab = [
      '# Riff de Adoración',
      'e|---0---3---|',
      'B|---1---0---|',
      'G|---0---0---|',
      'D|---2---0---|',
      'A|---3---2---|',
      'E|-------3---|',
    ].join('\n');

    const out = await ingestion.ingest(
      {
        sourceType: 'TABLATURE',
        filename: 'adoracion_riff.ascii',
        rawText: unmeasuredTab,
      },
      { id: userId, role: 'WORSHIP_LEADER', email: 'gate5b@bethesda.test' }
    );
    assert.ok(out.songId);
    createdSongIds.push(out.songId);
    assert.strictEqual(out.sourceType, 'TABLATURE');
    assert.strictEqual(out.timeSignature, null);
    assert.strictEqual(out.defaultBpm, null);
    assert.ok(out.canonicalPayload);
    const notes = out.canonicalPayload.measures.flatMap((m: any) => m.voices.flatMap((v: any) => v.events));
    assert.ok(notes.length > 0);
    assert.ok(notes.every((n: any) => n.startTick === null && n.durationTicks === null));

    // Also test HTTP route POST /api/v1/ingestion/upload with sourceType TABLATURE
    const httpRes = await app.inject({
      method: 'POST',
      url: '/api/v1/ingestion/upload',
      headers: { authorization: `Bearer ${userToken}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        filename: 'coro_tab.tab',
        sourceType: 'TABLATURE',
        rawText: unmeasuredTab + '\n# variante',
      }),
    });
    assert.strictEqual(httpRes.statusCode, 201, httpRes.body);
    const httpBody = httpRes.json();
    assert.strictEqual(httpBody.sourceType, 'TABLATURE');
    const httpSongId = httpBody.songId as string | undefined;
    if (httpSongId) createdSongIds.push(httpSongId);
  });

  it('B5: AudioService and validateAudioMagicBytes reject WebM fail-closed', async () => {
    const ebmlBytes = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81, 0x00, 0x00]);
    assert.throws(() => validateAudioMagicBytes(ebmlBytes, 'audio/webm'), /no posee una firma válida|WebM|admitido/i);

    const songRepo = new DrizzleSongRepository();
    const versionRepo = new DrizzleSongVersionRepository();
    const created = await songRepo.create({
      title: 'WebM Reject Song',
      artist: 'Test',
      defaultKey: null,
      defaultBpm: null,
      timeSignature: null,
      status: 'DRAFT',
      versionName: 'v1',
      sourceFormat: 'INTERNAL',
      canonicalPayload: CanonicalSerializer.serialize(
        new CanonicalMusicPayload({
          title: 'WebM Reject Song',
          timeline: new Timeline({ totalDurationTicks: null, measureCount: 1, isUnmetered: true }),
          measures: [new Measure({ number: 1, startTick: null, durationTicks: null, timeSignature: null })],
        })
      ),
    });
    createdSongIds.push(created.song.id);
    void versionRepo;

    const audioService = new AudioService(
      new DrizzleAudioRepository(),
      new LocalFileSystemAudioStorageProvider(path.join(tmpDir, 'audio')),
      songRepo
    );

    await assert.rejects(
      () =>
        audioService.uploadAudio({
          songId: created.song.id,
          title: 'Grabación WebM',
          filename: 'nota_voz.webm',
          mimeType: 'audio/webm',
          buffer: ebmlBytes,
          uploadedByUserId: userId,
        }),
      /no permitido|soportado|WebM|extensión/i
    );
  });

  it('B7: MusicalContentCompletionService preserves null timeSignature and durationTicks when base and incoming lack declared meter', async () => {
    const songRepo = new DrizzleSongRepository();
    const unmeteredBase = new CanonicalMusicPayload({
      title: 'Canto Sin Metrica',
      timeline: new Timeline({ totalDurationTicks: null, measureCount: 1, isUnmetered: true }),
      measures: [
        new Measure({
          number: 1,
          startTick: null,
          durationTicks: null,
          timeSignature: null,
          chords: [
            new ChordEvent({
              id: 'um_ch_1',
              chord: Chord.parse('G'),
              startTick: null,
              measureNumber: 1,
            }),
          ],
        }),
      ],
      metadata: { approvalStatus: 'APPROVED' },
    });

    const created = await songRepo.create({
      title: 'Canto Sin Metrica',
      artist: 'Test',
      defaultKey: 'G',
      defaultBpm: null,
      timeSignature: null,
      status: 'APPROVED',
      versionName: 'v1 unmetered',
      sourceFormat: 'CHORD_PRO',
      canonicalPayload: CanonicalSerializer.serialize(unmeteredBase),
    });
    createdSongIds.push(created.song.id);

    const completionService = new MusicalContentCompletionService(
      songRepo,
      new DrizzleSongVersionRepository(),
      new LocalFileSystemSourceStorageProvider(path.join(tmpDir, 'comp-sources'))
    );

    const preview = await completionService.validatePreview(
      created.song.id,
      {
        targetFormat: 'CHORD_CHART',
        sourceKind: 'LYRICS_TEXT',
        lyricsData: {
          lyricsText: '[Verso 1]\nSanto eres Señor',
          alignmentMode: 'BY_MEASURE',
          verifiedByHuman: true,
        },
      },
      { id: userId, role: 'WORSHIP_LEADER', email: 'gate5b@bethesda.test' }
    );

    assert.strictEqual(preview.valid, true, JSON.stringify(preview.validationErrors));
    const m1 = (preview.candidateCanonicalPayload as any).measures[0];
    assert.strictEqual(m1.timeSignature ?? null, null);
    assert.strictEqual(m1.durationTicks ?? null, null);
    assert.strictEqual(m1.startTick ?? null, null);
    assert.strictEqual((preview.candidateCanonicalPayload as any).timeline.totalDurationTicks ?? null, null);
    assert.strictEqual((preview.candidateCanonicalPayload as any).timeline.isUnmetered, true);
  });
});
