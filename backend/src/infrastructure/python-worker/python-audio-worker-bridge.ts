/**
 * @file python-audio-worker-bridge.ts
 * @description Puente de comunicación IPC seguro (stdin/stdout JSON lines) entre el backend TypeScript
 * y el worker local de audio en Python (WS-AUDIO-01).
 *
 * Principios:
 * 1. Proceso local aislado y reproducible (virtualenv dedicado en workers/audio_worker/.venv).
 * 2. CERO llamadas a APIs comerciales externas ni transcripción en la nube.
 * 3. Timeout acotado y cancelación determinista (kill por desborde o bloqueo).
 * 4. Captura estructurada de eventos de progreso y errores tipados.
 * 5. CERO filtración de rutas sensibles, credenciales o datos binarios en logs.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { ValidationError } from '../../domain/errors.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DISALLOWED_PROTOCOL_PREFIX_RE = /^(?:https?|ftps?|sftp|rtmps?|rtsp|tcp|udp|tls|file|pipe|concat|subfile|data|crypto):/i;
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;

const WORKER_ENV_ALLOWLIST = [
  'PATH',
  'SYSTEMROOT',
  'WINDIR',
  'SYSTEMDRIVE',
  'OS',
  'COMSPEC',
  'PATHEXT',
  'PROCESSOR_ARCHITECTURE',
  'NUMBER_OF_PROCESSORS',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'LANG',
  'LC_ALL',
  'VIRTUAL_ENV',
  'FFMPEG_BINARY',
  'IMAGEIO_FFMPEG_EXE',
  'AUDIO_WORKER_LOCAL_ONLY',
] as const;

/**
 * Construye un entorno aislado con lista blanca mínima para el subproceso Python y sus hijos (ffmpeg).
 * Garantiza que ningún secreto de la aplicación (JWT, cookies, BD, HMAC, contraseñas) se propague al worker.
 */
export function buildSanitizedWorkerEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  const entries = Object.entries(sourceEnv);

  for (const allowedKey of WORKER_ENV_ALLOWLIST) {
    const directVal = sourceEnv[allowedKey];
    if (typeof directVal === 'string' && directVal.length > 0) {
      sanitized[allowedKey] = directVal;
      continue;
    }
    // Soporte case-insensitive (p. ej. SystemRoot / Path en objetos de entorno de Windows)
    const lowerTarget = allowedKey.toLowerCase();
    const matched = entries.find(
      ([k, v]) => k.toLowerCase() === lowerTarget && typeof v === 'string' && v.length > 0
    );
    if (matched && matched[1]) {
      sanitized[allowedKey] = matched[1];
    }
  }

  sanitized.PYTHONIOENCODING = 'utf-8';
  sanitized.PYTHONUTF8 = '1';
  // Límites deterministas de OpenMP / PyTorch Hub local para evitar bloqueos en Windows bajo subprocesos aislados
  sanitized.OMP_NUM_THREADS = '4';
  sanitized.MKL_NUM_THREADS = '4';
  sanitized.KMP_DUPLICATE_LIB_OK = 'TRUE';
  sanitized.TORCH_HOME = path.resolve(resolveRepoRoot(__dirname), 'workers/audio_worker/cache/torch');
  return sanitized;
}

export interface PythonWorkerPingResult {
  readonly status: string;
  readonly workerVersion: string;
  readonly pythonVersion: string;
  readonly daemonMode?: boolean;
  readonly modelsCached?: number;
}

export interface PythonWorkerHealthStatus {
  readonly ready: boolean;
  readonly workerScriptExists: boolean;
  readonly daemonAlive: boolean;
  readonly daemonBusy: boolean;
  readonly idleTtlMs: number;
}

export interface PythonWorkerInspectResult {
  readonly contractVersion: string;
  readonly workerVersion: string;
  readonly verifiedSha256: string;
  readonly fileSizeBytes: number;
  readonly detectedFormat: string;
  readonly mimeType: string;
  readonly hasId3v2: boolean;
  readonly id3TagSizeBytes: number;
  readonly sampleRateHz: number | null;
  readonly channels: number | null;
  readonly bitrateKbps: number | null;
  readonly durationMs: number | null;
  readonly mpegFrameCount: number | null;
  readonly pcmDecodeVerified: boolean;
  readonly decoderUsed: string;
  readonly derivativePcmPath: string | null;
  readonly derivativePcmSha256: string | null;
  readonly derivativePcmBytes: number | null;
  readonly warnings: readonly string[];
  readonly pythonVersion: string;
}

export interface WorkerProgressCallback {
  (progressPercent: number, stage: string): void;
}

export interface InspectAudioOptions {
  readonly derivativeWavPath?: string;
  readonly timeoutMs?: number;
  readonly onProgress?: WorkerProgressCallback;
  readonly signal?: AbortSignal;
}

export type AudioEpistemicStatus = 'DETECTED' | 'ESTIMATED' | 'AMBIGUOUS' | 'UNSUPPORTED';
export type AudioTargetEligibilityStatus = 'DRAFT_READY' | 'REVIEW_REQUIRED' | 'NOT_GENERATABLE';

export interface PythonWorkerStageTelemetry {
  readonly stageNumber: number;
  readonly stageName: string;
  readonly status: AudioEpistemicStatus;
  readonly confidence: number;
  readonly summary: string;
  readonly details: Record<string, unknown>;
}

export interface PythonWorkerChordSegment {
  readonly measureNumber: number;
  readonly beat: number;
  readonly tickOffset: number;
  readonly startTimeSec: number;
  readonly endTimeSec: number;
  readonly chord: string;
  readonly root: string;
  readonly quality: string;
  readonly confidence: number;
  readonly status: AudioEpistemicStatus;
  readonly alternativeChord?: string | null;
}

export interface PythonWorkerMeasureAnalysis {
  readonly measureNumber: number;
  readonly startTimeSec: number;
  readonly endTimeSec: number;
  readonly timeSignature: string | null;
  readonly keySignature: string | null;
  readonly measureConfidence: number;
  readonly status: AudioEpistemicStatus;
  readonly chordsDetected: Array<{
    readonly chord: string;
    readonly beat: number;
    readonly tickOffset: number;
    readonly confidence: number;
    readonly status?: AudioEpistemicStatus;
    readonly alternativeChord?: string | null;
  }>;
  readonly notesDetected: Array<{
    readonly step: string;
    readonly alter?: number;
    readonly octave: number;
    readonly midiPitch?: number;
    readonly noteName?: string;
    readonly duration: string;
    readonly durationTicks: number;
    readonly startTick: number;
    readonly isRest: boolean;
    readonly confidence: number;
  }>;
  readonly flags: string[];
}

export interface PythonWorkerSectionSegment {
  readonly id: string;
  readonly label: string;
  readonly type: string;
  readonly startMeasure: number;
  readonly measureCount: number;
  readonly startTimeSec: number;
  readonly endTimeSec: number;
  readonly confidence: number;
}

export interface PythonWorkerTargetEvaluation {
  readonly format: 'CHORD_PRO' | 'MUSIC_XML' | 'MIDI' | 'TABLATURE' | 'LYRICS_ONLY';
  readonly status: AudioTargetEligibilityStatus;
  readonly generatable: boolean;
  readonly confidence: number;
  readonly reason: string;
}

export interface PythonWorkerTrackNote {
  readonly trackId: string;
  readonly measureNumber: number;
  readonly startTick: number;
  readonly durationTicks: number;
  readonly duration: string;
  readonly midiPitch: number;
  readonly step: string;
  readonly alter?: number;
  readonly octave: number;
  readonly noteName: string;
  readonly velocity?: number;
  readonly confidence: number;
  readonly isRest?: boolean;
  readonly isPercussion?: boolean;
  readonly channel?: number;
}

export interface PythonWorkerTrackResult {
  readonly trackId: string;
  readonly stemName: string;
  readonly displayName: string;
  readonly family: 'VOCALS' | 'GUITAR' | 'BASS' | 'KEYS' | 'DRUMS' | 'OTHER';
  readonly midiChannel: number;
  readonly isPercussion: boolean;
  readonly confidence: number;
  readonly status: AudioEpistemicStatus;
  readonly notesCount: number;
  readonly notes: PythonWorkerTrackNote[];
}

export interface PythonWorkerQualityReport {
  readonly pipelineVersion: string;
  readonly durationAnalyzedSec: number;
  readonly truncatedByDurationCap: boolean;
  readonly clippingSampleCount: number;
  readonly silenceRatio: number;
  readonly separationPerformed: boolean;
  readonly separationModel: string;
  readonly stemsDetected: string[];
  readonly overallConfidence: number;
  readonly subConfidences: {
    readonly bpm: number;
    readonly key: number;
    readonly meter: number;
    readonly harmony: number;
    readonly melodyAndNotes: number;
    readonly lyricsAsr: number;
  };
  readonly perInstrumentMetrics: Array<{
    readonly trackId: string;
    readonly displayName: string;
    readonly family: string;
    readonly notesCount: number;
    readonly confidence: number;
    readonly status: AudioEpistemicStatus;
    readonly isPercussion: boolean;
  }>;
  readonly missingOrAmbiguous: string[];
  readonly lowConfidenceMeasures: number[];
  readonly warnings: string[];
}

export interface PythonWorkerAsrLyricsResult {
  readonly executed: boolean;
  readonly available: boolean;
  readonly language: string | null;
  readonly text: string;
  readonly phrases: Array<{
    readonly startSec: number;
    readonly endSec: number;
    readonly text: string;
    readonly confidence: number;
  }>;
  readonly averageConfidence: number;
  readonly status: AudioEpistemicStatus;
  readonly reason: string;
  readonly source?: 'AI_ASR_DRAFT';
  readonly requiresHumanReview?: boolean;
}

export interface AnalyzeAudioOptions extends Omit<InspectAudioOptions, 'derivativeWavPath'> {
  readonly separationMode?: 'auto' | 'full' | 'disabled' | undefined;
  readonly enableStemSeparation?: boolean | undefined;
  readonly enableLyricsAsr?: boolean | undefined;
  readonly languageHint?: string | undefined;
}

export interface PythonWorkerAnalysisResult {
  readonly contractVersion: string;
  readonly workerVersion: string;
  readonly analysisVersion: string;
  readonly verifiedSha256: string;
  readonly fileSizeBytes: number;
  readonly detectedFormat: string;
  readonly mimeType: string;
  readonly durationSeconds: number;
  readonly originalSampleRateHz: number | null;
  readonly analysisSampleRateHz: number;
  readonly originalChannels: number;
  readonly stereoCorrelation: number | null;
  readonly channelBalanceDb: number | null;
  readonly resampled: boolean;
  readonly rmsDb: number;
  readonly peakDb: number;
  readonly activeFrameRatio: number;
  readonly harmonicEnergyRatio: number;
  readonly percussiveEnergyRatio: number;
  readonly bpm: number | null;
  readonly bpmExact: number | null;
  readonly bpmConfidence: number;
  readonly bpmStatus: AudioEpistemicStatus;
  readonly key: string | null;
  readonly keyMode: string | null;
  readonly keyConfidence: number;
  readonly keyStatus: AudioEpistemicStatus;
  readonly keyAlternatives: Array<{ key: string; mode: string; correlation: number }>;
  readonly timeSignature: string | null;
  readonly meterConfidence: number;
  readonly meterStatus: AudioEpistemicStatus;
  readonly chromaDistribution: Record<string, number>;
  readonly chordTimeline: PythonWorkerChordSegment[];
  readonly sections: PythonWorkerSectionSegment[];
  readonly measures: PythonWorkerMeasureAnalysis[];
  readonly polyphonyIndex: number;
  readonly monophonicSalience: number;
  readonly noteExtractionStatus: AudioEpistemicStatus;
  readonly noteExtractionReason: string;
  readonly totalNotesDetected: number;
  readonly totalChordsDetected: number;
  readonly overallConfidence: number;
  readonly overallStatus: 'ANALYSIS_COMPLETED' | 'ANALYSIS_PARTIAL' | 'UNSUPPORTED';
  readonly targetEvaluations: PythonWorkerTargetEvaluation[];
  readonly stages: PythonWorkerStageTelemetry[];
  readonly warnings: string[];
  readonly pythonVersion: string;
  readonly tracks?: PythonWorkerTrackResult[] | undefined;
  readonly qualityReport?: PythonWorkerQualityReport | undefined;
  readonly asrLyrics?: PythonWorkerAsrLyricsResult | null | undefined;
  readonly clippingSampleCount?: number | undefined;
  readonly silenceRatio?: number | undefined;
  readonly separationModel?: string | undefined;
}

export class PythonWorkerError extends Error {
  public readonly errorCode: string;

  public constructor(message: string, errorCode = 'PYTHON_WORKER_ERROR') {
    super(message);
    this.name = 'PythonWorkerError';
    this.errorCode = errorCode;
  }
}

/**
 * Resuelve la raíz del repositorio subiendo desde __dirname (compatible con `src/` y `dist/`).
 */
export function resolveRepoRoot(startDir: string = __dirname): string {
  let currentDir = path.resolve(startDir);
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(currentDir, 'workers', 'audio_worker', 'main.py'))) {
      return currentDir;
    }
    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) break;
    currentDir = parentDir;
  }
  return path.resolve(startDir, '../../../../');
}

export class PythonAudioWorkerBridge {
  private pythonExecutable: string | null = null;
  private workerScriptPath: string;
  private daemonProc: ReturnType<typeof spawn> | null = null;
  private daemonBusy = false;
  private daemonIdleTimer: NodeJS.Timeout | null = null;
  private daemonQueue: Promise<void> = Promise.resolve();
  private readonly defaultIdleTtlMs: number;

  public constructor(customPythonPath?: string, customScriptPath?: string) {
    const repoRoot = resolveRepoRoot(__dirname);
    this.workerScriptPath =
      customScriptPath ?? path.resolve(repoRoot, 'workers/audio_worker/main.py');
    if (customPythonPath) {
      this.pythonExecutable = customPythonPath;
    }
    this.defaultIdleTtlMs = process.env.NODE_ENV === 'test' ? 3_000 : 10 * 60 * 1000;
  }

  public getWorkerHealth(): PythonWorkerHealthStatus {
    const workerScriptExists = fs.existsSync(this.workerScriptPath);
    const pythonExe = this.resolvePythonExecutable();
    const pythonExists =
      pythonExe === 'python' || pythonExe === 'python3' ? true : fs.existsSync(pythonExe);
    return {
      ready: workerScriptExists && pythonExists,
      workerScriptExists,
      daemonAlive: Boolean(this.daemonProc && !this.daemonProc.killed && this.daemonProc.exitCode === null),
      daemonBusy: this.daemonBusy,
      idleTtlMs: this.defaultIdleTtlMs,
    };
  }

  public async shutdownWarmWorker(): Promise<void> {
    if (this.daemonIdleTimer) {
      clearTimeout(this.daemonIdleTimer);
      this.daemonIdleTimer = null;
    }
    const proc = this.daemonProc;
    this.daemonProc = null;
    if (!proc || proc.killed || proc.exitCode !== null) {
      return;
    }
    try {
      proc.stdin?.end();
    } catch {
      // ignore end error
    }
    try {
      proc.kill('SIGTERM');
    } catch {
      // ignore kill error
    }
  }

  /**
   * Resuelve el ejecutable de Python priorizando el entorno virtual local de workers/audio_worker.
   */
  public resolvePythonExecutable(): string {
    if (this.pythonExecutable && fs.existsSync(this.pythonExecutable)) {
      return this.pythonExecutable;
    }

    const repoRoot = resolveRepoRoot(__dirname);
    const venvWindows = path.resolve(repoRoot, 'workers/audio_worker/.venv/Scripts/python.exe');
    const venvUnix = path.resolve(repoRoot, 'workers/audio_worker/.venv/bin/python');

    if (process.env.PYTHON_WORKER_PATH && fs.existsSync(process.env.PYTHON_WORKER_PATH)) {
      this.pythonExecutable = process.env.PYTHON_WORKER_PATH;
      return this.pythonExecutable;
    }

    if (fs.existsSync(venvWindows)) {
      this.pythonExecutable = venvWindows;
      return this.pythonExecutable;
    }

    if (fs.existsSync(venvUnix)) {
      this.pythonExecutable = venvUnix;
      return this.pythonExecutable;
    }

    // Fallback a python disponible en el sistema
    this.pythonExecutable = process.platform === 'win32' ? 'python' : 'python3';
    return this.pythonExecutable;
  }

  /**
   * Envía un comando PING al worker para verificar su disponibilidad y versión.
   */
  public async ping(timeoutMs = 5000): Promise<PythonWorkerPingResult> {
    const pythonExe = this.resolvePythonExecutable();
    const jobId = `ping-${Date.now()}`;
    const requestPayload = {
      contractVersion: '1.0',
      jobId,
      command: 'PING',
    };

    const data = await this.executeSubprocess(pythonExe, requestPayload, timeoutMs);
    return data as unknown as PythonWorkerPingResult;
  }

  /**
   * Solicita al worker inspección binaria profunda, hash SHA-256 y decodificación PCM.
   */
  public async inspectAndVerifyAudio(
    jobId: string,
    sourcePath: string,
    expectedSha256: string,
    options: InspectAudioOptions = {}
  ): Promise<PythonWorkerInspectResult> {
    if (!sourcePath || typeof sourcePath !== 'string' || sourcePath.includes('\0')) {
      throw new ValidationError('Ruta de audio fuente inválida (vacía o contiene byte nulo).');
    }

    if (DISALLOWED_PROTOCOL_PREFIX_RE.test(sourcePath.trim())) {
      throw new ValidationError(
        `Ruta de audio fuente rechazada: no se permiten URIs o protocolos externos (${sourcePath}).`
      );
    }

    if (!SHA256_HEX_RE.test(expectedSha256)) {
      throw new ValidationError(
        'Checksum SHA-256 esperado inválido: debe ser una cadena hexadecimal de 64 caracteres.'
      );
    }

    const resolvedSource = path.resolve(sourcePath);

    let resolvedDerivative: string | undefined;
    if (options.derivativeWavPath !== undefined) {
      if (!options.derivativeWavPath || options.derivativeWavPath.includes('\0')) {
        throw new ValidationError('Ruta de archivo derivado WAV inválida (vacía o contiene byte nulo).');
      }
      if (DISALLOWED_PROTOCOL_PREFIX_RE.test(options.derivativeWavPath.trim())) {
        throw new ValidationError(
          'Ruta de archivo derivado WAV rechazada: no se permiten URIs o protocolos externos.'
        );
      }
      resolvedDerivative = path.resolve(options.derivativeWavPath);
      if (resolvedDerivative === resolvedSource) {
        throw new ValidationError(
          'Violación de inmutabilidad: derivativeWavPath no puede coincidir con el archivo fuente original.'
        );
      }
    }

    if (options.signal?.aborted) {
      throw new ValidationError('Ejecución del worker de audio cancelada por AbortSignal.');
    }

    const pythonExe = this.resolvePythonExecutable();
    const timeoutMs = options.timeoutMs ?? 30000;

    const requestPayload = {
      contractVersion: '1.0',
      jobId,
      command: 'INSPECT_AND_VERIFY_AUDIO',
      sourcePath: resolvedSource,
      expectedSha256,
      ...(resolvedDerivative ? { derivativeWavPath: resolvedDerivative } : {}),
    };

    const data = await this.executeSubprocess(
      pythonExe,
      requestPayload,
      timeoutMs,
      options.onProgress,
      options.signal
    );

    return data as unknown as PythonWorkerInspectResult;
  }

  /**
   * Solicita al worker local de Python la ejecución secuencial de las 10 etapas de análisis DSP (WS-AUDIO-02).
   */
  public async analyzeAudio(
    jobId: string,
    sourcePath: string,
    expectedSha256: string,
    options: AnalyzeAudioOptions = {}
  ): Promise<PythonWorkerAnalysisResult> {
    if (!sourcePath || typeof sourcePath !== 'string' || sourcePath.includes('\0')) {
      throw new ValidationError('Ruta de audio fuente inválida (vacía o contiene byte nulo).');
    }

    if (DISALLOWED_PROTOCOL_PREFIX_RE.test(sourcePath.trim())) {
      throw new ValidationError(
        `Ruta de audio fuente rechazada: no se permiten URIs o protocolos externos (${sourcePath}).`
      );
    }

    if (!SHA256_HEX_RE.test(expectedSha256)) {
      throw new ValidationError(
        'Checksum SHA-256 esperado inválido: debe ser una cadena hexadecimal de 64 caracteres.'
      );
    }

    if (options.signal?.aborted) {
      throw new ValidationError('Ejecución del worker de análisis cancelada por AbortSignal.');
    }

    const resolvedSource = path.resolve(sourcePath);
    const pythonExe = this.resolvePythonExecutable();
    const timeoutMs = options.timeoutMs ?? 720000;

    const requestPayload: Record<string, unknown> = {
      contractVersion: '1.0',
      jobId,
      command: 'ANALYZE_AUDIO',
      sourcePath: resolvedSource,
      expectedSha256,
      ...(options.separationMode !== undefined ? { separationMode: options.separationMode } : {}),
      ...(options.enableStemSeparation !== undefined ? { enableStemSeparation: options.enableStemSeparation } : {}),
      ...(options.enableLyricsAsr !== undefined ? { enableLyricsAsr: options.enableLyricsAsr } : {}),
      ...(options.languageHint !== undefined ? { languageHint: options.languageHint } : {}),
    };

    const data = await this.executeInWarmDaemon(
      pythonExe,
      requestPayload,
      timeoutMs,
      options.onProgress,
      options.signal
    );

    return data as unknown as PythonWorkerAnalysisResult;
  }

  private scheduleDaemonIdleShutdown(): void {
    if (this.daemonIdleTimer) {
      clearTimeout(this.daemonIdleTimer);
    }
    this.daemonIdleTimer = setTimeout(() => {
      if (!this.daemonBusy) {
        void this.shutdownWarmWorker();
      }
    }, this.defaultIdleTtlMs);
    this.daemonIdleTimer.unref?.();
  }

  /**
   * Ejecuta comandos pesados (ANALYZE_AUDIO) en un daemon Python persistente por iglesia,
   * reutilizando en memoria los pesos de Demucs y Basic Pitch ONNX entre canciones consecutivas.
   */
  public async executeInWarmDaemon(
    pythonExe: string,
    requestPayload: Record<string, unknown>,
    timeoutMs: number,
    onProgress?: WorkerProgressCallback,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const runTask = async (): Promise<Record<string, unknown>> => {
      if (this.daemonIdleTimer) {
        clearTimeout(this.daemonIdleTimer);
        this.daemonIdleTimer = null;
      }
      if (signal?.aborted) {
        throw new ValidationError('Ejecución del worker de audio cancelada por AbortSignal.');
      }

      this.daemonBusy = true;
      try {
        if (!this.daemonProc || this.daemonProc.killed || this.daemonProc.exitCode !== null || !this.daemonProc.stdin?.writable) {
          this.daemonProc = spawn(pythonExe, ['-X', 'utf8', this.workerScriptPath, '--daemon'], {
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            env: buildSanitizedWorkerEnv(),
          });
          this.daemonProc.stdout?.setEncoding('utf8');
          this.daemonProc.stderr?.setEncoding('utf8');
          this.daemonProc.unref?.();
        }

        const proc = this.daemonProc;
        const jobId = String(requestPayload['jobId'] ?? '');

        return await new Promise<Record<string, unknown>>((resolve, reject) => {
          let isSettled = false;
          let timer: NodeJS.Timeout | null = null;
          let stderrBuf = '';
          let rl: readline.Interface | null = null;

          const killAndResetDaemon = () => {
            this.daemonProc = null;
            try {
              proc.kill('SIGTERM');
              const k = setTimeout(() => {
                if (!proc.killed) {
                  try {
                    proc.kill('SIGKILL');
                  } catch {
                    // ignore
                  }
                }
              }, 1500);
              k.unref?.();
            } catch {
              // ignore
            }
          };

          const cleanup = () => {
            if (timer) clearTimeout(timer);
            if (signal) signal.removeEventListener('abort', onAbort);
            if (rl) {
              rl.removeAllListeners('line');
              rl.close();
            }
            proc.stderr?.off('data', onStderr);
            proc.off('close', onClose);
            proc.off('error', onProcError);
          };

          const settle = (err?: Error, data?: Record<string, unknown>) => {
            if (isSettled) return;
            isSettled = true;
            cleanup();
            if (err) reject(err);
            else resolve(data!);
          };

          const onAbort = () => {
            killAndResetDaemon();
            settle(new ValidationError('Ejecución del worker de audio cancelada por AbortSignal.'));
          };

          const onStderr = (chunk: string | Buffer) => {
            stderrBuf += chunk.toString();
          };

          const onClose = (code: number | null) => {
            if (this.daemonProc === proc) {
              this.daemonProc = null;
            }
            if (!isSettled) {
              settle(
                new PythonWorkerError(
                  `El daemon de audio finalizó inesperadamente (código ${code ?? 'null'}). Detalle: ${stderrBuf.trim() || 'Sin salida.'}`,
                  'PROCESS_EXIT_ERROR'
                )
              );
            }
          };

          const onProcError = (err: Error) => {
            if (this.daemonProc === proc) {
              this.daemonProc = null;
            }
            settle(new PythonWorkerError(`Fallo en daemon Python (${pythonExe}): ${err.message}`, 'SPAWN_ERROR'));
          };

          if (signal) signal.addEventListener('abort', onAbort, { once: true });
          proc.stderr?.on('data', onStderr);
          proc.once('close', onClose);
          proc.once('error', onProcError);

          rl = readline.createInterface({ input: proc.stdout!, crlfDelay: Infinity });
          rl.on('line', (line) => {
            const trimmed = line.trim();
            if (!trimmed) return;
            try {
              const parsed = JSON.parse(trimmed);
              if (parsed.jobId && parsed.jobId !== jobId) {
                return;
              }
              if (parsed.type === 'PROGRESS' && onProgress && typeof parsed.progress === 'number') {
                onProgress(parsed.progress, parsed.stage || '');
              } else if (parsed.type === 'RESULT' && parsed.data) {
                settle(undefined, parsed.data as Record<string, unknown>);
              } else if (parsed.type === 'ERROR') {
                settle(
                  new PythonWorkerError(
                    parsed.message || 'Error desconocido del worker de audio Python.',
                    parsed.errorCode || 'WORKER_ERROR'
                  )
                );
              }
            } catch {
              // ignore non-json stdout noise
            }
          });

          timer = setTimeout(() => {
            killAndResetDaemon();
            settle(
              new PythonWorkerError(
                `Tiempo de espera agotado (${timeoutMs}ms) en el daemon de audio Python.`,
                'WORKER_TIMEOUT'
              )
            );
          }, timeoutMs);
          timer.unref?.();

          try {
            proc.stdin!.write(JSON.stringify(requestPayload) + '\n');
          } catch (writeErr) {
            killAndResetDaemon();
            settle(
              new PythonWorkerError(
                `Error enviando trabajo al daemon Python: ${writeErr instanceof Error ? writeErr.message : String(writeErr)}`,
                'SPAWN_ERROR'
              )
            );
          }
        });
      } finally {
        this.daemonBusy = false;
        this.scheduleDaemonIdleShutdown();
      }
    };

    const prev = this.daemonQueue;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    this.daemonQueue = prev.then(() => gate);
    await prev;
    try {
      return await runTask();
    } finally {
      release();
    }
  }

  private executeSubprocess(
    pythonExe: string,
    requestPayload: Record<string, unknown>,
    timeoutMs: number,
    onProgress?: WorkerProgressCallback,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      let isSettled = false;
      let timer: NodeJS.Timeout | null = null;
      let childStdout = '';
      let childStderr = '';
      let proc: ReturnType<typeof spawn> | null = null;

      const terminateProcess = () => {
        if (!proc) return;
        try {
          proc.kill('SIGTERM');
          const killTimer = setTimeout(() => {
            if (proc && !proc.killed) {
              try {
                proc.kill('SIGKILL');
              } catch {
                // ignore kill error
              }
            }
          }, 2000);
          killTimer.unref?.();
        } catch {
          // ignore kill errors
        }
      };

      const onAbort = () => {
        terminateProcess();
        settle(new ValidationError('Ejecución del worker de audio cancelada por AbortSignal.'));
      };

      const settle = (err?: Error, result?: Record<string, unknown>) => {
        if (isSettled) return;
        isSettled = true;
        if (timer) clearTimeout(timer);
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
        if (err) {
          reject(err);
        } else {
          resolve(result!);
        }
      };

      if (signal?.aborted) {
        return settle(new ValidationError('Ejecución del worker de audio cancelada por AbortSignal.'));
      }

      proc = spawn(pythonExe, ['-X', 'utf8', this.workerScriptPath], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: buildSanitizedWorkerEnv(),
      });
      proc.stdout?.setEncoding('utf8');
      proc.stderr?.setEncoding('utf8');

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      timer = setTimeout(() => {
        terminateProcess();
        settle(
          new PythonWorkerError(
            `Tiempo de espera agotado (${timeoutMs}ms) en el worker de audio Python.`,
            'WORKER_TIMEOUT'
          )
        );
      }, timeoutMs);

      const rl = readline.createInterface({
        input: proc.stdout!,
        crlfDelay: Infinity,
      });

      let finalResult: Record<string, unknown> | null = null;
      let caughtError: PythonWorkerError | null = null;

      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed.type === 'PROGRESS' && onProgress && typeof parsed.progress === 'number') {
            onProgress(parsed.progress, parsed.stage || '');
          } else if (parsed.type === 'RESULT' && parsed.data) {
            finalResult = parsed.data;
          } else if (parsed.type === 'ERROR') {
            caughtError = new PythonWorkerError(
              parsed.message || 'Error desconocido del worker de audio Python.',
              parsed.errorCode || 'WORKER_ERROR'
            );
          }
        } catch {
          childStdout += trimmed + '\n';
        }
      });

      proc.stderr!.on('data', (chunk) => {
        childStderr += chunk.toString();
      });

      proc.on('error', (err) => {
        settle(
          new PythonWorkerError(
            `Fallo al iniciar el worker de audio Python (${pythonExe}): ${err.message}`,
            'SPAWN_ERROR'
          )
        );
      });

      proc.on('close', (code) => {
        if (isSettled) return;

        if (caughtError) {
          return settle(caughtError);
        }

        if (code !== 0 && !finalResult) {
          return settle(
            new PythonWorkerError(
              `El worker de audio Python finalizó con código de error ${code}. Detalle: ${childStderr.trim() || childStdout.trim() || 'Sin salida.'}`,
              'PROCESS_EXIT_ERROR'
            )
          );
        }

        if (finalResult) {
          return settle(undefined, finalResult);
        }

        settle(
          new PythonWorkerError(
            `El worker finalizó sin emitir ningún resultado estructurado. Detalle: ${childStderr.trim() || childStdout.trim()}`,
            'EMPTY_RESULT'
          )
        );
      });

      // Escribir el payload JSON y cerrar stdin
      proc.stdin!.write(JSON.stringify(requestPayload) + '\n');
      proc.stdin!.end();
    });
  }
}

export const globalPythonAudioWorkerBridge = new PythonAudioWorkerBridge();
