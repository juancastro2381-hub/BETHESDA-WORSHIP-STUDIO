/**
 * @file authorized-link-ingestion-service.ts
 * @description Ingesta conforme a políticas de enlaces autorizados:
 * 1. Enlaces de YouTube: validación estricta, metadatos oficiales oEmbed, embed nocookie y asociación de procedencia sin extraer audio.
 * 2. Enlaces HTTPS directos autorizados: verificación SSRF en cada salto, límites de tamaño/tiempo, inspección binaria y conversión automática.
 */

import path from 'node:path';
import { eq } from 'drizzle-orm';
import { CANONICAL_TPQN, CanonicalMusicPayload, TempoMap, Timeline } from '@bethesda/music-core/canonical-model';
import { env } from '../config/env.ts';
import { db as defaultDb, type Database } from '../db/index.ts';
import { songSources, songs } from '../db/schema.ts';
import type { AuthenticatedUser } from '../domain/auth-types.ts';
import { validateAudioBuffer } from '../domain/audio/audio-signature-validator.ts';
import { CanonicalSerializer } from '../domain/canonical-serializer.ts';
import { NotFoundError, ValidationError } from '../domain/errors.ts';
import {
  assertSafePublicHttpsAudioUrl,
  parseAndValidateYouTubeUrl,
  type DnsLookupFn,
} from '../domain/security/authorized-url-guard.ts';
import { DrizzleSongRepository } from '../repositories/song-repository.ts';
import {
  AudioTranscriptionService,
  type AutoConvertAudioResultDTO,
} from './audio-transcription-service.ts';

export interface RegisterYouTubeLinkInput {
  readonly url: string;
  readonly songId?: string | undefined;
  readonly title?: string | undefined;
  readonly associateWithSong?: boolean | undefined;
}

export interface YouTubeLinkReferenceResult {
  readonly videoId: string;
  readonly canonicalUrl: string;
  readonly embedUrl: string;
  readonly title: string;
  readonly authorName: string | null;
  readonly thumbnailUrl: string | null;
  readonly complianceMode: 'YOUTUBE_REFERENCE_ONLY';
  readonly songId: string | null;
  readonly sourceId: string | null;
  readonly guidanceMessage: string;
}

export interface IngestDirectAudioUrlInput {
  readonly url: string;
  readonly title?: string | undefined;
  readonly songId?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly enableLyricsAsr?: boolean | undefined;
  readonly languageHint?: string | undefined;
}

const DISALLOWED_DIRECT_MIME_PREFIXES = [
  'text/',
  'application/json',
  'application/xml',
  'application/xhtml',
  'image/',
  'multipart/',
] as const;

const DIRECT_URL_DOWNLOAD_TIMEOUT_MS = 30_000;
const DIRECT_URL_MAX_REDIRECTS = 3;

function inferSafeFilenameFromUrl(parsedUrl: URL, detectedFormat: string, explicitTitle?: string): string {
  const extByFormat: Record<string, string> = {
    MP3: '.mp3',
    WAV: '.wav',
    FLAC: '.flac',
    M4A: '.m4a',
    OGG: '.ogg',
  };
  const expectedExt = extByFormat[detectedFormat] ?? '.audio';
  const rawLastSegment = path.posix.basename(parsedUrl.pathname || '') || '';
  const sanitized = rawLastSegment.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
  const fallbackBase = (explicitTitle ?? 'audio_autorizado')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .slice(0, 64) || 'audio_autorizado';

  const baseName = sanitized && sanitized.length >= 3 ? sanitized : `${fallbackBase}${expectedExt}`;
  return baseName.toLowerCase().endsWith(expectedExt)
    ? baseName.slice(0, 200)
    : `${baseName.replace(/\.[^/.]+$/, '')}${expectedExt}`.slice(0, 200);
}

export class AuthorizedLinkIngestionService {
  private readonly db: Database;
  private readonly songRepo: DrizzleSongRepository;

  constructor(dbInstance: Database = defaultDb) {
    this.db = dbInstance;
    this.songRepo = new DrizzleSongRepository(this.db);
  }

  /**
   * Valida una URL oficial de YouTube, consulta metadatos públicos oEmbed (si hay conectividad)
   * y asocia la referencia reproducible sin descargar ni convertir el video no autorizado.
   */
  public async validateAndRegisterYouTubeReference(
    input: RegisterYouTubeLinkInput,
    user: AuthenticatedUser,
    options: { readonly fetchImpl?: typeof fetch | undefined } = {}
  ): Promise<YouTubeLinkReferenceResult> {
    if (!user?.id) {
      throw new ValidationError('Se requiere un usuario autenticado para registrar una referencia musical.');
    }

    const parsed = parseAndValidateYouTubeUrl(input.url);
    const fetchFn = options.fetchImpl ?? fetch;

    let resolvedTitle = input.title?.trim() || `Video de YouTube (${parsed.videoId})`;
    let authorName: string | null = null;
    let thumbnailUrl: string | null = `https://i.ytimg.com/vi/${parsed.videoId}/hqdefault.jpg`;

    try {
      const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(parsed.canonicalUrl)}&format=json`;
      const resp = await fetchFn(oembedUrl, {
        method: 'GET',
        signal: AbortSignal.timeout(5000),
        headers: { Accept: 'application/json' },
      });
      if (resp.ok) {
        const ct = resp.headers.get('content-type') ?? '';
        if (ct.toLowerCase().includes('json')) {
          const data = (await resp.json()) as {
            title?: unknown;
            author_name?: unknown;
            thumbnail_url?: unknown;
          };
          if (typeof data.title === 'string' && data.title.trim()) {
            resolvedTitle = input.title?.trim() || data.title.trim().slice(0, 240);
          }
          if (typeof data.author_name === 'string' && data.author_name.trim()) {
            authorName = data.author_name.trim().slice(0, 180);
          }
          if (typeof data.thumbnail_url === 'string' && data.thumbnail_url.startsWith('https://')) {
            thumbnailUrl = data.thumbnail_url;
          }
        }
      }
    } catch {
      // Si el entorno no tiene conectividad externa o oEmbed falla, preservamos la referencia válida sin bloquear
    }

    let songId: string | null = input.songId ?? null;
    let sourceId: string | null = null;

    if (input.associateWithSong !== false) {
      if (songId) {
        const [existingSong] = await this.db
          .select()
          .from(songs)
          .where(eq(songs.id, songId))
          .limit(1);
        if (!existingSong) {
          throw new NotFoundError('Canción', songId);
        }
      } else {
        const emptyTimeline = new Timeline({
          tpqn: CANONICAL_TPQN,
          tempoMap: new TempoMap([]),
          measureCount: 0,
          totalDurationTicks: 0,
        });
        const placeholder = new CanonicalMusicPayload({
          title: resolvedTitle,
          timeline: emptyTimeline,
          sections: [],
          measures: [],
          instrumentTracks: [],
          metadata: {
            isAudioContainerDraft: true,
            youtubeVideoId: parsed.videoId,
            youtubeCanonicalUrl: parsed.canonicalUrl,
            ...(authorName ? { artist: authorName } : {}),
          },
        });
        const created = await this.songRepo.create({
          title: resolvedTitle,
          artist: authorName,
          defaultKey: null,
          defaultBpm: null,
          timeSignature: null,
          status: 'DRAFT',
          versionName: 'Referencia de YouTube (Sin audio propio)',
          versionDescription:
            'Canción vinculada mediante enlace de YouTube conforme a políticas. Sube un archivo de audio autorizado si deseas generar partituras automáticamente.',
          sourceFormat: 'INTERNAL',
          canonicalPayload: CanonicalSerializer.serialize(placeholder),
        });
        songId = created.song.id;
      }

      const [insertedSource] = await this.db
        .insert(songSources)
        .values({
          songId,
          userId: user.id,
          sourceType: 'VIDEO_URL',
          filename: `youtube_${parsed.videoId}.url`,
          mimeType: 'application/json',
          rawContent: JSON.stringify({
            videoId: parsed.videoId,
            canonicalUrl: parsed.canonicalUrl,
            embedUrl: parsed.embedUrl,
            title: resolvedTitle,
            authorName,
            thumbnailUrl,
            complianceMode: 'YOUTUBE_REFERENCE_ONLY',
          }),
          importerName: 'youtube-oembed-reference',
          importerVersion: '1.0.0',
        })
        .returning({ id: songSources.id });

      sourceId = insertedSource?.id ?? null;
    }

    return {
      videoId: parsed.videoId,
      canonicalUrl: parsed.canonicalUrl,
      embedUrl: parsed.embedUrl,
      title: resolvedTitle,
      authorName,
      thumbnailUrl,
      complianceMode: 'YOUTUBE_REFERENCE_ONLY',
      songId,
      sourceId,
      guidanceMessage:
        'Enlace de YouTube validado y listo para reproducirse aquí como referencia visual. Por respeto a los derechos de uso no extraemos audio de YouTube; si tienes el archivo original autorizado (MP3/WAV/FLAC/OGG/M4A), súbelo ahora para generar partituras y cifrados para esta misma canción.',
    };
  }

  /**
   * Descarga por streaming un enlace HTTPS público directo autorizado tras validación SSRF y
   * redirecciones, verifica su firma binaria real y dispara la conversión automática.
   */
  public async ingestAuthorizedDirectAudioUrl(
    input: IngestDirectAudioUrlInput,
    user: AuthenticatedUser,
    transcriptionService: AudioTranscriptionService,
    options: {
      readonly fetchImpl?: typeof fetch | undefined;
      readonly dnsLookup?: DnsLookupFn | undefined;
      readonly allowlist?: string | undefined;
      readonly maxBytes?: number | undefined;
    } = {}
  ): Promise<AutoConvertAudioResultDTO> {
    if (!user?.id) {
      throw new ValidationError('Se requiere un usuario autenticado para importar un enlace de audio.');
    }

    const fetchFn = options.fetchImpl ?? fetch;
    const allowlist = options.allowlist ?? env.AUTHORIZED_AUDIO_URL_ALLOWLIST;
    const maxBytes = options.maxBytes ?? env.MAX_AUDIO_FILE_SIZE_BYTES;

    let currentUrl = await assertSafePublicHttpsAudioUrl(input.url, {
      allowlist,
      dnsLookup: options.dnsLookup,
    });

    let response: Response | null = null;
    for (let redirectHop = 0; redirectHop <= DIRECT_URL_MAX_REDIRECTS; redirectHop++) {
      const candidateResp = await fetchFn(currentUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(DIRECT_URL_DOWNLOAD_TIMEOUT_MS),
        headers: {
          Accept: 'audio/*, application/octet-stream;q=0.8',
        },
      });

      if (
        candidateResp.status >= 300 &&
        candidateResp.status < 400 &&
        candidateResp.headers.get('location')
      ) {
        if (redirectHop === DIRECT_URL_MAX_REDIRECTS) {
          throw new ValidationError(
            'El enlace superó el número máximo de redirecciones permitidas.'
          );
        }
        const nextRaw = new URL(
          candidateResp.headers.get('location')!,
          currentUrl
        ).toString();
        currentUrl = await assertSafePublicHttpsAudioUrl(nextRaw, {
          allowlist,
          dnsLookup: options.dnsLookup,
        });
        continue;
      }

      response = candidateResp;
      break;
    }

    if (!response || !response.ok) {
      const status = response?.status ?? 0;
      throw new ValidationError(
        `No pudimos descargar el audio desde el enlace autorizado (código HTTP ${status}).`
      );
    }

    const rawContentType = (response.headers.get('content-type') ?? '')
      .split(';')[0]!
      .trim()
      .toLowerCase();

    if (
      rawContentType &&
      DISALLOWED_DIRECT_MIME_PREFIXES.some((prefix) => rawContentType.startsWith(prefix))
    ) {
      throw new ValidationError(
        `El enlace no apunta a un archivo de audio válido (tipo recibido: ${rawContentType}).`
      );
    }

    const contentLenHeader = response.headers.get('content-length');
    if (contentLenHeader) {
      const declaredLen = Number.parseInt(contentLenHeader, 10);
      if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
        throw new ValidationError(
          `El archivo enlazado supera el límite máximo permitido (${Math.round(maxBytes / (1024 * 1024))} MB).`
        );
      }
    }

    let buffer: Buffer;
    if (response.body) {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let received = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          received += value.byteLength;
          if (received > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new ValidationError(
              `El audio descargado supera el tamaño máximo permitido (${Math.round(maxBytes / (1024 * 1024))} MB).`
            );
          }
          chunks.push(value);
        }
      }
      buffer = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
    } else {
      const arr = await response.arrayBuffer();
      if (arr.byteLength > maxBytes) {
        throw new ValidationError(
          `El audio descargado supera el tamaño máximo permitido (${Math.round(maxBytes / (1024 * 1024))} MB).`
        );
      }
      buffer = Buffer.from(arr);
    }

    if (buffer.byteLength < 16) {
      throw new ValidationError('El enlace devolvió un archivo vacío o demasiado corto para ser audio válido.');
    }

    // Nunca confiar en la extensión del enlace ni en el Content-Type sin firma binaria real
    const sig = validateAudioBuffer(
      buffer,
      rawContentType && rawContentType.startsWith('audio/') ? rawContentType : undefined
    );

    const safeFilename = inferSafeFilenameFromUrl(currentUrl, sig.format ?? 'AUDIO', input.title);
    const derivedTitle =
      input.title?.trim() ||
      safeFilename.replace(/\.[^/.]+$/, '').replace(/[_-]+/g, ' ').trim() ||
      'Canción desde enlace autorizado';

    return await transcriptionService.autoConvertAudioUpload(
      {
        title: derivedTitle,
        filename: safeFilename,
        mimeType: sig.mimeType ?? 'application/octet-stream',
        buffer,
        songId: input.songId,
        idempotencyKey: input.idempotencyKey,
        enableLyricsAsr: input.enableLyricsAsr,
        languageHint: input.languageHint,
      },
      user
    );
  }
}
