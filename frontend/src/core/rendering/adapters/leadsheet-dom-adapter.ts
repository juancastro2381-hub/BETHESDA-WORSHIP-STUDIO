/**
 * @file leadsheet-dom-adapter.ts
 * @description Adaptador aislado para LeadSheetDOM (Fase 1E & 1F).
 *
 * Responsabilidades:
 * - Renderizar vistas de atril de cifrado armónico y letras (Lead Sheet / Guion de Acordes)
 * - Renderizado en DOM real del navegador con tipografía semántica y estilos CSS responsivos
 * - Soporte estricto contra XSS (uso exclusivo de document.createElement y textContent, CERO innerHTML inseguro)
 * - Invariante estricto no negociable:
 *   "Para contenido originado en ChordPro sin melodía: CERO NOTAS MELÓDICAS DEBEN SEGUIR SIENDO CERO NOTAS.
 *    El visualizador jamás debe inventar notas."
 */

import { type DerivedMusicalView } from '../../projection/derived-musical-view.ts';
import { type ViewRepresentation } from '../../projection/types.ts';
import { BaseMusicRenderer } from '../renderer-contract.ts';
import { type RendererCapabilities, type RendererId } from '../types.ts';

export interface LeadSheetTokenData {
  chord?: string | undefined;
  syllable?: string | undefined;
  isHyphenated: boolean;
  tickOffset: number | null;
}

export interface LeadSheetMeasureData {
  measureNumber: number;
  timeSignature: string;
  chords: {
    startTick: number | null;
    symbol: string;
    soundingSymbol: string;
    fingeringSymbol: string;
  }[];
  tokens: LeadSheetTokenData[];
}

export interface LeadSheetSectionData {
  id: string;
  label: string;
  type: string;
  startMeasure: number;
  endMeasure: number;
  measures: LeadSheetMeasureData[];
}

export interface LeadSheetData {
  title: string;
  concertKey: string;
  displayKey: string;
  capo: number;
  totalMelodyNotes: number;
  includeChords: boolean;
  sections: LeadSheetSectionData[];
  unalignedLyrics?: string | undefined;
}

export class LeadSheetDomAdapter extends BaseMusicRenderer<LeadSheetData> {
  public readonly id: RendererId = 'LEADSHEET_DOM';
  public readonly name = 'LeadSheet DOM Engine Adapter';

  private resizeObserver?: ResizeObserver | undefined;

  public readonly capabilities: RendererCapabilities = {
    rendererId: 'LEADSHEET_DOM',
    name: 'LeadSheetDOM',
    supportedRepresentations: [
      'CHORDS',
      'LYRICS',
      'SECTION_MARKERS',
    ],
    supportsPolyphony: false,
    supportsTablature: false,
    supportsGrandStaff: false,
    supportsLyrics: true,
    supportsChords: true,
    supportsPercussion: false,
    canRender: (requested: readonly ViewRepresentation[]): boolean => {
      if (
        requested.includes('TABLATURE') ||
        requested.includes('GRAND_STAFF') ||
        requested.includes('PERCUSSION_NOTATION') ||
        requested.includes('STANDARD_NOTATION')
      ) {
        return false;
      }
      return requested.every((rep) =>
        ['CHORDS', 'LYRICS', 'SECTION_MARKERS'].includes(rep)
      );
    },
  };

  public override dispose(): void {
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = undefined;
    }
    const container = this.getContainerElement();
    if (container) {
      container.replaceChildren();
    }
    super.dispose();
  }

  protected convertViewToData(view: DerivedMusicalView): LeadSheetData {
    this.clearDiagnostics();

    // Invariante: contar notas derivadas; no inventar ninguna
    const totalMelodyNotes = view.getAllNotes().length;

    // Si la vista contiene 0 notas de melodía, verificar que continúen siendo 0
    if (totalMelodyNotes === 0) {
      this.addDiagnostic(
        'INFO',
        'ZERO_MELODY_NOTES_PRESERVED',
        'La vista derivada no contiene notas melódicas (Lead Sheet puro). Preservado conteo 0 sin invención.'
      );
    }

    const includeChords = view.activeRepresentations.includes('CHORDS');

    const measuresData: LeadSheetMeasureData[] = view.measures.map((measure) => {
      const timeSigStr = measure.timeSignature
        ? `${measure.timeSignature.numerator}/${measure.timeSignature.denominator}`
        : '—';

      const measureStartTick = measure.startTick ?? 0;
      const chordsWithOffset = includeChords
        ? measure.chords.map((c) => ({
            startTick: c.startTick,
            relativeTickOffset: c.startTick !== null ? c.startTick - measureStartTick : null,
            symbol: c.displayString,
            soundingSymbol: c.soundingDisplayString,
            fingeringSymbol: c.fingeringChord.toString(view.viewPreference.chordNotationSystem),
          }))
        : [];
      const chordsData = chordsWithOffset.map(({ startTick, symbol, soundingSymbol, fingeringSymbol }) => ({
        startTick,
        symbol,
        soundingSymbol,
        fingeringSymbol,
      }));

      // Alinear acordes con sílabas usando offset relativo al compás (en modo LYRICS_ONLY no incluir cifrado armónico)
      const tokens: LeadSheetTokenData[] = [];
      const sortedLyrics = [...measure.lyrics].sort((a, b) => a.sequenceNumber - b.sequenceNumber);

      for (const lyr of sortedLyrics) {
        let chordSymbol =
          includeChords && lyr.chordAbove
            ? lyr.chordAbove.toString(view.viewPreference.chordNotationSystem)
            : undefined;
        if (includeChords && !chordSymbol && lyr.tickOffset !== null) {
          const chordAtTick = chordsWithOffset.find(
            (c) => c.relativeTickOffset !== null && c.relativeTickOffset === lyr.tickOffset
          );
          chordSymbol = chordAtTick?.symbol;
        }
        tokens.push({
          chord: chordSymbol,
          syllable: lyr.text,
          isHyphenated: lyr.isHyphenated,
          tickOffset: lyr.tickOffset,
        });
      }

      if (includeChords) {
        for (const ch of chordsWithOffset) {
          const alreadyInToken = tokens.some((t) =>
            (ch.relativeTickOffset !== null && t.tickOffset === ch.relativeTickOffset && t.chord === ch.symbol) ||
            (ch.relativeTickOffset === null && t.chord === ch.symbol)
          );
          if (!alreadyInToken) {
            tokens.push({
              chord: ch.symbol,
              isHyphenated: false,
              tickOffset: ch.relativeTickOffset,
            });
          }
        }
      }

      tokens.sort((a, b) => {
        if (a.tickOffset === null && b.tickOffset === null) return 0;
        if (a.tickOffset === null) return 1;
        if (b.tickOffset === null) return -1;
        return a.tickOffset - b.tickOffset;
      });

      return {
        measureNumber: measure.measureNumber,
        timeSignature: timeSigStr,
        chords: chordsData,
        tokens,
      };
    });

    // Mapear secciones
    const sectionsData: LeadSheetSectionData[] = [];
    if (view.sections.length > 0) {
      for (const sec of view.sections) {
        const secMeasures = measuresData.filter(
          (m) => m.measureNumber >= sec.startMeasure && m.measureNumber <= sec.endMeasure
        );
        sectionsData.push({
          id: sec.id,
          label: sec.label,
          type: sec.type,
          startMeasure: sec.startMeasure,
          endMeasure: sec.endMeasure,
          measures: secMeasures,
        });
      }
    } else {
      sectionsData.push({
        id: 'default-section',
        label: 'Canción Completa',
        type: 'CUSTOM',
        startMeasure: 1,
        endMeasure: measuresData.length,
        measures: measuresData,
      });
    }

    const data: LeadSheetData = {
      title: view.songTitle,
      concertKey: view.concertKey.toString(),
      displayKey:
        includeChords && view.viewPreference.capoFret > 0
          ? view.measures[0]?.chords[0]?.fingeringChord.root.toString() ?? view.concertKey.toString()
          : view.concertKey.toString(),
      capo: includeChords ? view.capoFret : 0,
      totalMelodyNotes,
      includeChords,
      sections: sectionsData,
      ...(view.unalignedLyrics ? { unalignedLyrics: view.unalignedLyrics } : {}),
    };

    // Renderizado en DOM real si se provee un contenedor de navegador válido
    const container = this.getContainerElement();
    if (container && typeof document !== 'undefined') {
      this.renderToBrowserDom(container, data);
    }

    return data;
  }

  /**
   * Construye el árbol DOM real de forma segura y libre de XSS (sin innerHTML).
   */
  private renderToBrowserDom(container: HTMLElement, data: LeadSheetData): void {
    container.replaceChildren();

    const wrapper = document.createElement('div');
    wrapper.className = 'bethesda-leadsheet-wrapper';

    // 1. Cabecera con metadatos
    const header = document.createElement('header');
    header.className = 'bethesda-leadsheet-header';

    const titleEl = document.createElement('h2');
    titleEl.className = 'bethesda-leadsheet-title';
    titleEl.textContent = data.title;
    header.appendChild(titleEl);

    const metaRow = document.createElement('div');
    metaRow.className = 'bethesda-leadsheet-meta';

    const keyBadge = document.createElement('span');
    keyBadge.className = 'bethesda-badge badge-key';
    keyBadge.textContent = `Tono: ${data.concertKey}`;
    metaRow.appendChild(keyBadge);

    if (data.capo > 0) {
      const capoBadge = document.createElement('span');
      capoBadge.className = 'bethesda-badge badge-capo';
      capoBadge.textContent = `Capo ${data.capo} (Digita: ${data.displayKey})`;
      metaRow.appendChild(capoBadge);
    }

    if (data.totalMelodyNotes === 0) {
      const melodyBadge = document.createElement('span');
      melodyBadge.className = 'bethesda-badge badge-melody';
      melodyBadge.textContent = 'Lead Sheet Puro (Sin notas melódicas)';
      metaRow.appendChild(melodyBadge);
    }

    header.appendChild(metaRow);
    wrapper.appendChild(header);

    // 2. Secciones y compases
    const content = document.createElement('div');
    content.className = 'bethesda-leadsheet-content';
    let totalLyricParagraphsRendered = 0;

    for (const sec of data.sections) {
      const secEl = document.createElement('section');
      secEl.className = 'bethesda-leadsheet-section';

      const secTitle = document.createElement('h3');
      secTitle.className = 'bethesda-section-title';
      secTitle.textContent = sec.label;
      secEl.appendChild(secTitle);

      if (!data.includeChords) {
        // Modo Letra Sola: reconstruir palabras continuas desde sílabas (begin/middle/end/single)
        const lyricsContainer = document.createElement('div');
        lyricsContainer.className = 'bethesda-lyrics-only-lines';
        let hasAnyLyricInSec = false;

        for (const m of sec.measures) {
          const lyricTokens = m.tokens.filter((t) => typeof t.syllable === 'string' && t.syllable.length > 0);
          if (lyricTokens.length === 0) continue;
          hasAnyLyricInSec = true;
          let lineText = '';
          for (let idx = 0; idx < lyricTokens.length; idx++) {
            const tok = lyricTokens[idx]!;
            lineText += tok.syllable ?? '';
            if (!tok.isHyphenated && idx < lyricTokens.length - 1) {
              lineText += ' ';
            }
          }
          const lineEl = document.createElement('p');
          lineEl.className = 'bethesda-lyrics-only-line';
          lineEl.textContent = lineText.trim();
          lyricsContainer.appendChild(lineEl);
          totalLyricParagraphsRendered += 1;
        }

        if (hasAnyLyricInSec) {
          secEl.appendChild(lyricsContainer);
          content.appendChild(secEl);
        }
        continue;
      }

      const grid = document.createElement('div');
      grid.className = 'bethesda-measures-grid';

      for (const m of sec.measures) {
        const card = document.createElement('div');
        card.className = 'bethesda-measure-card';
        card.setAttribute('data-measure', String(m.measureNumber));

        const cardHeader = document.createElement('div');
        cardHeader.className = 'bethesda-measure-header';

        const numSpan = document.createElement('span');
        numSpan.className = 'bethesda-measure-num';
        numSpan.textContent = `c. ${m.measureNumber}`;
        cardHeader.appendChild(numSpan);

        const meterSpan = document.createElement('span');
        meterSpan.className = 'bethesda-measure-meter';
        meterSpan.textContent = m.timeSignature;
        cardHeader.appendChild(meterSpan);

        card.appendChild(cardHeader);

        const tokensRow = document.createElement('div');
        tokensRow.className = 'bethesda-tokens-row';

        for (const token of m.tokens) {
          const tokenCol = document.createElement('div');
          tokenCol.className = 'bethesda-token-col';

          if (token.chord) {
            const chordSpan = document.createElement('span');
            chordSpan.className = 'bethesda-chord-symbol';
            chordSpan.textContent = token.chord;
            tokenCol.appendChild(chordSpan);
          }

          if (token.syllable) {
            const lyricSpan = document.createElement('span');
            lyricSpan.className = 'bethesda-lyric-syllable';
            lyricSpan.textContent = token.isHyphenated ? `${token.syllable}-` : token.syllable;
            tokenCol.appendChild(lyricSpan);
          }

          tokensRow.appendChild(tokenCol);
        }

        card.appendChild(tokensRow);
        grid.appendChild(card);
      }

      secEl.appendChild(grid);
      content.appendChild(secEl);
    }

    // Respaldo para canciones con letra no alineada a compás (p. ej. .txt o letras sin sincronía)
    if (!data.includeChords && totalLyricParagraphsRendered === 0 && data.unalignedLyrics?.trim()) {
      const fallbackSection = document.createElement('section');
      fallbackSection.className = 'bethesda-leadsheet-section';
      const lyricsContainer = document.createElement('div');
      lyricsContainer.className = 'bethesda-lyrics-only-lines';
      for (const rawLine of data.unalignedLyrics.split(/\r?\n/)) {
        const lineText = rawLine.trim();
        if (!lineText) continue;
        const p = document.createElement('p');
        p.className = 'bethesda-lyrics-only-line';
        p.textContent = lineText;
        lyricsContainer.appendChild(p);
      }
      fallbackSection.appendChild(lyricsContainer);
      content.appendChild(fallbackSection);
    }

    wrapper.appendChild(content);
    container.appendChild(wrapper);

    // Configurar ResizeObserver si está disponible y no se ha configurado
    if (!this.resizeObserver && typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        // Adaptación responsiva de ancho
      });
      this.resizeObserver.observe(container);
    }
  }

  private getContainerElement(): HTMLElement | null {
    if (!this._target?.container) return null;
    if (typeof HTMLElement !== 'undefined' && this._target.container instanceof HTMLElement) {
      return this._target.container;
    }
    return null;
  }
}
