/**
 * @file AuthorizedLinkInputPanel.tsx
 * @description Panel intuitivo en español para ingresar enlaces de YouTube (vista previa embebida
 * conforme a políticas sin extracción de medios) o enlaces HTTPS directos de audio autorizado.
 */

import React, { useState } from 'react';
import {
  BethesdaApiClient,
  type AutoConvertAudioResultDTO,
  type YouTubeLinkReferenceDTO,
} from '../../core/api/api-client.ts';
import { formatFriendlyErrorMessage } from './friendly-status-mapper.ts';

export interface AuthorizedLinkInputPanelProps {
  readonly client: BethesdaApiClient;
  readonly canUploadOrLink: boolean;
  readonly initialSongId?: string | undefined;
  readonly onDirectAudioJobStarted: (job: AutoConvertAudioResultDTO) => void;
  readonly onSwitchToUploadForSong: (songId: string | null) => void;
  readonly onError: (message: string) => void;
}

function looksLikeYouTubeUrl(url: string): boolean {
  const lower = url.trim().toLowerCase();
  return (
    lower.includes('youtube.com/') ||
    lower.includes('youtu.be/') ||
    lower.includes('youtube-nocookie.com/')
  );
}

export const AuthorizedLinkInputPanel: React.FC<AuthorizedLinkInputPanelProps> = ({
  client,
  canUploadOrLink,
  initialSongId,
  onDirectAudioJobStarted,
  onSwitchToUploadForSong,
  onError,
}) => {
  const [urlInput, setUrlInput] = useState<string>('');
  const [titleInput, setTitleInput] = useState<string>('');
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [youtubeRef, setYoutubeRef] = useState<YouTubeLinkReferenceDTO | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedUrl = urlInput.trim();
    if (!trimmedUrl) {
      onError('Pega un enlace válido antes de continuar.');
      return;
    }
    if (!canUploadOrLink) {
      onError('Tu cuenta actual es de solo lectura y no puede registrar enlaces nuevos.');
      return;
    }

    setIsLoading(true);
    setYoutubeRef(null);
    try {
      if (looksLikeYouTubeUrl(trimmedUrl)) {
        const ref = await client.registerYouTubeLink({
          url: trimmedUrl,
          ...(initialSongId ? { songId: initialSongId } : {}),
          ...(titleInput.trim() ? { title: titleInput.trim() } : {}),
          associateWithSong: true,
        });
        setYoutubeRef(ref);
      } else {
        const started = await client.ingestDirectAudioUrl({
          url: trimmedUrl,
          ...(initialSongId ? { songId: initialSongId } : {}),
          ...(titleInput.trim() ? { title: titleInput.trim() } : {}),
        });
        onDirectAudioJobStarted(started);
      }
    } catch (err) {
      onError(formatFriendlyErrorMessage(err instanceof Error ? err.message : String(err)));
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <section className="authorized-link-panel" aria-label="Utilizar un enlace de canción">
      <form onSubmit={(e) => void handleSubmit(e)} className="link-ingestion-form">
        <label className="link-field-label">
          Enlace de YouTube o enlace HTTPS directo a tu archivo de audio autorizado
          <input
            type="url"
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder="https://www.youtube.com/watch?v=... o https://tu-servidor/cancion.mp3"
            className="link-url-input"
            required
          />
        </label>

        <label className="link-field-label">
          Nombre de la canción (opcional)
          <input
            type="text"
            value={titleInput}
            onChange={(e) => setTitleInput(e.target.value)}
            placeholder="Ej: Alaba a Dios"
            className="link-title-input"
          />
        </label>

        <p className="link-policy-note">
          Si pegas un enlace de YouTube, se mostrará como referencia visual oficial junto a la canción sin descargar el video. Si cuentas con tu grabación propia en un enlace HTTPS autorizado, comenzaremos a preparar tus materiales automáticamente.
        </p>

        <div className="link-form-actions">
          <button
            type="submit"
            className="btn-primary-action"
            disabled={isLoading || !canUploadOrLink}
          >
            {isLoading ? 'Verificando enlace...' : 'Continuar con este enlace'}
          </button>
        </div>
      </form>

      {youtubeRef && (
        <div className="youtube-reference-card" role="status">
          <div className="youtube-reference-header">
            <div>
              <h3>{youtubeRef.title}</h3>
              {youtubeRef.authorName && <p className="youtube-author">Canal: {youtubeRef.authorName}</p>}
            </div>
            <span className="library-pill">Referencia oficial vinculada</span>
          </div>

          <div className="youtube-embed-wrapper">
            <iframe
              src={youtubeRef.embedUrl}
              title={youtubeRef.title}
              allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
              allowFullScreen
              className="youtube-embed-frame"
            />
          </div>

          <p className="youtube-guidance-text">{youtubeRef.guidanceMessage}</p>

          <div className="ready-primary-actions">
            <button
              type="button"
              className="btn-primary-action"
              onClick={() => onSwitchToUploadForSong(youtubeRef.songId)}
            >
              Subir archivo de audio propio para esta canción
            </button>
            <a
              href={youtubeRef.canonicalUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="btn-secondary-action"
            >
              Abrir en YouTube
            </a>
          </div>
        </div>
      )}
    </section>
  );
};

export default AuthorizedLinkInputPanel;
