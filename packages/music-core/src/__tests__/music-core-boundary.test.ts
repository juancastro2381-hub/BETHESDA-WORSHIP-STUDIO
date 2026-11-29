/**
 * @file music-core-boundary.test.ts
 * @description Pruebas de frontera y pureza de plataforma para @bethesda/music-core (Stage 2B).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CanonicalModelValidator,
  CanonicalMusicPayload,
  Measure,
  Section,
  TempoMap,
  TimeSignature,
  Timeline,
} from '../canonical-model/index.ts';
import { AsciiTabParser } from '../tablature/index.ts';
import { inspectAudioSignature } from '../conversion/index.ts';
import { REAL_FIXTURE_PATHS, loadRealFixture } from '../fixtures/node/real-files.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SRC_ROOT = path.resolve(__dirname, '..');

function walkTsFiles(dir: string): string[] {
  let out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node') continue;
      out = out.concat(walkTsFiles(full));
    } else if (entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

describe('@bethesda/music-core — Boundary, Purity & Domain Fixes', () => {
  it('1. Rejects overlapping sections where next section starts on previous endMeasure (<=)', () => {
    const m1 = new Measure({ number: 1, startTick: 0, timeSignature: TimeSignature.FOUR_FOUR });
    const m2 = new Measure({ number: 2, startTick: 1920, timeSignature: TimeSignature.FOUR_FOUR });
    const timeline = new Timeline({
      totalDurationTicks: 3840,
      measureCount: 2,
      tempoMap: TempoMap.constant(120),
    });

    const overlapping = new CanonicalMusicPayload({
      title: 'Overlap Test',
      timeline,
      measures: [m1, m2],
      sections: [
        new Section({
          id: 'sec-1',
          type: 'VERSE',
          label: 'Verse',
          startMeasure: 1,
          measureCount: 1,
          startTick: 0,
          durationTicks: 1920,
        }),
        new Section({
          id: 'sec-2',
          type: 'CHORUS',
          label: 'Chorus',
          startMeasure: 1,
          measureCount: 2,
          startTick: 0,
          durationTicks: 3840,
        }),
      ],
    });

    const overlapRes = CanonicalModelValidator.validate(overlapping);
    assert.equal(overlapRes.isValid, false);
    assert.ok(
      overlapRes.errors.some((e) => e.code === 'SECTION_OVERLAP_OR_DISORDER'),
      `Expected SECTION_OVERLAP_OR_DISORDER, got ${JSON.stringify(overlapRes.errors)}`
    );

    const adjacent = new CanonicalMusicPayload({
      title: 'Adjacent Test',
      timeline,
      measures: [m1, m2],
      sections: [
        new Section({
          id: 'sec-a',
          type: 'VERSE',
          label: 'Verse',
          startMeasure: 1,
          measureCount: 1,
          startTick: 0,
          durationTicks: 1920,
        }),
        new Section({
          id: 'sec-b',
          type: 'CHORUS',
          label: 'Chorus',
          startMeasure: 2,
          measureCount: 1,
          startTick: 1920,
          durationTicks: 1920,
        }),
      ],
    });

    const adjacentRes = CanonicalModelValidator.validate(adjacent);
    assert.ok(
      !adjacentRes.errors.some((e) => e.code === 'SECTION_OVERLAP_OR_DISORDER'),
      `Did not expect SECTION_OVERLAP_OR_DISORDER on adjacent sections: ${JSON.stringify(adjacentRes.errors)}`
    );
  });

  it('2. Parses ASCII tablature using TextEncoder UTF-8 byte counting without Node Buffer', () => {
    const sample = [
      '# Canción Aleluya — Guitárra Eléctrica',
      'e|---0---3---|',
      'B|---1---0---|',
      'G|---0---0---|',
      'D|---2---0---|',
      'A|---3---2---|',
      'E|-------3---|',
    ].join('\n');

    const parsed = AsciiTabParser.parse(sample, { title: 'Aleluya' });
    assert.equal(parsed.measures.length > 0, true);
    assert.equal(parsed.stringCount, 6);
  });

  it('3. Core browser-safe sources contain zero node:*, Buffer., process., window., document., or frontend/backend imports', () => {
    const files = walkTsFiles(SRC_ROOT);
    assert.ok(files.length >= 60, `Expected >= 60 core source files, got ${files.length}`);

    const violations: string[] = [];
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      const lines = text.split(/\r?\n/);
      lines.forEach((line, idx) => {
        const trimmed = line.trim();
        if (trimmed.startsWith('*') || trimmed.startsWith('//')) return;
        if (
          /\bfrom\s+['"]node:/.test(trimmed) ||
          /\bBuffer\./.test(trimmed) ||
          /\bwindow\./.test(trimmed) ||
          /\bdocument\./.test(trimmed) ||
          /\bprocess\.(?:env|argv|cwd|exit)\b/.test(trimmed) ||
          /frontend\/src/.test(trimmed) ||
          /backend\/src/.test(trimmed)
        ) {
          violations.push(`${path.relative(SRC_ROOT, file)}:${idx + 1}: ${trimmed}`);
        }
      });
    }

    assert.deepEqual(violations, []);
  });

  it('4. Exposes real fixtures only under @bethesda/music-core/fixtures/node and validates audio signatures cleanly', () => {
    assert.ok(fs.existsSync(REAL_FIXTURE_PATHS.VALID_FULL_SCORE_MUSICXML));
    const xml = loadRealFixture(REAL_FIXTURE_PATHS.VALID_FULL_SCORE_MUSICXML);
    assert.ok(xml.includes('<score-partwise'));

    const notAudio = inspectAudioSignature(new TextEncoder().encode('<html>not mp3</html>'));
    assert.equal(notAudio.valid, false);
    assert.equal(notAudio.format, null);
  });
});
