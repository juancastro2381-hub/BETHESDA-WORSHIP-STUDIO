/**
 * @file MusicalLibraryPanel.tsx
 * @description Biblioteca amigable de canciones de la iglesia con búsqueda, filtros por estado,
 * formatos de lectura reales disponibles, instrumentos detectados y acceso directo al Atril Digital.
 */

import React, { useMemo, useState } from 'react';
import type { MusicLibraryItemDTO } from '../../core/api/api-client.ts';

export interface MusicalLibraryPanelProps {
  readonly items: readonly MusicLibraryItemDTO[];
  readonly isLoading: boolean;
  readonly canReview?: boolean;
  readonly onRefresh: () => void;
  readonly onOpenInStand: (item: MusicLibraryItemDTO) => void;
  readonly onOpenReview: (item: MusicLibraryItemDTO) => void;
}

const REVIEW_LABEL_MAP: Readonly<Record<MusicLibraryItemDTO['humanReviewStatus'], string>> = {
  NO_REVIEW_NEEDED: 'Sin revisión pendiente',
  RECOMMENDED: 'Revisión musical recomendada',
  IN_REVIEW: 'En revisión musical',
  APPROVED: 'Versión oficial aprobada',
  REJECTED: 'Borrador descartado',
};

export const MusicalLibraryPanel: React.FC<MusicalLibraryPanelProps> = ({
  items,
  isLoading,
  canReview = true,
  onRefresh,
  onOpenInStand,
  onOpenReview,
}) => {
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<string>('ALL');

  const filteredItems = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return items.filter((item) => {
      if (statusFilter !== 'ALL' && item.processingStatus !== statusFilter) {
        return false;
      }
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        (item.artist ?? '').toLowerCase().includes(q) ||
        item.availableInstruments.some((inst) => inst.toLowerCase().includes(q))
      );
    });
  }, [items, searchTerm, statusFilter]);

  return (
    <section className="musical-library-panel" aria-label="Biblioteca de canciones">
      <div className="library-toolbar">
        <div className="library-search-box">
          <input
            type="search"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Buscar canción, autor o instrumento..."
            className="library-search-input"
            aria-label="Buscar canción en la biblioteca"
          />
        </div>

        <div className="library-filter-pills" role="group" aria-label="Filtrar por estado">
          {[
            { id: 'ALL', label: 'Todas' },
            { id: 'READY', label: 'Listas' },
            { id: 'PROCESSING', label: 'En proceso' },
            { id: 'NEEDS_REVIEW', label: 'Por revisar' },
          ].map((f) => (
            <button
              key={f.id}
              type="button"
              className={`pill-btn ${statusFilter === f.id ? 'active' : ''}`}
              onClick={() => setStatusFilter(f.id)}
            >
              {f.label}
            </button>
          ))}
        </div>

        <button
          type="button"
          className="btn-secondary-action"
          onClick={onRefresh}
          disabled={isLoading}
        >
          {isLoading ? 'Actualizando...' : 'Actualizar lista'}
        </button>
      </div>

      {filteredItems.length === 0 ? (
        <div className="library-empty-state">
          <p>
            {items.length === 0
              ? 'Todavía no hay canciones en la biblioteca. Sube tu primera canción en la pestaña "Convertir canción".'
              : 'No encontramos canciones que coincidan con tu búsqueda o filtro actual.'}
          </p>
        </div>
      ) : (
        <div className="library-cards-grid">
          {filteredItems.map((item) => {
            const canOpenStand = item.processingStatus !== 'FAILED';
            const updatedLabel = new Date(item.lastUpdatedAt).toLocaleString('es-ES', {
              day: '2-digit',
              month: 'short',
              hour: '2-digit',
              minute: '2-digit',
            });

            return (
              <article key={item.songId} className="library-song-card">
                <header className="library-card-header">
                  <div>
                    <h3 className="library-song-title">{item.title}</h3>
                    {item.artist && <div className="library-song-artist">{item.artist}</div>}
                  </div>
                  <span className={`library-status-badge status-${item.processingStatus.toLowerCase()}`}>
                    {item.friendlyStatusLabel}
                  </span>
                </header>

                <div className="library-card-meta">
                  <span>
                    {item.hasOriginalAudio ? '🎙️ Grabación original guardada' : '🎼 Fuente de partitura'}
                  </span>
                  {item.detectedKey && <span>Tonalidad: <strong>{item.detectedKey}</strong></span>}
                  {item.detectedBpm && <span>Tempo: <strong>{item.detectedBpm} BPM</strong></span>}
                  <span>Actualizada: {updatedLabel}</span>
                </div>

                <div className="library-card-tags">
                  <div className="library-tag-group">
                    <span className="library-tag-label">Formatos disponibles:</span>
                    {item.availableReadingFormats.length > 0 ? (
                      item.availableReadingFormats.map((fmt) => (
                        <span key={fmt} className="library-pill format-pill">{fmt}</span>
                      ))
                    ) : (
                      <span className="library-muted-note">En preparación</span>
                    )}
                  </div>

                  {item.availableInstruments.length > 0 && (
                    <div className="library-tag-group">
                      <span className="library-tag-label">Instrumentos:</span>
                      {item.availableInstruments.map((inst) => (
                        <span key={inst} className="library-pill inst-pill">{inst}</span>
                      ))}
                    </div>
                  )}

                  <div className="library-review-line">
                    Estado de revisión: <strong>{REVIEW_LABEL_MAP[item.humanReviewStatus]}</strong>
                  </div>
                </div>

                <footer className="library-card-actions">
                  {canOpenStand && (
                    <button
                      type="button"
                      className="btn-primary-action"
                      onClick={() => onOpenInStand(item)}
                    >
                      📖 Abrir en Atril Digital
                    </button>
                  )}
                  {canReview && item.audioAssetId && item.latestProposalId && (
                    <button
                      type="button"
                      className="btn-secondary-action"
                      onClick={() => onOpenReview(item)}
                    >
                      ✏️ Revisar música
                    </button>
                  )}
                </footer>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
};

export default MusicalLibraryPanel;
