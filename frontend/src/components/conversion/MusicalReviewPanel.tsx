/**
 * @file MusicalReviewPanel.tsx
 * @description Interfaz intuitiva de revisión musical humana en español para ajustar tonalidad,
 * tempo, compás, acordes, secciones musicales, letra verificada e instrumento sin exponer complejidad técnica.
 */

import React, { useMemo, useState } from 'react';
import type { AudioDraftProposalDTO } from '../../core/api/api-client.ts';

export interface MusicalReviewPanelProps {
  readonly draft: AudioDraftProposalDTO;
  readonly canApproveOfficial: boolean;
  readonly isSaving: boolean;
  readonly feedbackMessage: string | null;
  readonly onSaveChanges: (payload: {
    title: string;
    key: string;
    bpm?: number;
    timeSignature: string;
    selectedInstrument: 'GUITAR' | 'BASS' | 'PIANO' | 'VOCAL';
    verifiedLyrics: string;
    proposedChordPro: string;
    sections?: Array<{ label: string; type: string; startMeasure: number; measureCount: number }>;
    measureChords?: Array<{ measureNumber: number; chords: string[] }>;
  }) => Promise<void>;
  readonly onApproveOfficial: () => Promise<void>;
  readonly onRequestCorrections?: () => Promise<void>;
  readonly onRejectDraft?: () => Promise<void>;
  readonly onOpenInStand: () => void;
  readonly onBack: () => void;
}

export const MusicalReviewPanel: React.FC<MusicalReviewPanelProps> = ({
  draft,
  canApproveOfficial,
  isSaving,
  feedbackMessage,
  onSaveChanges,
  onApproveOfficial,
  onRequestCorrections,
  onRejectDraft,
  onOpenInStand,
  onBack,
}) => {
  const [title, setTitle] = useState<string>(draft.title);
  const [key, setKey] = useState<string>(draft.detectedKey ?? '');
  const [bpmStr, setBpmStr] = useState<string>(draft.detectedBpm ? String(draft.detectedBpm) : '');
  const [timeSignature, setTimeSignature] = useState<string>(draft.detectedTimeSignature ?? '4/4');
  const [instrument, setInstrument] = useState<'GUITAR' | 'BASS' | 'PIANO' | 'VOCAL'>(
    draft.selectedInstrument
  );
  const [verifiedLyrics, setVerifiedLyrics] = useState<string>(draft.verifiedLyrics);
  const [chordPro, setChordPro] = useState<string>(draft.proposedChordPro);

  const initialSections = useMemo(
    () =>
      (draft.analysisSummary.sections ?? []).map((s) => ({
        label: s.label,
        type: s.type,
        startMeasure: s.startMeasure,
        measureCount: s.measureCount,
      })),
    [draft.analysisSummary.sections]
  );
  const [sections, setSections] = useState(initialSections);

  const chordsGroupedByMeasure = useMemo(() => {
    const map = new Map<
      number,
      Array<{ chord: string; confidence: number; status: string }>
    >();
    for (const c of draft.analysisSummary.chordTimeline ?? []) {
      const arr = map.get(c.measureNumber) ?? [];
      arr.push({ chord: c.chord, confidence: c.confidence, status: c.status });
      map.set(c.measureNumber, arr);
    }
    return Array.from(map.entries())
      .sort((a, b) => a[0] - b[0])
      .slice(0, 64);
  }, [draft.analysisSummary.chordTimeline]);

  const [measureChordsText, setMeasureChordsText] = useState<Record<number, string>>(() => {
    const out: Record<number, string> = {};
    for (const [mNum, list] of chordsGroupedByMeasure) {
      out[mNum] = list.map((x) => x.chord).join(' ');
    }
    return out;
  });

  const ambiguousMeasureSet = useMemo(() => {
    const set = new Set<number>();
    for (const m of draft.qualityReport?.lowConfidenceMeasures ?? []) {
      set.add(m);
    }
    for (const c of draft.analysisSummary.chordTimeline ?? []) {
      if (c.status === 'AMBIGUOUS' || c.confidence < 0.65) {
        set.add(c.measureNumber);
      }
    }
    return set;
  }, [draft.qualityReport, draft.analysisSummary.chordTimeline]);

  const overallPct = Math.round((draft.overallConfidence || 0) * 100);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedBpm = Number.parseInt(bpmStr, 10);
    const editedMeasureChords = Object.entries(measureChordsText)
      .map(([mStr, line]) => ({
        measureNumber: Number(mStr),
        chords: line
          .split(/\s+/)
          .map((t) => t.trim())
          .filter(Boolean),
      }))
      .filter((m) => m.chords.length > 0);

    await onSaveChanges({
      title: title.trim() || draft.title,
      key: key.trim(),
      ...(Number.isFinite(parsedBpm) && parsedBpm >= 20 && parsedBpm <= 300 ? { bpm: parsedBpm } : {}),
      timeSignature: timeSignature.trim() || '4/4',
      selectedInstrument: instrument,
      verifiedLyrics,
      proposedChordPro: chordPro,
      ...(sections.length > 0 ? { sections } : {}),
      ...(editedMeasureChords.length > 0 ? { measureChords: editedMeasureChords } : {}),
    });
  };

  return (
    <section className="musical-review-panel" aria-label="Revisión musical de la canción">
      <header className="review-panel-header">
        <div>
          <button type="button" className="btn-link-back" onClick={onBack}>
            ← Volver a la vista principal
          </button>
          <h2>Revisión musical: {draft.title}</h2>
          <p className="review-subtitle">
            Revisa y ajusta la tonalidad, el tempo, los acordes o la letra antes de fijarla como versión oficial.
          </p>
        </div>

        <div className="review-confidence-badge">
          <span>Precisión estimada: </span>
          <strong>{overallPct}%</strong>
        </div>
      </header>

      {ambiguousMeasureSet.size > 0 && (
        <div className="review-ambiguous-notice" role="status">
          <strong>Sugerencia de oído:</strong> Te recomendamos revisar especialmente los compases{' '}
          {Array.from(ambiguousMeasureSet).slice(0, 12).join(', ')}{' '}
          donde el sonido original fue más ambiguo.
        </div>
      )}

      {feedbackMessage && (
        <div className="review-feedback-banner" role="status">
          {feedbackMessage}
        </div>
      )}

      <form onSubmit={(e) => void handleSubmit(e)} className="review-musical-form">
        <div className="review-grid-basic">
          <label>
            Título de la canción
            <input type="text" value={title} onChange={(e) => setTitle(e.target.value)} required />
          </label>

          <label>
            Tonalidad estimada
            <input type="text" value={key} onChange={(e) => setKey(e.target.value)} placeholder="Ej: G MAJOR, Em" />
          </label>

          <label>
            Tempo (BPM)
            <input
              type="number"
              min={20}
              max={300}
              value={bpmStr}
              onChange={(e) => setBpmStr(e.target.value)}
            />
          </label>

          <label>
            Compás
            <select value={timeSignature} onChange={(e) => setTimeSignature(e.target.value)}>
              <option value="4/4">4/4</option>
              <option value="3/4">3/4</option>
              <option value="6/8">6/8</option>
              <option value="2/4">2/4</option>
            </select>
          </label>

          <label>
            Instrumento principal para el atril
            <select
              value={instrument}
              onChange={(e) => setInstrument(e.target.value as 'GUITAR' | 'BASS' | 'PIANO' | 'VOCAL')}
            >
              <option value="GUITAR">Guitarra</option>
              <option value="PIANO">Piano / Teclado</option>
              <option value="BASS">Bajo Eléctrico</option>
              <option value="VOCAL">Voz / Melodía</option>
            </select>
          </label>
        </div>

        {sections.length > 0 && (
          <div className="review-block">
            <h3>Secciones detectadas</h3>
            <div className="review-sections-grid">
              {sections.map((sec, idx) => (
                <div key={`${sec.startMeasure}-${idx}`} className="review-section-item">
                  <input
                    type="text"
                    value={sec.label}
                    aria-label={`Nombre de sección ${idx + 1}`}
                    onChange={(e) => {
                      const next = [...sections];
                      next[idx] = { ...sec, label: e.target.value };
                      setSections(next);
                    }}
                  />
                  <span className="section-measure-span">
                    Compases {sec.startMeasure}–{sec.startMeasure + sec.measureCount - 1}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        {chordsGroupedByMeasure.length > 0 && (
          <div className="review-block">
            <h3>Progresión de acordes por compás</h3>
            <div className="review-chords-grid">
              {chordsGroupedByMeasure.map(([mNum]) => {
                const isAmb = ambiguousMeasureSet.has(mNum);
                return (
                  <label
                    key={mNum}
                    className={`measure-chord-box ${isAmb ? 'is-ambiguous' : ''}`}
                  >
                    <span>
                      Compás {mNum} {isAmb ? '⚠️' : ''}
                    </span>
                    <input
                      type="text"
                      value={measureChordsText[mNum] ?? ''}
                      onChange={(e) =>
                        setMeasureChordsText((prev) => ({ ...prev, [mNum]: e.target.value }))
                      }
                    />
                  </label>
                );
              })}
            </div>
          </div>
        )}

        {draft.analysisSummary.tracks && draft.analysisSummary.tracks.length > 0 && (
          <div className="review-block">
            <h3>Pistas e instrumentos identificados</h3>
            <div className="review-tracks-summary">
              {draft.analysisSummary.tracks.map((tr) => (
                <span key={tr.trackId} className="library-pill inst-pill">
                  {tr.displayName} ({tr.notesCount} notas)
                </span>
              ))}
            </div>
          </div>
        )}

        <div className="review-block">
          <label className="full-width-label">
            Letra verificada (se incluirá en Cifrado con Letra y Letra Sola)
            {draft.asrLyrics?.executed && !verifiedLyrics && (
              <span className="asr-hint">
                Borrador automático de voz disponible para revisar antes de confirmar.
              </span>
            )}
            <textarea
              rows={5}
              value={verifiedLyrics}
              onChange={(e) => setVerifiedLyrics(e.target.value)}
              placeholder="Escribe o pega aquí la letra de la canción..."
            />
          </label>
        </div>

        <details className="review-chordpro-advanced">
          <summary>Editar cifrado completo con letra</summary>
          <textarea
            rows={8}
            value={chordPro}
            onChange={(e) => setChordPro(e.target.value)}
            aria-label="Editor de cifrado completo"
          />
        </details>

        <footer className="review-actions-footer">
          <button type="submit" className="btn-primary-action" disabled={isSaving}>
            {isSaving ? 'Guardando ajustes...' : '💾 Guardar cambios y actualizar materiales'}
          </button>

          <button type="button" className="btn-secondary-action" onClick={onOpenInStand} disabled={isSaving}>
            📖 Abrir en Atril Digital
          </button>

          {canApproveOfficial && (
            <>
              {onRequestCorrections && (
                <button
                  type="button"
                  className="btn-secondary-action"
                  onClick={() => void onRequestCorrections()}
                  disabled={isSaving}
                >
                  📝 Solicitar ajustes
                </button>
              )}
              {onRejectDraft && (
                <button
                  type="button"
                  className="btn-danger-outline"
                  onClick={() => void onRejectDraft()}
                  disabled={isSaving}
                >
                  ✖ Rechazar borrador
                </button>
              )}
              <button
                type="button"
                className="btn-approve-action"
                onClick={() => void onApproveOfficial()}
                disabled={isSaving}
              >
                ✅ Aprobar y publicar versión
              </button>
            </>
          )}
        </footer>
      </form>
    </section>
  );
};

export default MusicalReviewPanel;
