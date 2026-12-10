/**
 * @file gate8-ux-and-links.test.ts
 * @description GATE 8 Frontend Verification:
 * - Exact 6 GATE 8 friendly Spanish conversion stages.
 * - Availability status badge mapping without exposing enum tokens.
 * - AuthorizedLinkInputPanel SSR rendering & policy compliance text.
 * - Role-based view isolation in ConversionCenterWorkspace & stand error recovery in MusicalWorkspace.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BethesdaApiClient } from '../../api/api-client.ts';
import {
  FRIENDLY_AUDIO_STAGE_STEPS,
  formatDurationSpanish,
  formatFileSizeSpanish,
  formatFriendlyErrorMessage,
  mapAvailabilityToSpanishBadge,
} from '../../../components/conversion/friendly-status-mapper.ts';
import { AuthorizedLinkInputPanel } from '../../../components/conversion/AuthorizedLinkInputPanel.tsx';

describe('GATE 8 — Intuitive UX, Role Separation & Authorized Link Ingestion', () => {
  it('1. Defines exact 6 GATE 8 Spanish progress stages and clean file size/duration helpers', () => {
    const labels = FRIENDLY_AUDIO_STAGE_STEPS.map((s) => s.label);
    assert.deepStrictEqual(labels, [
      'Recibiendo tu canción',
      'Preparando el material musical',
      'Identificando acordes, ritmo e instrumentos',
      'Organizando los formatos musicales',
      'Preparando tu atril digital',
      'Tu material musical está listo',
    ]);
    assert.strictEqual(formatFileSizeSpanish(2048), '2 KB');
    assert.strictEqual(formatDurationSpanish(278), '4:38 min');
    assert.strictEqual(formatDurationSpanish(null), null);
  });

  it('2. Maps internal FormatAvailabilityStatus enums into friendly Spanish badges and sanitizes technical noise', () => {
    const ready = mapAvailabilityToSpanishBadge('GENERATED', true);
    const partial = mapAvailabilityToSpanishBadge('PARTIALLY_GENERATED', true);
    const review = mapAvailabilityToSpanishBadge('GENERATED_REQUIRES_REVIEW', true);
    const unavail = mapAvailabilityToSpanishBadge('NOT_GENERATABLE', false);

    assert.ok(!ready.label.includes('GENERATED'));
    assert.ok(!partial.label.includes('PARTIALLY_GENERATED'));
    assert.ok(!review.label.includes('GENERATED_REQUIRES_REVIEW'));
    assert.ok(!unavail.label.includes('NOT_GENERATABLE'));
    assert.strictEqual(partial.tone, 'partial');
    assert.strictEqual(unavail.tone, 'unavailable');

    const cleaned = formatFriendlyErrorMessage(
      'DEMUCS failed after BASIC_PITCH timeout (PARTIALLY_GENERATED / YOUTUBE_REFERENCE_ONLY / SSRF / SHA-256)'
    );
    assert.ok(!/DEMUCS|BASIC_PITCH|PARTIALLY_GENERATED|YOUTUBE_REFERENCE_ONLY|SSRF|SHA-256/.test(cleaned));
  });

  it('3. Renders AuthorizedLinkInputPanel compliantly and verifies role/UX invariants across components', () => {
    const linkHtml = renderToStaticMarkup(
      React.createElement(AuthorizedLinkInputPanel, {
        client: BethesdaApiClient.getInstance(),
        canUploadOrLink: true,
        onDirectAudioJobStarted: () => {},
        onSwitchToUploadForSong: () => {},
        onError: () => {},
      })
    );
    assert.ok(linkHtml.includes('Enlace de YouTube o enlace HTTPS directo'));
    assert.ok(linkHtml.includes('Continuar con este enlace'));
    assert.ok(!linkHtml.includes('yt-dlp'));

    const convSrc = fs.readFileSync(
      path.resolve(import.meta.dirname, '../../../components/conversion/ConversionCenterWorkspace.tsx'),
      'utf8'
    );
    assert.ok(convSrc.includes('Convierte tu canción en material musical'));
    assert.ok(
      convSrc.includes(
        'Sube una canción o proporciona un enlace autorizado. Worship Studio preparará automáticamente el material disponible para tus músicos.'
      )
    );
    assert.ok(convSrc.includes('Subir archivo musical'));
    assert.ok(convSrc.includes('Utilizar un enlace de canción'));
    assert.ok(convSrc.includes('isReviewer && completedDraft'));
    assert.ok(convSrc.includes("activeTab === 'diagnostics' && isSuperAdmin"));
    assert.strictEqual(convSrc.includes('<audio'), false);

    const standSrc = fs.readFileSync(
      path.resolve(import.meta.dirname, '../../../components/workspace/MusicalWorkspace.tsx'),
      'utf8'
    );
    assert.ok(standSrc.includes('songCacheRef.current.delete(songId)'));
    assert.ok(standSrc.includes('standLoadError'));
  });
});
