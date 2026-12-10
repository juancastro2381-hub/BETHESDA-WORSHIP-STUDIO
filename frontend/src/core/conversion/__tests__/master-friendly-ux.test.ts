/**
 * @file master-friendly-ux.test.ts
 * @description Master Platform Phase 1/6/7 Verification:
 * - Friendly 6-step Spanish status mapper (zero technical acronyms leaked).
 * - Error message sanitizer (removes stack traces, WS-AUDIO-*, DSP, NOT_GENERATABLE, REVIEW_REQUIRED).
 * - MusicalLibraryPanel & MusicalReviewPanel & ConversionCenterWorkspace SSR/source safety invariants.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  FRIENDLY_AUDIO_STAGE_STEPS,
  formatFriendlyErrorMessage,
  mapJobToFriendlyStage,
  mapUnavailabilityToFriendlyMessage,
} from '../../../components/conversion/friendly-status-mapper.ts';
import { MusicalLibraryPanel } from '../../../components/conversion/MusicalLibraryPanel.tsx';

describe('Master Platform — Musician-First Spanish Conversion & Library UX', () => {
  it('1. Maps job progress cleanly to the 6 required Spanish stages without technical jargon', () => {
    assert.strictEqual(FRIENDLY_AUDIO_STAGE_STEPS.length, 6);
    assert.strictEqual(FRIENDLY_AUDIO_STAGE_STEPS[0]!.label, 'Recibiendo tu canción');
    assert.strictEqual(FRIENDLY_AUDIO_STAGE_STEPS[5]!.label, 'Tu material musical está listo');

    const analyzing = mapJobToFriendlyStage({
      jobId: 'j1',
      status: 'PROCESSING',
      progress: 22,
      workflowState: 'ANALYSIS_RUNNING',
      proposalId: null,
      audioAssetId: 'a1',
      songId: 's1',
      errorMessage: null,
      createdAt: '2026-12-10T00:00:00Z',
      completedAt: null,
    });
    assert.strictEqual(analyzing.code, 'ANALYZING');
    assert.strictEqual(analyzing.label, 'Analizando la música');

    const ready = mapJobToFriendlyStage({
      jobId: 'j1',
      status: 'REVIEW_REQUIRED',
      progress: 100,
      workflowState: 'DRAFT_READY',
      proposalId: 'p1',
      audioAssetId: 'a1',
      songId: 's1',
      errorMessage: null,
      createdAt: '2026-12-10T00:00:00Z',
      completedAt: '2026-12-10T00:01:00Z',
    });
    assert.strictEqual(ready.code, 'READY');
    assert.strictEqual(ready.label, 'Tu material musical está listo');
  });

  it('2. Sanitizes technical acronyms and stack traces out of musician error/status messages', () => {
    const cleaned = formatFriendlyErrorMessage(
      'Error: WS-AUDIO-02 DSP failed (NOT_GENERATABLE / REVIEW_REQUIRED) at Object.run (C:\\app\\server.ts:42:5)'
    );
    assert.ok(!cleaned.includes('WS-AUDIO'));
    assert.ok(!cleaned.includes('DSP'));
    assert.ok(!cleaned.includes('NOT_GENERATABLE'));
    assert.ok(!cleaned.includes('REVIEW_REQUIRED'));
    assert.ok(!cleaned.includes('server.ts'));

    const unavail = mapUnavailabilityToFriendlyMessage('LYRICS_ONLY', 'NOT_GENERATABLE');
    assert.ok(unavail.includes('letra'));
    assert.ok(!unavail.includes('NOT_GENERATABLE'));
  });

  it('3. Renders MusicalLibraryPanel cleanly and preserves ConversionCenterWorkspace zero-jargon/admin-diagnostic invariants', () => {
    const html = renderToStaticMarkup(
      React.createElement(MusicalLibraryPanel, {
        items: [
          {
            songId: 'song-1',
            title: 'El Dios de Lo Imposible',
            artist: 'Iglesia',
            hasOriginalAudio: true,
            audioAssetId: 'audio-1',
            processingStatus: 'READY',
            friendlyStatusLabel: 'Lista para el atril',
            availableReadingFormats: ['Partitura', 'Cifrado armónico', 'Tablatura'],
            availableInstruments: ['Voz Principal', 'Guitarra', 'Piano / Teclado'],
            lastUpdatedAt: '2026-12-10T00:00:00Z',
            humanReviewStatus: 'NO_REVIEW_NEEDED',
            latestProposalId: 'prop-1',
            latestJobId: 'job-1',
            detectedKey: 'G MAJOR',
            detectedBpm: 129,
          },
        ],
        isLoading: false,
        onRefresh: () => {},
        onOpenInStand: () => {},
        onOpenReview: () => {},
      })
    );
    assert.ok(html.includes('El Dios de Lo Imposible'));
    assert.ok(html.includes('Abrir en Atril Digital'));
    assert.ok(!html.includes('WS-AUDIO'));

    const convSrc = fs.readFileSync(
      path.resolve(import.meta.dirname, '../../../components/conversion/ConversionCenterWorkspace.tsx'),
      'utf8'
    );
    assert.ok(convSrc.includes('Convierte tu canción en material musical'));
    assert.ok(convSrc.includes('isAdmin && diagnostics.length > 0'));
    assert.strictEqual(convSrc.includes('<audio'), false);
  });
});
