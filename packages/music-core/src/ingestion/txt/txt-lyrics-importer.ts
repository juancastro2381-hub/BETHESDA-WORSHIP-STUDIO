/**
 * @file txt-lyrics-importer.ts
 * @description Importador determinista de archivos de letra en texto plano (.txt) hacia CanonicalMusicPayload (GATE 6).
 *
 * Principios:
 * - Zero dependencias de Node o DOM.
 * - Preserva secciones reconocidas ([Verso 1], [Coro], [Puente], [Final], Verso 1:, Coro:) y todas las líneas de letra.
 * - CERO fabricación de notas, acordes, tonalidad, métrica o BPM si no están declarados.
 * - No intercepta XML/MusicXML, ChordPro con acordes entre corchetes ni tablaturas ASCII.
 */

import { CanonicalMusicPayload } from '../../canonical-model/canonical-music-payload.ts';
import { InstrumentTrack } from '../../canonical-model/instrument-track.ts';
import { LyricSyllable } from '../../canonical-model/lyric-syllable.ts';
import { Measure } from '../../canonical-model/measure.ts';
import { Section } from '../../canonical-model/section.ts';
import { Timeline } from '../../canonical-model/timeline.ts';
import { type SectionType } from '../../canonical-model/types.ts';
import { IngestionResult, type MusicImporter } from '../importer-contract.ts';
import { ProvenanceManager } from '../provenance.ts';
import { type Diagnostic, type ImportOptions } from '../types.ts';

const CHORD_BRACKET_RE =
  /\[[A-G][b#]?(?:maj|min|m|dim|aug|sus|add|7|9|11|13|6|5|4|2)*(?:\/[A-G][b#]?)?\]/;
const CHORDPRO_DIRECTIVE_RE =
  /\{(title|t|subtitle|st|c|comment|key|tempo|capo|soc|eoc|sov|eov|sob|eob|start_of_chorus|start_of_verse):/i;
const TAB_LINE_RE = /\|[-0-9pxbshrv\/\*<>\s~]{4,}\|/i;
const TAB_PREFIX_RE = /^[A-Ga-g][b#]?\d?\s*\|[-0-9]/m;

function detectSectionHeader(line: string): { label: string; type: SectionType } | null {
  const bracketMatch = line.match(/^\[([^\]]{1,48})\]\s*$/);
  const colonMatch = line.match(
    /^(Intro|Introducción|Verso\s*\d*|Verse\s*\d*|Pre[-\s]?Coro|Pre[-\s]?Chorus|Coro\s*\d*|Chorus\s*\d*|Estribillo|Puente|Bridge|Final|Outro|Solo|Instrumental)\s*:?\s*$/i
  );

  const rawLabel = bracketMatch?.[1]?.trim() ?? colonMatch?.[1]?.trim() ?? null;
  if (!rawLabel) return null;

  // Reject genuine bracket chords such as [G], [Am7], [D/F#]
  if (CHORD_BRACKET_RE.test(`[${rawLabel}]`) && bracketMatch) {
    return null;
  }

  const lower = rawLabel.toLowerCase();
  let type: SectionType = 'CUSTOM';
  if (lower.includes('intro')) type = 'INTRO';
  else if (lower.includes('pre')) type = 'PRE_CHORUS';
  else if (lower.includes('coro') || lower.includes('chorus') || lower.includes('estribillo')) type = 'CHORUS';
  else if (lower.includes('puente') || lower.includes('bridge')) type = 'BRIDGE';
  else if (lower.includes('final') || lower.includes('outro')) type = 'OUTRO';
  else if (lower.includes('solo') || lower.includes('instrumental')) type = 'SOLO';
  else if (lower.includes('verso') || lower.includes('verse') || lower.includes('estrofa')) type = 'VERSE';

  return { label: rawLabel, type };
}

export class TxtLyricsImporter implements MusicImporter {
  public readonly format = 'TXT_LYRICS' as const;
  public readonly name = 'Bethesda Plain Text Lyrics Importer';
  public readonly version = '1.0.0';

  public canHandle(source: string, filename?: string): boolean {
    if (!source || typeof source !== 'string') return false;
    const trimmed = source.trim();
    if (!trimmed) return false;

    // Never steal structured XML, MIDI binary, ChordPro with real chords, or ASCII Tablature
    if (trimmed.startsWith('MThd')) return false;
    if (trimmed.startsWith('<') && (trimmed.includes('<score-') || trimmed.includes('<?xml'))) return false;
    if (CHORDPRO_DIRECTIVE_RE.test(trimmed) || CHORD_BRACKET_RE.test(trimmed)) return false;
    if (TAB_LINE_RE.test(trimmed) || TAB_PREFIX_RE.test(trimmed)) return false;

    if (filename) {
      const lower = filename.toLowerCase().trim();
      return lower.endsWith('.txt');
    }

    return trimmed.length > 0;
  }

  public import(source: string, options?: ImportOptions): IngestionResult {
    const trimmed = source ? source.trim() : '';
    const filename = options?.sourceName;
    if (!trimmed) {
      return new IngestionResult({
        status: 'FAILED',
        provenance: ProvenanceManager.create({
          sourceFormat: 'TXT_LYRICS',
          sourceName: filename,
          importer: this.name,
          importerVersion: this.version,
        }),
        diagnostics: [
          {
            code: 'EMPTY_SOURCE',
            severity: 'ERROR',
            message: 'El archivo de texto lírico está vacío.',
          },
        ],
      });
    }

    const lines = source.split(/\r?\n/);
    let title = filename?.replace(/\.[^.]+$/, '').replace(/_/g, ' ') || 'Letra sin Título';

    const sectionsData: Array<{ label: string; type: SectionType; lines: string[] }> = [];
    let currentSection: { label: string; type: SectionType; lines: string[] } = {
      label: 'Cuerpo Principal',
      type: 'VERSE',
      lines: [],
    };

    let foundFirstSection = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]?.trim() ?? '';
      if (!line) continue;

      const header = detectSectionHeader(line);
      if (header) {
        if (currentSection.lines.length > 0) {
          sectionsData.push(currentSection);
        }
        currentSection = { label: header.label, type: header.type, lines: [] };
        foundFirstSection = true;
        continue;
      }

      // First non-empty line before any section header if it looks like an uppercase or standalone title without filename
      if (!foundFirstSection && i === 0 && currentSection.lines.length === 0 && !filename) {
        title = line;
        continue;
      }

      // Skip descriptive metadata header lines like "Tonalidad: ... | Compás: ... | Tempo: ..." while preserving lyrics
      if (!foundFirstSection && /^(Tonalidad|Compás|Tempo|Key|Autor|Artista|Canción original):/i.test(line)) {
        continue;
      }

      currentSection.lines.push(line);
    }

    if (currentSection.lines.length > 0) {
      sectionsData.push(currentSection);
    }

    if (sectionsData.length === 0) {
      return new IngestionResult({
        status: 'FAILED',
        provenance: ProvenanceManager.create({
          sourceFormat: 'TXT_LYRICS',
          sourceName: filename,
          importer: this.name,
          importerVersion: this.version,
        }),
        diagnostics: [
          {
            code: 'EMPTY_MUSIC_DOCUMENT',
            severity: 'ERROR',
            message: 'No se encontró texto lírico utilizable en el archivo .txt.',
          },
        ],
      });
    }

    const measures: Measure[] = [];
    const sections: Section[] = [];
    let measureNumber = 1;
    let syllableSeq = 1;

    for (let sIdx = 0; sIdx < sectionsData.length; sIdx++) {
      const sec = sectionsData[sIdx]!;
      const startMeasure = measureNumber;

      for (const line of sec.lines) {
        const words = line.split(/\s+/).filter(Boolean);
        const lyrics = words.map(
          (word, wIdx) =>
            new LyricSyllable({
              id: `txt_lyr_${syllableSeq++}`,
              text: word,
              isHyphenated: false,
              measureNumber,
              tickOffset: null,
              sequenceNumber: wIdx + 1,
            })
        );

        measures.push(
          new Measure({
            number: measureNumber,
            timeSignature: null,
            keySignature: null,
            startTick: null,
            durationTicks: null,
            voices: [],
            chords: [],
            lyrics,
          })
        );
        measureNumber++;
      }

      sections.push(
        new Section({
          id: `sec_${sIdx + 1}`,
          type: sec.type,
          label: sec.label,
          startMeasure,
          measureCount: measureNumber - startMeasure,
          startTick: null,
          durationTicks: null,
        })
      );
    }

    const timeline = new Timeline({
      totalDurationTicks: null,
      measureCount: measures.length,
      isUnmetered: true,
    });

    const payload = new CanonicalMusicPayload({
      title,
      timeline,
      sections,
      measures,
      instrumentTracks: [
        new InstrumentTrack({
          id: 'track_vocals',
          name: 'Voz Principal (Solo Letra)',
          family: 'VOCALS',
          clef: 'TREBLE',
          voiceIds: [],
        }),
      ],
      metadata: {
        sourceFormat: 'TXT_LYRICS',
        rhythmicProvenance: 'NONE',
        unalignedLyrics: trimmed,
        isUnmetered: true,
      },
    });

    const diagnostics: Diagnostic[] = [
      {
        code: 'TXT_LYRICS_ONLY_NO_HARMONY',
        severity: 'WARNING',
        message:
          'Archivo importado como Solo Letra (.txt). No contiene acordes, notas melódicas ni duración rítmica; la exportación a MIDI queda bloqueada por Cero Fabricación.',
      },
    ];

    return new IngestionResult({
      status: 'SUCCESS_WITH_WARNINGS',
      payload,
      provenance: ProvenanceManager.create({
        sourceFormat: 'TXT_LYRICS',
        sourceName: filename,
        importer: this.name,
        importerVersion: this.version,
      }),
      diagnostics,
      statistics: IngestionResult.computeStatistics(payload),
    });
  }
}
