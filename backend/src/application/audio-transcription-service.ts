/**
 * @file audio-transcription-service.ts
 * @description Orquestador de Análisis Acústico (WS-AUDIO-02), Transcripción Musical (WS-AUDIO-03),
 * Revisión Humana Obligatoria y Publicación Protegida al Catálogo Canónico / Atril Digital (Scope 1C).
 *
 * Invariantes de Gobernanza (Secciones 5, 6, 7, 8, 9 y 10):
 * 1. CERO Fabricación: Nunca inventa acordes, BPM, tonalidad, métrica, notas melódicas, letra ni digitaciones de tablatura.
 * 2. MIDI y Tablatura se generan ÚNICAMENTE cuando existen eventos de notas verificados con timing y confianza suficientes.
 * 3. Todo resultado derivado de audio nace estrictamente como borrador (DRAFT_READY / REVIEW_REQUIRED, isAiDraft: true).
 * 4. Protección Canónica Absoluta: Las canciones y versiones canónicas existentes jamás se sobrescriben automáticamente.
 * 5. Toda aprobación humana registra identidad del revisor, marca de tiempo, ID del activo de audio, versión de análisis/transcripción,
 *    versión aprobada creada en song_versions y cambios realizados durante la revisión.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { and, desc, eq, ilike, inArray, or } from 'drizzle-orm';
import { db as defaultDb, type Database } from '../db/index.ts';
import {
  audioAssets,
  backgroundJobs,
  omrAuditHistory,
  omrProposalMeasures,
  omrProposals,
  songs,
  songSources,
  songVersions,
  type AudioAsset,
} from '../db/schema.ts';
import { ForbiddenError, NotFoundError, ValidationError } from '../domain/errors.ts';
import type { AuthenticatedUser } from '../domain/auth-types.ts';
import { validateAudioBuffer } from '../domain/audio/audio-signature-validator.ts';
import { DrizzleAuditLogRepository, type IAuditLogRepository } from '../repositories/audit-repository.ts';
import { DrizzleAudioRepository } from '../repositories/audio-repository.ts';
import { DrizzleSongRepository } from '../repositories/song-repository.ts';
import { AudioService } from './audio-service.ts';
import { type IAudioStorageProvider } from '../domain/audio/storage-provider.ts';
import {
  PythonAudioWorkerBridge,
  globalPythonAudioWorkerBridge,
  type PythonWorkerAnalysisResult,
  type PythonWorkerAsrLyricsResult,
  type PythonWorkerQualityReport,
  type PythonWorkerTargetEvaluation,
} from '../infrastructure/python-worker/python-audio-worker-bridge.ts';
import { CanonicalSerializer, CanonicalDeserializer } from '../domain/canonical-serializer.ts';
import {
  CanonicalMusicPayload,
  type CanonicalMusicPayloadJSON,
  Measure,
  Section,
  Timeline,
  TempoEvent,
  TempoMap,
  TimeSignature,
  KeySignatureReference,
  ChordEvent,
  type ChordEvidenceStatus,
  Note,
  Rest,
  Voice,
  LyricSyllable,
  InstrumentTrack,
  type InstrumentFamily,
  type SectionType,
  CANONICAL_TPQN,
  MidiExportGatekeeper,
} from '@bethesda/music-core/canonical-model';
import {
  Chord,
  MusicalKey,
  NoteName,
  type BaseNoteLetter,
  Accidental,
  Pitch,
} from '@bethesda/music-core/music-theory';
import { MidiImporter, MusicXmlImporter, UnifiedMusicImporter } from '@bethesda/music-core/ingestion';
import {
  CanonicalToChordProSerializer,
  CanonicalToLyricsSerializer,
  CanonicalToMidiSerializer,
  CanonicalToMusicXmlSerializer,
  CanonicalToTablatureSerializer,
} from '@bethesda/music-core/conversion';
export type AudioConversionWorkflowState =
  | 'AUDIO_PRESERVED'
  | 'ANALYSIS_QUEUED'
  | 'ANALYSIS_RUNNING'
  | 'ANALYSIS_COMPLETED'
  | 'ANALYSIS_PARTIAL'
  | 'TRANSCRIPTION_RUNNING'
  | 'DRAFT_READY'
  | 'REVIEW_REQUIRED'
  | 'APPROVED'
  | 'REJECTED'
  | 'FAILED';

export type SupportedReviewInstrument = 'GUITAR' | 'BASS' | 'PIANO' | 'VOCAL';

export type ApprovalTargetFormat = 'CHORD_PRO' | 'MUSIC_XML' | 'MIDI' | 'TABLATURE' | 'LYRICS_ONLY';

export interface HarmonicEvidenceBreakdown {
  readonly totalChords: number;
  readonly detectedCount: number;
  readonly estimatedCount: number;
  readonly ambiguousCount: number;
  readonly humanVerifiedCount: number;
  readonly melodicNotesCount: number;
}

export interface BlockedFormatRecord {
  readonly format: ApprovalTargetFormat;
  readonly status: 'NOT_GENERATABLE' | 'EXCLUDED_BY_REVIEWER';
  readonly reason: string;
}

export type FormatAvailabilityStatus =
  | 'GENERATED'
  | 'GENERATED_REQUIRES_REVIEW'
  | 'PARTIALLY_GENERATED'
  | 'NOT_GENERATABLE';

export interface GeneratedTargetArtifact {
  readonly format: ApprovalTargetFormat;
  readonly status: 'DRAFT_READY' | 'REVIEW_REQUIRED' | 'NOT_GENERATABLE';
  readonly availabilityStatus?: FormatAvailabilityStatus | undefined;
  readonly generatable: boolean;
  readonly confidence: number;
  readonly reason: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly isBinary: boolean;
  /** Contenido textual (ChordPro, MusicXML, Tablatura, Letra) o Base64 (MIDI) cuando generatable === true */
  readonly content: string | null;
  readonly instrument?: SupportedReviewInstrument;
}

export interface AudioDraftReviewChangeRecord {
  readonly changedAt: string;
  readonly changedByUserId: string;
  readonly summary: string;
  readonly fieldsModified: string[];
}

export interface AudioDraftApprovalMetadata {
  readonly approvedByUserId: string;
  readonly approvedAt: string;
  readonly sourceAudioAssetId: string;
  readonly sourceAudioSha256: string;
  readonly analysisVersion: string;
  readonly transcriptionVersion: string;
  readonly targetSongId: string;
  readonly approvedSongVersionId: string;
  readonly approvedVersionNumber: number;
  readonly setAsCurrent: boolean;
  readonly reviewNotes?: string | undefined;
  readonly changesMadeDuringReview: AudioDraftReviewChangeRecord[];
  readonly approvedFormats?: ApprovalTargetFormat[] | undefined;
  readonly blockedFormats?: BlockedFormatRecord[] | undefined;
  readonly approvalScope?: 'HARMONIC_LEAD_SHEET_ONLY' | 'MELODIC_AND_HARMONIC' | undefined;
  readonly harmonicEvidenceSummary?: HarmonicEvidenceBreakdown | undefined;
}

export interface AudioDraftProposalDTO {
  readonly proposalId: string;
  readonly jobId: string | null;
  readonly audioAssetId: string;
  readonly songId: string;
  readonly songTitle: string;
  readonly sourceFilename: string;
  readonly sourceSha256: string;
  readonly workflowState: AudioConversionWorkflowState;
  readonly reviewStatus: 'DRAFT' | 'PENDING_REVIEW' | 'APPROVED_FOR_IMPORT' | 'REJECTED' | 'COMMITTED';
  readonly isAiDraft: boolean;
  readonly analysisVersion: string;
  readonly transcriptionVersion: string;
  readonly title: string;
  readonly detectedKey: string | null;
  readonly detectedBpm: number | null;
  readonly detectedTimeSignature: string | null;
  readonly overallConfidence: number;
  readonly selectedInstrument: SupportedReviewInstrument;
  readonly verifiedLyrics: string;
  readonly proposedChordPro: string;
  readonly proposedCanonicalPayload: CanonicalMusicPayloadJSON;
  readonly analysisSummary: PythonWorkerAnalysisResult;
  readonly targets: Record<string, GeneratedTargetArtifact>;
  readonly changesMadeDuringReview: AudioDraftReviewChangeRecord[];
  readonly approvalMetadata: AudioDraftApprovalMetadata | null;
  readonly harmonicEvidenceSummary?: HarmonicEvidenceBreakdown | undefined;
  readonly qualityReport?: PythonWorkerQualityReport | null | undefined;
  readonly asrLyrics?: PythonWorkerAsrLyricsResult | null | undefined;
  readonly createdAt: string;
  readonly reviewedAt: string | null;
  readonly reviewedByUserId: string | null;
}

export type FriendlyAudioStageCode =
  | 'RECEIVING'
  | 'ANALYZING'
  | 'IDENTIFYING'
  | 'PREPARING_FORMATS'
  | 'ORGANIZING_STAND'
  | 'READY'
  | 'FAILED'
  | 'CANCELLED';

export const FRIENDLY_AUDIO_STAGES: ReadonlyArray<{
  readonly code: FriendlyAudioStageCode;
  readonly label: string;
}> = [
  { code: 'RECEIVING', label: 'Recibiendo tu canción' },
  { code: 'ANALYZING', label: 'Preparando el material musical' },
  { code: 'IDENTIFYING', label: 'Identificando acordes, ritmo e instrumentos' },
  { code: 'PREPARING_FORMATS', label: 'Organizando los formatos musicales' },
  { code: 'ORGANIZING_STAND', label: 'Preparando tu atril digital' },
  { code: 'READY', label: 'Tu material musical está listo' },
];

export function mapWorkerProgressToFriendlyStage(
  progressPercent: number,
  rawStage?: string | null
): { code: FriendlyAudioStageCode; label: string } {
  const lower = (rawStage ?? '').toLowerCase();
  if (lower.includes('error') || lower.includes('failed')) {
    return { code: 'FAILED', label: 'No pudimos completar el procesamiento de esta canción' };
  }
  if (lower.includes('cancel')) {
    return { code: 'CANCELLED', label: 'Procesamiento cancelado por el usuario' };
  }
  if (progressPercent >= 100) {
    return { code: 'READY', label: 'Tu material musical está listo' };
  }
  if (progressPercent >= 89) {
    return { code: 'ORGANIZING_STAND', label: 'Preparando tu atril digital' };
  }
  if (progressPercent >= 73 || lower.includes('transcrib') || lower.includes('format') || lower.includes('musicxml')) {
    return { code: 'PREPARING_FORMATS', label: 'Organizando los formatos musicales' };
  }
  if (
    progressPercent >= 35 ||
    lower.includes('demucs') ||
    lower.includes('separat') ||
    lower.includes('chord') ||
    lower.includes('basic pitch') ||
    lower.includes('percussion')
  ) {
    return { code: 'IDENTIFYING', label: 'Identificando acordes, ritmo e instrumentos' };
  }
  if (progressPercent >= 11) {
    return { code: 'ANALYZING', label: 'Preparando el material musical' };
  }
  return { code: 'RECEIVING', label: 'Recibiendo tu canción' };
}

export interface SuperAdminAudioDiagnosticsDTO {
  readonly worker: {
    readonly ready: boolean;
    readonly workerScriptExists: boolean;
    readonly daemonAlive: boolean;
    readonly daemonBusy: boolean;
  };
  readonly queue: {
    readonly activeJobs: number;
    readonly pendingJobs: number;
    readonly maxConcurrentJobs: number;
  };
  readonly recentJobs: ReadonlyArray<{
    readonly jobId: string;
    readonly status: string;
    readonly progress: number;
    readonly errorCode: string | null;
    readonly createdAt: string;
    readonly completedAt: string | null;
  }>;
  readonly localModels: {
    readonly basicPitchOnnxAvailable: boolean;
    readonly demucsCacheAvailable: boolean;
  };
}

export interface AnalyzeAndTranscribeOptions {
  readonly verifiedLyrics?: string | undefined;
  readonly selectedInstrument?: SupportedReviewInstrument | undefined;
  readonly titleOverride?: string | undefined;
  readonly keyOverride?: string | undefined;
  readonly bpmOverride?: number | undefined;
  readonly timeSignatureOverride?: string | undefined;
  readonly separationMode?: 'auto' | 'full' | 'disabled' | undefined;
  readonly enableLyricsAsr?: boolean | undefined;
  readonly languageHint?: string | undefined;
  readonly existingJobId?: string | undefined;
  readonly autoPrepareStand?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface AudioJobStatusDTO {
  readonly jobId: string;
  readonly status: string;
  readonly progress: number;
  readonly workflowState: AudioConversionWorkflowState;
  readonly friendlyStageCode: FriendlyAudioStageCode;
  readonly friendlyStageLabel: string;
  readonly title?: string | null | undefined;
  readonly proposalId: string | null;
  readonly audioAssetId: string | null;
  readonly songId: string | null;
  readonly needsHumanReview?: boolean | undefined;
  readonly autoPreparedForStand?: boolean | undefined;
  readonly errorMessage: string | null;
  readonly createdAt: string;
  readonly completedAt: string | null;
}

export interface AutoConvertAudioInput {
  readonly title: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly buffer: Buffer;
  readonly songId?: string | undefined;
  readonly artist?: string | undefined;
  readonly durationSeconds?: number | undefined;
  readonly enableLyricsAsr?: boolean | undefined;
  readonly languageHint?: string | undefined;
  readonly selectedInstrument?: SupportedReviewInstrument | undefined;
  readonly separationMode?: 'auto' | 'full' | 'disabled' | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly forceReprocess?: boolean | undefined;
}

export interface AutoConvertAudioResultDTO extends AudioJobStatusDTO {
  readonly checksumSha256: string;
  readonly deduplicated: boolean;
}

export interface MusicLibraryItemDTO {
  readonly songId: string;
  readonly title: string;
  readonly artist: string | null;
  readonly hasOriginalAudio: boolean;
  readonly audioAssetId: string | null;
  readonly processingStatus: 'READY' | 'PROCESSING' | 'NEEDS_REVIEW' | 'FAILED' | 'VISUAL_ONLY' | 'DRAFT';
  readonly friendlyStatusLabel: string;
  readonly availableReadingFormats: ReadonlyArray<
    'Partitura' | 'Cifrado con Letra' | 'Cifrado armónico' | 'Letra Sola' | 'Tablatura'
  >;
  readonly availableInstruments: readonly string[];
  readonly lastUpdatedAt: string;
  readonly humanReviewStatus: 'NO_REVIEW_NEEDED' | 'RECOMMENDED' | 'IN_REVIEW' | 'APPROVED' | 'REJECTED';
  readonly latestProposalId: string | null;
  readonly latestJobId: string | null;
  readonly detectedKey: string | null;
  readonly detectedBpm: number | null;
}

export interface UpdateAudioDraftInput {
  readonly title?: string | undefined;
  readonly key?: string | undefined;
  readonly bpm?: number | undefined;
  readonly timeSignature?: string | undefined;
  readonly proposedChordPro?: string | undefined;
  readonly verifiedLyrics?: string | undefined;
  readonly selectedInstrument?: SupportedReviewInstrument | undefined;
  readonly sections?: ReadonlyArray<{
    readonly label: string;
    readonly type: string;
    readonly startMeasure: number;
    readonly measureCount: number;
  }> | undefined;
  readonly measureChords?: ReadonlyArray<{
    readonly measureNumber: number;
    readonly chords: readonly string[];
  }> | undefined;
  readonly reason?: string | undefined;
}

export interface ApproveAudioDraftInput {
  readonly targetSongId?: string | undefined;
  readonly versionName?: string | undefined;
  readonly versionDescription?: string | undefined;
  readonly setAsCurrent?: boolean | undefined;
  readonly reviewNotes?: string | undefined;
  readonly approvedFormats?: ApprovalTargetFormat[] | undefined;
}

const LEGACY_UTF8_REPLACEMENTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/Grabaci\uFFFDn/g, 'Grabación'],
  [/grabaci\uFFFDn/g, 'grabación'],
  [/Fabricaci\uFFFDn/g, 'Fabricación'],
  [/fabricaci\uFFFDn/g, 'fabricación'],
  [/Extracci\uFFFDn/g, 'Extracción'],
  [/extracci\uFFFDn/g, 'extracción'],
  [/Polif\uFFFDnic([ao]s?)/g, 'Polifónic$1'],
  [/polif\uFFFDnic([ao]s?)/g, 'polifónic$1'],
  [/Polifon\uFFFDa/g, 'Polifonía'],
  [/polifon\uFFFDa/g, 'polifonía'],
  [/Monof\uFFFDnic([ao]s?)/g, 'Monofónic$1'],
  [/monof\uFFFDnic([ao]s?)/g, 'monofónic$1'],
  [/Arm\uFFFDnic([ao]s?)/g, 'Armónic$1'],
  [/arm\uFFFDnic([ao]s?)/g, 'armónic$1'],
  [/Mel\uFFFDdic([ao]s?)/g, 'Melódic$1'],
  [/mel\uFFFDdic([ao]s?)/g, 'melódic$1'],
  [/Revisi\uFFFDn/g, 'Revisión'],
  [/revisi\uFFFDn/g, 'revisión'],
  [/Ac\uFFFDstic([ao]s?)/g, 'Acústic$1'],
  [/ac\uFFFDstic([ao]s?)/g, 'acústic$1'],
  [/L\uFFFDric([ao]s?)/g, 'Líric$1'],
  [/l\uFFFDric([ao]s?)/g, 'líric$1'],
  [/Transcripci\uFFFDn/g, 'Transcripción'],
  [/transcripci\uFFFDn/g, 'transcripción'],
  [/Progresi\uFFFDn/g, 'Progresión'],
  [/progresi\uFFFDn/g, 'progresión'],
  [/Digitaci\uFFFDn/g, 'Digitación'],
  [/digitaci\uFFFDn/g, 'digitación'],
  [/Decodificaci\uFFFDn/g, 'Decodificación'],
  [/decodificaci\uFFFDn/g, 'decodificación'],
  [/Evaluaci\uFFFDn/g, 'Evaluación'],
  [/evaluaci\uFFFDn/g, 'evaluación'],
  [/Segmentaci\uFFFDn/g, 'Segmentación'],
  [/segmentaci\uFFFDn/g, 'segmentación'],
  [/Identificaci\uFFFDn/g, 'Identificación'],
  [/identificaci\uFFFDn/g, 'identificación'],
  [/Estimaci\uFFFDn/g, 'Estimación'],
  [/estimaci\uFFFDn/g, 'estimación'],
  [/An\uFFFDlisis/g, 'Análisis'],
  [/an\uFFFDlisis/g, 'análisis'],
  [/Se\uFFFDal/g, 'Señal'],
  [/se\uFFFDal/g, 'señal'],
  [/L\uFFFDnea/g, 'Línea'],
  [/l\uFFFDnea/g, 'línea'],
  [/\uFFFDndice/g, 'índice'],
  [/detect\uFFFD/g, 'detectó'],
  [/t\uFFFDcnic([ao]s?)/g, 'técnic$1'],
  [/estad\uFFFDstic([ao]s?)/g, 'estadístic$1'],
  [/comp\uFFFDs/g, 'compás'],
  [/t\uFFFDnica/g, 'tónica'],
  [/vii\uFFFD/g, 'vii°'],
  [/m\uFFFDltiples/g, 'múltiples'],
  [/\s\uFFFD\s/g, ' — '],
];

export function repairLegacyUtf8Text(value: string): string {
  if (!value || !value.includes('\uFFFD')) return value;
  let repaired = value;
  for (const [pattern, replacement] of LEGACY_UTF8_REPLACEMENTS) {
    repaired = repaired.replace(pattern, replacement);
  }
  return repaired;
}

const TRANSCRIPTION_VERSION = 'ws-audio-03-v1.0';

// Cola FIFO acotada para evitar que múltiples trabajos simultáneos saturen la CPU/RAM de la iglesia
const MAX_CONCURRENT_AUDIO_JOBS = Math.min(
  2,
  Math.max(1, Number.parseInt(process.env.AUDIO_MAX_CONCURRENT_JOBS ?? '1', 10) || 1)
);
let activeAudioJobCount = 0;
const activeAudioJobControllers = new Map<string, AbortController>();
const pendingAudioQueue: Array<{ jobId: string; run: () => Promise<void>; onCancel?: () => void }> = [];

function pumpAudioQueue(): void {
  while (activeAudioJobCount < MAX_CONCURRENT_AUDIO_JOBS && pendingAudioQueue.length > 0) {
    const next = pendingAudioQueue.shift()!;
    activeAudioJobCount += 1;
    void next
      .run()
      .catch(() => {})
      .finally(() => {
        activeAudioJobCount = Math.max(0, activeAudioJobCount - 1);
        activeAudioJobControllers.delete(next.jobId);
        pumpAudioQueue();
      });
  }
}

export class AudioTranscriptionService {
  private readonly importer = new UnifiedMusicImporter();
  private readonly songRepo: DrizzleSongRepository;
  private readonly audioService: AudioService;

  public constructor(
    private readonly storageProvider: IAudioStorageProvider,
    private readonly pythonWorkerBridge: PythonAudioWorkerBridge = globalPythonAudioWorkerBridge,
    private readonly db: Database = defaultDb,
    private readonly auditRepo: IAuditLogRepository = new DrizzleAuditLogRepository(),
    songRepo?: DrizzleSongRepository,
    audioService?: AudioService
  ) {
    this.songRepo = songRepo ?? new DrizzleSongRepository(this.db);
    this.audioService =
      audioService ??
      new AudioService(
        new DrizzleAudioRepository(this.db),
        this.storageProvider,
        this.songRepo,
        undefined,
        this.pythonWorkerBridge,
        this.auditRepo
      );
  }

  /**
   * Ejecuta el flujo secuencial WS-AUDIO-02 (Análisis Python de 10 etapas) + WS-AUDIO-03 (Transcripción a borradores)
   * para un activo de audio previamente preservado en `audio_assets`.
   * Crea el trabajo en `background_jobs` y persiste el borrador en `omr_proposals` + `omr_proposal_measures` + `omr_audit_history`.
   */
  public async analyzeAndTranscribeAudioAsset(
    audioId: string,
    user: AuthenticatedUser,
    options: AnalyzeAndTranscribeOptions = {}
  ): Promise<AudioDraftProposalDTO> {
    if (!user?.id) {
      throw new ValidationError('Se requiere un usuario autenticado para analizar y transcribir audio.');
    }

    // 1. Verificar existencia del activo de audio y su canción asociada (WS-AUDIO-01)
    const [asset] = await this.db
      .select()
      .from(audioAssets)
      .where(eq(audioAssets.id, audioId))
      .limit(1);

    if (!asset) {
      throw new NotFoundError('Activo de audio', audioId);
    }

    const [song] = await this.db
      .select()
      .from(songs)
      .where(eq(songs.id, asset.songId))
      .limit(1);

    if (!song) {
      throw new NotFoundError('Canción asociada al activo de audio', asset.songId);
    }

    const existsOnDisk = await this.storageProvider.exists(asset.storagePath);
    if (!existsOnDisk) {
      throw new NotFoundError('Archivo físico de audio en almacenamiento', asset.storagePath);
    }
    const fullPath = this.storageProvider.resolveSafePath(asset.storagePath);

    // 2. Registrar o reutilizar trabajo en background_jobs (Estado: ANALYSIS_QUEUED -> ANALYSIS_RUNNING)
    let job: typeof backgroundJobs.$inferSelect | undefined;
    if (options.existingJobId) {
      const [existingJob] = await this.db
        .select()
        .from(backgroundJobs)
        .where(eq(backgroundJobs.id, options.existingJobId))
        .limit(1);
      job = existingJob;
    }
    if (!job) {
      const [createdJob] = await this.db
        .insert(backgroundJobs)
        .values({
          jobType: 'AUDIO_TRANSCRIPTION',
          status: 'PROCESSING',
          userId: user.id,
          tenantId: 'bethesda-default',
          inputRef: asset.filename,
          correlationId: asset.id,
          progress: 5,
          startedAt: new Date(),
          errorDetails: {
            workflowState: 'ANALYSIS_RUNNING',
            audioAssetId: asset.id,
            songId: asset.songId,
            checksumSha256: asset.checksumSha256,
          },
        })
        .returning();
      job = createdJob;
    }

    if (!job) {
      throw new ValidationError('No se pudo crear el registro de trabajo para análisis de audio.');
    }

    let lastSavedProgress = 5;
    try {
      // 3. Ejecutar WS-AUDIO-02: Pipeline de 10 etapas en el worker local de Python
      const rawAnalysis = await this.pythonWorkerBridge.analyzeAudio(
        job.id,
        fullPath,
        asset.checksumSha256,
        {
          separationMode: options.separationMode ?? 'auto',
          enableLyricsAsr: options.enableLyricsAsr ?? false,
          languageHint: options.languageHint,
          timeoutMs: 720000,
          signal: options.signal,
          onProgress: (pct, stage) => {
            if (pct - lastSavedProgress >= 5 && job) {
              lastSavedProgress = pct;
              const mappedProgress = Math.min(74, Math.max(5, Math.round(pct * 0.75)));
              const friendly = mapWorkerProgressToFriendlyStage(mappedProgress, stage);
              void this.db
                .update(backgroundJobs)
                .set({
                  progress: mappedProgress,
                  updatedAt: new Date(),
                  errorDetails: {
                    workflowState: 'ANALYSIS_RUNNING',
                    audioAssetId: asset.id,
                    songId: asset.songId,
                    title: asset.title ?? song.title,
                    stage,
                    friendlyStageCode: friendly.code,
                    friendlyStageLabel: friendly.label,
                  },
                })
                .where(eq(backgroundJobs.id, job.id))
                .catch(() => {});
            }
          },
        }
      );
      const analysis = this.repairLegacyUtf8AnalysisStrings(rawAnalysis);

      // Actualizar duración en audio_assets si aún era null y el análisis la determinó con precisión
      if (asset.durationSeconds === null && analysis.durationSeconds > 0) {
        await this.db
          .update(audioAssets)
          .set({
            durationSeconds: Math.round(analysis.durationSeconds),
            updatedAt: new Date(),
          })
          .where(eq(audioAssets.id, asset.id));
      }

      // Actualizar estado intermedio a TRANSCRIPTION_RUNNING (WS-AUDIO-03)
      const prepFriendly = mapWorkerProgressToFriendlyStage(75, 'Preparando partituras y cifrados');
      await this.db
        .update(backgroundJobs)
        .set({
          progress: 75,
          updatedAt: new Date(),
          errorDetails: {
            workflowState: 'TRANSCRIPTION_RUNNING',
            audioAssetId: asset.id,
            songId: asset.songId,
            title: asset.title ?? song.title,
            analysisStatus: analysis.overallStatus,
            overallConfidence: analysis.overallConfidence,
            friendlyStageCode: prepFriendly.code,
            friendlyStageLabel: prepFriendly.label,
          },
        })
        .where(eq(backgroundJobs.id, job.id));

      const resolvedTitle = (options.titleOverride?.trim() || asset.title || song.title).trim();
      const resolvedKey = (options.keyOverride?.trim() || analysis.key || null);
      const resolvedBpm = options.bpmOverride ?? analysis.bpm ?? null;
      const resolvedTimeSig = (options.timeSignatureOverride?.trim() || analysis.timeSignature || null);
      const selectedInstrument: SupportedReviewInstrument = options.selectedInstrument ?? 'GUITAR';
      const verifiedLyrics = options.verifiedLyrics?.trim() ?? '';

      // 4. Ejecutar WS-AUDIO-03: Construir CanonicalMusicPayload preliminar y artefactos por formato objetivo
      const canonicalPayload = this.buildCanonicalPayloadFromAnalysis({
        title: resolvedTitle,
        songTitle: song.title,
        asset,
        analysis,
        resolvedKey,
        resolvedBpm,
        resolvedTimeSig,
        verifiedLyrics,
        selectedInstrument,
      });

      const targets = this.generateTargetArtifacts(
        canonicalPayload,
        analysis,
        verifiedLyrics,
        selectedInstrument
      );

      const proposedChordPro =
        targets['CHORD_PRO']?.content ??
        this.buildFallbackChordProHeader(resolvedTitle, resolvedKey, resolvedBpm, resolvedTimeSig, analysis);

      const workflowState: AudioConversionWorkflowState =
        analysis.overallStatus === 'UNSUPPORTED'
          ? 'REVIEW_REQUIRED'
          : analysis.overallConfidence >= 0.65 && targets['CHORD_PRO']?.generatable
          ? 'DRAFT_READY'
          : 'REVIEW_REQUIRED';

      const canonicalJson = CanonicalSerializer.serialize(canonicalPayload);

      // 5. Persistir propuesta de borrador en PostgreSQL (omr_proposals + omr_proposal_measures + omr_audit_history)
      const proposalId = crypto.randomUUID();
      const nowIso = new Date().toISOString();

      const rawPayloadData = {
        proposalType: 'AUDIO_TRANSCRIPTION_DRAFT',
        workflowState,
        audioAssetId: asset.id,
        songId: asset.songId,
        songTitle: song.title,
        sourceFilename: asset.filename,
        sourceSha256: asset.checksumSha256,
        analysisVersion: analysis.analysisVersion,
        transcriptionVersion: TRANSCRIPTION_VERSION,
        selectedInstrument,
        verifiedLyrics,
        proposedChordPro,
        proposedCanonicalPayload: canonicalJson,
        analysisSummary: analysis,
        targets,
        changesMadeDuringReview: [] as AudioDraftReviewChangeRecord[],
        approvalMetadata: null as AudioDraftApprovalMetadata | null,
      };

      await this.db.transaction(async (tx) => {
        await tx.insert(omrProposals).values({
          id: proposalId,
          jobId: job.id,
          userId: user.id,
          audioAssetId: asset.id,
          songId: asset.songId,
          casAnalysisKey: `audio_analysis:${asset.checksumSha256}:${analysis.analysisVersion}`,
          qualityReport: analysis.qualityReport ?? null,
          sourceFilename: asset.filename,
          sourceHash: asset.checksumSha256,
          detectedTitle: resolvedTitle,
          detectedArtist: song.artist ?? null,
          detectedKey: resolvedKey,
          detectedBpm: resolvedBpm,
          detectedTimeSignature: resolvedTimeSig,
          overallConfidence: analysis.overallConfidence,
          isAiDraft: true,
          reviewStatus: 'PENDING_REVIEW',
          rawPayload: rawPayloadData,
          canonicalSongId: null,
        });

        for (const m of analysis.measures) {
          await tx.insert(omrProposalMeasures).values({
            proposalId,
            measureNumber: m.measureNumber,
            timeSignature: m.timeSignature,
            keySignature: m.keySignature,
            chordsDetected: m.chordsDetected,
            notesDetected: m.notesDetected,
            lyricsDetected: [],
            measureConfidence: m.measureConfidence,
            flags: m.flags,
          });
        }

        await tx.insert(omrAuditHistory).values({
          proposalId,
          userId: user.id,
          actionType: 'CREATE_PROPOSAL',
          previousValue: null,
          newValue: {
            workflowState,
            audioAssetId: asset.id,
            songId: asset.songId,
            analysisVersion: analysis.analysisVersion,
            separationModel: analysis.separationModel ?? 'none',
            tracksCount: analysis.tracks?.length ?? 0,
            totalChordsDetected: analysis.totalChordsDetected,
            totalNotesDetected: analysis.totalNotesDetected,
          },
          reason: `Borrador creado desde análisis acústico (${analysis.analysisVersion}).`,
        });

        const readyFriendly = mapWorkerProgressToFriendlyStage(100, 'ready');
        await tx
          .update(backgroundJobs)
          .set({
            status: 'REVIEW_REQUIRED',
            progress: 100,
            outputRef: `${resolvedTitle}.cho`,
            completedAt: new Date(),
            updatedAt: new Date(),
            errorDetails: {
              workflowState,
              proposalId,
              audioAssetId: asset.id,
              songId: asset.songId,
              title: resolvedTitle,
              checksumSha256: asset.checksumSha256,
              detectedKey: resolvedKey,
              detectedBpm: resolvedBpm,
              detectedTimeSignature: resolvedTimeSig,
              overallConfidence: analysis.overallConfidence,
              friendlyStageCode: readyFriendly.code,
              friendlyStageLabel: readyFriendly.label,
              canonicalPayload: canonicalJson,
              targetFormat: 'CHORD_PRO',
              mimeType: 'text/plain',
              isBinary: false,
              data: proposedChordPro,
            },
          })
          .where(eq(backgroundJobs.id, job.id));
      });

      await this.auditRepo
        .create({
          eventType: 'AUDIO_DRAFT_CREATED',
          userId: user.id,
          resource: proposalId,
          metadata: {
            proposalId,
            jobId: job.id,
            audioAssetId: asset.id,
            songId: asset.songId,
            workflowState,
            analysisVersion: analysis.analysisVersion,
            transcriptionVersion: TRANSCRIPTION_VERSION,
            overallConfidence: analysis.overallConfidence,
            createdAt: nowIso,
          },
        })
        .catch(() => {});

      return await this.getDraftById(audioId, proposalId, user);
    } catch (err) {
      const aborted = options.signal?.aborted || (err instanceof ValidationError && err.message.includes('AbortSignal'));
      const msg = aborted
        ? 'Procesamiento cancelado por el usuario.'
        : err instanceof Error
          ? err.message
          : String(err);
      const errFriendly = mapWorkerProgressToFriendlyStage(100, aborted ? 'cancelled' : 'failed');
      await this.db
        .update(backgroundJobs)
        .set({
          status: aborted ? 'CANCELLED' : 'FAILED',
          progress: aborted ? lastSavedProgress : 100,
          errorCode: aborted ? 'JOB_CANCELLED' : 'AUDIO_ANALYSIS_OR_TRANSCRIPTION_FAILED',
          completedAt: new Date(),
          updatedAt: new Date(),
          errorDetails: {
            workflowState: 'FAILED',
            audioAssetId: asset.id,
            songId: asset.songId,
            title: asset.title ?? song.title,
            friendlyStageCode: errFriendly.code,
            friendlyStageLabel: errFriendly.label,
            message: msg,
          },
        })
        .where(eq(backgroundJobs.id, job.id));
      throw err;
    }
  }

  private buildJobStatusDto(
    job: typeof backgroundJobs.$inferSelect,
    fallbackTitle?: string | null
  ): AudioJobStatusDTO {
    const details = (job.errorDetails as Record<string, unknown> | null) ?? {};
    const statusStr = String(job.status);
    const defaultFriendly =
      statusStr === 'CANCELLED'
        ? mapWorkerProgressToFriendlyStage(100, 'cancelled')
        : statusStr === 'FAILED'
          ? mapWorkerProgressToFriendlyStage(100, 'failed')
          : statusStr === 'REVIEW_REQUIRED' || statusStr === 'COMPLETED'
            ? mapWorkerProgressToFriendlyStage(100, 'ready')
            : mapWorkerProgressToFriendlyStage(job.progress, typeof details['stage'] === 'string' ? details['stage'] : undefined);

    const friendlyStageCode =
      (details['friendlyStageCode'] as FriendlyAudioStageCode | undefined) ?? defaultFriendly.code;
    const friendlyStageLabel =
      typeof details['friendlyStageLabel'] === 'string' && details['friendlyStageLabel'].trim()
        ? details['friendlyStageLabel']
        : defaultFriendly.label;

    return {
      jobId: job.id,
      status: job.status,
      progress: job.progress,
      workflowState: (details['workflowState'] as AudioConversionWorkflowState) ?? 'ANALYSIS_RUNNING',
      friendlyStageCode,
      friendlyStageLabel,
      title: typeof details['title'] === 'string' ? details['title'] : (fallbackTitle ?? job.inputRef ?? null),
      proposalId: typeof details['proposalId'] === 'string' ? details['proposalId'] : null,
      audioAssetId: typeof details['audioAssetId'] === 'string' ? details['audioAssetId'] : (job.correlationId ?? null),
      songId: typeof details['songId'] === 'string' ? details['songId'] : null,
      needsHumanReview: typeof details['needsHumanReview'] === 'boolean' ? details['needsHumanReview'] : undefined,
      autoPreparedForStand:
        typeof details['autoPreparedForStand'] === 'boolean' ? details['autoPreparedForStand'] : undefined,
      errorMessage: typeof details['message'] === 'string' ? details['message'] : null,
      createdAt: job.createdAt.toISOString(),
      completedAt: job.completedAt ? job.completedAt.toISOString() : null,
    };
  }

  private async prepareDraftContainerForStand(
    songId: string,
    draft: AudioDraftProposalDTO,
    asset: AudioAsset,
    userId: string,
    needsHumanReview: boolean
  ): Promise<boolean> {
    const [songRow] = await this.db.select().from(songs).where(eq(songs.id, songId)).limit(1);
    if (!songRow || songRow.status === 'APPROVED') {
      return false;
    }

    const canonical = CanonicalDeserializer.deserialize(draft.proposedCanonicalPayload);
    const enrichedCanonical = new CanonicalMusicPayload({
      version: canonical.version,
      title: draft.title || songRow.title,
      timeline: canonical.timeline,
      sections: [...canonical.sections],
      measures: [...canonical.measures],
      instrumentTracks: [...canonical.instrumentTracks],
      metadata: {
        ...(canonical.metadata ?? {}),
        isVisualOnly: false,
        isAudioDerived: true,
        isAudioContainerDraft: false,
        autoPreparedForStand: true,
        needsHumanReview,
        approvalStatus: needsHumanReview ? 'REVIEW_REQUIRED' : 'DRAFT_READY',
        sourceAudioAssetId: asset.id,
        audioAssetId: asset.id,
        audioFilename: asset.filename,
        sourceAudioSha256: asset.checksumSha256,
        proposalId: draft.proposalId,
        key: draft.detectedKey ?? undefined,
        bpm: draft.detectedBpm ?? undefined,
        timeSignature: draft.detectedTimeSignature ?? undefined,
      },
    });

    const serialized = CanonicalSerializer.serialize(enrichedCanonical);
    const stats = CanonicalSerializer.extractStatistics(enrichedCanonical);
    const resolvedSourceFormat =
      stats.totalNotes > 0 ? 'MUSIC_XML' : stats.totalChords > 0 ? 'CHORD_PRO' : 'INTERNAL';

    const existingVersions = await this.db
      .select()
      .from(songVersions)
      .where(eq(songVersions.songId, songId))
      .orderBy(desc(songVersions.versionNumber))
      .limit(1);

    const latestVersion = existingVersions[0];
    if (
      latestVersion &&
      ((latestVersion.totalMeasures === 0 && latestVersion.totalNotes === 0 && latestVersion.totalChords === 0) ||
        latestVersion.name.startsWith('Material Preparado'))
    ) {
      await this.db
        .update(songVersions)
        .set({
          name: 'Material Preparado para Atril',
          description: `Generado automáticamente desde "${asset.filename}" (${draft.analysisVersion}).`,
          sourceFormat: resolvedSourceFormat,
          canonicalPayload: serialized,
          totalMeasures: stats.totalMeasures,
          totalNotes: stats.totalNotes,
          totalChords: stats.totalChords,
        })
        .where(eq(songVersions.id, latestVersion.id));

      await this.db
        .update(songs)
        .set({
          title: draft.title || songRow.title,
          defaultKey: draft.detectedKey ?? songRow.defaultKey,
          defaultBpm: draft.detectedBpm ?? songRow.defaultBpm,
          timeSignature: draft.detectedTimeSignature ?? songRow.timeSignature,
          currentVersionId: latestVersion.id,
          updatedByUserId: userId,
          updatedAt: new Date(),
        })
        .where(eq(songs.id, songId));
      return true;
    }

    return false;
  }

  /**
   * Flujo unificado de un solo paso para músicos: valida firma binaria, deduplica clics repetidos,
   * crea contenedor si no se indica canción, preserva audio original SHA-256 y arranca el análisis en cola.
   */
  public async autoConvertAudioUpload(
    input: AutoConvertAudioInput,
    user: AuthenticatedUser
  ): Promise<AutoConvertAudioResultDTO> {
    if (!user?.id) {
      throw new ValidationError('Se requiere un usuario autenticado para convertir una grabación.');
    }

    const sig = validateAudioBuffer(input.buffer, input.mimeType);
    const checksumSha256 = crypto.createHash('sha256').update(input.buffer).digest('hex');

    if (!input.forceReprocess) {
      const recentJobs = await this.db
        .select()
        .from(backgroundJobs)
        .where(
          and(
            eq(backgroundJobs.jobType, 'AUDIO_TRANSCRIPTION'),
            eq(backgroundJobs.userId, user.id),
            inArray(backgroundJobs.status, ['PENDING', 'PROCESSING'])
          )
        )
        .orderBy(desc(backgroundJobs.createdAt))
        .limit(10);

      for (const existing of recentJobs) {
        const details = (existing.errorDetails as Record<string, unknown> | null) ?? {};
        if (details['checksumSha256'] === checksumSha256) {
          return {
            ...this.buildJobStatusDto(existing, input.title),
            checksumSha256,
            deduplicated: true,
          };
        }
      }
    }

    let targetSongId = input.songId;
    if (!targetSongId) {
      const cleanTitle = (input.title || input.filename.replace(/\.[^/.]+$/, '') || 'Nueva canción').trim();
      const emptyTimeline = new Timeline({
        tpqn: CANONICAL_TPQN,
        tempoMap: new TempoMap([]),
        measureCount: 0,
        totalDurationTicks: 0,
      });
      const placeholder = new CanonicalMusicPayload({
        title: cleanTitle,
        timeline: emptyTimeline,
        sections: [],
        measures: [],
        instrumentTracks: [],
        metadata: {
          isAudioContainerDraft: true,
          approvalStatus: 'AUDIO_PRESERVED',
          ...(input.artist?.trim() ? { artist: input.artist.trim() } : {}),
        },
      });
      const createdSong = await this.songRepo.create({
        title: cleanTitle,
        artist: input.artist?.trim() ?? null,
        defaultKey: null,
        defaultBpm: null,
        timeSignature: null,
        status: 'DRAFT',
        versionName: 'Contenedor de Audio (Sin Transcribir)',
        versionDescription: 'Canción creada automáticamente para procesar audio original.',
        sourceFormat: 'INTERNAL',
        canonicalPayload: CanonicalSerializer.serialize(placeholder),
      });
      targetSongId = createdSong.song.id;
    }

    const preservedAsset = await this.audioService.uploadAudio({
      songId: targetSongId,
      title: input.title,
      filename: input.filename,
      mimeType: sig.mimeType ?? input.mimeType,
      buffer: input.buffer,
      durationSeconds: input.durationSeconds,
      uploadedByUserId: user.id,
      verifyWithPythonWorker: false,
      idempotencyKey: input.idempotencyKey ?? `auto-${user.id}-${targetSongId}-${checksumSha256.slice(0, 16)}`,
    });

    const jobStatus = await this.enqueueAudioAnalysisJob(preservedAsset.id, user, {
      titleOverride: input.title,
      separationMode: input.separationMode ?? 'auto',
      enableLyricsAsr: input.enableLyricsAsr ?? false,
      languageHint: input.languageHint ?? 'es',
      selectedInstrument: input.selectedInstrument ?? 'GUITAR',
      autoPrepareStand: true,
    });

    return {
      ...jobStatus,
      checksumSha256,
      deduplicated: false,
    };
  }

  /**
   * Inicia análisis acústico asíncrono en background_jobs (HTTP 202 Accepted) con cola FIFO acotada.
   */
  public async enqueueAudioAnalysisJob(
    audioId: string,
    user: AuthenticatedUser,
    options: AnalyzeAndTranscribeOptions = {}
  ): Promise<AudioJobStatusDTO> {
    if (!user?.id) {
      throw new ValidationError('Se requiere un usuario autenticado para iniciar el análisis de audio.');
    }
    const [asset] = await this.db
      .select()
      .from(audioAssets)
      .where(eq(audioAssets.id, audioId))
      .limit(1);
    if (!asset) {
      throw new NotFoundError('Activo de audio', audioId);
    }

    const receivingStage = mapWorkerProgressToFriendlyStage(2, 'receiving');
    const [job] = await this.db
      .insert(backgroundJobs)
      .values({
        jobType: 'AUDIO_TRANSCRIPTION',
        status: 'PENDING',
        userId: user.id,
        tenantId: 'bethesda-default',
        inputRef: asset.filename,
        correlationId: asset.id,
        progress: 2,
        errorDetails: {
          workflowState: 'ANALYSIS_QUEUED',
          audioAssetId: asset.id,
          songId: asset.songId,
          title: options.titleOverride?.trim() || asset.title || asset.filename,
          checksumSha256: asset.checksumSha256,
          friendlyStageCode: receivingStage.code,
          friendlyStageLabel: receivingStage.label,
        },
      })
      .returning();

    if (!job) {
      throw new ValidationError('No se pudo encolar el trabajo de análisis acústico.');
    }

    const controller = new AbortController();
    activeAudioJobControllers.set(job.id, controller);
    pendingAudioQueue.push({
      jobId: job.id,
      run: () => this.runPrecreatedJob(job.id, asset, user, { ...options, signal: controller.signal }),
      onCancel: () => controller.abort(),
    });
    queueMicrotask(() => pumpAudioQueue());

    return this.buildJobStatusDto(job, asset.title);
  }

  private async runPrecreatedJob(
    jobId: string,
    asset: AudioAsset,
    user: AuthenticatedUser,
    options: AnalyzeAndTranscribeOptions
  ): Promise<void> {
    try {
      if (options.signal?.aborted) {
        return;
      }
      const analyzingStage = mapWorkerProgressToFriendlyStage(12, 'analyzing');
      await this.db
        .update(backgroundJobs)
        .set({
          status: 'PROCESSING',
          progress: 12,
          startedAt: new Date(),
          updatedAt: new Date(),
          errorDetails: {
            workflowState: 'ANALYSIS_RUNNING',
            audioAssetId: asset.id,
            songId: asset.songId,
            title: options.titleOverride?.trim() || asset.title,
            checksumSha256: asset.checksumSha256,
            friendlyStageCode: analyzingStage.code,
            friendlyStageLabel: analyzingStage.label,
          },
        })
        .where(eq(backgroundJobs.id, jobId));

      const dto = await this.analyzeAndTranscribeAudioAsset(asset.id, user, {
        ...options,
        existingJobId: jobId,
      });

      const ambiguousCount = dto.harmonicEvidenceSummary?.ambiguousCount ?? 0;
      const totalChords = dto.harmonicEvidenceSummary?.totalChords ?? 0;
      const needsHumanReview =
        dto.overallConfidence < 0.72 ||
        dto.workflowState === 'REVIEW_REQUIRED' ||
        ambiguousCount > Math.max(1, Math.floor(totalChords * 0.25)) ||
        Boolean(dto.asrLyrics?.executed && !dto.verifiedLyrics);

      let autoPreparedForStand = false;
      if (options.autoPrepareStand !== false) {
        autoPreparedForStand = await this.prepareDraftContainerForStand(
          asset.songId,
          dto,
          asset,
          user.id,
          needsHumanReview
        ).catch(() => false);
      }

      const readyStage = mapWorkerProgressToFriendlyStage(100, 'ready');
      await this.db
        .update(backgroundJobs)
        .set({
          status: 'REVIEW_REQUIRED',
          progress: 100,
          completedAt: new Date(),
          updatedAt: new Date(),
          errorDetails: {
            workflowState: dto.workflowState,
            proposalId: dto.proposalId,
            audioAssetId: asset.id,
            songId: asset.songId,
            title: dto.title,
            checksumSha256: asset.checksumSha256,
            detectedKey: dto.detectedKey,
            detectedBpm: dto.detectedBpm,
            detectedTimeSignature: dto.detectedTimeSignature,
            overallConfidence: dto.overallConfidence,
            needsHumanReview,
            autoPreparedForStand,
            friendlyStageCode: readyStage.code,
            friendlyStageLabel: readyStage.label,
          },
        })
        .where(eq(backgroundJobs.id, jobId));
    } catch (err) {
      const aborted = Boolean(options.signal?.aborted);
      const msg = aborted
        ? 'Procesamiento cancelado por el usuario.'
        : err instanceof Error
          ? err.message
          : String(err);
      const errStage = mapWorkerProgressToFriendlyStage(100, aborted ? 'cancelled' : 'failed');
      await this.db
        .update(backgroundJobs)
        .set({
          status: aborted ? 'CANCELLED' : 'FAILED',
          progress: 100,
          errorCode: aborted ? 'JOB_CANCELLED' : 'AUDIO_ANALYSIS_OR_TRANSCRIPTION_FAILED',
          completedAt: new Date(),
          updatedAt: new Date(),
          errorDetails: {
            workflowState: 'FAILED',
            audioAssetId: asset.id,
            songId: asset.songId,
            title: options.titleOverride?.trim() || asset.title,
            friendlyStageCode: errStage.code,
            friendlyStageLabel: errStage.label,
            message: msg,
          },
        })
        .where(eq(backgroundJobs.id, jobId))
        .catch(() => {});
    }
  }

  /**
   * Consulta el estado de un trabajo asíncrono de análisis/transcripción de audio (con control Anti-IDOR).
   */
  public async getAudioJobStatus(jobId: string, user: AuthenticatedUser): Promise<AudioJobStatusDTO> {
    const [job] = await this.db
      .select()
      .from(backgroundJobs)
      .where(and(eq(backgroundJobs.id, jobId), eq(backgroundJobs.jobType, 'AUDIO_TRANSCRIPTION')))
      .limit(1);

    if (!job) {
      throw new NotFoundError('Trabajo de análisis de audio', jobId);
    }

    const isPrivileged = ['WORSHIP_LEADER', 'ADMIN', 'SUPER_ADMIN'].includes(user.role ?? '');
    if (!isPrivileged && job.userId !== user.id) {
      throw new ForbiddenError('No tiene autorización para consultar un trabajo de análisis iniciado por otro usuario.');
    }

    return this.buildJobStatusDto(job);
  }

  public async listAudioJobs(user: AuthenticatedUser, limit = 25): Promise<AudioJobStatusDTO[]> {
    const isPrivileged = ['WORSHIP_LEADER', 'ADMIN', 'SUPER_ADMIN'].includes(user.role ?? '');
    const boundedLimit = Math.min(100, Math.max(1, limit));
    const whereClause = isPrivileged
      ? eq(backgroundJobs.jobType, 'AUDIO_TRANSCRIPTION')
      : and(eq(backgroundJobs.jobType, 'AUDIO_TRANSCRIPTION'), eq(backgroundJobs.userId, user.id));

    const rows = await this.db
      .select()
      .from(backgroundJobs)
      .where(whereClause)
      .orderBy(desc(backgroundJobs.createdAt))
      .limit(boundedLimit);

    return rows.map((row) => this.buildJobStatusDto(row));
  }

  public async retryAudioJob(jobId: string, user: AuthenticatedUser): Promise<AudioJobStatusDTO> {
    const [job] = await this.db
      .select()
      .from(backgroundJobs)
      .where(and(eq(backgroundJobs.id, jobId), eq(backgroundJobs.jobType, 'AUDIO_TRANSCRIPTION')))
      .limit(1);
    if (!job) {
      throw new NotFoundError('Trabajo de análisis de audio', jobId);
    }
    const isPrivileged = ['WORSHIP_LEADER', 'ADMIN', 'SUPER_ADMIN'].includes(user.role ?? '');
    if (!isPrivileged && job.userId !== user.id) {
      throw new ForbiddenError('No tiene autorización para reintentar este trabajo.');
    }
    if (!['FAILED', 'CANCELLED'].includes(String(job.status))) {
      throw new ValidationError('Solo se pueden reintentar trabajos fallidos o cancelados.');
    }
    const details = (job.errorDetails as Record<string, unknown> | null) ?? {};
    const audioId =
      typeof details['audioAssetId'] === 'string' ? details['audioAssetId'] : job.correlationId;
    if (!audioId) {
      throw new ValidationError('El trabajo original no conserva un activo de audio válido para reintento.');
    }
    return this.enqueueAudioAnalysisJob(audioId, user, {
      titleOverride: typeof details['title'] === 'string' ? details['title'] : undefined,
      autoPrepareStand: true,
    });
  }

  public async cancelAudioJob(jobId: string, user: AuthenticatedUser): Promise<AudioJobStatusDTO> {
    const [job] = await this.db
      .select()
      .from(backgroundJobs)
      .where(and(eq(backgroundJobs.id, jobId), eq(backgroundJobs.jobType, 'AUDIO_TRANSCRIPTION')))
      .limit(1);
    if (!job) {
      throw new NotFoundError('Trabajo de análisis de audio', jobId);
    }
    const isPrivileged = ['WORSHIP_LEADER', 'ADMIN', 'SUPER_ADMIN'].includes(user.role ?? '');
    if (!isPrivileged && job.userId !== user.id) {
      throw new ForbiddenError('No tiene autorización para cancelar un trabajo de otro usuario.');
    }
    if (!['PENDING', 'PROCESSING'].includes(String(job.status))) {
      return this.buildJobStatusDto(job);
    }

    const qIdx = pendingAudioQueue.findIndex((item) => item.jobId === jobId);
    if (qIdx >= 0) {
      const [removed] = pendingAudioQueue.splice(qIdx, 1);
      removed?.onCancel?.();
    }
    const ctrl = activeAudioJobControllers.get(jobId);
    if (ctrl) {
      ctrl.abort();
      activeAudioJobControllers.delete(jobId);
    }

    const cancelStage = mapWorkerProgressToFriendlyStage(job.progress, 'cancelled');
    const prevDetails = (job.errorDetails as Record<string, unknown> | null) ?? {};
    const [updated] = await this.db
      .update(backgroundJobs)
      .set({
        status: 'CANCELLED',
        completedAt: new Date(),
        updatedAt: new Date(),
        errorCode: 'JOB_CANCELLED',
        errorDetails: {
          ...prevDetails,
          workflowState: 'FAILED',
          friendlyStageCode: cancelStage.code,
          friendlyStageLabel: cancelStage.label,
          message: cancelStage.label,
        },
      })
      .where(eq(backgroundJobs.id, jobId))
      .returning();

    return this.buildJobStatusDto(updated ?? job);
  }

  /**
   * Lista la biblioteca amigable de canciones de la iglesia con formatos disponibles reales y estado humano.
   */
  public async getMusicLibrarySummary(
    user: AuthenticatedUser,
    options: { search?: string | undefined; statusFilter?: string | undefined; limit?: number | undefined } = {}
  ): Promise<MusicLibraryItemDTO[]> {
    const limit = Math.min(100, Math.max(1, options.limit ?? 50));
    const searchTrimmed = options.search?.trim();
    const isPrivileged = ['WORSHIP_LEADER', 'ADMIN', 'SUPER_ADMIN'].includes(user.role ?? '');

    const songRows = searchTrimmed
      ? await this.db
          .select()
          .from(songs)
          .where(or(ilike(songs.title, `%${searchTrimmed}%`), ilike(songs.artist, `%${searchTrimmed}%`)))
          .orderBy(desc(songs.updatedAt))
          .limit(limit)
      : await this.db.select().from(songs).orderBy(desc(songs.updatedAt)).limit(limit);

    if (songRows.length === 0) return [];
    const songIds = songRows.map((s) => s.id);
    const versionIds = songRows.map((s) => s.currentVersionId).filter((v): v is string => Boolean(v));

    const [assetRows, versionRows, proposalRows, jobRows] = await Promise.all([
      this.db.select().from(audioAssets).where(inArray(audioAssets.songId, songIds)).orderBy(desc(audioAssets.createdAt)),
      versionIds.length > 0 ? this.db.select().from(songVersions).where(inArray(songVersions.id, versionIds)) : Promise.resolve([]),
      this.db.select().from(omrProposals).where(inArray(omrProposals.songId, songIds)).orderBy(desc(omrProposals.createdAt)),
      this.db
        .select()
        .from(backgroundJobs)
        .where(eq(backgroundJobs.jobType, 'AUDIO_TRANSCRIPTION'))
        .orderBy(desc(backgroundJobs.createdAt))
        .limit(80),
    ]);

    const versionById = new Map(versionRows.map((v) => [v.id, v]));
    const latestAssetBySong = new Map<string, AudioAsset>();
    for (const a of assetRows) {
      if (!latestAssetBySong.has(a.songId)) latestAssetBySong.set(a.songId, a);
    }
    const latestProposalBySong = new Map<string, (typeof proposalRows)[number]>();
    for (const p of proposalRows) {
      const pSongId = p.songId ?? p.canonicalSongId;
      if (pSongId && !latestProposalBySong.has(pSongId)) latestProposalBySong.set(pSongId, p);
    }
    const latestJobBySong = new Map<string, (typeof jobRows)[number]>();
    for (const j of jobRows) {
      const d = (j.errorDetails as Record<string, unknown> | null) ?? {};
      const jSongId = typeof d['songId'] === 'string' ? d['songId'] : null;
      if (jSongId && !latestJobBySong.has(jSongId)) latestJobBySong.set(jSongId, j);
    }

    const items: MusicLibraryItemDTO[] = [];
    for (const s of songRows) {
      const asset = latestAssetBySong.get(s.id) ?? null;
      const version = s.currentVersionId ? versionById.get(s.currentVersionId) : undefined;
      const proposal = latestProposalBySong.get(s.id) ?? null;
      const job = latestJobBySong.get(s.id) ?? null;

      // Visibilidad segura: canciones aprobadas son visibles para toda la iglesia; borradores sin aprobar solo para creador o liderazgo
      if (s.status === 'DRAFT' && !isPrivileged) {
        const ownsAssetOrProposal =
          asset?.uploadedByUserId === user.id ||
          proposal?.userId === user.id ||
          job?.userId === user.id ||
          s.createdByUserId === user.id;
        if (!ownsAssetOrProposal) continue;
      }

      const rawCanon = version?.canonicalPayload as CanonicalMusicPayloadJSON | undefined;
      const meta = (rawCanon?.metadata ?? {}) as Record<string, unknown>;
      const isVisualOnly = Boolean(meta['isVisualOnly']);

      const formats = new Set<
        'Partitura' | 'Cifrado con Letra' | 'Cifrado armónico' | 'Letra Sola' | 'Tablatura'
      >();
      if (version) {
        const hasMeasureLyrics = Boolean(
          rawCanon?.measures?.some((m) => Array.isArray(m.lyrics) && m.lyrics.length > 0)
        );
        const hasUnaligned =
          typeof meta['unalignedLyrics'] === 'string'
            ? (meta['unalignedLyrics'] as string).trim().length > 0
            : Array.isArray(meta['unalignedLyrics']) && (meta['unalignedLyrics'] as unknown[]).length > 0;
        const hasLyricsContent = hasMeasureLyrics || hasUnaligned;

        if (version.totalNotes > 0) formats.add('Partitura');
        if (version.totalChords > 0 && hasLyricsContent) {
          formats.add('Cifrado con Letra');
        } else if (version.totalChords > 0) {
          formats.add('Cifrado armónico');
        }
        if (version.totalNotes > 0) formats.add('Tablatura');
        if (hasLyricsContent) {
          formats.add('Letra Sola');
        }
      }

      const instruments: string[] = Array.isArray(rawCanon?.instrumentTracks)
        ? rawCanon!.instrumentTracks.map((t) => t.name).filter((n) => Boolean(n))
        : [];

      let processingStatus: MusicLibraryItemDTO['processingStatus'] = 'DRAFT';
      let friendlyStatusLabel = 'Lista para usar';
      if (isVisualOnly) {
        processingStatus = 'VISUAL_ONLY';
        friendlyStatusLabel = 'Partitura visual (PDF / Imagen)';
      } else if (job && (job.status === 'PENDING' || job.status === 'PROCESSING')) {
        processingStatus = 'PROCESSING';
        friendlyStatusLabel = 'Procesando audio';
      } else if (job && job.status === 'FAILED' && (!version || version.totalMeasures === 0)) {
        processingStatus = 'FAILED';
        friendlyStatusLabel = 'Requiere reintento';
      } else if (s.status === 'APPROVED') {
        processingStatus = 'READY';
        friendlyStatusLabel = 'Aprobada para el atril';
      } else if (version && (version.totalMeasures > 0 || version.totalNotes > 0 || version.totalChords > 0)) {
        const needsRev = Boolean(meta['needsHumanReview']) || (proposal?.overallConfidence ?? 1) < 0.72;
        processingStatus = needsRev ? 'NEEDS_REVIEW' : 'READY';
        friendlyStatusLabel = needsRev ? 'Lista (revisión sugerida)' : 'Lista para el atril';
      } else if (asset) {
        processingStatus = 'DRAFT';
        friendlyStatusLabel = 'Grabación guardada';
      }

      let humanReviewStatus: MusicLibraryItemDTO['humanReviewStatus'] = 'NO_REVIEW_NEEDED';
      if (s.status === 'APPROVED' || proposal?.reviewStatus === 'COMMITTED') {
        humanReviewStatus = 'APPROVED';
      } else if (proposal?.reviewStatus === 'REJECTED') {
        humanReviewStatus = 'REJECTED';
      } else if (proposal) {
        humanReviewStatus = processingStatus === 'NEEDS_REVIEW' ? 'RECOMMENDED' : 'IN_REVIEW';
      }

      if (options.statusFilter && options.statusFilter !== 'ALL' && processingStatus !== options.statusFilter) {
        continue;
      }

      items.push({
        songId: s.id,
        title: s.title,
        artist: s.artist ?? null,
        hasOriginalAudio: Boolean(asset),
        audioAssetId: asset?.id ?? null,
        processingStatus,
        friendlyStatusLabel,
        availableReadingFormats: [...formats],
        availableInstruments: instruments,
        lastUpdatedAt: s.updatedAt.toISOString(),
        humanReviewStatus,
        latestProposalId: proposal?.id ?? null,
        latestJobId: job?.id ?? null,
        detectedKey: s.defaultKey ?? proposal?.detectedKey ?? null,
        detectedBpm: s.defaultBpm ?? proposal?.detectedBpm ?? null,
      });
    }

    return items;
  }

  /**
   * Lista todos los borradores musicales derivados de un activo de audio específico (usando índice 0022 y Anti-IDOR).
   */
  public async listDraftsByAudioAsset(
    audioId: string,
    user: AuthenticatedUser
  ): Promise<AudioDraftProposalDTO[]> {
    const [asset] = await this.db
      .select()
      .from(audioAssets)
      .where(eq(audioAssets.id, audioId))
      .limit(1);
    if (!asset) {
      throw new NotFoundError('Activo de audio', audioId);
    }

    const isPrivileged = ['WORSHIP_LEADER', 'ADMIN', 'SUPER_ADMIN'].includes(user.role ?? '');

    const rows = await this.db
      .select()
      .from(omrProposals)
      .where(or(eq(omrProposals.audioAssetId, audioId), eq(omrProposals.sourceHash, asset.checksumSha256)))
      .orderBy(desc(omrProposals.createdAt));

    const matching = rows.filter((r) => {
      const raw = r.rawPayload as Record<string, unknown> | null;
      const matchesAsset =
        raw?.['proposalType'] === 'AUDIO_TRANSCRIPTION_DRAFT' &&
        (r.audioAssetId === audioId || raw?.['audioAssetId'] === audioId);
      if (!matchesAsset) return false;
      if (r.reviewStatus === 'COMMITTED' || isPrivileged) return true;
      return r.userId === user.id || asset.uploadedByUserId === user.id;
    });

    const dtos: AudioDraftProposalDTO[] = [];
    for (const row of matching) {
      dtos.push(await this.mapProposalRowToDto(row, asset));
    }
    return dtos;
  }

  /**
   * Lista todos los borradores musicales derivados de audio asociados a una canción del catálogo.
   */
  public async listDraftsBySongId(
    songId: string,
    user: AuthenticatedUser
  ): Promise<AudioDraftProposalDTO[]> {
    const [song] = await this.db.select().from(songs).where(eq(songs.id, songId)).limit(1);
    if (!song) {
      throw new NotFoundError('Canción', songId);
    }

    const assets = await this.db
      .select()
      .from(audioAssets)
      .where(eq(audioAssets.songId, songId))
      .orderBy(desc(audioAssets.createdAt));

    if (assets.length === 0) {
      return [];
    }

    const isPrivileged = ['WORSHIP_LEADER', 'ADMIN', 'SUPER_ADMIN'].includes(user.role ?? '');
    const assetMap = new Map<string, AudioAsset>(assets.map((a) => [a.id, a]));
    const assetIds = assets.map((a) => a.id);
    const assetHashes = [...new Set(assets.map((a) => a.checksumSha256).filter(Boolean))];
    const filterClauses = [eq(omrProposals.songId, songId), inArray(omrProposals.audioAssetId, assetIds)];
    if (assetHashes.length > 0) {
      filterClauses.push(inArray(omrProposals.sourceHash, assetHashes));
    }

    const rows = await this.db
      .select()
      .from(omrProposals)
      .where(or(...filterClauses))
      .orderBy(desc(omrProposals.createdAt));

    const dtos: AudioDraftProposalDTO[] = [];
    for (const row of rows) {
      const raw = row.rawPayload as Record<string, unknown> | null;
      if (raw?.['proposalType'] !== 'AUDIO_TRANSCRIPTION_DRAFT') continue;
      const aId = String(raw?.['audioAssetId'] ?? '');
      const matchedAsset = assetMap.get(aId);
      if (matchedAsset || raw?.['songId'] === songId) {
        const effectiveAsset = matchedAsset ?? assets[0]!;
        if (
          row.reviewStatus !== 'COMMITTED' &&
          !isPrivileged &&
          row.userId !== user.id &&
          effectiveAsset.uploadedByUserId !== user.id
        ) {
          continue;
        }
        dtos.push(await this.mapProposalRowToDto(row, effectiveAsset));
      }
    }
    return dtos;
  }

  /**
   * Obtiene un borrador derivado de audio por su ID verificando pertenencia al activo y Anti-IDOR en borradores sin aprobar.
   */
  public async getDraftById(
    audioId: string,
    proposalId: string,
    user: AuthenticatedUser
  ): Promise<AudioDraftProposalDTO> {
    const [asset] = await this.db
      .select()
      .from(audioAssets)
      .where(eq(audioAssets.id, audioId))
      .limit(1);
    if (!asset) {
      throw new NotFoundError('Activo de audio', audioId);
    }

    const [row] = await this.db
      .select()
      .from(omrProposals)
      .where(eq(omrProposals.id, proposalId))
      .limit(1);

    if (!row) {
      throw new NotFoundError('Borrador de transcripción de audio', proposalId);
    }

    const raw = row.rawPayload as Record<string, unknown> | null;
    if (raw?.['proposalType'] !== 'AUDIO_TRANSCRIPTION_DRAFT' || raw?.['audioAssetId'] !== audioId) {
      throw new ValidationError(
        `El borrador '${proposalId}' no pertenece al activo de audio '${audioId}'. Asociación cruzada rechazada.`
      );
    }

    const isPrivileged = ['WORSHIP_LEADER', 'ADMIN', 'SUPER_ADMIN'].includes(user.role ?? '');
    if (
      row.reviewStatus !== 'COMMITTED' &&
      !isPrivileged &&
      row.userId !== user.id &&
      asset.uploadedByUserId !== user.id
    ) {
      throw new ForbiddenError('No tiene autorización para consultar o exportar un borrador no publicado de otro usuario.');
    }

    return await this.mapProposalRowToDto(row, asset);
  }

  /**
   * Permite al revisor humano editar el contenido musical propuesto (ChordPro, tonalidad, BPM, métrica,
   * letra verificada o instrumento seleccionado) antes de aprobarlo (Gate 4 — Revisión Humana).
   */
  public async updateDraft(
    audioId: string,
    proposalId: string,
    input: UpdateAudioDraftInput,
    user: AuthenticatedUser
  ): Promise<AudioDraftProposalDTO> {
    if (!['WORSHIP_LEADER', 'ADMIN', 'SUPER_ADMIN', 'MUSICIAN'].includes(user.role ?? '')) {
      throw new ForbiddenError('No posee permisos para editar borradores de transcripción de audio.');
    }

    const currentDto = await this.getDraftById(audioId, proposalId, user);
    if (currentDto.reviewStatus === 'COMMITTED') {
      throw new ValidationError(
        'Este borrador ya fue aprobado y publicado como versión canónica; cree un nuevo análisis o versión para realizar cambios adicionales.'
      );
    }

    const [asset] = await this.db
      .select()
      .from(audioAssets)
      .where(eq(audioAssets.id, audioId))
      .limit(1);
    if (!asset) {
      throw new NotFoundError('Activo de audio', audioId);
    }

    // Control Anti-IDOR: MUSICIAN solo edita borradores propios o de activos que subió
    const isPrivileged = ['WORSHIP_LEADER', 'ADMIN', 'SUPER_ADMIN'].includes(user.role ?? '');
    if (!isPrivileged) {
      const [proposalRow] = await this.db
        .select({ userId: omrProposals.userId })
        .from(omrProposals)
        .where(eq(omrProposals.id, proposalId))
        .limit(1);
      const isOwner = proposalRow?.userId === user.id || asset.uploadedByUserId === user.id;
      if (!isOwner) {
        throw new ForbiddenError('No tiene autorización para editar un borrador de transcripción creado por otro usuario.');
      }
    }

    const fieldsModified: string[] = [];
    const newTitle = input.title?.trim() ? input.title.trim() : currentDto.title;
    if (input.title?.trim() && input.title.trim() !== currentDto.title) {
      fieldsModified.push('title');
    }

    const newKey = input.key !== undefined ? (input.key.trim() || null) : currentDto.detectedKey;
    if (input.key !== undefined && newKey !== currentDto.detectedKey) {
      fieldsModified.push('key');
    }

    const newBpm = input.bpm !== undefined ? input.bpm : currentDto.detectedBpm;
    if (input.bpm !== undefined && newBpm !== currentDto.detectedBpm) {
      fieldsModified.push('bpm');
    }

    const newTimeSig =
      input.timeSignature !== undefined
        ? input.timeSignature.trim() || null
        : currentDto.detectedTimeSignature;
    if (input.timeSignature !== undefined && newTimeSig !== currentDto.detectedTimeSignature) {
      fieldsModified.push('timeSignature');
    }

    const newInstrument: SupportedReviewInstrument =
      input.selectedInstrument ?? currentDto.selectedInstrument;
    if (input.selectedInstrument && input.selectedInstrument !== currentDto.selectedInstrument) {
      fieldsModified.push('selectedInstrument');
    }

    const newVerifiedLyrics =
      input.verifiedLyrics !== undefined ? input.verifiedLyrics.trim() : currentDto.verifiedLyrics;
    if (input.verifiedLyrics !== undefined && newVerifiedLyrics !== currentDto.verifiedLyrics) {
      fieldsModified.push('verifiedLyrics');
    }

    let updatedCanonical: CanonicalMusicPayload;
    let updatedChordPro: string;

    if (input.proposedChordPro !== undefined && input.proposedChordPro.trim().length > 0) {
      fieldsModified.push('proposedChordPro');
      updatedChordPro = input.proposedChordPro;
      // Importar el ChordPro editado por el humano hacia el modelo canónico preservando notas si existían
      const imported = this.importer.import(updatedChordPro, `${newTitle}.cho`);
      if (imported.status === 'FAILED' || !imported.payload) {
        throw new ValidationError(
          `El contenido ChordPro editado contiene errores de sintaxis: ${imported.diagnostics.map((d) => d.message).join('; ')}`
        );
      }
      const prevCanonical = CanonicalDeserializer.deserialize(currentDto.proposedCanonicalPayload);
      updatedCanonical = this.mergeEditedChordProWithAnalysisNotes(
        imported.payload,
        newTitle,
        newKey,
        newBpm,
        newTimeSig,
        currentDto.analysisSummary,
        asset,
        newInstrument,
        prevCanonical
      );
    } else {
      updatedCanonical = this.buildCanonicalPayloadFromAnalysis({
        title: newTitle,
        songTitle: currentDto.songTitle,
        asset,
        analysis: currentDto.analysisSummary,
        resolvedKey: newKey,
        resolvedBpm: newBpm,
        resolvedTimeSig: newTimeSig,
        verifiedLyrics: newVerifiedLyrics,
        selectedInstrument: newInstrument,
      });
      const chordProExport = CanonicalToChordProSerializer.serialize(updatedCanonical);
      updatedChordPro = chordProExport.content as string;
    }

    // Aplicar ediciones musicales directas de secciones y acordes por compás sin requerir edición cruda ChordPro
    if (input.sections !== undefined || input.measureChords !== undefined) {
      let editedMeasures = [...updatedCanonical.measures];
      let editedSections = [...updatedCanonical.sections];

      if (input.measureChords && input.measureChords.length > 0) {
        fieldsModified.push('measureChords');
        const chordEditsByMeasure = new Map(
          input.measureChords.map((mc) => [mc.measureNumber, mc.chords])
        );
        editedMeasures = editedMeasures.map((m) => {
          const newSyms = chordEditsByMeasure.get(m.number);
          if (!newSyms) return m;
          const mStart = m.startTick ?? (m.number - 1) * (CANONICAL_TPQN * 4);
          const mDur = m.durationTicks ?? CANONICAL_TPQN * 4;
          const cleanSyms = newSyms.map((s) => s.trim()).filter(Boolean);
          const stepTicks = cleanSyms.length > 0 ? Math.max(CANONICAL_TPQN, Math.floor(mDur / cleanSyms.length)) : mDur;
          const rebuiltChords: ChordEvent[] = [];
          cleanSyms.forEach((sym, idx) => {
            try {
              const parsedChord = Chord.parse(sym);
              rebuiltChords.push(
                new ChordEvent({
                  id: `chord_edit_${m.number}_${idx + 1}`,
                  chord: parsedChord,
                  startTick: mStart + idx * stepTicks,
                  durationTicks: stepTicks,
                  measureNumber: m.number,
                  evidenceStatus: 'HUMAN_VERIFIED',
                  confidence: 1.0,
                })
              );
            } catch {
              // Ignorar símbolo inválido individual sin corromper otros compases
            }
          });
          return new Measure({
            number: m.number,
            timeSignature: m.timeSignature,
            keySignature: m.keySignature,
            startTick: m.startTick,
            durationTicks: m.durationTicks,
            voices: [...m.voices],
            chords: rebuiltChords,
            lyrics: [...m.lyrics],
            repeatStart: m.repeatStart,
            repeatEnd: m.repeatEnd,
            repeatCount: m.repeatCount,
            endingNumber: m.endingNumber,
          });
        });
      }

      if (input.sections && input.sections.length > 0) {
        fieldsModified.push('sections');
        const allowedSecTypes = new Set<SectionType>([
          'INTRO',
          'VERSE',
          'PRE_CHORUS',
          'CHORUS',
          'BRIDGE',
          'INSTRUMENTAL',
          'INTERLUDE',
          'TAG',
          'OUTRO',
          'CUSTOM',
        ]);
        editedSections = input.sections.map((s, idx) => {
          const upper = s.type.trim().toUpperCase() as SectionType;
          const secType: SectionType = allowedSecTypes.has(upper) ? upper : 'CUSTOM';
          const startMeasure = Math.max(1, Math.trunc(s.startMeasure));
          const measureCount = Math.max(1, Math.trunc(s.measureCount));
          const firstM = editedMeasures.find((m) => m.number === startMeasure);
          const mDur = firstM?.durationTicks ?? CANONICAL_TPQN * 4;
          return new Section({
            id: `sec_edit_${idx + 1}`,
            type: secType,
            label: s.label.trim() || `Sección ${idx + 1}`,
            startMeasure,
            measureCount,
            startTick: firstM?.startTick ?? (startMeasure - 1) * mDur,
            durationTicks: measureCount * mDur,
          });
        });
      }

      updatedCanonical = new CanonicalMusicPayload({
        version: updatedCanonical.version,
        title: newTitle,
        timeline: updatedCanonical.timeline,
        sections: editedSections,
        measures: editedMeasures,
        instrumentTracks: [...updatedCanonical.instrumentTracks],
        metadata: updatedCanonical.metadata,
      });
      if (input.proposedChordPro === undefined) {
        const refreshedCho = CanonicalToChordProSerializer.serialize(updatedCanonical);
        updatedChordPro = refreshedCho.content as string;
      }
    }

    const updatedTargets = this.generateTargetArtifacts(
      updatedCanonical,
      currentDto.analysisSummary,
      newVerifiedLyrics,
      newInstrument
    );
    // Si el revisor editó directamente el texto ChordPro, conservar su texto exacto en el target CHORD_PRO
    if (input.proposedChordPro !== undefined && updatedTargets['CHORD_PRO']) {
      updatedTargets['CHORD_PRO'] = {
        ...updatedTargets['CHORD_PRO'],
        status: 'DRAFT_READY',
        generatable: true,
        content: updatedChordPro,
      };
    }

    const changeRecord: AudioDraftReviewChangeRecord = {
      changedAt: new Date().toISOString(),
      changedByUserId: user.id,
      summary:
        input.reason?.trim() ||
        `Edición humana de borrador (${fieldsModified.join(', ') || 'revisión de contenido'}).`,
      fieldsModified,
    };

    const updatedChanges = [...currentDto.changesMadeDuringReview, changeRecord];
    const canonicalJson = CanonicalSerializer.serialize(updatedCanonical);

    const updatedRawPayload = {
      proposalType: 'AUDIO_TRANSCRIPTION_DRAFT',
      workflowState: 'DRAFT_READY' as AudioConversionWorkflowState,
      audioAssetId: asset.id,
      songId: asset.songId,
      songTitle: currentDto.songTitle,
      sourceFilename: asset.filename,
      sourceSha256: asset.checksumSha256,
      analysisVersion: currentDto.analysisVersion,
      transcriptionVersion: currentDto.transcriptionVersion,
      selectedInstrument: newInstrument,
      verifiedLyrics: newVerifiedLyrics,
      proposedChordPro: updatedChordPro,
      proposedCanonicalPayload: canonicalJson,
      analysisSummary: currentDto.analysisSummary,
      targets: updatedTargets,
      changesMadeDuringReview: updatedChanges,
      approvalMetadata: currentDto.approvalMetadata,
    };

    await this.db.transaction(async (tx) => {
      await tx
        .update(omrProposals)
        .set({
          detectedTitle: newTitle,
          detectedKey: newKey,
          detectedBpm: newBpm,
          detectedTimeSignature: newTimeSig,
          reviewStatus: 'PENDING_REVIEW',
          rawPayload: updatedRawPayload,
        })
        .where(eq(omrProposals.id, proposalId));

      await tx.insert(omrAuditHistory).values({
        proposalId,
        userId: user.id,
        actionType: 'UPDATE_MEASURE',
        previousValue: {
          title: currentDto.title,
          key: currentDto.detectedKey,
          bpm: currentDto.detectedBpm,
          timeSignature: currentDto.detectedTimeSignature,
        },
        newValue: {
          title: newTitle,
          key: newKey,
          bpm: newBpm,
          timeSignature: newTimeSig,
          fieldsModified,
        },
        reason: changeRecord.summary,
      });
    });

    await this.auditRepo
      .create({
        eventType: 'AUDIO_DRAFT_UPDATED',
        userId: user.id,
        resource: proposalId,
        metadata: {
          proposalId,
          audioAssetId: audioId,
          songId: asset.songId,
          fieldsModified,
          summary: changeRecord.summary,
        },
      })
      .catch(() => {});

    const updatedDto = await this.getDraftById(audioId, proposalId, user);
    await this.prepareDraftContainerForStand(asset.songId, updatedDto, asset, user.id, false).catch(() => {});
    return updatedDto;
  }

  /**
   * Registra una decisión de revisión humana sobre el borrador:
   * - REJECTED: Rechaza el borrador sin tocar la canción canónica.
   * - CORRECTION_REQUESTED: Marca el borrador en estado REVIEW_REQUIRED con observaciones del revisor.
   * - APPROVED_FOR_IMPORT: Marca el borrador como validado y listo para publicación canónica.
   */
  public async reviewDraftDecision(
    audioId: string,
    proposalId: string,
    decision: 'REJECTED' | 'CORRECTION_REQUESTED' | 'APPROVED_FOR_IMPORT',
    user: AuthenticatedUser,
    notes?: string
  ): Promise<AudioDraftProposalDTO> {
    if (!['WORSHIP_LEADER', 'ADMIN', 'SUPER_ADMIN'].includes(user.role ?? '')) {
      throw new ForbiddenError(
        'No posee permisos (songs:update_draft) para aprobar, rechazar o solicitar corrección en borradores de audio.'
      );
    }

    const currentDto = await this.getDraftById(audioId, proposalId, user);
    if (currentDto.reviewStatus === 'COMMITTED') {
      throw new ValidationError('El borrador ya fue publicado en el catálogo y no puede cambiar su estado de revisión.');
    }

    const [row] = await this.db
      .select()
      .from(omrProposals)
      .where(eq(omrProposals.id, proposalId))
      .limit(1);
    if (!row) {
      throw new NotFoundError('Borrador de audio', proposalId);
    }

    const raw = { ...(row.rawPayload as Record<string, unknown>) };
    const now = new Date();
    const nowIso = now.toISOString();

    let nextReviewStatus: 'PENDING_REVIEW' | 'APPROVED_FOR_IMPORT' | 'REJECTED';
    let nextWorkflowState: AudioConversionWorkflowState;

    if (decision === 'REJECTED') {
      nextReviewStatus = 'REJECTED';
      nextWorkflowState = 'REJECTED';
    } else if (decision === 'CORRECTION_REQUESTED') {
      nextReviewStatus = 'PENDING_REVIEW';
      nextWorkflowState = 'REVIEW_REQUIRED';
    } else {
      nextReviewStatus = 'APPROVED_FOR_IMPORT';
      nextWorkflowState = 'DRAFT_READY';
    }

    const changes = Array.isArray(raw['changesMadeDuringReview'])
      ? [...(raw['changesMadeDuringReview'] as AudioDraftReviewChangeRecord[])]
      : [];
    changes.push({
      changedAt: nowIso,
      changedByUserId: user.id,
      summary:
        notes?.trim() ||
        (decision === 'REJECTED'
          ? 'Borrador rechazado durante la revisión humana; contenido canónico preservado intacto.'
          : decision === 'CORRECTION_REQUESTED'
          ? 'Se solicitaron correcciones adicionales sobre el borrador.'
          : 'Borrador validado por revisor humano.'),
      fieldsModified: ['reviewStatus'],
    });

    raw['workflowState'] = nextWorkflowState;
    raw['changesMadeDuringReview'] = changes;

    await this.db.transaction(async (tx) => {
      await tx
        .update(omrProposals)
        .set({
          reviewStatus: nextReviewStatus,
          reviewedAt: now,
          reviewedByUserId: user.id,
          rawPayload: raw,
        })
        .where(eq(omrProposals.id, proposalId));

      if (row.jobId) {
        await tx
          .update(backgroundJobs)
          .set({
            status: decision === 'REJECTED' ? 'CANCELLED' : 'REVIEW_REQUIRED',
            updatedAt: now,
          })
          .where(eq(backgroundJobs.id, row.jobId));
      }

      await tx.insert(omrAuditHistory).values({
        proposalId,
        userId: user.id,
        actionType:
          decision === 'REJECTED'
            ? 'REJECT_PROPOSAL'
            : decision === 'APPROVED_FOR_IMPORT'
            ? 'APPROVE_PROPOSAL'
            : 'FLAG_MEASURE',
        previousValue: { reviewStatus: row.reviewStatus, workflowState: currentDto.workflowState },
        newValue: { reviewStatus: nextReviewStatus, workflowState: nextWorkflowState },
        reason: notes?.trim() || `Decisión de revisión humana: ${decision}`,
      });
    });

    await this.auditRepo
      .create({
        eventType:
          decision === 'REJECTED'
            ? 'AUDIO_DRAFT_REJECTED'
            : decision === 'CORRECTION_REQUESTED'
            ? 'AUDIO_DRAFT_CORRECTION_REQUESTED'
            : 'AUDIO_DRAFT_VALIDATED',
        userId: user.id,
        resource: proposalId,
        metadata: {
          proposalId,
          audioAssetId: audioId,
          songId: currentDto.songId,
          decision,
          notes: notes ?? null,
          reviewedAt: nowIso,
        },
      })
      .catch(() => {});

    return await this.getDraftById(audioId, proposalId, user);
  }

  /**
   * Aprueba explícitamente un borrador revisado y publica una NUEVA versión controlada en `song_versions`
   * para la canción asociada, sin sobrescribir ni destruir versiones canónicas previas (Secciones 7, 8 y 9).
   */
  public async approveAndPublishDraft(
    audioId: string,
    proposalId: string,
    input: ApproveAudioDraftInput,
    user: AuthenticatedUser
  ): Promise<{
    draft: AudioDraftProposalDTO;
    songId: string;
    versionId: string;
    versionNumber: number;
    approvalMetadata: AudioDraftApprovalMetadata;
  }> {
    if (!['WORSHIP_LEADER', 'ADMIN', 'SUPER_ADMIN'].includes(user.role ?? '')) {
      throw new ForbiddenError(
        'Solo un Director de Alabanza o Administrador puede aprobar y publicar borradores al Atril Digital.'
      );
    }

    const currentDto = await this.getDraftById(audioId, proposalId, user);

    if (currentDto.reviewStatus === 'REJECTED' || currentDto.workflowState === 'REJECTED') {
      throw new ValidationError(
        'No se puede publicar un borrador rechazado. Edite y valide el borrador antes de aprobarlo.'
      );
    }

    // Protección contra asociaciones cruzadas entre canciones (Sección 8)
    const targetSongId = input.targetSongId?.trim() || currentDto.songId;
    if (targetSongId !== currentDto.songId) {
      throw new ValidationError(
        `Violación de protección canónica: no se permite asociar ni aprobar un borrador del activo de audio (canción '${currentDto.songId}') hacia una canción distinta ('${targetSongId}').`
      );
    }

    // Idempotencia si ya fue publicado previamente
    if (currentDto.reviewStatus === 'COMMITTED' && currentDto.approvalMetadata) {
      return {
        draft: currentDto,
        songId: currentDto.approvalMetadata.targetSongId,
        versionId: currentDto.approvalMetadata.approvedSongVersionId,
        versionNumber: currentDto.approvalMetadata.approvedVersionNumber,
        approvalMetadata: currentDto.approvalMetadata,
      };
    }

    const [asset] = await this.db
      .select()
      .from(audioAssets)
      .where(eq(audioAssets.id, audioId))
      .limit(1);
    if (!asset) {
      throw new NotFoundError('Activo de audio', audioId);
    }

    const [existingSong] = await this.db
      .select()
      .from(songs)
      .where(eq(songs.id, targetSongId))
      .limit(1);
    if (!existingSong) {
      throw new NotFoundError('Canción destino', targetSongId);
    }

    // Rehidratar y enriquecer el CanonicalMusicPayload con metadatos inmutables de aprobación y procedencia
    const baseCanonical = CanonicalDeserializer.deserialize(currentDto.proposedCanonicalPayload);
    const totalChords = baseCanonical.getAllChords().length;
    const totalNotes = baseCanonical.getAllNotes().length;
    const totalLyrics = baseCanonical.getAllLyrics().length;

    if (baseCanonical.measures.length === 0 || (totalChords === 0 && totalNotes === 0 && totalLyrics === 0)) {
      throw new ValidationError(
        'No se puede aprobar ni publicar al Atril Digital un borrador vacío sin compases, acordes, notas ni letra verificada.'
      );
    }

    const refreshedTargets = this.generateTargetArtifacts(
      baseCanonical,
      currentDto.analysisSummary,
      currentDto.verifiedLyrics,
      currentDto.selectedInstrument
    );
    const harmonicEvidenceSummary = this.computeHarmonicEvidenceBreakdown(baseCanonical);
    const approvalScope: 'HARMONIC_LEAD_SHEET_ONLY' | 'MELODIC_AND_HARMONIC' =
      harmonicEvidenceSummary.melodicNotesCount > 0 ? 'MELODIC_AND_HARMONIC' : 'HARMONIC_LEAD_SHEET_ONLY';

    const ALL_TARGET_FORMATS: ApprovalTargetFormat[] = [
      'CHORD_PRO',
      'MUSIC_XML',
      'MIDI',
      'TABLATURE',
      'LYRICS_ONLY',
    ];
    const midiEligibility = MidiExportGatekeeper.isEligible(baseCanonical);
    const isFormatGeneratable = (fmt: ApprovalTargetFormat): boolean => {
      const target = refreshedTargets[fmt];
      if (!target || !target.generatable) return false;
      if (fmt === 'MIDI') return totalNotes > 0 && midiEligibility.eligible;
      if (fmt === 'TABLATURE') return totalNotes > 0;
      if (fmt === 'LYRICS_ONLY') return totalLyrics > 0 || currentDto.verifiedLyrics.trim().length > 0;
      return true;
    };

    const generatableFormats = ALL_TARGET_FORMATS.filter(isFormatGeneratable);
    let approvedFormats: ApprovalTargetFormat[];
    if (input.approvedFormats !== undefined) {
      const requested = Array.from(new Set(input.approvedFormats));
      if (requested.length === 0) {
        throw new ValidationError(
          'Debe seleccionar al menos un formato generable válido (p. ej., CHORD_PRO o MUSIC_XML) para aprobar este borrador.'
        );
      }
      const blockedRequested = requested.filter((fmt) => !isFormatGeneratable(fmt));
      if (blockedRequested.length > 0) {
        const details = blockedRequested
          .map((fmt) => `${fmt}: ${refreshedTargets[fmt]?.reason ?? 'NOT_GENERATABLE'}`)
          .join(' | ');
        throw new ValidationError(
          `No se pueden aprobar formatos no generables (Principio de Cero Fabricación): ${blockedRequested.join(', ')}. ${details}`
        );
      }
      approvedFormats = requested;
    } else {
      approvedFormats = generatableFormats;
      if (approvedFormats.length === 0) {
        throw new ValidationError(
          'Ningún formato objetivo es generable actualmente para aprobar este borrador.'
        );
      }
    }

    const blockedFormats: BlockedFormatRecord[] = ALL_TARGET_FORMATS.filter(
      (fmt) => !approvedFormats.includes(fmt)
    ).map((fmt) =>
      !isFormatGeneratable(fmt)
        ? {
            format: fmt,
            status: 'NOT_GENERATABLE',
            reason: repairLegacyUtf8Text(
              refreshedTargets[fmt]?.reason ?? 'Formato no generable sin evidencia suficiente.'
            ),
          }
        : {
            format: fmt,
            status: 'EXCLUDED_BY_REVIEWER',
            reason: 'Excluido del alcance de aprobación por decisión del revisor humano.',
          }
    );

    const approvedAtIso = new Date().toISOString();
    const setAsCurrent = input.setAsCurrent ?? true;

    const result = await this.db.transaction(async (tx) => {
      // Determinar el siguiente número de versión sin sobrescribir ninguna versión existente (Sección 8)
      const [latestVersion] = await tx
        .select({ versionNumber: songVersions.versionNumber })
        .from(songVersions)
        .where(eq(songVersions.songId, targetSongId))
        .orderBy(desc(songVersions.versionNumber))
        .limit(1);

      const nextVersionNumber = (latestVersion?.versionNumber ?? 0) + 1;

      const enrichedMetadata: Record<string, unknown> = {
        ...(baseCanonical.metadata ?? {}),
        isVisualOnly: false,
        isAudioDerived: true,
        approvalStatus: 'APPROVED',
        audioAssetId: asset.id,
        sourceAudioAssetId: asset.id,
        audioFilename: asset.filename,
        audioChecksumSha256: asset.checksumSha256,
        sourceAudioSha256: asset.checksumSha256,
        proposalId,
        analysisVersion: currentDto.analysisVersion,
        transcriptionVersion: currentDto.transcriptionVersion,
        approvedByUserId: user.id,
        approvedAt: approvedAtIso,
        versionNumber: nextVersionNumber,
        key: currentDto.detectedKey ?? existingSong.defaultKey ?? undefined,
        bpm: currentDto.detectedBpm ?? existingSong.defaultBpm ?? undefined,
        timeSignature: currentDto.detectedTimeSignature ?? existingSong.timeSignature ?? undefined,
        changesCount: currentDto.changesMadeDuringReview.length,
        approvedFormats,
        blockedFormats,
        approvalScope,
        harmonicEvidenceSummary,
      };

      const approvedCanonical = new CanonicalMusicPayload({
        version: baseCanonical.version,
        title: currentDto.title || existingSong.title,
        timeline: baseCanonical.timeline,
        sections: [...baseCanonical.sections],
        measures: [...baseCanonical.measures],
        instrumentTracks: [...baseCanonical.instrumentTracks],
        metadata: enrichedMetadata,
      });

      const serializedCanonical = CanonicalSerializer.serialize(approvedCanonical);
      const stats = CanonicalSerializer.extractStatistics(approvedCanonical);

      if (setAsCurrent) {
        await tx
          .update(songVersions)
          .set({ isCurrent: false })
          .where(eq(songVersions.songId, targetSongId));
      }

      const versionName =
        input.versionName?.trim() ||
        `Transcripción Audio Aprobada (v${nextVersionNumber})`;
      const versionDescription =
        input.versionDescription?.trim() ||
        `Aprobada por revisión humana (${approvalScope}; formatos: ${approvedFormats.join(', ')}) desde "${asset.filename}" (SHA-256: ${asset.checksumSha256.slice(0, 12)}...). Evidencia armónica: ${harmonicEvidenceSummary.detectedCount} detectados, ${harmonicEvidenceSummary.estimatedCount} estimados, ${harmonicEvidenceSummary.ambiguousCount} ambiguos, ${harmonicEvidenceSummary.humanVerifiedCount} verificados manualmente.`;

      const [createdVersion] = await tx
        .insert(songVersions)
        .values({
          songId: targetSongId,
          versionNumber: nextVersionNumber,
          name: versionName,
          description: versionDescription,
          sourceFormat:
            approvedFormats.includes('MUSIC_XML') && totalNotes > 0
              ? 'MUSIC_XML'
              : approvedFormats.includes('CHORD_PRO')
              ? 'CHORD_PRO'
              : approvedFormats[0]!,
          canonicalPayload: serializedCanonical,
          totalMeasures: stats.totalMeasures,
          totalNotes: stats.totalNotes,
          totalChords: stats.totalChords,
          isCurrent: setAsCurrent,
          createdByUserId: user.id,
        })
        .returning();

      if (!createdVersion) {
        throw new ValidationError('No se pudo insertar la nueva versión aprobada en song_versions.');
      }

      if (setAsCurrent) {
        await tx
          .update(songs)
          .set({
            currentVersionId: createdVersion.id,
            defaultKey: currentDto.detectedKey ?? existingSong.defaultKey,
            defaultBpm: currentDto.detectedBpm ?? existingSong.defaultBpm,
            timeSignature: currentDto.detectedTimeSignature ?? existingSong.timeSignature,
            status: 'APPROVED',
            updatedByUserId: user.id,
            updatedAt: new Date(),
          })
          .where(eq(songs.id, targetSongId));
      }

      await tx.insert(songSources).values({
        songId: targetSongId,
        versionId: createdVersion.id,
        userId: user.id,
        sourceType: 'AUDIO',
        filename: asset.filename,
        storagePath: asset.storagePath,
        mimeType: asset.mimeType,
        fileSizeBytes: asset.fileSizeBytes,
        checksumSha256: asset.checksumSha256,
        rawContent: currentDto.proposedChordPro,
        importerName: 'AudioTranscriptionService',
        importerVersion: TRANSCRIPTION_VERSION,
      });

      const approvalMetadata: AudioDraftApprovalMetadata = {
        approvedByUserId: user.id,
        approvedAt: approvedAtIso,
        sourceAudioAssetId: asset.id,
        sourceAudioSha256: asset.checksumSha256,
        analysisVersion: currentDto.analysisVersion,
        transcriptionVersion: currentDto.transcriptionVersion,
        targetSongId,
        approvedSongVersionId: createdVersion.id,
        approvedVersionNumber: nextVersionNumber,
        setAsCurrent,
        ...(input.reviewNotes ? { reviewNotes: input.reviewNotes } : {}),
        changesMadeDuringReview: currentDto.changesMadeDuringReview,
        approvedFormats,
        blockedFormats,
        approvalScope,
        harmonicEvidenceSummary,
      };

      const [proposalRow] = await tx
        .select()
        .from(omrProposals)
        .where(eq(omrProposals.id, proposalId))
        .limit(1);

      const updatedRaw = {
        ...((proposalRow?.rawPayload as Record<string, unknown>) ?? {}),
        workflowState: 'APPROVED' as AudioConversionWorkflowState,
        proposedCanonicalPayload: serializedCanonical,
        targets: refreshedTargets,
        approvalMetadata,
      };

      await tx
        .update(omrProposals)
        .set({
          reviewStatus: 'COMMITTED',
          reviewedAt: new Date(),
          reviewedByUserId: user.id,
          rawPayload: updatedRaw,
        })
        .where(eq(omrProposals.id, proposalId));

      if (proposalRow?.jobId) {
        await tx
          .update(backgroundJobs)
          .set({
            status: 'COMPLETED',
            updatedAt: new Date(),
          })
          .where(eq(backgroundJobs.id, proposalRow.jobId));
      }

      await tx.insert(omrAuditHistory).values({
        proposalId,
        userId: user.id,
        actionType: 'COMMIT_TO_SONG',
        previousValue: { reviewStatus: proposalRow?.reviewStatus ?? currentDto.reviewStatus },
        newValue: {
          reviewStatus: 'COMMITTED',
          targetSongId,
          approvedSongVersionId: createdVersion.id,
          approvedVersionNumber: nextVersionNumber,
          approvedFormats,
        },
        reason: input.reviewNotes?.trim() || 'Publicación controlada hacia song_versions.',
      });

      return {
        versionId: createdVersion.id,
        versionNumber: nextVersionNumber,
        approvalMetadata,
      };
    });

    await this.auditRepo
      .create({
        eventType: 'AUDIO_DRAFT_APPROVED_AND_PUBLISHED',
        userId: user.id,
        resource: proposalId,
        metadata: {
          ...(result.approvalMetadata as unknown as Record<string, unknown>),
          audioAssetId: audioId,
        },
      })
      .catch(() => {});

    const updatedDraft = await this.getDraftById(audioId, proposalId, user);
    return {
      draft: updatedDraft,
      songId: targetSongId,
      versionId: result.versionId,
      versionNumber: result.versionNumber,
      approvalMetadata: result.approvalMetadata,
    };
  }

  /**
   * Exporta bajo demanda un formato objetivo específico ('CHORD_PRO' | 'MUSIC_XML' | 'MIDI' | 'TABLATURE' | 'LYRICS_ONLY')
   * de un borrador derivado de audio, rechazando con ValidationError (400) si el formato es NOT_GENERATABLE.
   */
  public async exportDraftArtifact(
    audioId: string,
    proposalId: string,
    format: 'CHORD_PRO' | 'MUSIC_XML' | 'MIDI' | 'TABLATURE' | 'LYRICS_ONLY',
    instrument: SupportedReviewInstrument | undefined,
    user: AuthenticatedUser
  ): Promise<GeneratedTargetArtifact> {
    const draft = await this.getDraftById(audioId, proposalId, user);
    const canonical = CanonicalDeserializer.deserialize(draft.proposedCanonicalPayload);
    const effectiveInstrument = instrument ?? draft.selectedInstrument;
    const refreshedTargets = this.generateTargetArtifacts(
      canonical,
      draft.analysisSummary,
      draft.verifiedLyrics,
      effectiveInstrument
    );

    const artifact = refreshedTargets[format];
    if (!artifact || !artifact.generatable || artifact.content === null) {
      throw new ValidationError(
        artifact?.reason ??
          `El formato '${format}' no puede generarse de forma confiable para esta grabación (NOT_GENERATABLE).`
      );
    }
    return artifact;
  }

  private buildCanonicalPayloadFromAnalysis(params: {
    title: string;
    songTitle: string;
    asset: AudioAsset;
    analysis: PythonWorkerAnalysisResult;
    resolvedKey: string | null;
    resolvedBpm: number | null;
    resolvedTimeSig: string | null;
    verifiedLyrics: string;
    selectedInstrument: SupportedReviewInstrument;
  }): CanonicalMusicPayload {
    const {
      title,
      asset,
      analysis,
      resolvedKey,
      resolvedBpm,
      resolvedTimeSig,
      verifiedLyrics,
      selectedInstrument,
    } = params;

    let keySigRef: KeySignatureReference | null = null;
    if (resolvedKey) {
      try {
        keySigRef = KeySignatureReference.fromMusicalKey(MusicalKey.parse(resolvedKey));
      } catch {
        keySigRef = null;
      }
    }

    let timeSig: TimeSignature | null = null;
    if (resolvedTimeSig) {
      try {
        timeSig = TimeSignature.parse(resolvedTimeSig);
      } catch {
        timeSig = null;
      }
    }
    const effectiveTimeSig = timeSig ?? new TimeSignature(4, 4);
    const measureDurationTicks = effectiveTimeSig.calculateMeasureDurationTicks();

    const tempoMap =
      resolvedBpm && resolvedBpm > 0
        ? new TempoMap([new TempoEvent(0, resolvedBpm)])
        : new TempoMap([]);

    // Distribuir líneas de letra verificada (si fueron provistas por el usuario) entre los compases
    const lyricLines = verifiedLyrics
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('#') && !l.startsWith('{'));

    const measures: Measure[] = [];
    let currentTick = 0;
    let sylSeq = 1;

    for (let i = 0; i < analysis.measures.length; i++) {
      const mData = analysis.measures[i]!;
      const measureNum = mData.measureNumber || i + 1;
      const measureStartTick = currentTick;

      // 1. Acordes detectados/estimados/ambiguos en el compás (preservando evidencia exacta)
      const chordEvents: ChordEvent[] = [];
      let chordIdx = 1;
      for (const c of mData.chordsDetected) {
        try {
          const parsedChord = Chord.parse(c.chord);
          const relOffset =
            typeof c.tickOffset === 'number'
              ? c.tickOffset
              : Math.max(0, (c.beat - 1) * effectiveTimeSig.beatDurationTicks);
          const evStatus: ChordEvidenceStatus =
            c.status === 'DETECTED' || c.status === 'ESTIMATED' || c.status === 'AMBIGUOUS'
              ? c.status
              : 'ESTIMATED';
          chordEvents.push(
            new ChordEvent({
              id: `aud_ch_${measureNum}_${chordIdx++}`,
              chord: parsedChord,
              startTick: measureStartTick + relOffset,
              measureNumber: measureNum,
              voice: 1,
              evidenceStatus: evStatus,
              confidence: c.confidence,
              alternativeSymbol: c.alternativeChord ?? null,
            })
          );
        } catch {
          // Ignorar acorde no parseable
        }
      }

      // 2. Notas y silencios verificados (multipista GATE 6 si analysis.tracks está poblado, o respaldo pista 1)
      const voices: Voice[] = [];
      const activeTracks = (analysis.tracks ?? []).filter((t) => Array.isArray(t.notes) && t.notes.length > 0);
      if (activeTracks.length > 0) {
        activeTracks.forEach((trk, trkIdx) => {
          const voiceId = trkIdx + 1;
          const rawTrackNotes = (trk.notes ?? []).filter((n) => n.measureNumber === measureNum && !n.isRest);
          const vEvents: (Note | Rest)[] = [];

          // Agrupar notas por posición cuantizada relStart para cumplir estricto TemporalValidator (cero colisiones en la misma voz)
          const byStartTick = new Map<number, typeof rawTrackNotes>();
          for (const n of rawTrackNotes) {
            const qStart = Math.max(0, Math.min(measureDurationTicks - 120, Math.round((n.startTick ?? 0) / 120) * 120));
            const bucket = byStartTick.get(qStart) ?? [];
            bucket.push(n);
            byStartTick.set(qStart, bucket);
          }

          const sortedStarts = Array.from(byStartTick.keys()).sort((a, b) => a - b);
          let cursorRel = 0;
          let evIdx = 1;

          for (let gIdx = 0; gIdx < sortedStarts.length; gIdx++) {
            const relStart = sortedStarts[gIdx]!;
            const nextStart = gIdx + 1 < sortedStarts.length ? sortedStarts[gIdx + 1]! : measureDurationTicks;
            const maxSlotDur = Math.max(120, nextStart - relStart);
            const rawGroup = byStartTick.get(relStart)!;

            // Evitar alturas MIDI duplicadas exactas dentro del mismo acorde/pulso
            const dedupByMidi = new Map<number, (typeof rawGroup)[number]>();
            for (const gn of rawGroup) {
              const mp = Math.max(21, Math.min(108, Math.round(gn.midiPitch ?? 60)));
              if (!dedupByMidi.has(mp)) {
                dedupByMidi.set(mp, gn);
              }
            }
            const groupNotes = Array.from(dedupByMidi.values());
            if (groupNotes.length === 0) continue;

            if (relStart > cursorRel) {
              vEvents.push(
                new Rest({
                  id: `aud_rest_${trk.trackId}_${measureNum}_${evIdx++}`,
                  startTick: measureStartTick + cursorRel,
                  durationTicks: relStart - cursorRel,
                  voice: voiceId,
                  staff: 1,
                })
              );
              cursorRel = relStart;
            }

            const baseDur = groupNotes[0]!.durationTicks > 0 ? Math.round(groupNotes[0]!.durationTicks / 120) * 120 : 480;
            const slotDur = Math.max(120, Math.min(maxSlotDur, baseDur || 120));
            const chordGroupId = groupNotes.length > 1 ? `aud_grp_${trk.trackId}_${measureNum}_${relStart}` : undefined;
            let pushedAnyInGroup = false;

            for (const n of groupNotes) {
              try {
                const stepLetter = (n.step?.trim().toUpperCase() || 'C') as BaseNoteLetter;
                const acc = Accidental.fromSemitones(n.alter ?? 0);
                const pitch = new Pitch(new NoteName(stepLetter, acc), n.octave);
                vEvents.push(
                  new Note({
                    id: `aud_note_${trk.trackId}_${measureNum}_${evIdx++}`,
                    pitch,
                    startTick: measureStartTick + relStart,
                    durationTicks: slotDur,
                    voice: voiceId,
                    staff: 1,
                    ...(chordGroupId ? { notationMetadata: { chordId: chordGroupId } } : {}),
                  })
                );
                pushedAnyInGroup = true;
              } catch {
                // Ignorar nota malformada
              }
            }

            if (pushedAnyInGroup) {
              cursorRel = relStart + slotDur;
            }
          }

          if (cursorRel < measureDurationTicks) {
            vEvents.push(
              new Rest({
                id: `aud_rest_tail_${trk.trackId}_${measureNum}`,
                startTick: measureStartTick + cursorRel,
                durationTicks: measureDurationTicks - cursorRel,
                voice: voiceId,
                staff: 1,
              })
            );
          }
          if (vEvents.length > 0) {
            voices.push(new Voice(voiceId, vEvents));
          }
        });
      } else {
        const events: (Note | Rest)[] = [];
        if (mData.notesDetected && mData.notesDetected.length > 0) {
          let evIdx = 1;
          for (const n of mData.notesDetected) {
            const startTick = measureStartTick + (n.startTick ?? 0);
            const durationTicks = n.durationTicks > 0 ? n.durationTicks : 480;
            if (n.isRest) {
              events.push(
                new Rest({
                  id: `aud_rest_${measureNum}_${evIdx++}`,
                  startTick,
                  durationTicks,
                  voice: 1,
                  staff: 1,
                })
              );
            } else {
              try {
                const stepLetter = (n.step?.trim().toUpperCase() || 'C') as BaseNoteLetter;
                const acc = Accidental.fromSemitones(n.alter ?? 0);
                const noteName = new NoteName(stepLetter, acc);
                const pitch = new Pitch(noteName, n.octave);
                events.push(
                  new Note({
                    id: `aud_note_${measureNum}_${evIdx++}`,
                    pitch,
                    startTick,
                    durationTicks,
                    voice: 1,
                    staff: 1,
                  })
                );
              } catch {
                // Ignorar nota malformada
              }
            }
          }
        }
        if (events.length > 0) {
          voices.push(new Voice(1, events));
        }
      }

      // 3. Letra verificada (ÚNICAMENTE si el usuario suministró verifiedLyrics explícitamente)
      const lyrics: LyricSyllable[] = [];
      if (i < lyricLines.length && lyricLines[i]) {
        const words = lyricLines[i]!.split(/\s+/).filter(Boolean);
        for (let wIdx = 0; wIdx < words.length; wIdx++) {
          const tickOffset = Math.round((wIdx / Math.max(1, words.length)) * (measureDurationTicks - 120));
          const matchedChord =
            wIdx === 0 && chordEvents[0]
              ? chordEvents[0].chord
              : wIdx === Math.floor(words.length / 2) && chordEvents[1]
              ? chordEvents[1].chord
              : undefined;
          lyrics.push(
            new LyricSyllable({
              id: `aud_lyr_${measureNum}_${sylSeq}`,
              text: words[wIdx]!,
              measureNumber: measureNum,
              tickOffset,
              sequenceNumber: sylSeq++,
              isHyphenated: false,
              ...(matchedChord ? { chordAbove: matchedChord } : {}),
            })
          );
        }
      }

      measures.push(
        new Measure({
          number: measureNum,
          startTick: measureStartTick,
          durationTicks: measureDurationTicks,
          timeSignature: i === 0 ? timeSig : null,
          keySignature: i === 0 ? keySigRef : null,
          voices,
          chords: chordEvents,
          lyrics,
        })
      );

      currentTick += measureDurationTicks;
    }

    // 4. Secciones estructurales
    const sections: Section[] = [];
    for (const s of analysis.sections) {
      if (s.startMeasure >= 1 && s.startMeasure <= measures.length) {
        const validCount = Math.min(s.measureCount, measures.length - s.startMeasure + 1);
        if (validCount > 0) {
          const validType = ['INTRO', 'VERSE', 'PRE_CHORUS', 'CHORUS', 'BRIDGE', 'INTERLUDE', 'OUTRO', 'TAG'].includes(
            s.type
          )
            ? (s.type as any)
            : 'VERSE';
          sections.push(
            new Section({
              id: s.id,
              type: validType,
              label: s.label,
              startMeasure: s.startMeasure,
              measureCount: validCount,
              startTick: (s.startMeasure - 1) * measureDurationTicks,
              durationTicks: validCount * measureDurationTicks,
            })
          );
        }
      }
    }

    const familyMap: Record<SupportedReviewInstrument, 'GUITAR' | 'BASS' | 'KEYS' | 'VOCALS'> = {
      GUITAR: 'GUITAR',
      BASS: 'BASS',
      PIANO: 'KEYS',
      VOCAL: 'VOCALS',
    };
    const nameMap: Record<SupportedReviewInstrument, string> = {
      GUITAR: 'Guitarra (6 Cuerdas)',
      BASS: 'Bajo Eléctrico (4 Cuerdas)',
      PIANO: 'Piano / Teclado Principal',
      VOCAL: 'Voz / Guía Armónica',
    };

    const activeAnalysisTracks = (analysis.tracks ?? []).filter(
      (t) => Array.isArray(t.notes) && t.notes.length > 0
    );
    const instrumentTracks: InstrumentTrack[] =
      activeAnalysisTracks.length > 0
        ? activeAnalysisTracks.map((trk, idx) => {
            const family = trk.family as InstrumentFamily;
            const isDrums = family === 'DRUMS';
            return new InstrumentTrack({
              id: trk.trackId,
              name: trk.displayName,
              family,
              voiceIds: [idx + 1],
              isPercussion: isDrums,
              clef: isDrums ? 'PERCUSSION' : family === 'BASS' ? 'BASS' : 'TREBLE',
              ...(isDrums ? { channel: 9 } : {}),
              transpositionOffsetSemitones: 0,
            });
          })
        : [
            new InstrumentTrack({
              id: `track_${selectedInstrument.toLowerCase()}`,
              name: nameMap[selectedInstrument],
              family: familyMap[selectedInstrument],
              voiceIds: [1],
              clef: familyMap[selectedInstrument] === 'BASS' ? 'BASS' : 'TREBLE',
              transpositionOffsetSemitones: 0,
            }),
          ];

    const timeline = new Timeline({
      tpqn: CANONICAL_TPQN,
      tempoMap,
      measureCount: measures.length,
      totalDurationTicks: Math.max(measureDurationTicks, currentTick),
    });

    const draftPayload = new CanonicalMusicPayload({
      title,
      timeline,
      sections,
      measures,
      instrumentTracks,
      metadata: {
        isAiDraft: true,
        isAudioDerived: true,
        approvalStatus: 'DRAFT_REVIEW_REQUIRED',
        audioAssetId: asset.id,
        sourceAudioAssetId: asset.id,
        audioFilename: asset.filename,
        audioChecksumSha256: asset.checksumSha256,
        sourceAudioSha256: asset.checksumSha256,
        analysisVersion: analysis.analysisVersion,
        transcriptionVersion: TRANSCRIPTION_VERSION,
        overallConfidence: analysis.overallConfidence,
        key: resolvedKey ?? undefined,
        keyConfidence: analysis.keyConfidence,
        keyStatus: analysis.keyStatus,
        bpm: resolvedBpm ?? undefined,
        bpmConfidence: analysis.bpmConfidence,
        bpmStatus: analysis.bpmStatus,
        timeSignature: resolvedTimeSig ?? undefined,
        meterConfidence: analysis.meterConfidence,
        meterStatus: analysis.meterStatus,
        noteExtractionStatus: analysis.noteExtractionStatus,
        noteExtractionReason: repairLegacyUtf8Text(analysis.noteExtractionReason),
        instrument: selectedInstrument,
      },
    });
    const harmonicEvidenceSummary = this.computeHarmonicEvidenceBreakdown(draftPayload);
    return new CanonicalMusicPayload({
      version: draftPayload.version,
      title: draftPayload.title,
      timeline: draftPayload.timeline,
      sections: [...draftPayload.sections],
      measures: [...draftPayload.measures],
      instrumentTracks: [...draftPayload.instrumentTracks],
      metadata: {
        ...draftPayload.metadata,
        harmonicEvidenceSummary,
      },
    });
  }

  private mergeEditedChordProWithAnalysisNotes(
    importedChordProPayload: CanonicalMusicPayload,
    title: string,
    resolvedKey: string | null,
    resolvedBpm: number | null,
    resolvedTimeSig: string | null,
    analysis: PythonWorkerAnalysisResult,
    asset: AudioAsset,
    selectedInstrument: SupportedReviewInstrument,
    previousCanonical?: CanonicalMusicPayload
  ): CanonicalMusicPayload {
    const prevMeasuresByNum = new Map<number, Measure>(
      (previousCanonical?.measures ?? []).map((m) => [m.number, m])
    );
    const analysisMeasuresByNum = new Map<number, PythonWorkerAnalysisResult['measures'][number]>(
      analysis.measures.map((m) => [m.measureNumber, m])
    );

    const preservedMeasures = importedChordProPayload.measures.map((m) => {
      const prevMeasure = prevMeasuresByNum.get(m.number);
      const analysisMeasure = analysisMeasuresByNum.get(m.number);
      const updatedChords = m.chords.map((ce, idx) => {
        const importedSymbol = ce.chord.toString('STANDARD');
        const prevChord = prevMeasure?.chords[idx];
        if (prevChord && prevChord.chord.toString('STANDARD') === importedSymbol) {
          return new ChordEvent({
            id: ce.id,
            chord: ce.chord,
            startTick: ce.startTick,
            durationTicks: ce.durationTicks ?? null,
            measureNumber: ce.measureNumber,
            ...(ce.voice !== undefined ? { voice: ce.voice } : {}),
            ...(prevChord.evidenceStatus !== undefined ? { evidenceStatus: prevChord.evidenceStatus } : {}),
            ...(prevChord.confidence !== undefined ? { confidence: prevChord.confidence } : {}),
            ...(prevChord.alternativeSymbol !== undefined ? { alternativeSymbol: prevChord.alternativeSymbol } : {}),
          });
        }
        const rawAnalysisChord = analysisMeasure?.chordsDetected[idx];
        if (rawAnalysisChord && rawAnalysisChord.chord === importedSymbol) {
          const evStatus: ChordEvidenceStatus =
            rawAnalysisChord.status === 'DETECTED' ||
            rawAnalysisChord.status === 'ESTIMATED' ||
            rawAnalysisChord.status === 'AMBIGUOUS'
              ? rawAnalysisChord.status
              : 'ESTIMATED';
          return new ChordEvent({
            id: ce.id,
            chord: ce.chord,
            startTick: ce.startTick,
            durationTicks: ce.durationTicks ?? null,
            measureNumber: ce.measureNumber,
            ...(ce.voice !== undefined ? { voice: ce.voice } : {}),
            evidenceStatus: evStatus,
            confidence: rawAnalysisChord.confidence,
            alternativeSymbol: rawAnalysisChord.alternativeChord ?? null,
          });
        }
        // Solo si el acorde fue alterado o insertado manualmente en el editor pasa a HUMAN_VERIFIED
        return new ChordEvent({
          id: ce.id,
          chord: ce.chord,
          startTick: ce.startTick,
          durationTicks: ce.durationTicks ?? null,
          measureNumber: ce.measureNumber,
          ...(ce.voice !== undefined ? { voice: ce.voice } : {}),
          evidenceStatus: 'HUMAN_VERIFIED',
          confidence: 1.0,
          alternativeSymbol: prevChord ? prevChord.chord.toString('STANDARD') : null,
        });
      });

      return new Measure({
        number: m.number,
        startTick: m.startTick,
        durationTicks: m.durationTicks,
        timeSignature: m.timeSignature,
        keySignature: m.keySignature,
        voices: m.voices.length > 0 ? [...m.voices] : [...(prevMeasure?.voices ?? [])],
        chords: updatedChords,
        lyrics: [...m.lyrics],
      });
    });

    const draftPayload = new CanonicalMusicPayload({
      version: importedChordProPayload.version,
      title,
      timeline: importedChordProPayload.timeline,
      sections: [...importedChordProPayload.sections],
      measures: preservedMeasures,
      instrumentTracks: [...importedChordProPayload.instrumentTracks],
      metadata: {
        ...(importedChordProPayload.metadata ?? {}),
        isAiDraft: true,
        isAudioDerived: true,
        approvalStatus: 'DRAFT_REVIEW_REQUIRED',
        audioAssetId: asset.id,
        sourceAudioAssetId: asset.id,
        audioFilename: asset.filename,
        audioChecksumSha256: asset.checksumSha256,
        sourceAudioSha256: asset.checksumSha256,
        analysisVersion: analysis.analysisVersion,
        transcriptionVersion: TRANSCRIPTION_VERSION,
        overallConfidence: analysis.overallConfidence,
        key: resolvedKey ?? undefined,
        bpm: resolvedBpm ?? undefined,
        timeSignature: resolvedTimeSig ?? undefined,
        noteExtractionStatus: analysis.noteExtractionStatus,
        noteExtractionReason: repairLegacyUtf8Text(analysis.noteExtractionReason),
        instrument: selectedInstrument,
      },
    });
    const harmonicEvidenceSummary = this.computeHarmonicEvidenceBreakdown(draftPayload);
    return new CanonicalMusicPayload({
      version: draftPayload.version,
      title: draftPayload.title,
      timeline: draftPayload.timeline,
      sections: [...draftPayload.sections],
      measures: [...draftPayload.measures],
      instrumentTracks: [...draftPayload.instrumentTracks],
      metadata: {
        ...draftPayload.metadata,
        harmonicEvidenceSummary,
      },
    });
  }

  private generateTargetArtifacts(
    payload: CanonicalMusicPayload,
    analysis: PythonWorkerAnalysisResult,
    verifiedLyrics: string,
    selectedInstrument: SupportedReviewInstrument
  ): Record<string, GeneratedTargetArtifact> {
    const allChords = payload.getAllChords();
    const allNotes = payload.getAllNotes();
    const allLyrics = payload.getAllLyrics();
    const breakdown = this.computeHarmonicEvidenceBreakdown(payload);
    const breakdownClause = this.formatEvidenceSummaryClause(breakdown);
    const repairedAnalysis = this.repairLegacyUtf8AnalysisStrings(analysis);

    const evalMap = new Map<string, PythonWorkerTargetEvaluation>(
      (repairedAnalysis.targetEvaluations ?? []).map((e) => [e.format, e])
    );

    // A. CHORD_PRO / Lead Sheet
    let chordProArtifact: GeneratedTargetArtifact;
    if (allChords.length > 0 || allLyrics.length > 0) {
      const exported = CanonicalToChordProSerializer.serialize(payload);
      const headerComments = [
        `{comment: Borrador derivado de audio (${repairedAnalysis.analysisVersion} / ${TRANSCRIPTION_VERSION}) — Revisión humana obligatoria}`,
        `{comment: Evidencia armónica: ${allChords.length} acordes (${breakdownClause}) | Notas melódicas: ${allNotes.length}}`,
        `{comment: Confianza global: ${Math.round(repairedAnalysis.overallConfidence * 100)}% | Tonalidad: ${repairedAnalysis.key ?? 'No resuelta'} (${Math.round(repairedAnalysis.keyConfidence * 100)}%) | Tempo: ${repairedAnalysis.bpm ?? '—'} BPM (${Math.round(repairedAnalysis.bpmConfidence * 100)}%)}`,
      ].join('\n');
      const rawText = String(exported.content);
      const lines = rawText.split('\n');
      const blankIdx = lines.findIndex((l) => l.trim() === '');
      if (blankIdx !== -1) {
        lines.splice(blankIdx, 0, headerComments);
      } else {
        lines.unshift(headerComments);
      }
      const conf = evalMap.get('CHORD_PRO')?.confidence ?? repairedAnalysis.overallConfidence;
      chordProArtifact = {
        format: 'CHORD_PRO',
        status: conf >= 0.55 ? 'DRAFT_READY' : 'REVIEW_REQUIRED',
        availabilityStatus:
          verifiedLyrics.trim().length === 0 && allLyrics.length === 0
            ? 'PARTIALLY_GENERATED'
            : conf >= 0.55
              ? 'GENERATED'
              : 'GENERATED_REQUIRES_REVIEW',
        generatable: true,
        confidence: conf,
        reason: `Guion armónico ChordPro con ${allChords.length} eventos (${breakdownClause}) en ${payload.measures.length} compases.`,
        filename: exported.filename,
        mimeType: 'text/plain',
        isBinary: false,
        content: lines.join('\n'),
      };
    } else {
      chordProArtifact = {
        format: 'CHORD_PRO',
        status: 'NOT_GENERATABLE',
        availabilityStatus: 'NOT_GENERATABLE',
        generatable: false,
        confidence: 0,
        reason:
          evalMap.get('CHORD_PRO')?.reason ??
          'La grabación no proporcionó evidencia armónica ni acordes suficientes para generar ChordPro.',
        filename: `${payload.title}.cho`,
        mimeType: 'text/plain',
        isBinary: false,
        content: null,
      };
    }

    // B. MUSIC_XML (Partitura MusicXML 4.0 con validación round-trip)
    let musicXmlArtifact: GeneratedTargetArtifact;
    if (allChords.length > 0 || allNotes.length > 0) {
      const exported = CanonicalToMusicXmlSerializer.serialize(payload);
      const xmlStr = String(exported.content);
      const hasBasicXmlShape =
        xmlStr.includes('<?xml') &&
        xmlStr.includes('<score-partwise version="4.0">') &&
        xmlStr.includes('<measure');
      let roundTripValid = false;
      if (hasBasicXmlShape) {
        try {
          const rtXml = new MusicXmlImporter().import(xmlStr);
          roundTripValid = rtXml.status !== 'FAILED' && rtXml.payload !== null;
        } catch {
          roundTripValid = false;
        }
      }
      const isValidXml = hasBasicXmlShape && roundTripValid;
      const conf = evalMap.get('MUSIC_XML')?.confidence ?? repairedAnalysis.overallConfidence;
      musicXmlArtifact = {
        format: 'MUSIC_XML',
        status: isValidXml ? (allNotes.length > 0 && conf >= 0.65 ? 'DRAFT_READY' : 'REVIEW_REQUIRED') : 'NOT_GENERATABLE',
        availabilityStatus: !isValidXml
          ? 'NOT_GENERATABLE'
          : allNotes.length === 0
            ? 'PARTIALLY_GENERATED'
            : conf >= 0.65
              ? 'GENERATED'
              : 'GENERATED_REQUIRES_REVIEW',
        generatable: isValidXml,
        confidence: conf,
        reason:
          allNotes.length > 0
            ? `Partitura MusicXML 4.0 multipista (${payload.instrumentTracks.length} pistas) generada y verificada round-trip con ${allNotes.length} notas y ${allChords.length} acordes (${breakdownClause}).`
            : `Guion armónico estructural MusicXML 4.0 (${payload.measures.length} compases; 0 notas melódicas): ${allChords.length} eventos armónicos (${breakdownClause}).`,
        filename: exported.filename,
        mimeType: exported.mimeType,
        isBinary: false,
        content: isValidXml ? xmlStr : null,
      };
    } else {
      musicXmlArtifact = {
        format: 'MUSIC_XML',
        status: 'NOT_GENERATABLE',
        availabilityStatus: 'NOT_GENERATABLE',
        generatable: false,
        confidence: 0,
        reason: 'Sin eventos musicales ni evidencia armónica suficiente para construir MusicXML 4.0.',
        filename: `${payload.title}.musicxml`,
        mimeType: 'application/vnd.recordare.musicxml+xml',
        isBinary: false,
        content: null,
      };
    }

    // C. MIDI (SOLO cuando existen notas melódicas con timing verificado, MidiExportGatekeeper lo aprueba y pasa round-trip SMF)
    let midiArtifact: GeneratedTargetArtifact;
    const midiEligibility = MidiExportGatekeeper.isEligible(payload);
    if (allNotes.length > 0 && midiEligibility.eligible) {
      const exported = CanonicalToMidiSerializer.serialize(payload);
      let roundTripMidiOk = false;
      if (exported.success && exported.content instanceof Uint8Array && exported.content.byteLength > 0) {
        try {
          const rtMidi = new MidiImporter().import(exported.content);
          roundTripMidiOk = rtMidi.status !== 'FAILED' && rtMidi.payload !== null;
        } catch {
          roundTripMidiOk = false;
        }
      }
      if (roundTripMidiOk && exported.content instanceof Uint8Array) {
        const b64 = Buffer.from(exported.content).toString('base64');
        const conf = evalMap.get('MIDI')?.confidence ?? repairedAnalysis.monophonicSalience;
        midiArtifact = {
          format: 'MIDI',
          status: conf >= 0.7 ? 'DRAFT_READY' : 'REVIEW_REQUIRED',
          availabilityStatus: conf >= 0.7 ? 'GENERATED' : 'GENERATED_REQUIRES_REVIEW',
          generatable: true,
          confidence: conf,
          reason: `Secuencia MIDI SMF 1 verificada round-trip (${payload.instrumentTracks.length} pistas, ${allNotes.length} eventos de notas).`,
          filename: exported.filename,
          mimeType: 'audio/midi',
          isBinary: true,
          content: b64,
        };
      } else {
        midiArtifact = {
          format: 'MIDI',
          status: 'NOT_GENERATABLE',
          availabilityStatus: 'NOT_GENERATABLE',
          generatable: false,
          confidence: 0,
          reason:
            exported.diagnostics[0]?.message ??
            'No se pudo generar MIDI válido a partir de los eventos detectados.',
          filename: `${payload.title}.mid`,
          mimeType: 'audio/midi',
          isBinary: true,
          content: null,
        };
      }
    } else {
      midiArtifact = {
        format: 'MIDI',
        status: 'NOT_GENERATABLE',
        availabilityStatus: 'NOT_GENERATABLE',
        generatable: false,
        confidence: 0,
        reason: repairLegacyUtf8Text(
          evalMap.get('MIDI')?.reason ??
            midiEligibility.reason ??
            'NOT_GENERATABLE: La grabación no contiene eventos de notas individuales con timing suficientemente verificado (Cero Fabricación).'
        ),
        filename: `${payload.title}.mid`,
        mimeType: 'audio/midi',
        isBinary: true,
        content: null,
      };
    }

    // D. TABLATURE (SOLO para Guitarra o Bajo cuando existen notas verificadas)
    let tabArtifact: GeneratedTargetArtifact;
    const isStringInstrument = selectedInstrument === 'GUITAR' || selectedInstrument === 'BASS';
    if (allNotes.length > 0 && isStringInstrument) {
      const exported = CanonicalToTablatureSerializer.serialize(payload, {
        instrument: selectedInstrument === 'BASS' ? 'BASS' : 'GUITAR',
      });
      const conf = evalMap.get('TABLATURE')?.confidence ?? repairedAnalysis.monophonicSalience;
      tabArtifact = {
        format: 'TABLATURE',
        status: conf >= 0.7 ? 'DRAFT_READY' : 'REVIEW_REQUIRED',
        availabilityStatus: conf >= 0.7 ? 'GENERATED' : 'GENERATED_REQUIRES_REVIEW',
        generatable: true,
        confidence: conf,
        reason: `Tablatura ASCII para ${selectedInstrument === 'BASS' ? 'Bajo (4 cuerdas)' : 'Guitarra (6 cuerdas)'} calculada sobre ${allNotes.length} notas verificadas.`,
        filename: exported.filename,
        mimeType: 'text/plain',
        isBinary: false,
        content: String(exported.content),
        instrument: selectedInstrument,
      };
    } else {
      const reason = repairLegacyUtf8Text(
        !isStringInstrument
          ? `El instrumento seleccionado (${selectedInstrument}) no utiliza tablatura de trastes; seleccione Guitarra o Bajo con notas verificadas.`
          : evalMap.get('TABLATURE')?.reason ??
            'NOT_GENERATABLE: No se fabrican posiciones de guitarra o bajo sin eventos de notas individuales verificados.'
      );
      tabArtifact = {
        format: 'TABLATURE',
        status: 'NOT_GENERATABLE',
        availabilityStatus: 'NOT_GENERATABLE',
        generatable: false,
        confidence: 0,
        reason,
        filename: `${payload.title}.tab`,
        mimeType: 'text/plain',
        isBinary: false,
        content: null,
        instrument: selectedInstrument,
      };
    }

    // E. LYRICS_ONLY (SOLO cuando existe letra verificada)
    let lyricsArtifact: GeneratedTargetArtifact;
    if (verifiedLyrics.trim().length > 0 || allLyrics.length > 0) {
      const exported = CanonicalToLyricsSerializer.serialize(payload);
      const textContent = String(exported.content).trim() || verifiedLyrics.trim();
      lyricsArtifact = {
        format: 'LYRICS_ONLY',
        status: 'DRAFT_READY',
        availabilityStatus: 'GENERATED',
        generatable: true,
        confidence: 1.0,
        reason: 'Texto lírico verificado e integrado al borrador musical.',
        filename: exported.filename,
        mimeType: 'text/plain',
        isBinary: false,
        content: textContent,
      };
    } else {
      lyricsArtifact = {
        format: 'LYRICS_ONLY',
        status: 'REVIEW_REQUIRED',
        availabilityStatus: 'NOT_GENERATABLE',
        generatable: false,
        confidence: 0,
        reason:
          'El motor acústico DSP no inventa letra vocal a partir del audio. Puede ingresar letra verificada en el panel de Revisión Humana para habilitar este formato.',
        filename: `${payload.title}_letra.txt`,
        mimeType: 'text/plain',
        isBinary: false,
        content: null,
      };
    }

    return {
      CHORD_PRO: chordProArtifact,
      MUSIC_XML: musicXmlArtifact,
      MIDI: midiArtifact,
      TABLATURE: tabArtifact,
      LYRICS_ONLY: lyricsArtifact,
    };
  }

  private buildFallbackChordProHeader(
    title: string,
    key: string | null,
    bpm: number | null,
    timeSig: string | null,
    analysis: PythonWorkerAnalysisResult
  ): string {
    const lines = [`{title: ${title}}`];
    if (key) lines.push(`{key: ${key}}`);
    if (bpm) lines.push(`{tempo: ${bpm}}`);
    if (timeSig) lines.push(`{time: ${timeSig}}`);
    lines.push(
      `{comment: Análisis acústico estado ${analysis.overallStatus} (confianza ${Math.round(analysis.overallConfidence * 100)}%). Complete o edite los acordes durante la revisión humana.}`
    );
    return lines.join('\n') + '\n';
  }

  private computeHarmonicEvidenceBreakdown(payload: CanonicalMusicPayload): HarmonicEvidenceBreakdown {
    const allChords = payload.getAllChords();
    let detectedCount = 0;
    let estimatedCount = 0;
    let ambiguousCount = 0;
    let humanVerifiedCount = 0;
    for (const ce of allChords) {
      if (ce.evidenceStatus === 'HUMAN_VERIFIED') humanVerifiedCount += 1;
      else if (ce.evidenceStatus === 'DETECTED') detectedCount += 1;
      else if (ce.evidenceStatus === 'AMBIGUOUS') ambiguousCount += 1;
      else estimatedCount += 1;
    }
    return {
      totalChords: allChords.length,
      detectedCount,
      estimatedCount,
      ambiguousCount,
      humanVerifiedCount,
      melodicNotesCount: payload.getAllNotes().length,
    };
  }

  private formatEvidenceSummaryClause(breakdown: HarmonicEvidenceBreakdown): string {
    const det = breakdown.detectedCount === 1 ? '1 detectado' : `${breakdown.detectedCount} detectados`;
    const est = breakdown.estimatedCount === 1 ? '1 estimado' : `${breakdown.estimatedCount} estimados`;
    const amb = breakdown.ambiguousCount === 1 ? '1 ambiguo' : `${breakdown.ambiguousCount} ambiguos`;
    const hum =
      breakdown.humanVerifiedCount === 1
        ? '1 verificado por humano'
        : `${breakdown.humanVerifiedCount} verificados por humano`;
    return `${det}, ${est}, ${amb}, ${hum}`;
  }

  private repairLegacyUtf8AnalysisStrings(analysis: PythonWorkerAnalysisResult): PythonWorkerAnalysisResult {
    return {
      ...analysis,
      noteExtractionReason: repairLegacyUtf8Text(analysis.noteExtractionReason),
      stages: (analysis.stages ?? []).map((st) => ({
        ...st,
        summary: repairLegacyUtf8Text(st.summary),
        details:
          st.details && typeof st.details['noteExtractionReason'] === 'string'
            ? {
                ...st.details,
                noteExtractionReason: repairLegacyUtf8Text(st.details['noteExtractionReason']),
              }
            : st.details,
      })),
      targetEvaluations: (analysis.targetEvaluations ?? []).map((te) => ({
        ...te,
        reason: repairLegacyUtf8Text(te.reason),
      })),
      warnings: (analysis.warnings ?? []).map((w) => repairLegacyUtf8Text(w)),
    };
  }

  private computeEvidenceFromRawAnalysisAndCanonical(
    canonicalJson: CanonicalMusicPayloadJSON,
    analysis: PythonWorkerAnalysisResult
  ): HarmonicEvidenceBreakdown {
    const canonical = CanonicalDeserializer.deserialize(canonicalJson);
    const allChords = canonical.getAllChords();
    const hasExplicitStatus = allChords.some((c) => c.evidenceStatus !== undefined);
    if (hasExplicitStatus || allChords.length === 0) {
      return this.computeHarmonicEvidenceBreakdown(canonical);
    }
    // Respaldo para payloads legados previos a Scope 1C-final: derivar desde analysis.chordTimeline
    let detectedCount = 0;
    let estimatedCount = 0;
    let ambiguousCount = 0;
    for (const seg of analysis.chordTimeline ?? []) {
      if (seg.status === 'DETECTED') detectedCount += 1;
      else if (seg.status === 'AMBIGUOUS' || seg.status === 'UNSUPPORTED') ambiguousCount += 1;
      else estimatedCount += 1;
    }
    return {
      totalChords: allChords.length,
      detectedCount,
      estimatedCount,
      ambiguousCount,
      humanVerifiedCount: 0,
      melodicNotesCount: canonical.getAllNotes().length,
    };
  }

  private async mapProposalRowToDto(
    row: typeof omrProposals.$inferSelect,
    asset: AudioAsset
  ): Promise<AudioDraftProposalDTO> {
    const raw = (row.rawPayload as Record<string, unknown>) ?? {};
    const [song] = await this.db
      .select({ title: songs.title })
      .from(songs)
      .where(eq(songs.id, asset.songId))
      .limit(1);

    const workflowState =
      (raw['workflowState'] as AudioConversionWorkflowState | undefined) ??
      (row.reviewStatus === 'COMMITTED'
        ? 'APPROVED'
        : row.reviewStatus === 'REJECTED'
        ? 'REJECTED'
        : 'REVIEW_REQUIRED');

    const repairedAnalysis = this.repairLegacyUtf8AnalysisStrings(
      raw['analysisSummary'] as PythonWorkerAnalysisResult
    );
    const rawTargets = (raw['targets'] as Record<string, GeneratedTargetArtifact>) ?? {};
    const repairedTargets: Record<string, GeneratedTargetArtifact> = {};
    for (const [k, t] of Object.entries(rawTargets)) {
      repairedTargets[k] = {
        ...t,
        reason: repairLegacyUtf8Text(t.reason),
      };
    }
    const canonicalJson = raw['proposedCanonicalPayload'] as CanonicalMusicPayloadJSON;
    const harmonicEvidenceSummary = this.computeEvidenceFromRawAnalysisAndCanonical(
      canonicalJson,
      repairedAnalysis
    );
    for (const [k, t] of Object.entries(repairedTargets)) {
      if (!t.availabilityStatus) {
        const derivedAvailability: FormatAvailabilityStatus = !t.generatable
          ? 'NOT_GENERATABLE'
          : (k === 'MUSIC_XML' || k === 'CHORD_PRO') && harmonicEvidenceSummary.melodicNotesCount === 0
            ? 'PARTIALLY_GENERATED'
            : t.status === 'DRAFT_READY'
              ? 'GENERATED'
              : 'GENERATED_REQUIRES_REVIEW';
        repairedTargets[k] = {
          ...t,
          availabilityStatus: derivedAvailability,
        };
      }
    }

    return {
      proposalId: row.id,
      jobId: row.jobId ?? null,
      audioAssetId: asset.id,
      songId: asset.songId,
      songTitle: song?.title ?? String(raw['songTitle'] ?? asset.title),
      sourceFilename: asset.filename,
      sourceSha256: asset.checksumSha256,
      workflowState,
      reviewStatus: row.reviewStatus,
      isAiDraft: row.isAiDraft,
      analysisVersion: String(raw['analysisVersion'] ?? 'ws-audio-02-v1.0'),
      transcriptionVersion: String(raw['transcriptionVersion'] ?? TRANSCRIPTION_VERSION),
      title: row.detectedTitle ?? asset.title,
      detectedKey: row.detectedKey ?? null,
      detectedBpm: row.detectedBpm ?? null,
      detectedTimeSignature: row.detectedTimeSignature ?? null,
      overallConfidence: row.overallConfidence,
      selectedInstrument: (raw['selectedInstrument'] as SupportedReviewInstrument) ?? 'GUITAR',
      verifiedLyrics: String(raw['verifiedLyrics'] ?? ''),
      proposedChordPro: String(raw['proposedChordPro'] ?? ''),
      proposedCanonicalPayload: canonicalJson,
      analysisSummary: repairedAnalysis,
      targets: repairedTargets,
      changesMadeDuringReview: Array.isArray(raw['changesMadeDuringReview'])
        ? (raw['changesMadeDuringReview'] as AudioDraftReviewChangeRecord[])
        : [],
      approvalMetadata: (raw['approvalMetadata'] as AudioDraftApprovalMetadata | null) ?? null,
      harmonicEvidenceSummary,
      qualityReport:
        (row.qualityReport as PythonWorkerQualityReport | null | undefined) ??
        repairedAnalysis.qualityReport ??
        null,
      asrLyrics: repairedAnalysis.asrLyrics ?? null,
      createdAt: row.createdAt.toISOString(),
      reviewedAt: row.reviewedAt ? row.reviewedAt.toISOString() : null,
      reviewedByUserId: row.reviewedByUserId ?? null,
    };
  }

  /**
   * Recupera trabajos de audio que quedaron en PENDING/PROCESSING tras un reinicio del servidor
   * para que el músico pueda reintentarlos limpiamente sin perder el audio original.
   */
  public async recoverInterruptedAudioJobs(): Promise<{
    readonly recoveredCount: number;
    readonly jobIds: readonly string[];
  }> {
    const staleRows = await this.db
      .select()
      .from(backgroundJobs)
      .where(
        and(
          eq(backgroundJobs.jobType, 'AUDIO_TRANSCRIPTION'),
          inArray(backgroundJobs.status, ['PENDING', 'PROCESSING'])
        )
      );

    const queuedSet = new Set(pendingAudioQueue.map((item) => item.jobId));
    const recoveredIds: string[] = [];
    const now = new Date();
    const msg =
      'El servidor se reinició mientras se procesaba tu canción. Puedes reintentar sin volver a subir el archivo.';

    for (const row of staleRows) {
      if (activeAudioJobControllers.has(row.id) || queuedSet.has(row.id)) {
        continue;
      }
      const prevDetails = (row.errorDetails as Record<string, unknown> | null) ?? {};
      await this.db
        .update(backgroundJobs)
        .set({
          status: 'FAILED',
          errorCode: 'WORKER_RESTART_INTERRUPTED',
          completedAt: now,
          updatedAt: now,
          errorDetails: {
            ...prevDetails,
            workflowState: 'FAILED',
            friendlyStageCode: 'FAILED',
            friendlyStageLabel: 'Procesamiento interrumpido por reinicio del servicio',
            message: msg,
          },
        })
        .where(eq(backgroundJobs.id, row.id));
      recoveredIds.push(row.id);
    }

    return {
      recoveredCount: recoveredIds.length,
      jobIds: recoveredIds,
    };
  }

  /**
   * Devuelve diagnósticos técnicos del subsistema de audio exclusivamente para SUPER_ADMIN.
   */
  public async getSuperAdminDiagnostics(user: AuthenticatedUser): Promise<SuperAdminAudioDiagnosticsDTO> {
    if (user.role !== 'SUPER_ADMIN') {
      throw new ForbiddenError(
        'Solo el rol SUPER_ADMIN puede acceder a los diagnósticos técnicos internos del motor de audio.'
      );
    }

    const health = this.pythonWorkerBridge.getWorkerHealth();
    const recentRows = await this.db
      .select()
      .from(backgroundJobs)
      .where(eq(backgroundJobs.jobType, 'AUDIO_TRANSCRIPTION'))
      .orderBy(desc(backgroundJobs.createdAt))
      .limit(15);

    const modelPathCandidates = [
      path.resolve(process.cwd(), 'workers/audio_worker/models/nmp.onnx'),
      path.resolve(process.cwd(), '../workers/audio_worker/models/nmp.onnx'),
    ];
    const basicPitchOnnxAvailable = modelPathCandidates.some((p) => fs.existsSync(p));

    const hfHubDir = path.join(os.homedir(), '.cache', 'huggingface', 'hub');
    let demucsCacheAvailable = false;
    try {
      if (fs.existsSync(hfHubDir)) {
        const entries = fs.readdirSync(hfHubDir);
        demucsCacheAvailable = entries.some(
          (name) => name.toLowerCase().startsWith('models--') && name.toLowerCase().includes('demucs')
        );
      }
    } catch {
      demucsCacheAvailable = false;
    }

    return {
      worker: {
        ready: health.ready,
        workerScriptExists: health.workerScriptExists,
        daemonAlive: health.daemonAlive,
        daemonBusy: health.daemonBusy,
      },
      queue: {
        activeJobs: activeAudioJobCount,
        pendingJobs: pendingAudioQueue.length,
        maxConcurrentJobs: MAX_CONCURRENT_AUDIO_JOBS,
      },
      recentJobs: recentRows.map((row) => ({
        jobId: row.id,
        status: String(row.status),
        progress: row.progress,
        errorCode: row.errorCode ?? null,
        createdAt: row.createdAt.toISOString(),
        completedAt: row.completedAt ? row.completedAt.toISOString() : null,
      })),
      localModels: {
        basicPitchOnnxAvailable,
        demucsCacheAvailable,
      },
    };
  }
}
