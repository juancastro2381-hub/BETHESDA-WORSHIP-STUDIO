/**
 * @file ConversionCenterWorkspace.tsx
 * @description Centro de Conversión Musical intuitivo en español para músicos de iglesia (GATE 8).
 * Permite subir un archivo musical o ingresar un enlace autorizado (YouTube como referencia visual
 * o audio HTTPS directo), seguir progreso real en 6 etapas sin jerga técnica, consultar la
 * biblioteca de la iglesia, ejecutar revisión musical (solo revisores) y abrir en el Atril Digital.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BethesdaApiClient,
  type AudioDraftProposalDTO,
  type AudioJobStatusDTO,
  type AutoConvertAudioResultDTO,
  type MusicLibraryItemDTO,
} from '../../core/api/api-client.ts';
import { useAuth } from '../../core/auth/use-auth.ts';
import {
  ConversionEngine,
  FormatCapabilitiesEvaluator,
  inspectAudioSignature,
  type ConversionExportResult,
  type ConversionTargetFormat,
  type SourceCapabilitySummary,
} from '../../core/conversion/index.ts';
import { CanonicalMusicPayload, Timeline } from '../../core/canonical-model/index.ts';
import {
  IngestionValidator,
  SUPPORTED_FORMAT_REGISTRY,
} from '../../core/ingestion/validation.ts';
import { type WorkspaceDiagnostic } from '../../core/workspace/types.ts';
import { DiagnosticPanel } from '../workspace/DiagnosticPanel.tsx';
import { AuthorizedLinkInputPanel } from './AuthorizedLinkInputPanel.tsx';
import { probeAudioFileDurationSeconds } from './file-metadata-helper.ts';
import {
  FRIENDLY_AUDIO_STAGE_STEPS,
  formatDurationSpanish,
  formatFileSizeSpanish,
  formatFriendlyErrorMessage,
  mapAvailabilityToSpanishBadge,
  mapJobToFriendlyStage,
  mapReadingFormatToSpanishLabel,
  mapUnavailabilityToFriendlyMessage,
} from './friendly-status-mapper.ts';
import { MusicalLibraryPanel } from './MusicalLibraryPanel.tsx';
import { MusicalReviewPanel } from './MusicalReviewPanel.tsx';
import { SuperAdminDiagnosticsPanel } from './SuperAdminDiagnosticsPanel.tsx';

export interface ConversionCenterWorkspaceProps {
  readonly initialSongId?: string | undefined;
  readonly diagnostics?: readonly WorkspaceDiagnostic[] | undefined;
  readonly onOpenInMusicStand?: (
    payload: CanonicalMusicPayload,
    meta?: { title: string; artist?: string; format?: string }
  ) => void;
  readonly onOpenPersistedSongInStand?: (
    songId: string,
    options?: { audioId?: string; versionId?: string }
  ) => Promise<void> | void;
  readonly onClose?: () => void;
  readonly apiClient?: BethesdaApiClient;
}

const ACTIVE_AUDIO_JOB_STORAGE_KEY = 'bws_active_audio_conversion_job_id';

const UNIVERSAL_ACCEPT_ATTR = SUPPORTED_FORMAT_REGISTRY.flatMap((entry) => entry.extensions).join(
  ','
);

function isAudioExtension(filename: string): boolean {
  const lower = filename.toLowerCase().trim();
  const audioEntry = SUPPORTED_FORMAT_REGISTRY.find((e) => e.category === 'AUDIO');
  if (!audioEntry) return false;
  return audioEntry.extensions.some((ext) => lower.endsWith(ext));
}

function isBinaryDocumentOrMidi(filename: string): boolean {
  const lower = filename.toLowerCase().trim();
  return (
    IngestionValidator.isBinaryFilename(lower) ||
    SUPPORTED_FORMAT_REGISTRY.some(
      (entry) => entry.isBinary && entry.extensions.some((ext) => lower.endsWith(ext))
    )
  );
}

export const ConversionCenterWorkspace: React.FC<ConversionCenterWorkspaceProps> = ({
  initialSongId,
  diagnostics = [],
  onOpenInMusicStand,
  onOpenPersistedSongInStand,
  onClose,
  apiClient,
}) => {
  const client = apiClient ?? BethesdaApiClient.getInstance();
  const { user, hasRole, isReadOnlyOffline } = useAuth();
  const engineRef = useRef(new ConversionEngine());
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const isSuperAdmin = typeof hasRole === 'function' && hasRole('SUPER_ADMIN');
  const isReviewer =
    typeof hasRole === 'function' &&
    (hasRole('WORSHIP_LEADER') || hasRole('ADMIN') || hasRole('SUPER_ADMIN'));
  const canUploadOrLink = Boolean(
    user &&
      !isReadOnlyOffline &&
      typeof hasRole === 'function' &&
      (hasRole('MUSICIAN') || hasRole('WORSHIP_LEADER') || hasRole('ADMIN') || hasRole('SUPER_ADMIN'))
  );

  const [activeTab, setActiveTab] = useState<'convert' | 'library' | 'review' | 'diagnostics'>(
    'convert'
  );
  const [inputSourceMode, setInputSourceMode] = useState<'file' | 'link'>('file');
  const [linkedSongId, setLinkedSongId] = useState<string | undefined>(initialSongId);
  const [isDragging, setIsDragging] = useState<boolean>(false);

  // Archivo seleccionado pendiente de envío explícito (§3.2)
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [pendingFileDurationSec, setPendingFileDurationSec] = useState<number | null>(null);
  const [sourceSummary, setSourceSummary] = useState<SourceCapabilitySummary | null>(null);

  // Estado del flujo automático de audio persistente
  const [activeAudioJob, setActiveAudioJob] = useState<AudioJobStatusDTO | null>(null);
  const [completedDraft, setCompletedDraft] = useState<AudioDraftProposalDTO | null>(null);
  const [isSubmittingUpload, setIsSubmittingUpload] = useState<boolean>(false);

  // Estado para archivos estructurados / documentos visuales (MIDI, MusicXML, ChordPro, TAB, TXT, PDF)
  const [structuredExport, setStructuredExport] = useState<ConversionExportResult | null>(null);
  const [visualNotice, setVisualNotice] = useState<string | null>(null);
  const [friendlyError, setFriendlyError] = useState<string | null>(null);

  // Estado de biblioteca de canciones y revisión musical
  const [libraryItems, setLibraryItems] = useState<MusicLibraryItemDTO[]>([]);
  const [isLoadingLibrary, setIsLoadingLibrary] = useState<boolean>(false);
  const [isSavingReview, setIsSavingReview] = useState<boolean>(false);
  const [reviewFeedback, setReviewFeedback] = useState<string | null>(null);

  const supportedSummaryLabels = useMemo(() => {
    const uniqueExts = Array.from(
      new Set(SUPPORTED_FORMAT_REGISTRY.flatMap((entry) => entry.extensions))
    ).map((ext) => ext.replace('.', '').toUpperCase());
    return uniqueExts.join(' · ');
  }, []);

  const saveActiveJobIdToSession = useCallback((jobId: string | null) => {
    try {
      if (typeof window === 'undefined' || !window.sessionStorage) return;
      if (jobId) {
        window.sessionStorage.setItem(ACTIVE_AUDIO_JOB_STORAGE_KEY, jobId);
      } else {
        window.sessionStorage.removeItem(ACTIVE_AUDIO_JOB_STORAGE_KEY);
      }
    } catch {
      // Ignorar restricciones de sessionStorage
    }
  }, []);

  const refreshLibrary = useCallback(async () => {
    if (!user || isReadOnlyOffline) return;
    setIsLoadingLibrary(true);
    try {
      const list = await client.getMusicLibrary();
      setLibraryItems(list);
    } catch {
      // No interrumpir flujo principal si falla recarga en segundo plano
    } finally {
      setIsLoadingLibrary(false);
    }
  }, [client, user, isReadOnlyOffline]);

  const loadCompletedDraftForJob = useCallback(
    async (job: AudioJobStatusDTO) => {
      if (!job.audioAssetId || !job.proposalId || !isReviewer) return;
      try {
        const draft = await client.getAudioDraft(job.audioAssetId, job.proposalId);
        setCompletedDraft(draft);
      } catch {
        // Si el usuario no es revisor o no se cargó el borrador, aún puede abrir el material en el atril
      }
    },
    [client, isReviewer]
  );

  // Restaurar trabajo activo al volver a la página o refrescar navegador
  useEffect(() => {
    if (!user || isReadOnlyOffline) return;
    let cancelled = false;

    const restore = async () => {
      try {
        let savedJobId: string | null = null;
        try {
          if (typeof window !== 'undefined' && window.sessionStorage) {
            savedJobId = window.sessionStorage.getItem(ACTIVE_AUDIO_JOB_STORAGE_KEY);
          }
        } catch {
          savedJobId = null;
        }

        if (savedJobId) {
          const restored = await client.getAudioJobStatus(savedJobId);
          if (!cancelled) {
            setActiveAudioJob(restored);
            if (restored.status === 'REVIEW_REQUIRED' || restored.status === 'COMPLETED') {
              await loadCompletedDraftForJob(restored);
            }
            return;
          }
        }

        const jobs = await client.listAudioJobs();
        if (cancelled || jobs.length === 0) return;
        const ongoing = jobs.find((j) => j.status === 'PENDING' || j.status === 'PROCESSING');
        const target = ongoing ?? jobs[0]!;
        if (ongoing) {
          saveActiveJobIdToSession(ongoing.jobId);
          setActiveAudioJob(ongoing);
        } else if (linkedSongId && target.songId === linkedSongId) {
          setActiveAudioJob(target);
          if (target.status === 'REVIEW_REQUIRED' || target.status === 'COMPLETED') {
            await loadCompletedDraftForJob(target);
          }
        }
      } catch {
        // Silencioso en montaje inicial
      }
    };

    void restore();
    void refreshLibrary();

    return () => {
      cancelled = true;
    };
  }, [
    client,
    user,
    isReadOnlyOffline,
    linkedSongId,
    loadCompletedDraftForJob,
    refreshLibrary,
    saveActiveJobIdToSession,
  ]);

  // Sondeo automático mientras hay un trabajo de audio activo en segundo plano
  useEffect(() => {
    if (
      !activeAudioJob ||
      (activeAudioJob.status !== 'PENDING' && activeAudioJob.status !== 'PROCESSING')
    ) {
      return;
    }

    let cancelled = false;
    const poll = async () => {
      try {
        const updated = await client.getAudioJobStatus(activeAudioJob.jobId);
        if (cancelled) return;
        setActiveAudioJob(updated);
        if (updated.status === 'REVIEW_REQUIRED' || updated.status === 'COMPLETED') {
          saveActiveJobIdToSession(null);
          await loadCompletedDraftForJob(updated);
          void refreshLibrary();
        } else if (updated.status === 'FAILED' || updated.status === 'CANCELLED') {
          saveActiveJobIdToSession(null);
          if (updated.status === 'FAILED') {
            setFriendlyError(formatFriendlyErrorMessage(updated.errorMessage));
          }
        }
      } catch {
        // Reintentar en siguiente ciclo sin perder estado
      }
    };

    const id = setInterval(() => void poll(), 2000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [activeAudioJob, client, loadCompletedDraftForJob, refreshLibrary, saveActiveJobIdToSession]);

  const handleOpenLibraryItemInStand = async (item: MusicLibraryItemDTO) => {
    if (onOpenPersistedSongInStand) {
      await onOpenPersistedSongInStand(item.songId, {
        ...(item.audioAssetId ? { audioId: item.audioAssetId } : {}),
      });
    }
  };

  const handleOpenLibraryItemReview = async (item: MusicLibraryItemDTO) => {
    if (!isReviewer || !item.audioAssetId || !item.latestProposalId) return;
    try {
      const draft = await client.getAudioDraft(item.audioAssetId, item.latestProposalId);
      setCompletedDraft(draft);
      setReviewFeedback(null);
      setActiveTab('review');
    } catch (err) {
      setFriendlyError(
        formatFriendlyErrorMessage(err instanceof Error ? err.message : String(err))
      );
    }
  };

  const handleFileChosen = async (file: File) => {
    setFriendlyError(null);
    setStructuredExport(null);
    setVisualNotice(null);
    setSourceSummary(null);
    setPendingFile(file);
    setPendingFileDurationSec(null);

    if (isAudioExtension(file.name) || file.type.startsWith('audio/')) {
      const dur = await probeAudioFileDurationSeconds(file).catch(() => null);
      setPendingFileDurationSec(dur);
    }
  };

  const clearPendingFile = () => {
    setPendingFile(null);
    setPendingFileDurationSec(null);
    setFriendlyError(null);
  };

  const submitPendingFileForConversion = async () => {
    if (!pendingFile || isSubmittingUpload) return;
    const file = pendingFile;
    setFriendlyError(null);
    setStructuredExport(null);
    setVisualNotice(null);
    setSourceSummary(null);
    setIsSubmittingUpload(true);

    try {
      const buffer = await file.arrayBuffer();
      const rawBytes = new Uint8Array(buffer);
      const audioCheck = inspectAudioSignature(rawBytes);

      if (audioCheck.valid || isAudioExtension(file.name)) {
        if (!audioCheck.valid) {
          setFriendlyError(
            formatFriendlyErrorMessage(
              audioCheck.reason ??
                'El archivo de audio no tiene una firma binaria válida o está dañado.'
            )
          );
          return;
        }
        if (!user) {
          setFriendlyError(
            'Inicia sesión para convertir tu grabación y guardarla en tu biblioteca musical.'
          );
          return;
        }
        if (isReadOnlyOffline) {
          setFriendlyError(
            'Estás en modo sin conexión. Conéctate a la red para convertir un nuevo audio.'
          );
          return;
        }
        if (!canUploadOrLink) {
          setFriendlyError(
            'Tu cuenta actual es de solo lectura. Pide a un músico autorizado o director de alabanza que suba la grabación.'
          );
          return;
        }

        // Flujo automático completo sin pasos técnicos manuales
        setCompletedDraft(null);
        const startedJob = await client.autoConvertAudioFile(file, {
          ...(linkedSongId ? { songId: linkedSongId } : {}),
          ...(pendingFileDurationSec ? { durationSeconds: pendingFileDurationSec } : {}),
          enableLyricsAsr: false,
          languageHint: 'es',
        });
        setActiveAudioJob(startedJob);
        saveActiveJobIdToSession(startedJob.jobId);
        void refreshLibrary();
        return;
      }

      // Archivos estructurados o documentos visuales: validar firma real y procesar con el motor canónico
      const binaryMode = isBinaryDocumentOrMidi(file.name);
      const textContent = binaryMode
        ? undefined
        : new TextDecoder('utf-8', { fatal: false }).decode(rawBytes);

      if (binaryMode) {
        const binCheck = IngestionValidator.validateBytes(rawBytes, file.name);
        if (!binCheck.valid && binCheck.diagnostic?.code !== 'AUDIO_REQUIRES_CONVERSION_CENTER') {
          setFriendlyError(formatFriendlyErrorMessage(binCheck.diagnostic?.message));
          return;
        }
        if (binCheck.format === 'PDF' || binCheck.format === 'IMAGE') {
          const payload = new CanonicalMusicPayload({
            title: file.name.replace(/\.[^/.]+$/, '') || 'Partitura visual',
            timeline: new Timeline({ tpqn: 480, measureCount: 0, totalDurationTicks: 0 }),
            measures: [],
            sections: [],
            instrumentTracks: [],
            metadata: {
              isVisualOnly: true,
              sourceFormat: binCheck.format,
              filename: file.name,
            },
          });
          setVisualNotice(
            'Documento visual listo para mostrar en el atril como referencia. Conservamos la partitura original tal como fue subida sin inventar notas.'
          );
          if (onOpenInMusicStand) {
            onOpenInMusicStand(payload, {
              title: payload.title,
              format: binCheck.format,
            });
          }
          return;
        }
      }

      const category = FormatCapabilitiesEvaluator.detectSourceCategory(
        file.name,
        binaryMode ? rawBytes : textContent
      );
      if (category === 'UNKNOWN_UNSUPPORTED') {
        setFriendlyError(
          'No reconocimos el formato de este archivo. Verifica que sea audio, partitura, cifrado o documento visual compatible.'
        );
        return;
      }

      const capSummary = FormatCapabilitiesEvaluator.getSourceCapabilitySummary(
        category,
        file.name
      );
      setSourceSummary(capSummary);

      const preferredTarget: ConversionTargetFormat =
        category === 'TXT_LYRICS'
          ? 'LYRICS_ONLY'
          : category === 'TABLATURE_ASCII'
            ? 'TABLATURE'
            : category === 'STRUCTURED_MIDI'
              ? 'MUSIC_XML'
              : 'CHORD_PRO';

      const exportRes = engineRef.current.convertSource(
        binaryMode ? rawBytes : (textContent ?? ''),
        file.name,
        { targetFormat: preferredTarget }
      );

      if (!exportRes.success || !exportRes.canonicalPayload) {
        const msg =
          exportRes.diagnostics[0]?.message ??
          'No fue posible organizar el material musical de este archivo.';
        setFriendlyError(formatFriendlyErrorMessage(msg));
        return;
      }

      setStructuredExport(exportRes);
    } catch (err) {
      setFriendlyError(
        formatFriendlyErrorMessage(err instanceof Error ? err.message : String(err))
      );
    } finally {
      setIsSubmittingUpload(false);
    }
  };

  const handleCancelActiveJob = async () => {
    if (!activeAudioJob) return;
    try {
      const updated = await client.cancelAudioJob(activeAudioJob.jobId);
      setActiveAudioJob(updated);
      saveActiveJobIdToSession(null);
    } catch (err) {
      setFriendlyError(formatFriendlyErrorMessage(err instanceof Error ? err.message : String(err)));
    }
  };

  const handleRetryActiveJob = async () => {
    if (!activeAudioJob) return;
    setFriendlyError(null);
    try {
      const retried = await client.retryAudioJob(activeAudioJob.jobId);
      setActiveAudioJob(retried);
      setCompletedDraft(null);
      saveActiveJobIdToSession(retried.jobId);
    } catch (err) {
      setFriendlyError(formatFriendlyErrorMessage(err instanceof Error ? err.message : String(err)));
    }
  };

  const handleDownloadArtifact = (
    filename: string,
    mimeType: string,
    content: string,
    isBinary: boolean
  ) => {
    if (typeof document === 'undefined') return;
    let blob: Blob;
    if (isBinary) {
      const raw = window.atob(content);
      const arr = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
      blob = new Blob([arr], { type: mimeType });
    } else {
      blob = new Blob([content], { type: mimeType });
    }
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const handleOpenCompletedAudioInStand = async () => {
    if (activeAudioJob?.songId && onOpenPersistedSongInStand) {
      await onOpenPersistedSongInStand(activeAudioJob.songId, {
        ...(activeAudioJob.audioAssetId ? { audioId: activeAudioJob.audioAssetId } : {}),
      });
      return;
    }
    if (completedDraft?.proposedCanonicalPayload && onOpenInMusicStand) {
      const payload = CanonicalMusicPayload.fromJSON(completedDraft.proposedCanonicalPayload);
      onOpenInMusicStand(payload, { title: completedDraft.title });
    }
  };

  const handleDirectAudioJobStarted = (job: AutoConvertAudioResultDTO) => {
    setFriendlyError(null);
    setCompletedDraft(null);
    setActiveAudioJob(job);
    saveActiveJobIdToSession(job.jobId);
    void refreshLibrary();
  };

  const friendlyProgress = mapJobToFriendlyStage(activeAudioJob);
  const isJobInProgress =
    activeAudioJob && (activeAudioJob.status === 'PENDING' || activeAudioJob.status === 'PROCESSING');

  return (
    <main
      className="conversion-center-workspace friendly-church-ux"
      aria-label="Convertidor musical de Worship Studio"
    >
      <header className="conversion-hero-header">
        <div>
          <h1 className="conversion-hero-title">Convierte tu canción en material musical</h1>
          <p className="conversion-hero-subtitle">
            Sube una canción o proporciona un enlace autorizado. Worship Studio preparará automáticamente el material disponible para tus músicos.
          </p>
        </div>
        {onClose && (
          <button type="button" className="btn-secondary-action" onClick={onClose}>
            Volver al atril
          </button>
        )}
      </header>

      <nav className="conversion-mode-tabs" aria-label="Secciones de conversión y biblioteca">
        <button
          type="button"
          className={`tab-pill ${activeTab === 'convert' ? 'active' : ''}`}
          onClick={() => setActiveTab('convert')}
        >
          🎵 Convertir canción
        </button>
        <button
          type="button"
          className={`tab-pill ${activeTab === 'library' ? 'active' : ''}`}
          onClick={() => {
            setActiveTab('library');
            void refreshLibrary();
          }}
        >
          📚 Biblioteca de canciones ({libraryItems.length})
        </button>
        {isReviewer && completedDraft && (
          <button
            type="button"
            className={`tab-pill ${activeTab === 'review' ? 'active' : ''}`}
            onClick={() => setActiveTab('review')}
          >
            ✏️ Revisar música
          </button>
        )}
        {isSuperAdmin && (
          <button
            type="button"
            className={`tab-pill ${activeTab === 'diagnostics' ? 'active' : ''}`}
            onClick={() => setActiveTab('diagnostics')}
          >
            🛠️ Diagnósticos técnicos
          </button>
        )}
      </nav>

      {friendlyError && (
        <div className="friendly-error-banner" role="alert">
          <div className="error-banner-body">
            <strong>No pudimos completar esta operación</strong>
            <p>{friendlyError}</p>
          </div>
          <div className="error-banner-actions">
            {activeAudioJob &&
              (activeAudioJob.status === 'FAILED' || activeAudioJob.status === 'CANCELLED') && (
                <button
                  type="button"
                  className="btn-secondary-action"
                  onClick={() => void handleRetryActiveJob()}
                >
                  Intentar nuevamente
                </button>
              )}
            <button
              type="button"
              className="btn-link-dismiss"
              onClick={() => setFriendlyError(null)}
            >
              Cerrar aviso
            </button>
          </div>
        </div>
      )}

      {activeTab === 'convert' && (
        <div className="conversion-main-flow">
          <div className="input-source-switcher" role="group" aria-label="Elige cómo agregar tu canción">
            <button
              type="button"
              className={`source-mode-btn ${inputSourceMode === 'file' ? 'active' : ''}`}
              onClick={() => setInputSourceMode('file')}
            >
              📁 Subir archivo musical
            </button>
            <button
              type="button"
              className={`source-mode-btn ${inputSourceMode === 'link' ? 'active' : ''}`}
              onClick={() => setInputSourceMode('link')}
            >
              🔗 Utilizar un enlace de canción
            </button>
          </div>

          {inputSourceMode === 'file' ? (
            <>
              <section
                className={`friendly-upload-dropzone ${isDragging ? 'dragging' : ''}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDragging(true);
                }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDragging(false);
                  const f = e.dataTransfer.files?.[0];
                  if (f) void handleFileChosen(f);
                }}
                onClick={() => fileInputRef.current?.click()}
                role="button"
                tabIndex={0}
                aria-label="Subir archivo musical o grabación"
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    fileInputRef.current?.click();
                  }
                }}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept={UNIVERSAL_ACCEPT_ATTR}
                  className="visually-hidden-input"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleFileChosen(f);
                    e.target.value = '';
                  }}
                />
                <div className="upload-dropzone-icon" aria-hidden="true">
                  🎶
                </div>
                <h2 className="upload-dropzone-title">
                  Arrastra tu canción o partitura aquí, o haz clic para elegir un archivo
                </h2>
                <p className="upload-dropzone-formats">
                  Formatos compatibles: {supportedSummaryLabels}
                </p>
              </section>

              {pendingFile && (
                <section className="pending-file-card" aria-label="Archivo seleccionado">
                  <div className="pending-file-details">
                    <div>
                      <strong>{pendingFile.name}</strong>
                      <div className="pending-file-meta">
                        <span>Tamaño: {formatFileSizeSpanish(pendingFile.size)}</span>
                        {formatDurationSpanish(pendingFileDurationSec) && (
                          <span>Duración: {formatDurationSpanish(pendingFileDurationSec)}</span>
                        )}
                      </div>
                    </div>

                    <div className="ready-primary-actions">
                      <button
                        type="button"
                        className="btn-primary-action"
                        onClick={() => void submitPendingFileForConversion()}
                        disabled={isSubmittingUpload}
                      >
                        {isSubmittingUpload ? 'Iniciando conversión...' : 'Convertir canción'}
                      </button>
                      <button
                        type="button"
                        className="btn-secondary-action"
                        onClick={() => fileInputRef.current?.click()}
                        disabled={isSubmittingUpload}
                      >
                        Cambiar archivo
                      </button>
                      <button
                        type="button"
                        className="btn-secondary-action"
                        onClick={clearPendingFile}
                        disabled={isSubmittingUpload}
                      >
                        Quitar
                      </button>
                    </div>
                  </div>
                </section>
              )}
            </>
          ) : (
            <AuthorizedLinkInputPanel
              client={client}
              canUploadOrLink={canUploadOrLink}
              initialSongId={linkedSongId}
              onDirectAudioJobStarted={handleDirectAudioJobStarted}
              onSwitchToUploadForSong={(songIdFromLink) => {
                if (songIdFromLink) setLinkedSongId(songIdFromLink);
                setInputSourceMode('file');
              }}
              onError={(msg) => setFriendlyError(msg)}
            />
          )}

          {visualNotice && (
            <div className="friendly-info-card" role="status">
              <h3>Partitura visual lista</h3>
              <p>{visualNotice}</p>
            </div>
          )}

          {activeAudioJob && (
            <section className="friendly-progress-card" aria-label="Progreso de tu canción">
              <div className="progress-card-top">
                <div>
                  <h3>{activeAudioJob.title || pendingFile?.name || 'Tu canción'}</h3>
                  <p className="progress-friendly-label">{friendlyProgress.label}</p>
                </div>
                {typeof friendlyProgress.progressPercent === 'number' && (
                  <span className="progress-percent-pill">{friendlyProgress.progressPercent}%</span>
                )}
              </div>

              <div className="friendly-steps-track" role="list">
                {FRIENDLY_AUDIO_STAGE_STEPS.map((step) => {
                  const isDone =
                    friendlyProgress.stepNumber > step.index ||
                    (friendlyProgress.code === 'READY' && step.code === 'READY');
                  const isCurrent =
                    friendlyProgress.stepNumber === step.index && friendlyProgress.code !== 'READY';
                  return (
                    <div
                      key={step.code}
                      role="listitem"
                      className={`friendly-step-item ${isDone ? 'done' : isCurrent ? 'active' : 'pending'}`}
                    >
                      <span className="step-dot">{isDone ? '✓' : step.index}</span>
                      <span className="step-text">{step.label}</span>
                    </div>
                  );
                })}
              </div>

              {isJobInProgress && (
                <div className="progress-actions-row">
                  <button
                    type="button"
                    className="btn-secondary-action"
                    onClick={() => void handleCancelActiveJob()}
                  >
                    Cancelar procesamiento
                  </button>
                </div>
              )}

              {(activeAudioJob.status === 'REVIEW_REQUIRED' ||
                activeAudioJob.status === 'COMPLETED') && (
                <div className="conversion-ready-summary">
                  {completedDraft && (
                    <div className="ready-musical-facts">
                      {completedDraft.detectedKey && (
                        <span>
                          Tonalidad: <strong>{completedDraft.detectedKey}</strong>
                        </span>
                      )}
                      {completedDraft.detectedBpm && (
                        <span>
                          Tempo: <strong>{completedDraft.detectedBpm} BPM</strong>
                        </span>
                      )}
                      {completedDraft.detectedTimeSignature && (
                        <span>
                          Compás: <strong>{completedDraft.detectedTimeSignature}</strong>
                        </span>
                      )}
                      {completedDraft.analysisSummary.tracks &&
                        completedDraft.analysisSummary.tracks.length > 0 && (
                          <span>
                            Instrumentos disponibles:{' '}
                            <strong>
                              {completedDraft.analysisSummary.tracks
                                .map((t) => t.displayName)
                                .join(', ')}
                            </strong>
                          </span>
                        )}
                    </div>
                  )}

                  {activeAudioJob.needsHumanReview && (
                    <p className="ready-review-gentle-hint">
                      Ya puedes abrir tu canción en el Atril Digital. Algunos compases pueden beneficiarse de un ajuste rápido por un revisor musical.
                    </p>
                  )}

                  {completedDraft && (
                    <div className="ready-formats-availability">
                      {(['MUSIC_XML', 'CHORD_PRO', 'LYRICS_ONLY', 'TABLATURE', 'MIDI'] as const).map(
                        (fmt) => {
                          const target = completedDraft.targets[fmt];
                          const label = mapReadingFormatToSpanishLabel(fmt);
                          const badge = mapAvailabilityToSpanishBadge(
                            target?.availabilityStatus,
                            Boolean(target?.generatable && target?.content)
                          );
                          if (target?.generatable && target.content) {
                            return (
                              <button
                                key={fmt}
                                type="button"
                                className={`btn-download-chip format-availability-chip tone-${badge.tone}`}
                                onClick={() =>
                                  handleDownloadArtifact(
                                    target.filename,
                                    target.mimeType,
                                    target.content!,
                                    target.isBinary
                                  )
                                }
                                title={badge.label}
                              >
                                ⬇ {label} — {badge.label}
                              </button>
                            );
                          }
                          return (
                            <span
                              key={fmt}
                              className="format-unavailable-note"
                              title={mapUnavailabilityToFriendlyMessage(fmt, target?.reason)}
                            >
                              {label}: {mapUnavailabilityToFriendlyMessage(fmt, target?.reason)}
                            </span>
                          );
                        }
                      )}
                    </div>
                  )}

                  <div className="ready-primary-actions">
                    <button
                      type="button"
                      className="btn-primary-action btn-open-atril-hero"
                      onClick={() => void handleOpenCompletedAudioInStand()}
                    >
                      📖 Abrir en Atril Digital
                    </button>

                    {isReviewer && completedDraft && (
                      <button
                        type="button"
                        className="btn-secondary-action"
                        onClick={() => setActiveTab('review')}
                      >
                        ✏️ Revisar y aprobar música
                      </button>
                    )}
                  </div>
                </div>
              )}
            </section>
          )}

          {structuredExport?.canonicalPayload && (
            <section className="conversion-ready-summary" aria-label="Material musical preparado">
              <h3>{structuredExport.canonicalPayload.title}</h3>
              <p>
                Tu archivo se organizó correctamente y ya está listo para leerse en el atril digital.
              </p>
              <div className="ready-primary-actions">
                {onOpenInMusicStand && (
                  <button
                    type="button"
                    className="btn-primary-action btn-open-atril-hero"
                    onClick={() =>
                      onOpenInMusicStand(structuredExport.canonicalPayload!, {
                        title: structuredExport.canonicalPayload!.title,
                        format: structuredExport.targetFormat,
                      })
                    }
                  >
                    📖 Abrir en Atril Digital
                  </button>
                )}
                {structuredExport.content && (
                  <button
                    type="button"
                    className="btn-secondary-action"
                    onClick={() =>
                      handleDownloadArtifact(
                        structuredExport.filename,
                        structuredExport.mimeType,
                        typeof structuredExport.content === 'string'
                          ? structuredExport.content
                          : '',
                        false
                      )
                    }
                  >
                    ⬇ Descargar archivo convertido ({structuredExport.filename})
                  </button>
                )}
              </div>
              {sourceSummary?.advisoryNotice && (
                <p className="ready-review-gentle-hint">{sourceSummary.advisoryNotice}</p>
              )}
            </section>
          )}
        </div>
      )}

      {activeTab === 'library' && (
        <MusicalLibraryPanel
          items={libraryItems}
          isLoading={isLoadingLibrary}
          canReview={isReviewer}
          onRefresh={() => void refreshLibrary()}
          onOpenInStand={(item) => void handleOpenLibraryItemInStand(item)}
          onOpenReview={(item) => void handleOpenLibraryItemReview(item)}
        />
      )}

      {activeTab === 'review' && isReviewer && completedDraft && (
        <MusicalReviewPanel
          draft={completedDraft}
          canApproveOfficial={isReviewer}
          isSaving={isSavingReview}
          feedbackMessage={reviewFeedback}
          onBack={() => setActiveTab('convert')}
          onOpenInStand={() => void handleOpenCompletedAudioInStand()}
          onSaveChanges={async (payload) => {
            setIsSavingReview(true);
            setReviewFeedback(null);
            try {
              const updated = await client.updateAudioDraft(
                completedDraft.audioAssetId,
                completedDraft.proposalId,
                payload
              );
              setCompletedDraft(updated);
              setReviewFeedback(
                'Ajustes guardados. Los materiales del atril ya están actualizados.'
              );
              void refreshLibrary();
            } catch (err) {
              setFriendlyError(
                formatFriendlyErrorMessage(err instanceof Error ? err.message : String(err))
              );
            } finally {
              setIsSavingReview(false);
            }
          }}
          onRequestCorrections={async () => {
            setIsSavingReview(true);
            setReviewFeedback(null);
            try {
              const updated = await client.reviewAudioDraft(
                completedDraft.audioAssetId,
                completedDraft.proposalId,
                { decision: 'CORRECTION_REQUESTED' }
              );
              setCompletedDraft(updated);
              setReviewFeedback('Borrador marcado para correcciones adicionales.');
              void refreshLibrary();
            } catch (err) {
              setFriendlyError(
                formatFriendlyErrorMessage(err instanceof Error ? err.message : String(err))
              );
            } finally {
              setIsSavingReview(false);
            }
          }}
          onRejectDraft={async () => {
            setIsSavingReview(true);
            setReviewFeedback(null);
            try {
              const updated = await client.reviewAudioDraft(
                completedDraft.audioAssetId,
                completedDraft.proposalId,
                { decision: 'REJECTED' }
              );
              setCompletedDraft(updated);
              setReviewFeedback(
                'Borrador rechazado. La versión oficial de la canción permanece intacta.'
              );
              void refreshLibrary();
            } catch (err) {
              setFriendlyError(
                formatFriendlyErrorMessage(err instanceof Error ? err.message : String(err))
              );
            } finally {
              setIsSavingReview(false);
            }
          }}
          onApproveOfficial={async () => {
            setIsSavingReview(true);
            setReviewFeedback(null);
            try {
              const res = await client.approveAndPublishAudioDraft(
                completedDraft.audioAssetId,
                completedDraft.proposalId
              );
              setCompletedDraft(res.draft);
              setReviewFeedback('Canción confirmada como versión oficial en la biblioteca.');
              void refreshLibrary();
            } catch (err) {
              setFriendlyError(
                formatFriendlyErrorMessage(err instanceof Error ? err.message : String(err))
              );
            } finally {
              setIsSavingReview(false);
            }
          }}
        />
      )}

      {activeTab === 'diagnostics' && isSuperAdmin && (
        <SuperAdminDiagnosticsPanel client={client}>
          {diagnostics.length > 0 && <DiagnosticPanel diagnostics={diagnostics} />}
        </SuperAdminDiagnosticsPanel>
      )}
    </main>
  );
};

export default ConversionCenterWorkspace;
