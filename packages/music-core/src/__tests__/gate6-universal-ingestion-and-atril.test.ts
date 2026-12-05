/**
 * @file gate6-universal-ingestion-and-atril.test.ts
 * @description GATE 6 Core Verification:
 * - Track A: Centralized SUPPORTED_FORMAT_REGISTRY, binary-safe MidiImporter + IngestionService.importBinarySource,
 *   TxtLyricsImporter section handling without ChordPro misdetection, honest PDF/Image OMR deferral.
 * - Multi-Part MusicXML serialization & round-trip import with per-instrument ProjectionService filtering.
 * - StandFormatCapabilityResolver & DerivedMusicalView unalignedLyrics propagation across reading modes.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CanonicalMusicPayload,
  InstrumentTrack,
  Measure,
  Note,
  Rest,
  Section,
  Timeline,
  TimeSignature,
  Voice,
} from '../canonical-model/index.ts';
import { Accidental, NoteName, Pitch } from '../music-theory/index.ts';
import {
  IngestionService,
  IngestionValidator,
  MidiImporter,
  MusicXmlImporter,
  SUPPORTED_FORMAT_REGISTRY,
} from '../ingestion/index.ts';
import {
  CanonicalToMusicXmlSerializer,
  ConversionEngine,
  FormatCapabilitiesEvaluator,
} from '../conversion/index.ts';
import {
  InstrumentRegistry,
  ProjectionService,
  ViewPreference,
} from '../projection/index.ts';
import { StandFormatCapabilityResolver } from '../capabilities/stand-format-capabilities.ts';

function buildMultiTrackSmfBytes(): Uint8Array {
  // SMF 1, 480 TPQN: Conductor (4/4, 100 BPM) + Track 1 (Guitar E4) + Track 2 (Bass E2)
  const varLen600k = [0x09, 0x27, 0xc0]; // 600,000 us = 100 BPM
  const track0 = [
    0x00, 0xff, 0x03, 0x05, 0x54, 0x65, 0x6d, 0x70, 0x6f,
    0x00, 0xff, 0x51, 0x03, ...varLen600k,
    0x00, 0xff, 0x58, 0x04, 0x04, 0x02, 0x18, 0x08,
    0x00, 0xff, 0x2f, 0x00,
  ];
  const track1 = [
    0x00, 0xff, 0x03, 0x06, 0x47, 0x75, 0x69, 0x74, 0x61, 0x72,
    0x00, 0xc0, 0x19, // GM Steel Guitar
    0x00, 0x90, 64, 90, // E4 @ 0
    0x8f, 0x00, 0x80, 64, 0x00, // off @ 1920
    0x00, 0xff, 0x2f, 0x00,
  ];
  const track2 = [
    0x00, 0xff, 0x03, 0x04, 0x42, 0x61, 0x73, 0x73,
    0x00, 0xc1, 0x21, // GM Fingered Bass
    0x00, 0x91, 40, 95, // E2 @ 0
    0x8f, 0x00, 0x81, 40, 0x00, // off @ 1920
    0x00, 0xff, 0x2f, 0x00,
  ];
  const header = [
    0x4d, 0x54, 0x68, 0x64,
    0x00, 0x00, 0x00, 0x06,
    0x00, 0x01,
    0x00, 0x03,
    0x01, 0xe0,
  ];
  const makeChunk = (tr: number[]) => {
    const l = tr.length;
    return [0x4d, 0x54, 0x72, 0x6b, (l >>> 24) & 0xff, (l >>> 16) & 0xff, (l >>> 8) & 0xff, l & 0xff, ...tr];
  };
  return new Uint8Array([...header, ...makeChunk(track0), ...makeChunk(track1), ...makeChunk(track2)]);
}

describe('GATE 6 — Universal Ingestion, Multi-Part MusicXML & Digital Atril Projection', () => {
  const registry = new InstrumentRegistry();

  it('1. Centralized format registry covers all GATE 6 formats cleanly', () => {
    const ids = new Set(SUPPORTED_FORMAT_REGISTRY.map((f) => f.id));
    for (const expected of ['MUSIC_XML', 'MIDI', 'CHORD_PRO', 'TABLATURE', 'TXT_LYRICS', 'PDF', 'IMAGE', 'AUDIO']) {
      assert.ok(ids.has(expected), `Registry missing ${expected}`);
    }
    const midiEntry = SUPPORTED_FORMAT_REGISTRY.find((f) => f.id === 'MIDI');
    assert.strictEqual(midiEntry?.isBinary, true);
  });

  it('2. Binary-safe MidiImporter & IngestionService.importBinarySource parse multi-track MIDI and reject U+FFFD text corruption', () => {
    const midiBytes = buildMultiTrackSmfBytes();
    const byteValidation = IngestionValidator.validateBytes(midiBytes, 'band_arrangement.mid');
    assert.strictEqual(byteValidation.valid, true);
    assert.strictEqual(byteValidation.format, 'MIDI');

    const service = new IngestionService();
    const res = service.importBinarySource(midiBytes, 'band_arrangement.mid');
    assert.notStrictEqual(res.status, 'FAILED', JSON.stringify(res.diagnostics));
    assert.ok(res.payload);
    assert.ok(res.payload.instrumentTracks.length >= 2);
    assert.ok(res.payload.getAllNotes().length >= 2);

    // Corrupted UTF-8 text decoding of MIDI with U+FFFD must fail cleanly
    const corruptString = 'MThd\uFFFD\uFFFDcorrupted';
    const failRes = new MidiImporter().import(corruptString, { sourceName: 'corrupt.mid' });
    assert.strictEqual(failRes.status, 'FAILED');

    // ConversionEngine handles Uint8Array MIDI cleanly
    const engine = new ConversionEngine();
    const xmlOut = engine.convertSource(midiBytes, 'band_arrangement.mid', { targetFormat: 'MUSIC_XML' });
    assert.strictEqual(xmlOut.success, true);
    assert.ok(String(xmlOut.content).includes('<score-partwise'));
  });

  it('3. TxtLyricsImporter handles plain lyrics with [Coro]/[Final] headers without ChordPro misdetection or fabrication', () => {
    const plainLyrics = [
      'Tu Luz Me Guiará',
      '',
      '[Verso 1]',
      'Cuando todo oscurezca aquí',
      'Sé que brillas sobre mí',
      '',
      '[Coro]',
      'Tu luz me guiará por siempre',
      '',
      '[Final]',
      'Amén',
    ].join('\n');

    assert.strictEqual(IngestionValidator.detectFormat(plainLyrics, 'Tu_Luz_Me_Guiara_Letra.txt'), 'TXT_LYRICS');

    const service = new IngestionService();
    const res = service.importSource(plainLyrics, 'Tu_Luz_Me_Guiara_Letra.txt');
    assert.notStrictEqual(res.status, 'FAILED');
    assert.ok(res.payload);
    assert.strictEqual(res.provenance.sourceFormat, 'TXT_LYRICS');
    assert.strictEqual(res.payload.getAllChords().length, 0, 'No fabricated chords allowed');
    assert.strictEqual(res.payload.getAllNotes().length, 0, 'No fabricated notes allowed');
    assert.ok(res.payload.sections.some((s) => s.label === 'Coro' && s.type === 'CHORUS'));
    assert.ok(res.payload.sections.some((s) => s.label === 'Final' && s.type === 'OUTRO'));

    // Projection preserves unalignedLyrics and enables LYRICS_ONLY
    const guitar = registry.getOrThrow('acoustic_guitar');
    const caps = StandFormatCapabilityResolver.evaluateAll(res.payload, guitar);
    assert.strictEqual(caps.LYRICS_ONLY.isAvailable, true);

    const proj = ProjectionService.project(
      res.payload,
      guitar,
      new ViewPreference({
        instrumentId: 'acoustic_guitar',
        primaryRepresentation: 'LYRICS',
        secondaryRepresentations: ['SECTION_MARKERS'],
      })
    );
    assert.strictEqual(proj.status, 'SUCCESS');
    assert.ok(proj.view?.unalignedLyrics?.includes('Tu luz me guiará por siempre'));
  });

  it('4. Multi-part MusicXML serialization, round-trip import, and per-instrument ProjectionService filtering', () => {
    const timeline = new Timeline({
      tpqn: 480,
      measureCount: 1,
      totalDurationTicks: 1920,
    });
    const bassPitch = new Pitch(new NoteName('E', Accidental.NATURAL), 2);
    const guitarPitch = new Pitch(new NoteName('B', Accidental.NATURAL), 3);

    const guitarVoice = new Voice(1, [
      new Note({ id: 'g1', pitch: guitarPitch, startTick: 0, durationTicks: 960, voice: 1, staff: 1 }),
      new Rest({ id: 'gr1', startTick: 960, durationTicks: 960, voice: 1, staff: 1 }),
    ]);
    const bassVoice = new Voice(2, [
      new Note({ id: 'b1', pitch: bassPitch, startTick: 0, durationTicks: 1920, voice: 2, staff: 1 }),
    ]);

    const payload = new CanonicalMusicPayload({
      title: 'Arreglo Multipista',
      timeline,
      sections: [
        new Section({ id: 's1', type: 'VERSE', label: 'Verso 1', startMeasure: 1, measureCount: 1, startTick: 0, durationTicks: 1920 }),
      ],
      measures: [
        new Measure({
          number: 1,
          startTick: 0,
          durationTicks: 1920,
          timeSignature: new TimeSignature(4, 4),
          voices: [guitarVoice, bassVoice],
        }),
      ],
      instrumentTracks: [
        new InstrumentTrack({ id: 'track_guitar', name: 'Guitarra', family: 'GUITAR', clef: 'TREBLE', voiceIds: [1] }),
        new InstrumentTrack({ id: 'track_bass', name: 'Bajo Eléctrico', family: 'BASS', clef: 'BASS', voiceIds: [2] }),
      ],
    });

    const exported = CanonicalToMusicXmlSerializer.serialize(payload);
    const xmlStr = String(exported.content);
    assert.ok(xmlStr.includes('<score-part id="P1">'));
    assert.ok(xmlStr.includes('<score-part id="P2">'));
    assert.ok(xmlStr.includes('<sign>F</sign>'));

    const roundTrip = new MusicXmlImporter().import(xmlStr, { sourceName: 'arreglo.musicxml' });
    assert.notStrictEqual(roundTrip.status, 'FAILED', JSON.stringify(roundTrip.diagnostics));
    assert.ok(roundTrip.payload);
    assert.strictEqual(roundTrip.payload.instrumentTracks.length, 2);

    // Filter projection for BASS -> returns only the bass voice note (E2)
    const bassProfile = registry.getOrThrow('bass');
    const bassProj = ProjectionService.project(
      roundTrip.payload,
      bassProfile,
      new ViewPreference({
        instrumentId: 'bass',
        primaryRepresentation: 'STANDARD_NOTATION',
        secondaryRepresentations: ['TABLATURE'],
      })
    );
    assert.strictEqual(bassProj.status, 'SUCCESS');
    const bassNotes = bassProj.view!.getAllNotes();
    assert.strictEqual(bassNotes.length, 1);
    assert.strictEqual(bassNotes[0]!.canonicalPitch.octave, 2);
  });

  it('5. Handles unalignedLyrics as string[] and .tab files containing bracketed chord hints', () => {
    const detected = FormatCapabilitiesEvaluator.detectSourceCategory(
      'intro_riff.tab',
      '[Am]\ne|---0---1---|\nB|---1---3---|'
    );
    assert.strictEqual(detected, 'TABLATURE_ASCII');

    const timeline = new Timeline({ tpqn: 480, measureCount: 1, totalDurationTicks: 1920 });
    const arrayLyricsPayload = new CanonicalMusicPayload({
      title: 'Letra En Arreglo',
      timeline,
      sections: [],
      measures: [
        new Measure({
          number: 1,
          startTick: 0,
          durationTicks: 1920,
          timeSignature: new TimeSignature(4, 4),
        }),
      ],
      instrumentTracks: [],
      metadata: {
        unalignedLyrics: ['Santo eres Señor', 'Digno de adoración'],
        lyricAlignmentStatus: 'UNALIGNED',
      },
    });

    const vocal = registry.getOrThrow('lead_vocal');
    const caps = StandFormatCapabilityResolver.evaluateAll(arrayLyricsPayload, vocal);
    assert.strictEqual(caps.LYRICS_ONLY.isAvailable, true);

    const proj = ProjectionService.project(
      arrayLyricsPayload,
      vocal,
      new ViewPreference({ instrumentId: 'lead_vocal', primaryRepresentation: 'LYRICS' })
    );
    assert.strictEqual(proj.status, 'SUCCESS');
    assert.ok(proj.view?.unalignedLyrics?.includes('Digno de adoración'));
  });
});
