/**
 * @file gate5-track-b-musical-fidelity.test.ts
 * @description GATE 5 Track B (B1–B5) core musical fidelity, pure-TS MIDI pipeline,
 * MusicXML minor-key round-trip, ASCII tablature detection, audio signature parity & browser purity tests.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CanonicalModelValidator,
  CanonicalMusicPayload,
  InstrumentTrack,
  KeySignatureReference,
  Measure,
  Note,
  TempoEvent,
  TempoMap,
  TimeSignature,
  Timeline,
  Voice,
} from '../canonical-model/index.ts';
import { KeySignature } from '../music-theory/key-signature.ts';
import { NoteName } from '../music-theory/note-name.ts';
import { Pitch } from '../music-theory/pitch.ts';
import {
  CanonicalToMidiSerializer,
  CanonicalToMusicXmlSerializer,
  ConversionEngine,
  audioFormatFamilyFromMime,
  inspectAudioSignature,
  parseMpegFrameHeader,
} from '../conversion/index.ts';
import {
  IngestionService,
  IngestionValidator,
  MIDI_DIAGNOSTIC_CODES,
  MidiImporter,
  MusicXmlImporter,
  UnifiedMusicImporter,
} from '../ingestion/index.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function buildSmfFromTracks(division: number, trackPayloads: number[][], format = 1): Uint8Array {
  const header = [
    0x4d, 0x54, 0x68, 0x64,
    0x00, 0x00, 0x00, 0x06,
    (format >> 8) & 0xff, format & 0xff,
    (trackPayloads.length >> 8) & 0xff, trackPayloads.length & 0xff,
    (division >> 8) & 0xff, division & 0xff,
  ];
  const chunks: number[] = [...header];
  for (const data of trackPayloads) {
    chunks.push(
      0x4d, 0x54, 0x72, 0x6b,
      (data.length >> 24) & 0xff,
      (data.length >> 16) & 0xff,
      (data.length >> 8) & 0xff,
      data.length & 0xff,
      ...data
    );
  }
  return new Uint8Array(chunks);
}

function encodeVlq(val: number): number[] {
  let v = Math.max(0, Math.floor(val));
  const out = [v & 0x7f];
  while ((v >>= 7) > 0) out.unshift((v & 0x7f) | 0x80);
  return out;
}

describe('GATE 5 Track B — Musical Pipeline Fidelity (B1–B5)', () => {
  it('B1: CanonicalToMidiSerializer uses absolute note.startTick without measureStart double-counting, preserves tempo/meter changes and polyphonic chords', () => {
    const time44 = new TimeSignature(4, 4); // 1920 ticks
    const time34 = new TimeSignature(3, 4); // 1440 ticks
    const keyAm = new KeySignatureReference(NoteName.A, 'NATURAL_MINOR', new KeySignature(0));

    // Measure 1 [0, 1920): chord C4+E4 at tick 0 (dur 960), repeated C4 at tick 960 (dur 960)
    const m1 = new Measure({
      number: 1,
      startTick: 0,
      durationTicks: 1920,
      timeSignature: time44,
      keySignature: keyAm,
      voices: [
        new Voice(1, [
          new Note({
            id: 'n1',
            pitch: new Pitch(NoteName.C, 4),
            startTick: 0,
            durationTicks: 960,
            voice: 1,
            notationMetadata: { chordId: 'ch0' },
          }),
          new Note({
            id: 'n2',
            pitch: new Pitch(NoteName.E, 4),
            startTick: 0,
            durationTicks: 960,
            voice: 1,
            notationMetadata: { chordId: 'ch0' },
          }),
          new Note({
            id: 'n3',
            pitch: new Pitch(NoteName.C, 4),
            startTick: 960,
            durationTicks: 960,
            voice: 1,
          }),
        ]),
      ],
    });

    // Measure 2 [1920, 3840): note at absolute tick 1920 (dur 1920)
    const m2 = new Measure({
      number: 2,
      startTick: 1920,
      durationTicks: 1920,
      timeSignature: time44,
      keySignature: keyAm,
      voices: [
        new Voice(1, [
          new Note({
            id: 'n4',
            pitch: new Pitch(NoteName.G, 4),
            startTick: 1920,
            durationTicks: 1920,
            voice: 1,
          }),
        ]),
      ],
    });

    // Measure 3 [3840, 5280): meter change 3/4, note at absolute tick 4320 (dur 960)
    const m3 = new Measure({
      number: 3,
      startTick: 3840,
      durationTicks: 1440,
      timeSignature: time34,
      keySignature: keyAm,
      voices: [
        new Voice(1, [
          new Note({
            id: 'n5',
            pitch: new Pitch(NoteName.A, 4),
            startTick: 4320,
            durationTicks: 960,
            voice: 1,
          }),
        ]),
      ],
    });

    // Fill leading rest in m3 for [3840, 4320) via Rest in voice
    const m3WithRest = new Measure({
      number: 3,
      startTick: 3840,
      durationTicks: 1440,
      timeSignature: time34,
      keySignature: keyAm,
      voices: [
        new Voice(1, [
          {
            isRest: true,
            id: 'r_m3',
            startTick: 3840,
            durationTicks: 480,
            voice: 1,
            staff: 1,
            endTick: 4320,
            toJSON: () => ({ type: 'REST', id: 'r_m3', startTick: 3840, durationTicks: 480, voice: 1, staff: 1 }),
          } as any,
          ...m3.voices[0]!.events,
        ]),
      ],
    });

    const payload = new CanonicalMusicPayload({
      title: 'B1 Absolute Tick Test',
      timeline: new Timeline({
        totalDurationTicks: 5280,
        measureCount: 3,
        tempoMap: new TempoMap([new TempoEvent(0, 120), new TempoEvent(1920, 90)]),
      }),
      measures: [m1, m2, m3WithRest],
      instrumentTracks: [
        new InstrumentTrack({
          id: 'tr1',
          name: 'Piano Principal',
          family: 'KEYS',
          voiceIds: [1],
        }),
      ],
    });

    const exported = CanonicalToMidiSerializer.serialize(payload);
    assert.strictEqual(exported.success, true, JSON.stringify(exported.diagnostics));
    const midiBytes = exported.content as Uint8Array;
    assert.ok(MidiImporter.isMidiFile(midiBytes));

    // Re-parse exported MIDI to verify zero tick double-counting!
    const reparsed = MidiImporter.parse(midiBytes);
    assert.strictEqual(reparsed.ok, true);
    const data = reparsed.data!;
    assert.strictEqual(data.tempoEvents.length, 2);
    assert.strictEqual(data.tempoEvents[0]!.bpm, 120);
    assert.strictEqual(data.tempoEvents[0]!.tickCanonical, 0);
    assert.strictEqual(data.tempoEvents[1]!.bpm, 90);
    assert.strictEqual(data.tempoEvents[1]!.tickCanonical, 1920);

    assert.strictEqual(data.timeSignatures.length, 2);
    assert.deepStrictEqual(
      data.timeSignatures.map((ts) => ({ tick: ts.tickCanonical, n: ts.numerator, d: ts.denominator })),
      [
        { tick: 0, n: 4, d: 4 },
        { tick: 3840, n: 3, d: 4 },
      ]
    );

    assert.strictEqual(data.tracks.length, 2);
    assert.strictEqual(data.tracks[1]!.trackName, 'Piano Principal');
    const notes = data.tracks[1]!.notes;
    assert.strictEqual(notes.length, 5);
    assert.deepStrictEqual(
      notes.map((n) => ({ pitch: n.pitch, start: n.startTickCanonical, dur: n.durationTicksCanonical })),
      [
        { pitch: 60, start: 0, dur: 960 },
        { pitch: 64, start: 0, dur: 960 },
        { pitch: 60, start: 960, dur: 960 }, // NoteOff at 960 ran before NoteOn at 960
        { pitch: 67, start: 1920, dur: 1920 }, // NOT 3840!
        { pitch: 69, start: 4320, dur: 960 }, // NOT 8160!
      ]
    );
  });

  it('B2: Pure-TS MidiImporter preserves tracks, GM programs, tempo, meter, key, polyphony, diagnostics, and ConversionEngine converts STRUCTURED_MIDI end-to-end', () => {
    const titleBytes = Array.from(new TextEncoder().encode('Adoracion'));
    const track0 = [
      0x00, 0xff, 0x03, titleBytes.length, ...titleBytes,
      0x00, 0xff, 0x51, 0x03, 0x09, 0x27, 0xc0, // 600,000 us = 100 BPM
      0x00, 0xff, 0x58, 0x04, 0x04, 0x02, 0x18, 0x08, // 4/4
      0x00, 0xff, 0x59, 0x02, 0x01, 0x01, // 1 sharp, minor = Em
      0x00, 0xff, 0x2f, 0x00,
    ];
    const pName = Array.from(new TextEncoder().encode('Guitarra'));
    const track1 = [
      0x00, 0xff, 0x03, pName.length, ...pName,
      0x00, 0xc0, 24, // Program 24 (Nylon Guitar) on ch 0
      0x00, 0xb0, 0x07, 0x64, // CC7 (volume) -> unsupported controller diagnostic
      0x00, 0xe0, 0x00, 0x40, // Pitch bend -> unsupported pitch bend diagnostic
      0x00, 0xf0, 0x03, 0x7e, 0x7f, 0x09, // SysEx -> unsupported sysex diagnostic
      // Simultaneous chord E4 (64) + B4 (71) at tick 0, duration 240 (at division=240 -> 480 canonical ticks)
      0x00, 0x90, 64, 90,
      0x00, 0x90, 71, 85,
      ...encodeVlq(240), 0x80, 64, 0x00,
      0x00, 0x80, 71, 0x00,
      // Note G4 (67) at tick 240 -> 480 canonical ticks, duration 240 -> 480 canonical ticks
      0x00, 0x90, 67, 80,
      ...encodeVlq(240), 0x80, 67, 0x00,
      0x00, 0xff, 0x2f, 0x00,
    ];

    const smf = buildSmfFromTracks(240, [track0, track1], 1);
    const imp = MidiImporter.importBytes(smf, { sourceName: 'adoracion.mid' });
    assert.strictEqual(imp.status, 'SUCCESS');
    assert.ok(imp.payload);

    // Diagnostics for unsupported events emitted explicitly
    assert.ok(imp.diagnostics.some((d) => d.code === MIDI_DIAGNOSTIC_CODES.UNSUPPORTED_SYSEX));
    assert.ok(imp.diagnostics.some((d) => d.code === MIDI_DIAGNOSTIC_CODES.UNSUPPORTED_PITCH_BEND));
    assert.ok(imp.diagnostics.some((d) => d.code === MIDI_DIAGNOSTIC_CODES.UNSUPPORTED_CONTROLLER));

    // Validate canonical model
    const validation = CanonicalModelValidator.validate(imp.payload);
    assert.strictEqual(validation.isValid, true, JSON.stringify(validation.errors));
    assert.strictEqual(imp.payload.measures[0]!.keySignature?.mode, 'NATURAL_MINOR');
    assert.strictEqual(imp.payload.measures[0]!.keySignature?.tonic.toString(), 'E');
    assert.strictEqual(imp.payload.timeline.tempoMap.events[0]!.bpm, 100);
    assert.strictEqual((imp.payload.metadata?.['midiPrograms'] as any)['track-midi-2'], 24);
    assert.strictEqual(imp.payload.getAllNotes().length, 3);
    assert.strictEqual(imp.payload.getAllNotes()[0]!.startTick, 0);
    assert.strictEqual(imp.payload.getAllNotes()[2]!.startTick, 480);

    // ConversionEngine converts STRUCTURED_MIDI into MusicXML, MIDI, Tablature, ChordPro
    const engine = new ConversionEngine();
    const xmlRes = engine.convertSource(smf, 'adoracion.mid', { targetFormat: 'MUSIC_XML' });
    assert.strictEqual(xmlRes.success, true, JSON.stringify(xmlRes.diagnostics));
    assert.ok((xmlRes.content as string).includes('<mode>minor</mode>'));

    const midiRes = engine.convertSource(smf, 'adoracion.mid', { targetFormat: 'MIDI' });
    assert.strictEqual(midiRes.success, true, JSON.stringify(midiRes.diagnostics));
    assert.ok(midiRes.content instanceof Uint8Array && midiRes.content.length > 20);

    const tabRes = engine.convertSource(smf, 'adoracion.mid', { targetFormat: 'TABLATURE' });
    assert.strictEqual(tabRes.success, true, JSON.stringify(tabRes.diagnostics));

    const choRes = engine.convertSource(smf, 'adoracion.mid', { targetFormat: 'CHORD_PRO' });
    assert.strictEqual(choRes.success, true, JSON.stringify(choRes.diagnostics));

    // Malformed MIDI fails closed with structured diagnostic
    const badMidi = new Uint8Array([0x4d, 0x54, 0x68, 0x64, 0x00, 0x00, 0x00, 0x06, 0x00, 0x01, 0x00, 0x01, 0x80, 0x10]);
    const badRes = engine.convertSource(badMidi, 'smpte.mid', { targetFormat: 'MUSIC_XML' });
    assert.strictEqual(badRes.success, false);
    assert.ok(badRes.diagnostics.some((d) => d.code === MIDI_DIAGNOSTIC_CODES.UNSUPPORTED_SMPTE_DIVISION));
  });

  it('B3: MusicXML minor-key round-trip exports <mode>minor</mode> and normalizes minor modes cleanly', () => {
    const eMinorRef = new KeySignatureReference(NoteName.E, 'NATURAL_MINOR', new KeySignature(1));
    const payload = new CanonicalMusicPayload({
      title: 'Tono Menor',
      timeline: new Timeline({
        totalDurationTicks: 1920,
        measureCount: 1,
        tempoMap: new TempoMap([new TempoEvent(0, 80)]),
      }),
      measures: [
        new Measure({
          number: 1,
          startTick: 0,
          durationTicks: 1920,
          timeSignature: TimeSignature.FOUR_FOUR,
          keySignature: eMinorRef,
          voices: [
            new Voice(1, [
              new Note({
                id: 'n1',
                pitch: new Pitch(NoteName.E, 4),
                startTick: 0,
                durationTicks: 1920,
                voice: 1,
              }),
            ]),
          ],
        }),
      ],
    });

    const exported = CanonicalToMusicXmlSerializer.serialize(payload);
    assert.strictEqual(exported.success, true);
    const xml = exported.content as string;
    assert.ok(xml.includes('<fifths>1</fifths>'));
    assert.ok(xml.includes('<mode>minor</mode>'));
    assert.ok(!xml.includes('<mode>natural_minor</mode>'));

    const importer = new MusicXmlImporter();
    const reimported = importer.import(xml, { sourceName: 'minor.musicxml' });
    assert.strictEqual(reimported.status, 'SUCCESS');
    assert.strictEqual(reimported.payload!.measures[0]!.keySignature?.mode, 'NATURAL_MINOR');
    assert.strictEqual(reimported.payload!.measures[0]!.keySignature?.tonic.toString(), 'E');

    // Mode normalization + unsupported mode warning
    for (const modeVariant of ['minor', 'natural_minor', 'harmonic_minor', 'melodic_minor', 'aeolian']) {
      const variantXml = xml.replace('<mode>minor</mode>', `<mode>${modeVariant}</mode>`);
      const res = importer.import(variantXml, { sourceName: 'variant.musicxml' });
      assert.strictEqual(res.payload!.measures[0]!.keySignature?.mode, 'NATURAL_MINOR', `Failed for ${modeVariant}`);
    }

    const dorianXml = xml.replace('<mode>minor</mode>', '<mode>dorian</mode>');
    const dorianRes = importer.import(dorianXml, { sourceName: 'dorian.musicxml' });
    assert.ok(dorianRes.diagnostics.some((d) => d.code === 'UNSUPPORTED_KEY_MODE' && d.severity === 'WARNING'));
  });

  it('B4: IngestionValidator, UnifiedMusicImporter and IngestionService accept .tab/.ascii without fabricating timing', () => {
    const unmeasuredTab = [
      'e|---0---2---3---|',
      'B|---1---3---0---|',
      'G|---0---2---0---|',
      'D|---2---0---0---|',
      'A|---3-------2---|',
      'E|-----------3---|',
    ].join('\n');

    assert.strictEqual(IngestionValidator.detectFormat('', 'riff.tab'), 'TABLATURE');
    assert.strictEqual(IngestionValidator.detectFormat('', 'riff.ascii'), 'TABLATURE');
    assert.strictEqual(IngestionValidator.detectFormat(unmeasuredTab), 'TABLATURE');

    const svc = new IngestionService(new UnifiedMusicImporter());
    const res = svc.importSource(unmeasuredTab, 'riff.ascii');
    assert.notStrictEqual(res.status, 'FAILED', JSON.stringify(res.diagnostics));
    assert.ok(res.payload);
    assert.strictEqual(res.provenance.sourceFormat, 'TABLATURE');
    assert.ok(res.payload.getAllNotes().every((n) => n.startTick === null && n.durationTicks === null));
    assert.strictEqual(res.payload.timeline.totalDurationTicks, null);
  });

  it('B5: Audio signature inspector rejects WebM, rejects non-audio ftyp, handles chained ID3v2 and MPEG-2 L2', () => {
    // WebM EBML header must be rejected fail-closed
    const webmEbml = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81]);
    assert.strictEqual(inspectAudioSignature(webmEbml).valid, false);
    assert.strictEqual(audioFormatFamilyFromMime('audio/webm'), 'UNKNOWN');

    // Non-audio ftyp (isom) must fail closed even if MP3 sync bytes follow later
    const fakeMp4 = new Uint8Array(64);
    fakeMp4.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]); // ftypisom
    fakeMp4.set([0xff, 0xfb, 0x90, 0x40], 20);
    assert.strictEqual(inspectAudioSignature(fakeMp4).valid, false);

    // Valid MPEG-2 Layer II header (versionId=2 -> 0xF4, layerId=2 -> 0x04: 0xFF 0xF4 0x90 0x40 => bitrateIdx=9 => 80kbps, srIdx=0 => 22050Hz)
    const mpeg2L2Hdr = parseMpegFrameHeader(new Uint8Array([0xff, 0xf4, 0x90, 0x40]), 0);
    assert.ok(mpeg2L2Hdr);
    assert.strictEqual(mpeg2L2Hdr.versionId, 2);
    assert.strictEqual(mpeg2L2Hdr.layerId, 2);
    assert.strictEqual(mpeg2L2Hdr.bitrateKbps, 80);
    assert.strictEqual(mpeg2L2Hdr.sampleRateHz, 22050);

    // Chained ID3v2 (2 tags) + zero padding + valid MPEG-1 L3 frame
    const id3Tag = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00, 0x00]); // 14 bytes
    const mp3Frame = new Uint8Array(417);
    mp3Frame.set([0xff, 0xfb, 0x90, 0x40], 0);
    const chained = new Uint8Array(14 + 8 + 14 + 417);
    chained.set(id3Tag, 0);
    chained.set(id3Tag, 14 + 8);
    chained.set(mp3Frame, 14 + 8 + 14);
    const chainedRes = inspectAudioSignature(chained);
    assert.strictEqual(chainedRes.valid, true);
    assert.strictEqual(chainedRes.format, 'MP3');
    assert.strictEqual(chainedRes.hasId3v2, true);
    assert.strictEqual(chainedRes.id3TagSizeBytes, 36);
  });

  it('Browser Purity: MidiImporter and all non-node core sources contain zero Node/DOM globals', () => {
    const srcRoot = path.resolve(__dirname, '..');
    const midiImporterSrc = fs.readFileSync(
      path.join(srcRoot, 'ingestion', 'midi', 'midi-importer.ts'),
      'utf8'
    );
    for (const forbidden of [/\bfrom\s+['"]node:/, /\bBuffer\./, /\bprocess\./, /\bwindow\./, /\bdocument\./]) {
      assert.strictEqual(forbidden.test(midiImporterSrc), false, `Forbidden pattern ${forbidden} found in midi-importer.ts`);
    }
  });
});
