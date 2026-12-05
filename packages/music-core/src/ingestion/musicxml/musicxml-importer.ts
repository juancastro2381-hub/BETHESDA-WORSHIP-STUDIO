/**
 * @file musicxml-importer.ts
 * @description Importador determinista de MusicXML 4.0 hacia CanonicalMusicPayload.
 * Normaliza divisions a 480 TPQN, preserva polifonía de voces, acordes, ligaduras y sílabas líricas.
 */

import { CanonicalMusicPayload } from '../../canonical-model/canonical-music-payload.ts';
import { ChordEvent } from '../../canonical-model/chord-event.ts';
import { InstrumentTrack } from '../../canonical-model/instrument-track.ts';
import { KeySignatureReference } from '../../canonical-model/key-signature-reference.ts';
import { LyricSyllable } from '../../canonical-model/lyric-syllable.ts';
import { Measure } from '../../canonical-model/measure.ts';
import { Note, Rest, Voice } from '../../canonical-model/musical-event.ts';
import { Section } from '../../canonical-model/section.ts';
import { TempoEvent, TempoMap } from '../../canonical-model/tempo-map.ts';
import { Timeline } from '../../canonical-model/timeline.ts';
import { TimeSignature } from '../../canonical-model/time-signature.ts';
import {
  type ArticulationType,
  CANONICAL_TPQN,
  type ClefType,
  type DynamicMarking,
  type InstrumentFamily,
  type SectionType,
  type StemDirection,
  type TieType,
} from '../../canonical-model/types.ts';
import { CanonicalModelValidator } from '../../canonical-model/validator.ts';
import { Accidental } from '../../music-theory/accidental.ts';
import { Chord } from '../../music-theory/chord.ts';
import { KeySignature } from '../../music-theory/key-signature.ts';
import { type BaseNoteLetter, NoteName } from '../../music-theory/note-name.ts';
import { Pitch } from '../../music-theory/pitch.ts';
import { DiagnosticCollector } from '../diagnostics.ts';
import { IngestionResult, type MusicImporter } from '../importer-contract.ts';
import { ProvenanceManager } from '../provenance.ts';
import { type ImportOptions } from '../types.ts';
import { XmlElement, XmlParser } from '../xml/xml-parser.ts';

export class MusicXmlImporter implements MusicImporter {
  public readonly format = 'MUSIC_XML' as const;
  public readonly name = 'Bethesda MusicXML 4.0 Importer';
  public readonly version = '1.0.0';

  public canHandle(source: string, filename?: string): boolean {
    if (filename) {
      const lower = filename.toLowerCase();
      if (lower.endsWith('.xml') || lower.endsWith('.musicxml')) {
        return true;
      }
    }
    const trimmed = source.trim();
    return (
      trimmed.includes('<score-partwise') ||
      trimmed.includes('<score-timewise') ||
      (trimmed.includes('<?xml') && trimmed.includes('<part-list'))
    );
  }

  public import(source: string, options?: ImportOptions): IngestionResult {
    const diagnostics = new DiagnosticCollector();
    const provenance = ProvenanceManager.create({
      sourceFormat: this.format,
      sourceName: options?.sourceName,
      importer: this.name,
      importerVersion: this.version,
      rawContent: source,
    });

    try {
      const root = XmlParser.parse(source);
      if (root.name !== 'score-partwise' && root.name !== 'score-timewise') {
        diagnostics.addError(
          'INVALID_ROOT_ELEMENT',
          `Elemento raíz no reconocido: <${root.name}>. Se esperaba <score-partwise> o <score-timewise>.`
        );
        return new IngestionResult({
          status: 'FAILED',
          provenance,
          diagnostics: [...diagnostics.diagnostics],
        });
      }

      // 1. Extraer Título y Metadatos de la Obra
      let title =
        root.child('work')?.childText('work-title') ??
        root.childText('movement-title') ??
        options?.sourceName?.replace(/\.[^.]+$/, '') ??
        'Sin Título';

      // 2. Extraer Pistas Instrumentales desde <part-list>
      const partListEl = root.child('part-list');
      const instrumentTracks: InstrumentTrack[] = [];
      const partMap = new Map<string, { name: string; trackId: string }>();

      if (partListEl) {
        let trackIdx = 1;
        for (const sp of partListEl.childrenNamed('score-part')) {
          const partId = sp.attr('id') ?? `P${trackIdx}`;
          const partName = sp.childText('part-name') ?? `Instrumento ${trackIdx}`;
          const trackId = `track_${partId.toLowerCase().replace(/[^a-z0-9_]/g, '_')}`;

          partMap.set(partId, { name: partName, trackId });

          instrumentTracks.push(
            new InstrumentTrack({
              id: trackId,
              name: partName,
              family: this.deduceFamilyFromName(partName),
              voiceIds: [trackIdx], // Por defecto voz correspondiente
            })
          );
          trackIdx++;
        }
      }

      if (instrumentTracks.length === 0) {
        instrumentTracks.push(
          new InstrumentTrack({
            id: 'track_default',
            name: 'Pista Principal',
            family: 'OTHER',
            voiceIds: [1],
          })
        );
      }

      // 3. Procesar Partes y Compases
      // MusicXML normalmente tiene <part id="..."> con <measure number="...">
      const parts = root.childrenNamed('part');
      if (parts.length === 0) {
        diagnostics.addError('MISSING_PARTS', 'No se encontraron elementos <part> en el documento MusicXML.');
        return new IngestionResult({
          status: 'FAILED',
          provenance,
          diagnostics: [...diagnostics.diagnostics],
        });
      }

      // Usamos la primera parte para establecer la estructura primaria de compases y métrica
      const primaryPart = parts[0]!;
      const rawMeasures = primaryPart.childrenNamed('measure');
      if (rawMeasures.length === 0) {
        diagnostics.addError('MISSING_MEASURES', 'La parte principal no contiene elementos <measure>.');
        return new IngestionResult({
          status: 'FAILED',
          provenance,
          diagnostics: [...diagnostics.diagnostics],
        });
      }

      let activeDivisions = 1;
      let activeTimeSignature: TimeSignature | null = null;
      let activeKeySigRef: KeySignatureReference | null = null;
      let hasAnyDeclaredTimeSignature = false;
      let hasAnyDeclaredKeySignature = false;
      const tempoEvents: TempoEvent[] = [];
      const sections: Section[] = [];
      const canonicalMeasures: Measure[] = [];

      let currentMeasureStartTick: number | null = 0;
      let lyricSequence = 1;

      for (let mIdx = 0; mIdx < rawMeasures.length; mIdx++) {
        const mEl = rawMeasures[mIdx]!;
        const measureNum = mIdx + 1; // Forzar secuencia 1..N

        // Leer <attributes> si existen
        const attrsEl = mEl.child('attributes');
        if (attrsEl) {
          // divisions
          const div = attrsEl.childInt('divisions');
          if (div !== undefined && div > 0) {
            activeDivisions = div;
          }

          // time
          const timeEl = attrsEl.child('time');
          if (timeEl) {
            const beats = timeEl.childInt('beats');
            const beatType = timeEl.childInt('beat-type');
            if (beats && beatType) {
              try {
                activeTimeSignature = new TimeSignature(beats, beatType);
                hasAnyDeclaredTimeSignature = true;
              } catch (err) {
                diagnostics.addWarning(
                  'INVALID_TIME_SIGNATURE',
                  `Métrica inválida en compás ${measureNum}: ${beats}/${beatType}. Se preserva como no resuelta.`,
                  { measureNumber: measureNum }
                );
              }
            }
          }

          // key
          const keyEl = attrsEl.child('key');
          if (keyEl) {
            const fifths = keyEl.childInt('fifths') ?? 0;
            const rawMode = keyEl.childText('mode')?.trim().toLowerCase();
            let mode: 'MAJOR' | 'NATURAL_MINOR' = 'MAJOR';
            if (
              rawMode === 'minor' ||
              rawMode === 'natural_minor' ||
              rawMode === 'harmonic_minor' ||
              rawMode === 'melodic_minor' ||
              rawMode === 'aeolian'
            ) {
              mode = 'NATURAL_MINOR';
            } else if (!rawMode || rawMode === 'major' || rawMode === 'ionian') {
              mode = 'MAJOR';
            } else {
              diagnostics.addWarning(
                'UNSUPPORTED_KEY_MODE',
                `Modo de armadura MusicXML no soportado ('${rawMode}') en compás ${measureNum}. Se normaliza a 'MAJOR'.`,
                { measureNumber: measureNum }
              );
            }
            try {
              const keySig = new KeySignature(fifths);
              const tonic = this.deduceTonicFromFifths(fifths, mode === 'MAJOR');
              activeKeySigRef = new KeySignatureReference(tonic, mode, keySig);
              hasAnyDeclaredKeySignature = true;
            } catch (err) {
              diagnostics.addWarning(
                'INVALID_KEY_SIGNATURE',
                `Armadura inválida en compás ${measureNum} (fifths: ${fifths}). Se preserva como no resuelta.`,
                { measureNumber: measureNum }
              );
            }
          }
        }

        // Calcular duración canónica del compás (CERO ASUNCIÓN DE 1920 / 4/4 CUANDO NO HAY MÉTRICA)
        let calculatedDurationTicks: number | null = null;
        if (activeTimeSignature) {
          calculatedDurationTicks = activeTimeSignature.calculateMeasureDurationTicks();
        } else {
          // Pre-calcular duración a partir del contenido real de las notas y desplazamientos
          let curTick = 0;
          let maxTick = 0;
          for (const ch of mEl.children) {
            if (ch.name === 'note') {
              const isChord = ch.child('chord') !== undefined;
              const durDiv = ch.childInt('duration') ?? 0;
              const durTicks = activeDivisions > 0 ? Math.round((durDiv * CANONICAL_TPQN) / activeDivisions) : 0;
              if (!isChord && durTicks > 0) {
                curTick += durTicks;
                if (curTick > maxTick) maxTick = curTick;
              }
            } else if (ch.name === 'forward') {
              const durDiv = ch.childInt('duration') ?? 0;
              const durTicks = activeDivisions > 0 ? Math.round((durDiv * CANONICAL_TPQN) / activeDivisions) : 0;
              curTick += durTicks;
              if (curTick > maxTick) maxTick = curTick;
            } else if (ch.name === 'backup') {
              const durDiv = ch.childInt('duration') ?? 0;
              const durTicks = activeDivisions > 0 ? Math.round((durDiv * CANONICAL_TPQN) / activeDivisions) : 0;
              curTick = Math.max(0, curTick - durTicks);
            }
          }
          if (maxTick > 0) {
            calculatedDurationTicks = maxTick;
          } else {
            calculatedDurationTicks = null;
            diagnostics.addWarning(
              'UNRESOLVED_MEASURE_DURATION',
              `Compás ${measureNum}: Compás sin métrica declarada y sin eventos temporales válidos; la duración se preserva como no resuelta (null) sin fabricar 480 ticks.`,
              { measureNumber: measureNum }
            );
          }
        }
        const measureDurationTicks = calculatedDurationTicks;

        // Leer <direction> para tempos y secciones
        for (const dir of mEl.childrenNamed('direction')) {
          // Tempo desde <sound tempo="..."> o <direction-type><metronome><per-minute>
          const soundEl = dir.child('sound');
          if (soundEl) {
            const tempoAttr = soundEl.attr('tempo');
            if (tempoAttr) {
              const parsedBpm = parseFloat(tempoAttr);
              if (parsedBpm > 0) {
                tempoEvents.push(new TempoEvent(currentMeasureStartTick ?? 0, parsedBpm));
              }
            }
          }

          const dirType = dir.child('direction-type');
          const metronomeEl = dirType?.child('metronome');
          if (metronomeEl) {
            const perMinText = metronomeEl.childText('per-minute');
            if (perMinText) {
              const parsedBpm = parseFloat(perMinText);
              if (parsedBpm > 0 && !tempoEvents.some((t) => t.tick === (currentMeasureStartTick ?? 0))) {
                tempoEvents.push(new TempoEvent(currentMeasureStartTick ?? 0, parsedBpm));
              }
            }
          }

          // Marcadores de ensayo / secciones (rehearsal o words explícitamente reconocidos como sección)
          const rehearsalOnly = dirType?.childText('rehearsal')?.trim();
          const wordsText = dirType?.childText('words')?.trim();
          const candidateSectionLabel =
            rehearsalOnly ||
            (wordsText && this.isExplicitSectionLabel(wordsText) ? wordsText : undefined);

          if (candidateSectionLabel) {
            const sectionType = this.deduceSectionType(candidateSectionLabel);
            sections.push(
              new Section({
                id: `sec_${measureNum}_${sectionType.toLowerCase()}`,
                type: sectionType,
                label: candidateSectionLabel,
                startMeasure: measureNum,
                measureCount: 1, // Se actualizará al final
                startTick: currentMeasureStartTick,
                durationTicks: measureDurationTicks,
              })
            );
          }
        }

        // Procesar Voces, Notas, Silencios, Acordes y Lírica
        const voiceEventsMap = new Map<number, (Note | Rest)[]>();
        const chordEvents: ChordEvent[] = [];
        const lyricSyllables: LyricSyllable[] = [];

        let currentTickInMeasure = 0;
        let lastNoteTick = 0;
        let noteCounterInMeasure = 1;

        for (const child of mEl.children) {
          if (child.name === 'note') {
            const isRest = child.child('rest') !== undefined;
            const isChord = child.child('chord') !== undefined;
            const voiceId = child.childInt('voice') ?? 1;
            const staffId = child.childInt('staff') ?? 1;

            const noteStartTick = isChord ? lastNoteTick : (currentMeasureStartTick ?? 0) + currentTickInMeasure;

            if (isRest) {
              const durationEl = child.child('duration');
              const durationDiv = child.childInt('duration') ?? 0;
              if (durationEl === undefined) {
                diagnostics.addWarning(
                  'UNRESOLVED_NOTE_DURATION',
                  `Compás ${measureNum}, voz ${voiceId}: Silencio carece de elemento <duration>. Se omite el evento para evitar inventar duración.`,
                  { measureNumber: measureNum, voiceId }
                );
                diagnostics.addWarning(
                  'MISSING_REST_DURATION',
                  `Compás ${measureNum}, voz ${voiceId}: Silencio carece de elemento <duration>. Se omite el evento para evitar inventar duración.`,
                  { measureNumber: measureNum, voiceId }
                );
                continue;
              }
              if (durationDiv <= 0) {
                diagnostics.addWarning(
                  'UNRESOLVED_NOTE_DURATION',
                  `Compás ${measureNum}, voz ${voiceId}: Duración de silencio inválida (${durationDiv}). Se omite el evento.`,
                  { measureNumber: measureNum, voiceId }
                );
                diagnostics.addWarning(
                  'INVALID_REST_DURATION',
                  `Compás ${measureNum}, voz ${voiceId}: Duración de silencio inválida (${durationDiv}). Se omite el evento.`,
                  { measureNumber: measureNum, voiceId }
                );
                continue;
              }
              const durationTicks = Math.round((durationDiv * CANONICAL_TPQN) / activeDivisions);
              if (durationTicks <= 0) {
                diagnostics.addWarning(
                  'UNRESOLVED_NOTE_DURATION',
                  `Compás ${measureNum}, voz ${voiceId}: Duración calculada en ticks es 0. Se omite el evento.`,
                  { measureNumber: measureNum, voiceId }
                );
                diagnostics.addWarning(
                  'INVALID_REST_DURATION',
                  `Compás ${measureNum}, voz ${voiceId}: Duración calculada en ticks es 0. Se omite el evento.`,
                  { measureNumber: measureNum, voiceId }
                );
                continue;
              }

              const restId = `r_m${measureNum}_v${voiceId}_${noteCounterInMeasure++}`;
              const rest = new Rest({
                id: restId,
                startTick: noteStartTick,
                durationTicks,
                voice: voiceId,
                staff: staffId,
              });

              if (!voiceEventsMap.has(voiceId)) voiceEventsMap.set(voiceId, []);
              voiceEventsMap.get(voiceId)?.push(rest);

              if (!isChord) {
                lastNoteTick = noteStartTick;
                currentTickInMeasure += durationTicks;
              }
              continue;
            }

            // Es una Nota (melódica/armónica): CERO INVENCIÓN DE ALTURA, OCTAVA O DURACIÓN
            const pitchEl = child.child('pitch');
            if (!pitchEl) {
              diagnostics.addWarning(
                'UNRESOLVED_NOTE_PITCH',
                `Compás ${measureNum}, voz ${voiceId}: Elemento <note> carece de elemento <pitch>. No se inventa altura 'C4'.`,
                { measureNumber: measureNum, voiceId }
              );
              diagnostics.addWarning(
                'MISSING_PITCH',
                `Compás ${measureNum}, voz ${voiceId}: Elemento <note> carece de elemento <pitch>. No se inventa altura 'C4'.`,
                { measureNumber: measureNum, voiceId }
              );
              const durDiv = child.childInt('duration') ?? 0;
              if (durDiv > 0 && !isChord) {
                const durTicks = Math.round((durDiv * CANONICAL_TPQN) / activeDivisions);
                if (durTicks > 0) currentTickInMeasure += durTicks;
              }
              continue;
            }

            const stepRaw = pitchEl.childText('step')?.trim().toUpperCase();
            if (!stepRaw) {
              diagnostics.addWarning(
                'UNRESOLVED_NOTE_PITCH',
                `Compás ${measureNum}, voz ${voiceId}: Elemento <pitch> carece de <step>. No se inventa altura 'C'.`,
                { measureNumber: measureNum, voiceId }
              );
              diagnostics.addWarning(
                'MISSING_PITCH_STEP',
                `Compás ${measureNum}, voz ${voiceId}: Elemento <pitch> carece de <step>. No se inventa altura 'C'.`,
                { measureNumber: measureNum, voiceId }
              );
              const durDiv = child.childInt('duration') ?? 0;
              if (durDiv > 0 && !isChord) {
                const durTicks = Math.round((durDiv * CANONICAL_TPQN) / activeDivisions);
                if (durTicks > 0) currentTickInMeasure += durTicks;
              }
              continue;
            }
            if (!['A', 'B', 'C', 'D', 'E', 'F', 'G'].includes(stepRaw)) {
              diagnostics.addWarning(
                'UNRESOLVED_NOTE_PITCH',
                `Compás ${measureNum}, voz ${voiceId}: Altura <step> inválida ('${stepRaw}'). No se inventa altura 'C'.`,
                { measureNumber: measureNum, voiceId }
              );
              diagnostics.addWarning(
                'INVALID_PITCH_STEP',
                `Compás ${measureNum}, voz ${voiceId}: Altura <step> inválida ('${stepRaw}'). No se inventa altura 'C'.`,
                { measureNumber: measureNum, voiceId }
              );
              const durDiv = child.childInt('duration') ?? 0;
              if (durDiv > 0 && !isChord) {
                const durTicks = Math.round((durDiv * CANONICAL_TPQN) / activeDivisions);
                if (durTicks > 0) currentTickInMeasure += durTicks;
              }
              continue;
            }
            const step = stepRaw as BaseNoteLetter;

            const octaveRaw = pitchEl.child('octave');
            if (!octaveRaw || octaveRaw.text.trim() === '') {
              diagnostics.addWarning(
                'UNRESOLVED_NOTE_OCTAVE',
                `Compás ${measureNum}, voz ${voiceId}: Elemento <pitch> carece de <octave>. No se inventa octava 4.`,
                { measureNumber: measureNum, voiceId }
              );
              diagnostics.addWarning(
                'MISSING_PITCH_OCTAVE',
                `Compás ${measureNum}, voz ${voiceId}: Elemento <pitch> carece de <octave>. No se inventa octava 4.`,
                { measureNumber: measureNum, voiceId }
              );
              const durDiv = child.childInt('duration') ?? 0;
              if (durDiv > 0 && !isChord) {
                const durTicks = Math.round((durDiv * CANONICAL_TPQN) / activeDivisions);
                if (durTicks > 0) currentTickInMeasure += durTicks;
              }
              continue;
            }
            const octave = pitchEl.childInt('octave');
            if (octave === undefined || isNaN(octave) || octave < 0 || octave > 9) {
              diagnostics.addWarning(
                'UNRESOLVED_NOTE_OCTAVE',
                `Compás ${measureNum}, voz ${voiceId}: Octava <octave> inválida ('${octaveRaw.text}'). No se inventa octava 4.`,
                { measureNumber: measureNum, voiceId }
              );
              diagnostics.addWarning(
                'INVALID_PITCH_OCTAVE',
                `Compás ${measureNum}, voz ${voiceId}: Octava <octave> inválida ('${octaveRaw.text}'). No se inventa octava 4.`,
                { measureNumber: measureNum, voiceId }
              );
              const durDiv = child.childInt('duration') ?? 0;
              if (durDiv > 0 && !isChord) {
                const durTicks = Math.round((durDiv * CANONICAL_TPQN) / activeDivisions);
                if (durTicks > 0) currentTickInMeasure += durTicks;
              }
              continue;
            }

            const durationEl = child.child('duration');
            if (!durationEl || durationEl.text.trim() === '') {
              diagnostics.addWarning(
                'UNRESOLVED_NOTE_DURATION',
                `Compás ${measureNum}, voz ${voiceId}: Nota carece de elemento <duration>. No se inventa duración artificial de 1 tick.`,
                { measureNumber: measureNum, voiceId }
              );
              diagnostics.addWarning(
                'MISSING_NOTE_DURATION',
                `Compás ${measureNum}, voz ${voiceId}: Nota carece de elemento <duration>. No se inventa duración artificial de 1 tick.`,
                { measureNumber: measureNum, voiceId }
              );
              continue;
            }
            const durationDiv = child.childInt('duration') ?? 0;
            if (durationDiv <= 0) {
              diagnostics.addWarning(
                'UNRESOLVED_NOTE_DURATION',
                `Compás ${measureNum}, voz ${voiceId}: Duración de nota inválida (${durationDiv}). No se inventa duración artificial.`,
                { measureNumber: measureNum, voiceId }
              );
              diagnostics.addWarning(
                'INVALID_NOTE_DURATION',
                `Compás ${measureNum}, voz ${voiceId}: Duración de nota inválida (${durationDiv}). No se inventa duración artificial.`,
                { measureNumber: measureNum, voiceId }
              );
              continue;
            }
            const durationTicks = Math.round((durationDiv * CANONICAL_TPQN) / activeDivisions);
            if (durationTicks <= 0) {
              diagnostics.addWarning(
                'UNRESOLVED_NOTE_DURATION',
                `Compás ${measureNum}, voz ${voiceId}: Duración calculada en ticks es 0. No se inventa duración artificial.`,
                { measureNumber: measureNum, voiceId }
              );
              diagnostics.addWarning(
                'INVALID_NOTE_DURATION',
                `Compás ${measureNum}, voz ${voiceId}: Duración calculada en ticks es 0. No se inventa duración artificial.`,
                { measureNumber: measureNum, voiceId }
              );
              continue;
            }

            const alter = pitchEl.childInt('alter') ?? 0;
            const accidental = Accidental.fromSemitones(alter);
            const noteName = new NoteName(step, accidental);
            const pitch = new Pitch(noteName, octave);

            const noteId = `n_m${measureNum}_v${voiceId}_${noteCounterInMeasure++}`;

            // Dinámicas y Articulaciones
            const notationsEl = child.child('notations');
            const articulations: ArticulationType[] = [];
            let dynamic: DynamicMarking | undefined = undefined;

            if (notationsEl) {
              const articEl = notationsEl.child('articulations');
              if (articEl) {
                if (articEl.child('accent')) articulations.push('accent');
                if (articEl.child('staccato')) articulations.push('staccato');
                if (articEl.child('tenuto')) articulations.push('tenuto');
                if (articEl.child('fermata')) articulations.push('fermata');
              }
            }

            // Ligadura (tie)
            let tie: TieType = 'NONE';
            const tieEl = child.child('tie');
            if (tieEl) {
              const tieTypeAttr = tieEl.attr('type');
              if (tieTypeAttr === 'start') tie = 'START';
              else if (tieTypeAttr === 'stop') tie = 'STOP';
            }

            const noteInit: {
              id: string;
              pitch: Pitch;
              startTick: number;
              durationTicks: number;
              voice: number;
              staff: number;
              velocity: number;
              dynamic?: DynamicMarking;
              articulations: ArticulationType[];
              tie: TieType;
            } = {
              id: noteId,
              pitch,
              startTick: noteStartTick,
              durationTicks,
              voice: voiceId,
              staff: staffId,
              velocity: 80,
              articulations,
              tie,
            };
            if (dynamic) noteInit.dynamic = dynamic;
            const note = new Note(noteInit);

            if (!voiceEventsMap.has(voiceId)) voiceEventsMap.set(voiceId, []);
            voiceEventsMap.get(voiceId)?.push(note);

            // Sílaba Lírica vinculada a la nota (soporta múltiples <lyric>, priorizando verso 1 / principal)
            const lyricElements = child.childrenNamed('lyric');
            const primaryLyricEl =
              lyricElements.find((el) => (el.attr('number') ?? '1') === '1') ?? lyricElements[0];
            if (primaryLyricEl) {
              const textParts = primaryLyricEl
                .childrenNamed('text')
                .map((t) => t.text)
                .filter((t) => t.length > 0);
              const text = textParts.length > 0 ? textParts.join(' ') : primaryLyricEl.childText('text') ?? '';
              const syllabic = primaryLyricEl.childText('syllabic')?.trim().toLowerCase();
              const isHyphenated = syllabic === 'begin' || syllabic === 'middle';

              if (text.length > 0) {
                lyricSyllables.push(
                  new LyricSyllable({
                    id: `syl_m${measureNum}_${lyricSequence}`,
                    text,
                    isHyphenated,
                    boundNoteId: noteId,
                    measureNumber: measureNum,
                    tickOffset: currentTickInMeasure,
                    sequenceNumber: lyricSequence++,
                  })
                );
              }
            }

            if (!isChord) {
              lastNoteTick = noteStartTick;
              currentTickInMeasure += durationTicks;
            }
          } else if (child.name === 'backup') {
            const dur = child.childInt('duration') ?? 0;
            const backupTicks = Math.round((dur * CANONICAL_TPQN) / activeDivisions);
            currentTickInMeasure = Math.max(0, currentTickInMeasure - backupTicks);
          } else if (child.name === 'forward') {
            const dur = child.childInt('duration') ?? 0;
            const fwdTicks = Math.round((dur * CANONICAL_TPQN) / activeDivisions);
            currentTickInMeasure += fwdTicks;
          } else if (child.name === 'harmony') {
            // Símbolo de acorde
            const chord = this.parseHarmonyElement(child);
            if (chord) {
              chordEvents.push(
                new ChordEvent({
                  id: `ch_m${measureNum}_${chordEvents.length + 1}`,
                  chord,
                  startTick: currentMeasureStartTick !== null ? currentMeasureStartTick + currentTickInMeasure : null,
                  durationTicks: measureDurationTicks !== null ? measureDurationTicks - currentTickInMeasure : null,
                  measureNumber: measureNum,
                })
              );
            }
          }
        }

        // Repeticiones y Casillas
        let repeatStart = false;
        let repeatEnd = false;
        let endingNumber: number | undefined;

        for (const barline of mEl.childrenNamed('barline')) {
          const repeat = barline.child('repeat');
          if (repeat) {
            const dir = repeat.attr('direction');
            if (dir === 'forward') repeatStart = true;
            if (dir === 'backward') repeatEnd = true;
          }
          const ending = barline.child('ending');
          if (ending) {
            const endNum = parseInt(ending.attr('number') ?? '1', 10);
            if (!isNaN(endNum)) endingNumber = endNum;
          }
        }

        // Construir Voces
        const voices: Voice[] = [];
        if (voiceEventsMap.size === 0) {
          if (measureDurationTicks !== null && currentMeasureStartTick !== null) {
            // Si no hubo eventos en voces y la duración está resuelta, crear voz con silencio de compás completo
            voices.push(
              new Voice(1, [
                new Rest({
                  id: `r_empty_m${measureNum}`,
                  startTick: currentMeasureStartTick,
                  durationTicks: measureDurationTicks,
                  voice: 1,
                }),
              ])
            );
          } else {
            voices.push(new Voice(1, []));
          }
        } else {
          for (const [voiceId, events] of voiceEventsMap.entries()) {
            voices.push(new Voice(voiceId, events));
          }
        }

        const measureInit: {
          number: number;
          timeSignature: TimeSignature | null;
          keySignature: KeySignatureReference | null;
          startTick: number | null;
          durationTicks: number | null;
          voices: Voice[];
          chords: ChordEvent[];
          lyrics: LyricSyllable[];
          repeatStart?: boolean;
          repeatEnd?: boolean;
          endingNumber?: number;
        } = {
          number: measureNum,
          timeSignature: activeTimeSignature,
          keySignature: activeKeySigRef,
          startTick: currentMeasureStartTick,
          durationTicks: measureDurationTicks,
          voices,
          chords: chordEvents,
          lyrics: lyricSyllables,
        };
        if (repeatStart) measureInit.repeatStart = true;
        if (repeatEnd) measureInit.repeatEnd = true;
        if (endingNumber !== undefined) measureInit.endingNumber = endingNumber;

        canonicalMeasures.push(new Measure(measureInit));
        if (currentMeasureStartTick !== null && measureDurationTicks !== null) {
          currentMeasureStartTick += measureDurationTicks;
        } else {
          currentMeasureStartTick = null;
        }
      }

      // Diagnósticos de metadatos no resueltos (CERO INVENCIÓN SILENCIOSA)
      if (!hasAnyDeclaredTimeSignature) {
        diagnostics.addInfo(
          'UNRESOLVED_TIME_SIGNATURE',
          'El documento MusicXML no declara métrica (<time>). La pieza se preserva como no medida (unmetered) sin asumir 4/4.'
        );
      }

      if (!hasAnyDeclaredKeySignature) {
        diagnostics.addInfo(
          'UNRESOLVED_KEY_SIGNATURE',
          'El documento MusicXML no declara armadura tonal (<key>). La tonalidad permanece no resuelta (null).'
        );
      }

      // 3b. GATE 6: Importar partes adicionales (<part id="P2..Pn">) para preservar arreglos multi-instrumento completos
      const finalInstrumentTracks: InstrumentTrack[] = [...instrumentTracks];
      if (parts.length > 0 && finalInstrumentTracks[0]) {
        const primaryVoiceSet = new Set<number>();
        for (const m of canonicalMeasures) {
          for (const v of m.voices) {
            primaryVoiceSet.add(v.id);
          }
        }
        const p0ClefAttr = parts[0]?.childrenNamed('measure')[0]?.child('attributes')?.child('clef')?.childText('sign')?.toLowerCase();
        const p0Clef =
          p0ClefAttr === 'f' ? 'BASS' : p0ClefAttr === 'percussion' ? 'PERCUSSION' : finalInstrumentTracks[0].clef;
        finalInstrumentTracks[0] = new InstrumentTrack({
          id: finalInstrumentTracks[0].id,
          name: finalInstrumentTracks[0].name,
          family: finalInstrumentTracks[0].family,
          clef: p0Clef,
          voiceIds: primaryVoiceSet.size > 0 ? Array.from(primaryVoiceSet).sort((a, b) => a - b) : [1],
          staffCount: finalInstrumentTracks[0].staffCount,
          ...(finalInstrumentTracks[0].channel !== undefined ? { channel: finalInstrumentTracks[0].channel } : {}),
          isPercussion: p0Clef === 'PERCUSSION' || finalInstrumentTracks[0].isPercussion,
        });
      }

      for (let pIdx = 1; pIdx < parts.length; pIdx++) {
        const extraPart = parts[pIdx]!;
        const extraPartId = extraPart.attr('id') ?? `P${pIdx + 1}`;
        const voiceOffset = pIdx * 100;
        const extraMeasures = extraPart.childrenNamed('measure');
        let extraDivisions = activeDivisions;
        const partVoiceIds = new Set<number>();
        let detectedPartClef = finalInstrumentTracks[pIdx]?.clef;
        let detectedIsPerc = finalInstrumentTracks[pIdx]?.isPercussion ?? false;

        for (let mIdx = 0; mIdx < canonicalMeasures.length && mIdx < extraMeasures.length; mIdx++) {
          const masterMeasure = canonicalMeasures[mIdx]!;
          const pmEl = extraMeasures[mIdx]!;
          const pAttrs = pmEl.child('attributes');
          if (pAttrs) {
            const pDiv = pAttrs.childInt('divisions');
            if (pDiv !== undefined && pDiv > 0) extraDivisions = pDiv;
            const pClef = pAttrs.child('clef');
            const clefSign = pClef?.childText('sign')?.trim().toLowerCase();
            if (clefSign === 'f') detectedPartClef = 'BASS';
            else if (clefSign === 'percussion') {
              detectedPartClef = 'PERCUSSION';
              detectedIsPerc = true;
            }
          }

          const extraVoiceMap = new Map<number, (Note | Rest)[]>();
          const extraLyrics: LyricSyllable[] = [];
          let curInMeasure = 0;
          let lastExtraTick = 0;
          let extraNoteSeq = 1;
          const baseStart = masterMeasure.startTick ?? 0;

          for (const ch of pmEl.children) {
            if (ch.name === 'note') {
              const isRest = ch.child('rest') !== undefined;
              const isChord = ch.child('chord') !== undefined;
              const localVoice = ch.childInt('voice') ?? 1;
              const mappedVoice = voiceOffset + localVoice;
              const staffId = ch.childInt('staff') ?? 1;
              const nStart = isChord ? lastExtraTick : baseStart + curInMeasure;
              const durDiv = ch.childInt('duration') ?? 0;
              if (durDiv <= 0) continue;
              const durTicks = Math.max(1, Math.round((durDiv * CANONICAL_TPQN) / Math.max(1, extraDivisions)));

              if (isRest) {
                partVoiceIds.add(mappedVoice);
                if (!extraVoiceMap.has(mappedVoice)) extraVoiceMap.set(mappedVoice, []);
                extraVoiceMap.get(mappedVoice)!.push(
                  new Rest({
                    id: `r_${extraPartId}_m${masterMeasure.number}_v${mappedVoice}_${extraNoteSeq++}`,
                    startTick: nStart,
                    durationTicks: durTicks,
                    voice: mappedVoice,
                    staff: staffId,
                  })
                );
                if (!isChord) {
                  lastExtraTick = nStart;
                  curInMeasure += durTicks;
                }
                continue;
              }

              const pitchEl = ch.child('pitch');
              const unpitchedEl = ch.child('unpitched');
              let pitch: Pitch | null = null;
              if (pitchEl) {
                const stepRaw = pitchEl.childText('step')?.trim().toUpperCase();
                const octave = pitchEl.childInt('octave');
                if (stepRaw && ['A', 'B', 'C', 'D', 'E', 'F', 'G'].includes(stepRaw) && octave !== undefined) {
                  const alter = pitchEl.childInt('alter') ?? 0;
                  pitch = new Pitch(new NoteName(stepRaw as BaseNoteLetter, Accidental.fromSemitones(alter)), octave);
                }
              } else if (unpitchedEl) {
                const dStep = unpitchedEl.childText('display-step')?.trim().toUpperCase();
                const dOct = unpitchedEl.childInt('display-octave');
                if (dStep && ['A', 'B', 'C', 'D', 'E', 'F', 'G'].includes(dStep) && dOct !== undefined) {
                  pitch = new Pitch(new NoteName(dStep as BaseNoteLetter, Accidental.fromSemitones(0)), dOct);
                  detectedIsPerc = true;
                }
              }

              if (pitch) {
                partVoiceIds.add(mappedVoice);
                const noteId = `n_${extraPartId}_m${masterMeasure.number}_v${mappedVoice}_${extraNoteSeq++}`;
                if (!extraVoiceMap.has(mappedVoice)) extraVoiceMap.set(mappedVoice, []);
                extraVoiceMap.get(mappedVoice)!.push(
                  new Note({
                    id: noteId,
                    pitch,
                    startTick: nStart,
                    durationTicks: durTicks,
                    voice: mappedVoice,
                    staff: staffId,
                    velocity: 80,
                    tie: ch.child('tie')?.attr('type') === 'start' ? 'START' : ch.child('tie')?.attr('type') === 'stop' ? 'STOP' : 'NONE',
                  })
                );
                const lyricEl = ch.childrenNamed('lyric')[0];
                const lyricTxt = lyricEl?.childText('text');
                if (lyricTxt) {
                  extraLyrics.push(
                    new LyricSyllable({
                      id: `syl_${extraPartId}_m${masterMeasure.number}_${lyricSequence}`,
                      text: lyricTxt,
                      isHyphenated: false,
                      boundNoteId: noteId,
                      measureNumber: masterMeasure.number,
                      tickOffset: curInMeasure,
                      sequenceNumber: lyricSequence++,
                    })
                  );
                }
              }
              if (!isChord) {
                lastExtraTick = nStart;
                curInMeasure += durTicks;
              }
            } else if (ch.name === 'backup') {
              const dur = ch.childInt('duration') ?? 0;
              curInMeasure = Math.max(0, curInMeasure - Math.round((dur * CANONICAL_TPQN) / Math.max(1, extraDivisions)));
            } else if (ch.name === 'forward') {
              const dur = ch.childInt('duration') ?? 0;
              curInMeasure += Math.round((dur * CANONICAL_TPQN) / Math.max(1, extraDivisions));
            }
          }

          if (extraVoiceMap.size > 0 || extraLyrics.length > 0) {
            const extraVoices = Array.from(extraVoiceMap.entries()).map(([vid, evs]) => new Voice(vid, evs));
            canonicalMeasures[mIdx] = new Measure({
              number: masterMeasure.number,
              timeSignature: masterMeasure.timeSignature,
              keySignature: masterMeasure.keySignature,
              startTick: masterMeasure.startTick,
              durationTicks: masterMeasure.durationTicks,
              voices: [...masterMeasure.voices, ...extraVoices],
              chords: [...masterMeasure.chords],
              lyrics: [...masterMeasure.lyrics, ...extraLyrics],
              ...(masterMeasure.repeatStart !== undefined ? { repeatStart: masterMeasure.repeatStart } : {}),
              ...(masterMeasure.repeatEnd !== undefined ? { repeatEnd: masterMeasure.repeatEnd } : {}),
              ...(masterMeasure.endingNumber !== undefined ? { endingNumber: masterMeasure.endingNumber } : {}),
            });
          }
        }

        const existingTrack = finalInstrumentTracks[pIdx];
        const resolvedVoices = partVoiceIds.size > 0 ? Array.from(partVoiceIds).sort((a, b) => a - b) : [voiceOffset + 1];
        if (existingTrack) {
          const resolvedChannel = detectedIsPerc ? 9 : existingTrack.channel;
          finalInstrumentTracks[pIdx] = new InstrumentTrack({
            id: existingTrack.id,
            name: existingTrack.name,
            family: existingTrack.family,
            clef: detectedPartClef ?? existingTrack.clef,
            voiceIds: resolvedVoices,
            staffCount: existingTrack.staffCount,
            ...(resolvedChannel !== undefined ? { channel: resolvedChannel } : {}),
            isPercussion: detectedIsPerc,
          });
        } else {
          finalInstrumentTracks.push(
            new InstrumentTrack({
              id: `track_${extraPartId.toLowerCase()}`,
              name: `Instrumento ${pIdx + 1}`,
              family: detectedIsPerc ? 'DRUMS' : 'OTHER',
              clef: detectedPartClef ?? 'TREBLE',
              voiceIds: resolvedVoices,
              ...(detectedIsPerc ? { channel: 9 } : {}),
              isPercussion: detectedIsPerc,
            })
          );
        }
      }

      if (tempoEvents.length === 0 && !options?.defaultBpm) {
        diagnostics.addInfo(
          'UNRESOLVED_TEMPO',
          'El documento MusicXML no declara eventos de tempo (<sound tempo="...">). El mapa de tempo se preserva como no resuelto (null) sin asumir 120 BPM.'
        );
      }

      // Consolidar Secciones contiguas con duraciones exactas
      const consolidatedSections = this.consolidateSections(sections, canonicalMeasures);

      // Línea de tiempo
      const hasUnresolvedMeasure = canonicalMeasures.some((m) => m.durationTicks === null);
      const totalTicks = hasUnresolvedMeasure ? null : currentMeasureStartTick;
      const timeline = new Timeline({
        tpqn: CANONICAL_TPQN,
        totalDurationTicks: totalTicks,
        measureCount: canonicalMeasures.length,
        tempoMap: new TempoMap(
          tempoEvents.length > 0
            ? tempoEvents
            : options?.defaultBpm
            ? [new TempoEvent(0, options.defaultBpm)]
            : []
        ),
        isUnmetered: activeTimeSignature === null,
      });

      const payload = new CanonicalMusicPayload({
        title,
        timeline,
        sections: consolidatedSections,
        measures: canonicalMeasures,
        instrumentTracks: finalInstrumentTracks,
      });

      // Validación con CanonicalModelValidator
      const validation = CanonicalModelValidator.validate(payload);
      if (!validation.isValid) {
        for (const err of validation.errors) {
          diagnostics.addWarning('VALIDATION_ISSUE', err.message, undefined, err.context);
        }
      }

      const status = diagnostics.determineStatus();
      const stats = IngestionResult.computeStatistics(payload);

      return new IngestionResult({
        status,
        payload,
        provenance,
        diagnostics: [...diagnostics.diagnostics],
        statistics: stats,
      });
    } catch (error) {
      diagnostics.addError(
        'MUSICXML_PARSING_FAILED',
        error instanceof Error ? error.message : 'Error desconocido durante parseo de MusicXML'
      );
      return new IngestionResult({
        status: 'FAILED',
        provenance,
        diagnostics: [...diagnostics.diagnostics],
      });
    }
  }

  private parseHarmonyElement(harmonyEl: XmlElement): Chord | null {
    try {
      const rootEl = harmonyEl.child('root');
      if (!rootEl) return null;

      const rawStep = rootEl.childText('root-step')?.trim().toUpperCase();
      if (!rawStep || !['A', 'B', 'C', 'D', 'E', 'F', 'G'].includes(rawStep)) {
        return null;
      }
      const step = rawStep as BaseNoteLetter;
      const alter = rootEl.childInt('root-alter') ?? 0;
      const rootNote = new NoteName(step, Accidental.fromSemitones(alter));

      const kindEl = harmonyEl.child('kind');
      const kindText = kindEl?.text.toLowerCase() ?? '';
      const kindAttr = kindEl?.attr('text') ?? '';

      // Mapear kind a cualidad
      let chordStr = rootNote.toString();
      if (kindText.includes('minor-ninth') || kindAttr === 'm9') {
        chordStr += 'm9';
      } else if (kindText.includes('major-ninth') || kindAttr === 'maj9') {
        chordStr += 'maj9';
      } else if (kindText.includes('dominant-ninth') || kindAttr === '9') {
        chordStr += '9';
      } else if (kindText.includes('minor-seventh') || kindAttr === 'm7') {
        chordStr += 'm7';
      } else if (kindText.includes('major-seventh') || kindAttr === 'maj7') {
        chordStr += 'maj7';
      } else if (kindText.includes('diminished-seventh') || kindAttr === 'dim7') {
        chordStr += 'dim7';
      } else if (kindText.includes('half-diminished') || kindAttr.includes('m7b5')) {
        chordStr += 'm7b5';
      } else if (kindText.includes('diminished') || kindAttr === 'dim') {
        chordStr += 'dim';
      } else if (kindText.includes('augmented') || kindAttr === 'aug') {
        chordStr += 'aug';
      } else if (kindText.includes('minor-sixth') || kindAttr === 'm6') {
        chordStr += 'm6';
      } else if (kindText.includes('major-sixth') || kindAttr === '6') {
        chordStr += '6';
      } else if (kindText.includes('minor') || kindAttr === 'm') {
        chordStr += 'm';
      } else if (kindText.includes('dominant') || kindAttr === '7') {
        chordStr += '7';
      } else if (kindText.includes('suspended-fourth') || kindAttr === 'sus4') {
        chordStr += 'sus4';
      } else if (kindText.includes('suspended-second') || kindAttr === 'sus2') {
        chordStr += 'sus2';
      } else if (kindText === 'power' || kindAttr === '5') {
        chordStr += '5';
      }

      const bassEl = harmonyEl.child('bass');
      if (bassEl) {
        const bassStep = (bassEl.childText('bass-step') ?? '') as BaseNoteLetter;
        const bassAlter = bassEl.childInt('bass-alter') ?? 0;
        if (bassStep) {
          const bassNote = new NoteName(bassStep, Accidental.fromSemitones(bassAlter));
          chordStr += `/${bassNote.toString()}`;
        }
      }

      return Chord.parse(chordStr);
    } catch {
      return null;
    }
  }

  private deduceTonicFromFifths(fifths: number, isMajor: boolean): NoteName {
    // 0 = C / Am, +1 = G / Em, +2 = D / Bm, -1 = F / Dm, etc.
    const majorFifthsMap: Record<number, NoteName> = {
      0: NoteName.C,
      1: NoteName.G,
      2: NoteName.D,
      3: NoteName.A,
      4: NoteName.E,
      5: NoteName.B,
      6: new NoteName('F', Accidental.SHARP),
      7: new NoteName('C', Accidental.SHARP),
      '-1': new NoteName('F', Accidental.NATURAL),
      '-2': new NoteName('B', Accidental.FLAT),
      '-3': new NoteName('E', Accidental.FLAT),
      '-4': new NoteName('A', Accidental.FLAT),
      '-5': new NoteName('D', Accidental.FLAT),
      '-6': new NoteName('G', Accidental.FLAT),
      '-7': new NoteName('C', Accidental.FLAT),
    };

    const minorFifthsMap: Record<number, NoteName> = {
      0: NoteName.A,
      1: NoteName.E,
      2: NoteName.B,
      3: new NoteName('F', Accidental.SHARP),
      4: new NoteName('C', Accidental.SHARP),
      5: new NoteName('G', Accidental.SHARP),
      6: new NoteName('D', Accidental.SHARP),
      7: new NoteName('A', Accidental.SHARP),
      '-1': NoteName.D,
      '-2': NoteName.G,
      '-3': NoteName.C,
      '-4': new NoteName('F', Accidental.NATURAL),
      '-5': new NoteName('B', Accidental.FLAT),
      '-6': new NoteName('E', Accidental.FLAT),
      '-7': new NoteName('A', Accidental.FLAT),
    };

    return isMajor ? majorFifthsMap[fifths] ?? NoteName.C : minorFifthsMap[fifths] ?? NoteName.A;
  }

  private isExplicitSectionLabel(text: string): boolean {
    const t = text.toUpperCase().trim();
    return /^(INTRO|INTRODUCCI[ÓO]N|VERSO|VERSE|ESTROFA|PRE[- ]?CORO|PRE[- ]?CHORUS|CORO|CHORUS|PUENTE|BRIDGE|INTERLUDE|INTERLUDIO|SOLO|INSTRUMENTAL|OUTRO|FINAL|TAG|VAMP|CODA)\b/.test(
      t
    );
  }

  private deduceSectionType(text: string): SectionType {
    const t = text.toUpperCase().trim();
    if (t.includes('INTRO')) return 'INTRO';
    if (t.includes('VERS') || t.includes('ESTROFA')) return 'VERSE';
    if (t.includes('PRE') && t.includes('CHOR')) return 'PRE_CHORUS';
    if (t.includes('CHOR') || t.includes('CORO')) return 'CHORUS';
    if (t.includes('BRIDG') || t.includes('PUENTE')) return 'BRIDGE';
    if (t.includes('INTER')) return 'INTERLUDE';
    if (t.includes('SOLO')) return 'SOLO';
    if (t.includes('INSTR')) return 'INSTRUMENTAL';
    if (t.includes('OUTRO') || t.includes('FINAL')) return 'OUTRO';
    if (t.includes('TAG')) return 'TAG';
    if (t.includes('VAMP')) return 'VAMP';
    return 'CUSTOM';
  }

  private consolidateSections(sections: Section[], canonicalMeasures: Measure[]): Section[] {
    const totalMeasures = canonicalMeasures.length;
    if (sections.length === 0) {
      // Crear sección por defecto abarcando toda la obra
      const hasNullDuration = canonicalMeasures.some((m) => m.durationTicks === null);
      const totalDuration = hasNullDuration
        ? null
        : canonicalMeasures.reduce((sum, m) => sum + (m.durationTicks ?? 0), 0);
      const startTick = canonicalMeasures[0]?.startTick ?? null;
      return [
        new Section({
          id: 'sec_main',
          type: 'CUSTOM',
          label: 'Cuerpo Principal',
          startMeasure: 1,
          measureCount: totalMeasures,
          startTick,
          durationTicks: totalDuration,
        }),
      ];
    }

    const consolidated: Section[] = [];
    for (let i = 0; i < sections.length; i++) {
      const current = sections[i]!;
      const next = sections[i + 1];
      const endM = next ? next.startMeasure - 1 : totalMeasures;
      const measureCount = Math.max(1, endM - current.startMeasure + 1);

      const sectionMeasures = canonicalMeasures.slice(current.startMeasure - 1, endM);
      const hasNullDuration = sectionMeasures.some((m) => m.durationTicks === null);
      const sectionDuration = hasNullDuration
        ? null
        : sectionMeasures.reduce((sum, m) => sum + (m.durationTicks ?? 0), 0);

      consolidated.push(
        new Section({
          id: current.id,
          type: current.type,
          label: current.label,
          startMeasure: current.startMeasure,
          measureCount,
          startTick: current.startTick,
          durationTicks: sectionDuration,
        })
      );
    }
    return consolidated;
  }

  private deduceFamilyFromName(name: string): InstrumentFamily {
    const n = name.toLowerCase();
    if (n.includes('piano') || n.includes('key') || n.includes('organ') || n.includes('teclado')) return 'KEYS';
    if (n.includes('guitar') || n.includes('acústica') || n.includes('eléctrica')) return 'GUITAR';
    if (n.includes('bass') || n.includes('bajo')) return 'BASS';
    if (n.includes('drum') || n.includes('batería') || n.includes('perc')) return 'DRUMS';
    if (n.includes('vocal') || n.includes('voice') || n.includes('voz') || n.includes('coro')) return 'VOCALS';
    if (n.includes('sax') || n.includes('flute') || n.includes('flauta') || n.includes('clarinet')) return 'WOODWINDS';
    if (n.includes('trumpet') || n.includes('trompeta') || n.includes('horn') || n.includes('trombone')) return 'BRASS';
    if (n.includes('violin') || n.includes('cello') || n.includes('strings') || n.includes('cuerdas')) return 'STRINGS';
    return 'OTHER';
  }
}
