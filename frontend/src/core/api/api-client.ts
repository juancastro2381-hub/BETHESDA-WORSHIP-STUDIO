/**
 * @file api-client.ts
 * @description Cliente HTTP tipado para comunicar el frontend con el backend Fastify (Fases 2A y 2B).
 *
 * Incluye interceptor de autenticación con Bearer token en memoria,
 * soporte de cookies HttpOnly (credentials: 'include'), y renovación silenciosa automática.
 */

import { CanonicalMusicPayload, type CanonicalMusicPayloadJSON } from '../canonical-model/index.ts';
import { tokenManager } from '../auth/token-manager.ts';
import type { AuthResponseData, UserRole, AccountStatus } from '../auth/types.ts';
import {
  assertServerMutationAllowed,
  isMutatingHttpMethod,
  isClientCurrentlyOnline,
  isOfflineReadOnlyMutationGuardActive,
} from '../offline/offline-session-identity.ts';
import { ApiError } from './api-error.ts';
import type {
  CreateSetlistItemPayload,
  CreateSetlistPayload,
  CreateWorshipServicePayload,
  DuplicateSetlistPayload,
  FrontendListSetlistsResult,
  FrontendListWorshipServicesResult,
  FrontendSetlistDetail,
  FrontendSetlistEntity,
  FrontendSetlistItem,
  FrontendSetlistStatus,
  FrontendWorshipService,
  HttpListSetlistsResponse,
  ListWorshipServicesParams,
  UpdateSetlistItemPayload,
  UpdateSetlistPayload,
  UpdateWorshipServicePayload,
} from './setlist-types.ts';
import type {
  GetUserPreferencesResponse,
  UpdateUserPreferencesResponse,
  UpdateUserViewPreferencePayload,
  UserViewPreferenceData,
} from './preference-types.ts';
import type {
  SongContentSummary,
  StandFormatCapabilityDescriptor,
  StandReadingFormatId,
} from '../workspace/stand-format-capabilities.ts';

export * from './setlist-types.ts';
export * from './preference-types.ts';
export { ApiError } from './api-error.ts';

export interface BackendSongItem {
  id: string;
  title: string;
  artist: string | null;
  ccliNumber: string | null;
  defaultKey: string;
  defaultBpm: number;
  timeSignature: string;
  status: 'DRAFT' | 'APPROVED' | 'ARCHIVED';
  currentVersionId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BackendVersionItem {
  id: string;
  songId: string;
  versionNumber: number;
  name: string;
  description: string | null;
  sourceFormat: 'MUSIC_XML' | 'CHORD_PRO' | 'INTERNAL' | 'PDF' | 'IMAGE' | 'MIDI' | 'TABLATURE' | 'AUDIO';
  canonicalPayload: CanonicalMusicPayloadJSON;
  totalMeasures: number;
  totalNotes: number;
  totalChords: number;
  isCurrent: boolean;
  createdAt: string;
}

export interface BackendSongResponse {
  song: BackendSongItem;
  version: BackendVersionItem;
}

export interface ApiClientConfig {
  baseUrl?: string;
}

export class BethesdaApiClient {
  private static instance: BethesdaApiClient | null = null;
  public readonly baseUrl: string;
  private refreshPromise: Promise<AuthResponseData> | null = null;
  private authFailureListeners: Set<(error: unknown) => void> = new Set();

  public constructor(config?: ApiClientConfig) {
    this.baseUrl = config?.baseUrl ?? (import.meta as any).env?.VITE_API_URL ?? '/api/v1';
  }

  public static getInstance(config?: ApiClientConfig): BethesdaApiClient {
    if (!BethesdaApiClient.instance) {
      BethesdaApiClient.instance = new BethesdaApiClient(config);
    }
    return BethesdaApiClient.instance;
  }

  /**
   * Registra un listener notificado cuando una renovación automática de sesión (`refreshSession`)
   * falla con un rechazo explícito del servidor (401/403) durante `fetchWithAuth`.
   * Permite que `AuthProvider` invalide de inmediato el estado local obsoleto y redirija a login.
   */
  public registerAuthFailureListener(listener: (error: unknown) => void): () => void {
    this.authFailureListeners.add(listener);
    return () => {
      this.authFailureListeners.delete(listener);
    };
  }

  private notifyAuthFailure(error: unknown): void {
    for (const listener of this.authFailureListeners) {
      try {
        listener(error);
      } catch {
        // Ignorar errores en listeners de UI
      }
    }
  }

  /**
   * Petición HTTP con inyección automática de Bearer token, compuerta centralizada fail-closed
   * contra mutaciones en modo offline (Finding C) y soporte de renovación silenciosa ante 401.
   */
  public async fetchWithAuth(input: string, init?: RequestInit): Promise<Response> {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (isMutatingHttpMethod(method)) {
      assertServerMutationAllowed(method, input);
    }

    const url = input.startsWith('http') ? input : `${this.baseUrl}${input.startsWith('/') ? '' : '/'}${input}`;
    const headers = new Headers(init?.headers);

    const token = tokenManager.getToken();
    if (token && !headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${token}`);
    }

    const requestInit: RequestInit = {
      ...init,
      headers,
      credentials: 'include', // Enviar y recibir cookies HttpOnly siempre
    };

    let response = await fetch(url, requestInit);

    // Si el servidor responde 401 y no es ya una petición de auth, intentar refrescar una vez (solo si sigue en línea y fuera de guardia offline)
    if (
      response.status === 401 &&
      !input.includes('/auth/') &&
      isClientCurrentlyOnline() &&
      !isOfflineReadOnlyMutationGuardActive()
    ) {
      try {
        const refreshData = await this.refreshSession();
        if (!isClientCurrentlyOnline() || isOfflineReadOnlyMutationGuardActive()) {
          tokenManager.clearToken();
          return response;
        }
        tokenManager.setToken(refreshData.accessToken, refreshData.expiresIn);

        // Reintentar la solicitud original con el nuevo token
        headers.set('Authorization', `Bearer ${refreshData.accessToken}`);
        response = await fetch(url, { ...requestInit, headers });
      } catch (refreshErr) {
        tokenManager.clearToken();
        this.notifyAuthFailure(refreshErr);
      }
    }

    return response;
  }

  /**
   * Diagnóstico de salud y conectividad con la base de datos PostgreSQL.
   */
  public async checkHealth(): Promise<{ status: string; database: string }> {
    const res = await this.fetchWithAuth('/health');
    if (!res.ok) {
      throw new Error(`Fallo de verificación de salud: HTTP ${res.status}`);
    }
    return await res.json();
  }

  /**
   * Inicio de sesión de usuario (Fase 2B).
   */
  public async login(email: string, password: string): Promise<AuthResponseData> {
    const res = await fetch(`${this.baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ email, password }),
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.error?.message ?? `Error en autenticación: HTTP ${res.status}`);
    }

    const json = await res.json();
    return json.data;
  }

  /**
   * Renovación de token de sesión mediante Cookie HttpOnly (Fase 2B).
   * Deduplica llamadas concurrentes para mitigar carreras en recargas simultáneas de página.
   */
  public async refreshSession(): Promise<AuthResponseData> {
    if (this.refreshPromise) {
      return this.refreshPromise;
    }

    this.refreshPromise = (async () => {
      try {
        const res = await fetch(`${this.baseUrl}/auth/refresh`, {
          method: 'POST',
          credentials: 'include',
        });

        if (!res.ok) {
          throw await ApiError.fromResponse(res);
        }

        const json = await res.json();
        return json.data;
      } finally {
        this.refreshPromise = null;
      }
    })();

    return this.refreshPromise;
  }

  /**
   * Cierre de sesión (Fase 2B).
   */
  public async logout(): Promise<void> {
    await fetch(`${this.baseUrl}/auth/logout`, {
      method: 'POST',
      credentials: 'include',
    });
  }

  /**
   * Cambio de contraseña inicial para cuentas en estado MUST_CHANGE_PASSWORD (Fase 2B).
   */
  public async changeInitialPassword(currentPassword: string, newPassword: string): Promise<void> {
    const res = await this.fetchWithAuth('/auth/change-initial-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword, newPassword }),
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.error?.message ?? `Error al cambiar contraseña: HTTP ${res.status}`);
    }
  }

  /**
   * Consulta el catálogo de canciones persistidas en la base de datos.
   */
  public async listSongs(params?: { search?: string; limit?: number; offset?: number }): Promise<{
    items: BackendSongItem[];
    total: number;
  }> {
    const query = new URLSearchParams();
    if (params?.search) query.set('search', params.search);
    if (params?.limit) query.set('limit', String(params.limit));
    if (params?.offset) query.set('offset', String(params.offset));

    const path = `/songs${query.toString() ? `?${query.toString()}` : ''}`;
    const res = await this.fetchWithAuth(path);
    if (!res.ok) {
      throw new Error(`Error al listar canciones persistidas: HTTP ${res.status}`);
    }
    const json = await res.json();
    return {
      items: json.data,
      total: json.pagination?.total ?? json.data.length,
    };
  }

  /**
   * Obtiene una canción y su versión canónica actual desde la base de datos.
   */
  public async getSong(songId: string): Promise<BackendSongResponse> {
    const res = await this.fetchWithAuth(`/songs/${songId}`);
    if (!res.ok) {
      throw new Error(`Error al obtener canción '${songId}': HTTP ${res.status}`);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Crea y persiste una canción canónica en el catálogo del servidor (Finding C: ruta centralizada vía fetchWithAuth).
   */
  public async createSong(payload: {
    title: string;
    defaultKey: string;
    defaultBpm: number;
    timeSignature: string;
    status?: 'DRAFT' | 'APPROVED' | 'ARCHIVED';
    sourceFormat: 'MUSIC_XML' | 'CHORD_PRO' | 'INTERNAL' | 'PDF' | 'IMAGE' | 'MIDI' | 'TABLATURE' | 'AUDIO';
    canonicalPayload: CanonicalMusicPayloadJSON;
  }): Promise<BackendSongResponse> {
    const res = await this.fetchWithAuth('/songs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      throw new Error(errJson?.error?.message ?? `HTTP ${res.status}`);
    }

    const json = await res.json();
    return json.data;
  }

  /**
   * Importa una fuente (MusicXML / ChordPro) y la persiste inmediatamente en el servidor.
   */
  public async importAndPersist(source: string, filename?: string): Promise<BackendSongResponse> {
    const res = await this.fetchWithAuth('/songs/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source, filename }),
    });

    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      throw new Error(errJson?.error?.message ?? `Error en importación remota: HTTP ${res.status}`);
    }

    const json = await res.json();
    return json.data;
  }

  /**
   * Deserializa la carga canónica recuperada de la base de datos
   * para su integración en ProjectionService y renderizado visual.
   */
  public static toCanonicalPayload(response: BackendSongResponse): CanonicalMusicPayload {
    const rawPayload = response.version.canonicalPayload;
    const isVisual = response.version.sourceFormat === 'PDF' || response.version.sourceFormat === 'IMAGE';

    let storageKey = (rawPayload.metadata?.storageKey as string) ?? undefined;
    if (!storageKey && (response.version as any).sourceRecord?.rawContent) {
      try {
        const parsed = JSON.parse((response.version as any).sourceRecord.rawContent);
        if (parsed.storageKey) storageKey = parsed.storageKey;
      } catch {
        // Ignorar si no es JSON válido
      }
    }

    const metadata: Record<string, unknown> = {
      ...(rawPayload.metadata ?? {}),
      isVisualOnly: isVisual || Boolean(rawPayload.metadata?.isVisualOnly),
      sourceFormat: response.version.sourceFormat,
      ...(storageKey ? { storageKey } : {}),
      songId: response.song.id,
      versionNumber: response.version.versionNumber,
    };

    return CanonicalMusicPayload.fromJSON({
      ...rawPayload,
      metadata,
    });
  }

  // ==========================================================================
  // MÉTODOS DE SETLISTS Y MOMENTOS LITÚRGICOS (FASE 2C — WS6)
  // ==========================================================================

  /**
   * Consulta el listado paginado de setlists con filtros opcionales.
   * Endpoint: GET /api/v1/setlists
   */
  public async listSetlists(params?: {
    status?: FrontendSetlistStatus;
    upcoming?: boolean;
    isTemplate?: boolean;
    limit?: number;
    offset?: number;
  }): Promise<FrontendListSetlistsResult> {
    const query = new URLSearchParams();
    if (params?.status) query.set('status', params.status);
    if (params?.upcoming !== undefined) query.set('upcoming', String(params.upcoming));
    if (params?.isTemplate !== undefined) query.set('isTemplate', String(params.isTemplate));
    if (params?.limit !== undefined) query.set('limit', String(params.limit));
    if (params?.offset !== undefined) query.set('offset', String(params.offset));

    const path = `/setlists${query.toString() ? `?${query.toString()}` : ''}`;
    const res = await this.fetchWithAuth(path);
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }

    const json: HttpListSetlistsResponse = await res.json();
    return {
      items: json.data,
      total: json.pagination.total,
      limit: json.pagination.limit,
      offset: json.pagination.offset,
    };
  }

  /**
   * Crea un nuevo setlist en estado PLANNING.
   * Endpoint: POST /api/v1/setlists
   */
  public async createSetlist(payload: CreateSetlistPayload): Promise<FrontendSetlistEntity> {
    const res = await this.fetchWithAuth('/setlists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }

    const json = await res.json();
    return json.data;
  }

  /**
   * Obtiene el detalle completo de un setlist con sus ítems ordenados.
   * Endpoint: GET /api/v1/setlists/:id
   */
  public async getSetlist(id: string): Promise<FrontendSetlistDetail> {
    const res = await this.fetchWithAuth(`/setlists/${id}`);
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }

    const json = await res.json();
    return json.data;
  }

  /**
   * Modifica los metadatos de un setlist existente.
   * Endpoint: PUT /api/v1/setlists/:id
   */
  public async updateSetlist(id: string, payload: UpdateSetlistPayload): Promise<FrontendSetlistEntity> {
    const res = await this.fetchWithAuth(`/setlists/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }

    const json = await res.json();
    return json.data;
  }

  /**
   * Elimina un setlist en cascada.
   * Endpoint: DELETE /api/v1/setlists/:id
   */
  public async deleteSetlist(id: string): Promise<{ success: boolean; message: string }> {
    const res = await this.fetchWithAuth(`/setlists/${id}`, {
      method: 'DELETE',
    });

    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }

    return await res.json();
  }

  /**
   * Ejecuta una transición en la máquina de estados litúrgicos (ej. a ACTIVE o COMPLETED).
   * Endpoint: POST /api/v1/setlists/:id/status
   */
  public async updateSetlistStatus(id: string, status: FrontendSetlistStatus): Promise<FrontendSetlistEntity> {
    const res = await this.fetchWithAuth(`/setlists/${id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status }),
    });

    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }

    const json = await res.json();
    return json.data;
  }

  /**
   * Agrega un ítem (Canción o Momento Litúrgico) al setlist.
   * Endpoint: POST /api/v1/setlists/:id/items
   */
  public async addSetlistItem(setlistId: string, item: CreateSetlistItemPayload): Promise<FrontendSetlistItem> {
    const res = await this.fetchWithAuth(`/setlists/${setlistId}/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(item),
    });

    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }

    const json = await res.json();
    return json.data;
  }

  /**
   * Modifica un ítem específico del setlist.
   * Endpoint: PUT /api/v1/setlists/:id/items/:itemId
   */
  public async updateSetlistItem(
    setlistId: string,
    itemId: string,
    item: UpdateSetlistItemPayload
  ): Promise<FrontendSetlistItem> {
    const res = await this.fetchWithAuth(`/setlists/${setlistId}/items/${itemId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(item),
    });

    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }

    const json = await res.json();
    return json.data;
  }

  /**
   * Elimina un ítem específico del setlist.
   * Endpoint: DELETE /api/v1/setlists/:id/items/:itemId
   */
  public async deleteSetlistItem(setlistId: string, itemId: string): Promise<{ success: boolean; message: string }> {
    const res = await this.fetchWithAuth(`/setlists/${setlistId}/items/${itemId}`, {
      method: 'DELETE',
    });

    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }

    return await res.json();
  }

  /**
   * Reordena atómicamente la secuencia de los elementos del setlist.
   * Endpoint: PUT /api/v1/setlists/:id/reorder
   */
  public async reorderSetlist(setlistId: string, itemIds: string[]): Promise<FrontendSetlistItem[]> {
    const res = await this.fetchWithAuth(`/setlists/${setlistId}/reorder`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ itemIds }),
    });

    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }

    const json = await res.json();
    return json.data;
  }

  /**
   * Duplica un setlist existente o lo guarda como plantilla reutilizable.
   * Endpoint: POST /api/v1/setlists/:id/duplicate
   */
  public async duplicateSetlist(
    setlistId: string,
    payload: DuplicateSetlistPayload
  ): Promise<FrontendSetlistDetail> {
    const res = await this.fetchWithAuth(`/setlists/${setlistId}/duplicate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }

    const json = await res.json();
    return json.data;
  }

  // ==========================================================================
  // MÉTODOS DE CULTOS Y SERVICIOS LITÚRGICOS (FASE 2C)
  // ==========================================================================

  /**
   * Consulta el listado paginado de cultos/servicios con filtros opcionales.
   * Endpoint: GET /api/v1/worship-services
   */
  public async listWorshipServices(
    params?: ListWorshipServicesParams
  ): Promise<FrontendListWorshipServicesResult> {
    const query = new URLSearchParams();
    if (params?.status) query.set('status', params.status);
    if (params?.serviceType) query.set('serviceType', params.serviceType);
    if (params?.timeframe) query.set('timeframe', params.timeframe);
    if (params?.worshipLeaderId) query.set('worshipLeaderId', params.worshipLeaderId);
    if (params?.limit !== undefined) query.set('limit', String(params.limit));
    if (params?.offset !== undefined) query.set('offset', String(params.offset));

    const path = `/worship-services${query.toString() ? `?${query.toString()}` : ''}`;
    const res = await this.fetchWithAuth(path);
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }

    const json = await res.json();
    return {
      items: json.data,
      total: json.pagination.total,
      limit: json.pagination.limit,
      offset: json.pagination.offset,
    };
  }

  /**
   * Obtiene el detalle de un culto/servicio litúrgico.
   * Endpoint: GET /api/v1/worship-services/:id
   */
  public async getWorshipService(id: string): Promise<FrontendWorshipService> {
    const res = await this.fetchWithAuth(`/worship-services/${id}`);
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }

    const json = await res.json();
    return json.data;
  }

  /**
   * Crea un nuevo culto/servicio litúrgico.
   * Endpoint: POST /api/v1/worship-services
   */
  public async createWorshipService(
    payload: CreateWorshipServicePayload
  ): Promise<FrontendWorshipService> {
    const res = await this.fetchWithAuth('/worship-services', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }

    const json = await res.json();
    return json.data;
  }

  /**
   * Modifica un culto/servicio litúrgico existente.
   * Endpoint: PUT /api/v1/worship-services/:id
   */
  public async updateWorshipService(
    id: string,
    payload: UpdateWorshipServicePayload
  ): Promise<FrontendWorshipService> {
    const res = await this.fetchWithAuth(`/worship-services/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }

    const json = await res.json();
    return json.data;
  }

  /**
   * Elimina un culto/servicio litúrgico (ADMIN / SUPER_ADMIN).
   * Endpoint: DELETE /api/v1/worship-services/:id
   */
  public async deleteWorshipService(id: string): Promise<{ success: boolean; message: string }> {
    const res = await this.fetchWithAuth(`/worship-services/${id}`, {
      method: 'DELETE',
    });

    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }

    return await res.json();
  }

  /**
   * Obtiene las preferencias de visualización del usuario autenticado (Fase 3A — WP-02).
   * Si no existen registros en base de datos, retorna los valores por defecto del rol.
   * Endpoint: GET /api/v1/users/me/preferences
   */
  public async getUserPreferences(): Promise<UserViewPreferenceData> {
    const res = await this.fetchWithAuth('/users/me/preferences', {
      method: 'GET',
    });

    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }

    const json: GetUserPreferencesResponse = await res.json();
    return json.data;
  }

  /**
   * Actualiza o crea las preferencias de visualización del usuario autenticado en PostgreSQL (Fase 3A — WP-02).
   * Endpoint: PUT /api/v1/users/me/preferences
   */
  public async updateUserPreferences(
    payload: UpdateUserViewPreferencePayload
  ): Promise<UserViewPreferenceData> {
    const res = await this.fetchWithAuth('/users/me/preferences', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }

    const json: UpdateUserPreferencesResponse = await res.json();
    return json.data;
  }

  // ============================================================================
  // WORKSTREAM A: MÉTODOS DE AUDIO Y PLAYBACK OFFLINE
  // ============================================================================

  /**
   * Sube un activo de audio asociado a una canción (WS-AUDIO-01).
   */
  public async uploadSongAudio(params: {
    songId: string;
    title: string;
    filename: string;
    mimeType: string;
    dataBase64: string;
    durationSeconds?: number;
    verifyWithWorker?: boolean;
    idempotencyKey?: string;
  }): Promise<AudioAssetDTO> {
    const payload: Record<string, unknown> = {
      title: params.title,
      filename: params.filename,
      mimeType: params.mimeType,
      dataBase64: params.dataBase64,
    };
    if (typeof params.durationSeconds === 'number' && Number.isFinite(params.durationSeconds) && params.durationSeconds > 0) {
      payload.durationSeconds = params.durationSeconds;
    }
    if (typeof params.verifyWithWorker === 'boolean') {
      payload.verifyWithWorker = params.verifyWithWorker;
    }
    if (typeof params.idempotencyKey === 'string' && params.idempotencyKey.trim().length > 0) {
      payload.idempotencyKey = params.idempotencyKey.trim();
    }

    const res = await this.fetchWithAuth(`/songs/${encodeURIComponent(params.songId)}/audio`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Obtiene la lista de pistas de audio asociadas a una canción (Workstream A).
   */
  public async getSongAudioAssets(songId: string): Promise<AudioAssetDTO[]> {
    const res = await this.fetchWithAuth(`/songs/${songId}/audio`, { method: 'GET' });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Obtiene los metadatos canónicos de un activo de audio por su ID.
   */
  public async getAudioMetadata(audioId: string): Promise<AudioAssetDTO> {
    const res = await this.fetchWithAuth(`/audio/${audioId}`, { method: 'GET' });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Descarga el archivo de audio como Blob para almacenamiento o inspección privada.
   */
  public async downloadAudioBlob(audioId: string): Promise<{ blob: Blob; filename: string; mimeType: string }> {
    const res = await this.fetchWithAuth(`/audio/${audioId}/download`, { method: 'GET' });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const blob = await res.blob();
    const disposition = res.headers.get('content-disposition') || '';
    let filename = `audio_${audioId}.mp3`;
    const match = disposition.match(/filename="?([^";]+)"?/);
    if (match && match[1]) {
      filename = decodeURIComponent(match[1]);
    }
    const mimeType = res.headers.get('content-type') || blob.type || 'audio/mpeg';
    return { blob, filename, mimeType };
  }

  // ==========================================================================
  // GESTIÓN DE USUARIOS Y ROLES (FASE 2B / FASE C)
  // ==========================================================================

  /**
   * Consulta el listado paginado de usuarios del ministerio.
   */
  public async listUsers(
    params?: ListUsersParams
  ): Promise<{ items: FrontendUserEntity[]; total: number; limit: number; offset: number }> {
    const query = new URLSearchParams();
    if (params?.limit !== undefined) query.set('limit', String(params.limit));
    if (params?.offset !== undefined) query.set('offset', String(params.offset));
    if (params?.role) query.set('role', params.role);
    if (params?.status) query.set('status', params.status);
    if (params?.search) query.set('search', params.search);

    const path = `/users${query.toString() ? `?${query.toString()}` : ''}`;
    const res = await this.fetchWithAuth(path);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.error?.message ?? `Error al listar usuarios: HTTP ${res.status}`);
    }
    const json = await res.json();
    return {
      items: json.data,
      total: json.pagination?.total ?? json.data.length,
      limit: json.pagination?.limit ?? params?.limit ?? 20,
      offset: json.pagination?.offset ?? params?.offset ?? 0,
    };
  }

  /**
   * Emite una invitación administrativa para un nuevo integrante.
   */
  public async inviteUser(payload: {
    email: string;
    firstName: string;
    lastName: string;
    role: UserRole;
  }): Promise<InviteUserResponseData> {
    const res = await this.fetchWithAuth('/users/invite', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.error?.message ?? `Error al invitar usuario: HTTP ${res.status}`);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Reenvía una invitación a un usuario en PENDING_INVITATION, invalidando el token anterior.
   */
  public async resendInvitation(userId: string): Promise<InviteUserResponseData> {
    const res = await this.fetchWithAuth(`/users/${userId}/resend-invite`, {
      method: 'POST',
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.error?.message ?? `Error al reenviar invitación: HTTP ${res.status}`);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Modifica el rol RBAC de un usuario.
   */
  public async changeUserRole(userId: string, role: UserRole): Promise<{ id: string; email: string; role: UserRole }> {
    const res = await this.fetchWithAuth(`/users/${userId}/role`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.error?.message ?? `Error al modificar rol: HTTP ${res.status}`);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Deshabilita o suspende la cuenta de un usuario.
   */
  public async disableUser(userId: string): Promise<{ message: string }> {
    const res = await this.fetchWithAuth(`/users/${userId}/disable`, {
      method: 'POST',
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.error?.message ?? `Error al suspender usuario: HTTP ${res.status}`);
    }
    const json = await res.json();
    return { message: json.message };
  }

  /**
   * Reactiva la cuenta de un usuario suspendido o bloqueado.
   */
  public async enableUser(userId: string): Promise<{ message: string }> {
    const res = await this.fetchWithAuth(`/users/${userId}/enable`, {
      method: 'POST',
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.error?.message ?? `Error al reactivar usuario: HTTP ${res.status}`);
    }
    const json = await res.json();
    return { message: json.message };
  }

  /**
   * Inspecciona y almacena un documento visual (PDF o imagen raster) validando firmas binarias.
   */
  public async inspectDocument(file: File): Promise<DocumentInspectionResultDTO> {
    const dataBase64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = reader.result as string;
        const base64 = result.includes(',') ? result.split(',')[1]! : result;
        resolve(base64);
      };
      reader.onerror = () => reject(new Error('Fallo al leer archivo para subida en base64'));
      reader.readAsDataURL(file);
    });

    const res = await this.fetchWithAuth('/documents/inspect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filename: file.name,
        mimeType: file.type || (file.name.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'image/png'),
        dataBase64,
      }),
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.error?.message ?? `Error al inspeccionar documento: HTTP ${res.status}`);
    }

    const json = await res.json();
    return json.data;
  }

  /**
   * Persiste un documento visual inspeccionado como canción en el catálogo canónico (modo Atril Visual).
   */
  public async importVisualDocumentSong(payload: {
    storageKey: string;
    filename: string;
    mimeType: string;
    title?: string;
    artist?: string;
  }): Promise<BackendSongResponse> {
    const res = await this.fetchWithAuth('/documents/import-song', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.error?.message ?? `Error al importar partitura visual: HTTP ${res.status}`);
    }

    const json = await res.json();
    return json.data;
  }

  /**
   * Retorna la URL directa autenticada para visualizar o descargar un documento físico.
   */
  public getDocumentFileUrl(storageKey: string): string {
    return `${this.baseUrl}/documents/${encodeURIComponent(storageKey)}/file`;
  }

  /**
   * Obtiene una URL de visualización autenticada para un documento mediante un ticket temporal (Fase B).
   * Compatible con visores nativos sin requerir encabezados Authorization en el request de medios.
   */
  public async getDocumentViewTicketUrl(storageKey: string): Promise<string> {
    const res = await this.fetchWithAuth(`/documents/${encodeURIComponent(storageKey)}/ticket`, {
      method: 'POST',
    });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    const ticket = json.data?.ticket;
    return `${this.baseUrl}/documents/${encodeURIComponent(storageKey)}/file?ticket=${encodeURIComponent(ticket)}`;
  }

  /**
   * Descarga el documento visual como Blob binario autenticado (Fase B).
   * Genera un objeto binario seguro en memoria que puede ser visualizado sin exponer tokens JWT.
   */
  public async downloadDocumentBlob(
    storageKey: string
  ): Promise<{ blob: Blob; filename: string; mimeType: string }> {
    const res = await this.fetchWithAuth(`/documents/${encodeURIComponent(storageKey)}/file`, {
      method: 'GET',
    });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const blob = await res.blob();
    const disposition = res.headers.get('content-disposition') || '';
    let filename = storageKey;
    const match = disposition.match(/filename="?([^";]+)"?/);
    if (match && match[1]) {
      filename = decodeURIComponent(match[1]);
    }
    const mimeType = res.headers.get('content-type') || blob.type || (storageKey.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'image/png');
    return { blob, filename, mimeType };
  }

  /**
   * Analiza un documento PDF o imagen almacenado y extrae canciones, acordes, letras y tablaturas.
   */
  public async analyzeDocument(storageKey: string): Promise<DocumentAnalysisResultDTO> {
    const res = await this.fetchWithAuth(`/documents/${encodeURIComponent(storageKey)}/analyze`, {
      method: 'POST',
    });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Convierte y persiste una canción extraída hacia el catálogo canónico en el formato de atril seleccionado.
   */
  public async convertDocumentSong(payload: ConvertDocumentSongDTO): Promise<BackendSongResponse> {
    const { storageKey, ...body } = payload;
    const res = await this.fetchWithAuth(`/documents/${encodeURIComponent(storageKey)}/convert-song`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  // =========================================================================
  // CENTRO DE CONVERSIÓN MUSICAL (Fase 2A-R)
  // =========================================================================

  /**
   * Valida compatibilidad y matriz de capacidades de formato en el servidor.
   */
  public async validateConversionSource(payload: {
    filename: string;
    rawText?: string;
    dataBase64?: string;
  }): Promise<{
    filename: string;
    detectedCategory: string;
    isSupportedInPhase2A: boolean;
    reasonIfDeferred?: string;
    viableTargets: Array<{
      targetFormat: string;
      displayName: string;
      extension: string;
      isSupported: boolean;
      preservesFullNotation: boolean;
      preservesHarmony: boolean;
      preservesLyrics: boolean;
      lossWarning?: string;
    }>;
  }> {
    const res = await this.fetchWithAuth('/conversion/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Ejecuta transpilación directa en memoria en el servidor.
   */
  public async transpileConversionDirect(payload: {
    filename: string;
    targetFormat: string;
    rawText?: string;
    dataBase64?: string;
    options?: {
      transposeSemitones?: number;
      keyOverride?: string;
      bpmOverride?: number;
      timeSignatureOverride?: string;
    };
  }): Promise<{
    success: boolean;
    targetFormat: string;
    filename: string;
    mimeType: string;
    content: string | Uint8Array;
    diagnostics: Array<{
      code: string;
      severity: 'INFO' | 'WARNING' | 'ERROR';
      message: string;
      measureNumber?: number;
    }>;
  }> {
    const res = await this.fetchWithAuth('/conversion/transpile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Crea y encola un trabajo de conversión asíncrono con persistencia en pg-boss.
   */
  public async createConversionJob(payload: {
    filename: string;
    targetFormat: string;
    rawText?: string;
    dataBase64?: string;
    options?: {
      transposeSemitones?: number;
      keyOverride?: string;
      bpmOverride?: number;
      timeSignatureOverride?: string;
    };
  }): Promise<{
    id: string;
    type: string;
    status: 'PENDING' | 'PROCESSING' | 'REVIEW_REQUIRED' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
    progress: number;
    inputRef: string;
    outputRef?: string;
    errorDetails?: any;
    createdAt: string;
    updatedAt: string;
  }> {
    const res = await this.fetchWithAuth('/conversion/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Consulta el estado y progreso en tiempo real de un trabajo de conversión.
   */
  public async getConversionJob(jobId: string): Promise<{
    id: string;
    type: string;
    status: 'PENDING' | 'PROCESSING' | 'REVIEW_REQUIRED' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
    progress: number;
    inputRef: string;
    outputRef?: string;
    errorDetails?: any;
    createdAt: string;
    updatedAt: string;
  }> {
    const res = await this.fetchWithAuth(`/conversion/jobs/${encodeURIComponent(jobId)}`, {
      method: 'GET',
    });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Lista todos los trabajos de conversión del usuario autenticado.
   */
  public async listConversionJobs(): Promise<Array<{
    id: string;
    type: string;
    status: 'PENDING' | 'PROCESSING' | 'REVIEW_REQUIRED' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
    progress: number;
    inputRef: string;
    outputRef?: string;
    createdAt: string;
  }>> {
    const res = await this.fetchWithAuth('/conversion/jobs', {
      method: 'GET',
    });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Reintenta un trabajo de conversión fallido tras verificar el hash SHA-256 del archivo en disco.
   */
  public async retryConversionJob(jobId: string): Promise<{
    id: string;
    status: string;
    progress: number;
  }> {
    const res = await this.fetchWithAuth(`/conversion/jobs/${encodeURIComponent(jobId)}/retry`, {
      method: 'POST',
    });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Cancela un trabajo de conversión en curso o pendiente.
   */
  public async cancelConversionJob(jobId: string): Promise<{
    id: string;
    status: string;
    progress: number;
  }> {
    const res = await this.fetchWithAuth(`/conversion/jobs/${encodeURIComponent(jobId)}/cancel`, {
      method: 'POST',
    });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Recupera el payload canónico y contenido exportado desde CAS/servidor para vista previa y Atril Digital (GATE 6).
   */
  public async getConversionJobPayload(jobId: string): Promise<{
    jobId: string;
    status: string;
    targetFormat: string | null;
    filename: string;
    mimeType: string;
    isBinary: boolean;
    canonicalPayload: any | null;
    data: string | null;
    diagnostics: any[];
  }> {
    const res = await this.fetchWithAuth(`/conversion/jobs/${encodeURIComponent(jobId)}/payload`, {
      method: 'GET',
    });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Consulta el registro autoritativo de formatos soportados del backend (GATE 6).
   */
  public async getIngestionFormats(): Promise<{ registryVersion: string; formats: any[] }> {
    const res = await this.fetchWithAuth('/ingestion/formats', { method: 'GET' });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    return await res.json();
  }

  /**
   * Descarga el archivo generado por el trabajo de conversión completado.
   */
  public async downloadConversionOutput(jobId: string): Promise<{
    blob: Blob;
    filename: string;
    mimeType: string;
  }> {
    const res = await this.fetchWithAuth(`/conversion/jobs/${encodeURIComponent(jobId)}/download`, {
      method: 'GET',
    });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const contentDisposition = res.headers.get('content-disposition') || '';
    let filename = 'conversion_output';
    const match = contentDisposition.match(/filename="?([^";]+)"?/);
    if (match && match[1]) {
      filename = match[1];
    }
    const mimeType = res.headers.get('content-type') || 'application/octet-stream';
    const blob = await res.blob();
    return { blob, filename, mimeType };
  }

  /**
   * Guarda el resultado convertido directamente en el catálogo de canciones de Bethesda (CR-06).
   */
  public async commitConversionJobToCatalog(
    jobId: string,
    overrides?: { title?: string; artist?: string }
  ): Promise<any> {
    const res = await this.fetchWithAuth(`/conversion/jobs/${encodeURIComponent(jobId)}/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(overrides ?? {}),
    });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  // ==========================================================================
  // SCOPE 1C: WS-AUDIO-02, WS-AUDIO-03, REVISIÓN HUMANA Y VERSIONES CANÓNICAS
  // ==========================================================================

  /**
   * Crea una canción contenedor en estado DRAFT para asociar un nuevo archivo de audio
   * sin sobrescribir ni mezclar con canciones canónicas existentes (WS-AUDIO-01 / Sección 8).
   */
  public async createAudioDraftSong(params: {
    title: string;
    artist?: string;
  }): Promise<BackendSongResponse> {
    const res = await this.fetchWithAuth('/audio/songs/draft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Ejecuta el análisis acústico Python de 10 etapas (WS-AUDIO-02) y la transcripción musical
   * a borradores (WS-AUDIO-03) sobre un activo de audio preservado.
   */
  public async analyzeAndTranscribeAudio(
    audioId: string,
    params?: {
      verifiedLyrics?: string;
      selectedInstrument?: 'GUITAR' | 'BASS' | 'PIANO' | 'VOCAL';
      titleOverride?: string;
      keyOverride?: string;
      bpmOverride?: number;
      timeSignatureOverride?: string;
      separationMode?: 'auto' | 'full' | 'disabled';
      enableLyricsAsr?: boolean;
      languageHint?: string;
    }
  ): Promise<AudioDraftProposalDTO> {
    const res = await this.fetchWithAuth(`/audio/${encodeURIComponent(audioId)}/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params ?? {}),
    });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Inicia análisis acústico asíncrono (HTTP 202) para pistas largas con separación multi-instrumento.
   */
  public async startAsyncAudioAnalysis(
    audioId: string,
    params?: {
      verifiedLyrics?: string;
      selectedInstrument?: 'GUITAR' | 'BASS' | 'PIANO' | 'VOCAL';
      titleOverride?: string;
      keyOverride?: string;
      bpmOverride?: number;
      timeSignatureOverride?: string;
      separationMode?: 'auto' | 'full' | 'disabled';
      enableLyricsAsr?: boolean;
      languageHint?: string;
    }
  ): Promise<AudioJobStatusDTO> {
    const res = await this.fetchWithAuth(`/audio/${encodeURIComponent(audioId)}/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...(params ?? {}), async: true }),
    });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Consulta el listado de trabajos de conversión de audio del usuario / iglesia.
   */
  public async listAudioJobs(): Promise<AudioJobStatusDTO[]> {
    const res = await this.fetchWithAuth('/audio/jobs', { method: 'GET' });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Flujo automático de un solo paso para músicos: sube el archivo mediante multipart/form-data
   * (sin inflar Base64), preserva el audio SHA-256 y arranca la conversión en segundo plano.
   */
  public async autoConvertAudioFile(
    file: File,
    options?: {
      title?: string;
      songId?: string;
      enableLyricsAsr?: boolean;
      languageHint?: string;
      forceReprocess?: boolean;
    }
  ): Promise<AutoConvertAudioResultDTO> {
    const form = new FormData();
    const baseTitle = options?.title?.trim() || file.name.replace(/\.[^/.]+$/, '') || 'Nueva canción';
    const cleanMime =
      file.type && file.type !== 'application/octet-stream'
        ? file.type
        : file.name.toLowerCase().endsWith('.wav')
          ? 'audio/wav'
          : file.name.toLowerCase().endsWith('.flac')
            ? 'audio/flac'
            : file.name.toLowerCase().endsWith('.ogg')
              ? 'audio/ogg'
              : file.name.toLowerCase().endsWith('.m4a')
                ? 'audio/mp4'
                : 'audio/mpeg';

    form.append('title', baseTitle);
    form.append('filename', file.name);
    form.append('mimeType', cleanMime);
    form.append('file', file, file.name);

    const query = new URLSearchParams();
    if (options?.songId) query.set('songId', options.songId);
    if (options?.enableLyricsAsr) query.set('enableLyricsAsr', 'true');
    if (options?.languageHint) query.set('languageHint', options.languageHint);
    if (options?.forceReprocess) query.set('forceReprocess', 'true');
    const qs = query.toString() ? `?${query.toString()}` : '';

    const res = await this.fetchWithAuth(`/audio/auto-convert${qs}`, {
      method: 'POST',
      body: form,
    });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  public async retryAudioJob(jobId: string): Promise<AudioJobStatusDTO> {
    const res = await this.fetchWithAuth(`/audio/jobs/${encodeURIComponent(jobId)}/retry`, {
      method: 'POST',
    });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  public async cancelAudioJob(jobId: string): Promise<AudioJobStatusDTO> {
    const res = await this.fetchWithAuth(`/audio/jobs/${encodeURIComponent(jobId)}/cancel`, {
      method: 'POST',
    });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  public async getMusicLibrary(params?: {
    search?: string;
    status?: string;
  }): Promise<MusicLibraryItemDTO[]> {
    const query = new URLSearchParams();
    if (params?.search?.trim()) query.set('search', params.search.trim());
    if (params?.status && params.status !== 'ALL') query.set('status', params.status);
    const qs = query.toString() ? `?${query.toString()}` : '';
    const res = await this.fetchWithAuth(`/audio/library${qs}`, { method: 'GET' });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  public async getAudioWorkerHealth(): Promise<AudioWorkerHealthDTO> {
    const res = await this.fetchWithAuth('/audio/worker/health', { method: 'GET' });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Consulta el estado en curso de un trabajo asíncrono de análisis/transcripción de audio.
   */
  public async getAudioJobStatus(jobId: string): Promise<AudioJobStatusDTO> {
    const res = await this.fetchWithAuth(`/audio/jobs/${encodeURIComponent(jobId)}`, {
      method: 'GET',
    });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Obtiene un borrador específico de análisis/transcripción de audio por su ID.
   */
  public async getAudioDraft(audioId: string, proposalId: string): Promise<AudioDraftProposalDTO> {
    const res = await this.fetchWithAuth(
      `/audio/${encodeURIComponent(audioId)}/drafts/${encodeURIComponent(proposalId)}`,
      { method: 'GET' }
    );
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Lista los borradores de transcripción asociados a un activo de audio.
   */
  public async listAudioDrafts(audioId: string): Promise<AudioDraftProposalDTO[]> {
    const res = await this.fetchWithAuth(`/audio/${encodeURIComponent(audioId)}/drafts`, {
      method: 'GET',
    });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Lista los borradores de transcripción de audio asociados a una canción del catálogo.
   */
  public async listSongAudioDrafts(songId: string): Promise<AudioDraftProposalDTO[]> {
    const res = await this.fetchWithAuth(`/songs/${encodeURIComponent(songId)}/audio-drafts`, {
      method: 'GET',
    });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Edita el borrador propuesto durante la Revisión Humana obligatoria (Gate 4).
   */
  public async updateAudioDraft(
    audioId: string,
    proposalId: string,
    payload: {
      title?: string;
      key?: string;
      bpm?: number;
      timeSignature?: string;
      proposedChordPro?: string;
      verifiedLyrics?: string;
      selectedInstrument?: 'GUITAR' | 'BASS' | 'PIANO' | 'VOCAL';
      sections?: ReadonlyArray<{
        label: string;
        type: string;
        startMeasure: number;
        measureCount: number;
      }>;
      measureChords?: ReadonlyArray<{
        measureNumber: number;
        chords: readonly string[];
      }>;
      reason?: string;
    }
  ): Promise<AudioDraftProposalDTO> {
    const res = await this.fetchWithAuth(
      `/audio/${encodeURIComponent(audioId)}/drafts/${encodeURIComponent(proposalId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }
    );
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Registra la decisión de revisión humana: REJECTED, CORRECTION_REQUESTED o APPROVED_FOR_IMPORT.
   */
  public async reviewAudioDraft(
    audioId: string,
    proposalId: string,
    payload: {
      decision: 'REJECTED' | 'CORRECTION_REQUESTED' | 'APPROVED_FOR_IMPORT';
      notes?: string;
    }
  ): Promise<AudioDraftProposalDTO> {
    const res = await this.fetchWithAuth(
      `/audio/${encodeURIComponent(audioId)}/drafts/${encodeURIComponent(proposalId)}/review`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }
    );
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Aprueba explícitamente un borrador revisado y publica una nueva versión controlada en `song_versions`
   * para su visualización inmediata en el Atril Digital (preservando las versiones anteriores).
   */
  public async approveAndPublishAudioDraft(
    audioId: string,
    proposalId: string,
    payload?: {
      targetSongId?: string;
      versionName?: string;
      versionDescription?: string;
      setAsCurrent?: boolean;
      reviewNotes?: string;
      approvedFormats?: Array<'CHORD_PRO' | 'MUSIC_XML' | 'MIDI' | 'TABLATURE' | 'LYRICS_ONLY'>;
    }
  ): Promise<{
    draft: AudioDraftProposalDTO;
    songId: string;
    versionId: string;
    versionNumber: number;
    approvalMetadata: AudioDraftApprovalMetadataDTO;
  }> {
    const res = await this.fetchWithAuth(
      `/audio/${encodeURIComponent(audioId)}/drafts/${encodeURIComponent(proposalId)}/approve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload ?? {}),
      }
    );
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Exporta un formato específico ('CHORD_PRO' | 'MUSIC_XML' | 'MIDI' | 'TABLATURE' | 'LYRICS_ONLY')
   * de un borrador derivado de audio si está habilitado.
   */
  public async exportAudioDraftFormat(
    audioId: string,
    proposalId: string,
    format: 'CHORD_PRO' | 'MUSIC_XML' | 'MIDI' | 'TABLATURE' | 'LYRICS_ONLY',
    instrument?: 'GUITAR' | 'BASS' | 'PIANO' | 'VOCAL'
  ): Promise<GeneratedTargetArtifactDTO> {
    const query = instrument ? `?instrument=${encodeURIComponent(instrument)}` : '';
    const res = await this.fetchWithAuth(
      `/audio/${encodeURIComponent(audioId)}/drafts/${encodeURIComponent(proposalId)}/export/${encodeURIComponent(format)}${query}`,
      { method: 'GET' }
    );
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Lista todas las versiones históricas y aprobadas de una canción en PostgreSQL.
   */
  public async listSongVersions(songId: string): Promise<BackendVersionItem[]> {
    const res = await this.fetchWithAuth(`/songs/${encodeURIComponent(songId)}/versions`, {
      method: 'GET',
    });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Activa una versión específica de una canción como su versión actual para el Atril Digital.
   */
  public async activateSongVersion(songId: string, versionId: string): Promise<BackendSongResponse> {
    const res = await this.fetchWithAuth(
      `/songs/${encodeURIComponent(songId)}/versions/${encodeURIComponent(versionId)}/activate`,
      { method: 'PUT' }
    );
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  // ============================================================================
  // COMPLETITUD DE CONTENIDO MUSICAL Y FORMATOS DEL ATRIL (SCOPE 1C INTEGRATION)
  // ============================================================================

  /**
   * Consulta las capacidades autoritativas del backend para los 4 formatos del Atril Digital.
   */
  public async getSongFormatCapabilities(
    songId: string,
    params?: {
      versionId?: string | undefined;
      instrumentId?: string | undefined;
      capoFret?: number | undefined;
    }
  ): Promise<SongFormatCapabilitiesDTO> {
    const query = new URLSearchParams();
    if (params?.versionId) query.set('versionId', params.versionId);
    if (params?.instrumentId) query.set('instrumentId', params.instrumentId);
    if (typeof params?.capoFret === 'number') query.set('capoFret', String(params.capoFret));
    const qs = query.toString() ? `?${query.toString()}` : '';

    const res = await this.fetchWithAuth(`/songs/${encodeURIComponent(songId)}/format-capabilities${qs}`, {
      method: 'GET',
    });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Valida y previsualiza una aportación de contenido musical sin modificar la versión canónica.
   */
  public async validateSongCompletionPreview(
    songId: string,
    payload: MusicalCompletionPayloadDTO
  ): Promise<CompletionPreviewResponseDTO> {
    const res = await this.fetchWithAuth(
      `/songs/${encodeURIComponent(songId)}/completion/validate-preview`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }
    );
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Preserva el origen suministrado y crea una propuesta en revisión (PENDING_REVIEW) en `omr_proposals`.
   */
  public async createSongCompletionProposal(
    songId: string,
    payload: MusicalCompletionPayloadDTO
  ): Promise<CompletionProposalSummaryDTO> {
    const res = await this.fetchWithAuth(
      `/songs/${encodeURIComponent(songId)}/completion/proposals`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }
    );
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Aprueba y publica nueva versión v(N+1), solicita corrección o rechaza una propuesta de completitud.
   */
  public async reviewSongCompletionProposal(
    songId: string,
    proposalId: string,
    payload: {
      decision: 'APPROVED' | 'REJECTED' | 'CORRECTION_REQUESTED';
      notes?: string | undefined;
      versionName?: string | undefined;
      setAsCurrent?: boolean | undefined;
    }
  ): Promise<{
    proposal: CompletionProposalSummaryDTO;
    capabilitiesResponse: SongFormatCapabilitiesDTO;
  }> {
    const res = await this.fetchWithAuth(
      `/songs/${encodeURIComponent(songId)}/completion/proposals/${encodeURIComponent(proposalId)}/review`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }
    );
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Valida y registra una referencia conforme de YouTube sin descargar medios ni audio.
   */
  public async registerYouTubeLink(payload: {
    url: string;
    songId?: string;
    title?: string;
    associateWithSong?: boolean;
  }): Promise<YouTubeLinkReferenceDTO> {
    const res = await this.fetchWithAuth('/audio/links/youtube', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Importa un archivo de audio desde un enlace HTTPS directo autorizado (con protección SSRF).
   */
  public async ingestDirectAudioUrl(payload: {
    url: string;
    songId?: string;
    title?: string;
    idempotencyKey?: string;
  }): Promise<AutoConvertAudioResultDTO> {
    const res = await this.fetchWithAuth('/audio/links/direct-audio', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }

  /**
   * Consulta diagnósticos técnicos internos (solo SUPER_ADMIN).
   */
  public async getSuperAdminAudioDiagnostics(): Promise<SuperAdminAudioDiagnosticsDTO> {
    const res = await this.fetchWithAuth('/audio/diagnostics', { method: 'GET' });
    if (!res.ok) {
      throw await ApiError.fromResponse(res);
    }
    const json = await res.json();
    return json.data;
  }
}

export type AudioConversionWorkflowStateDTO =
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

export type FormatAvailabilityStatusDTO =
  | 'GENERATED'
  | 'GENERATED_REQUIRES_REVIEW'
  | 'PARTIALLY_GENERATED'
  | 'NOT_GENERATABLE';

export interface YouTubeLinkReferenceDTO {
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

export interface GeneratedTargetArtifactDTO {
  readonly format: 'CHORD_PRO' | 'MUSIC_XML' | 'MIDI' | 'TABLATURE' | 'LYRICS_ONLY';
  readonly status: 'DRAFT_READY' | 'REVIEW_REQUIRED' | 'NOT_GENERATABLE';
  readonly availabilityStatus?: FormatAvailabilityStatusDTO;
  readonly generatable: boolean;
  readonly confidence: number;
  readonly reason: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly isBinary: boolean;
  readonly content: string | null;
  readonly instrument?: 'GUITAR' | 'BASS' | 'PIANO' | 'VOCAL';
}

export interface AudioDraftReviewChangeRecordDTO {
  readonly changedAt: string;
  readonly changedByUserId: string;
  readonly summary: string;
  readonly fieldsModified: string[];
}

export interface HarmonicEvidenceBreakdownDTO {
  readonly totalChords: number;
  readonly detectedCount: number;
  readonly estimatedCount: number;
  readonly ambiguousCount: number;
  readonly humanVerifiedCount: number;
  readonly melodicNotesCount: number;
}

export interface BlockedFormatRecordDTO {
  readonly format: 'CHORD_PRO' | 'MUSIC_XML' | 'MIDI' | 'TABLATURE' | 'LYRICS_ONLY';
  readonly status: 'NOT_GENERATABLE' | 'EXCLUDED_BY_REVIEWER';
  readonly reason: string;
}

export interface AudioDraftApprovalMetadataDTO {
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
  readonly reviewNotes?: string;
  readonly changesMadeDuringReview: AudioDraftReviewChangeRecordDTO[];
  readonly approvedFormats?: Array<'CHORD_PRO' | 'MUSIC_XML' | 'MIDI' | 'TABLATURE' | 'LYRICS_ONLY'>;
  readonly blockedFormats?: BlockedFormatRecordDTO[];
  readonly approvalScope?: 'HARMONIC_LEAD_SHEET_ONLY' | 'MELODIC_AND_HARMONIC';
  readonly harmonicEvidenceSummary?: HarmonicEvidenceBreakdownDTO;
}

export interface AudioAnalysisSummaryDTO {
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
  readonly bpmStatus: 'DETECTED' | 'ESTIMATED' | 'AMBIGUOUS' | 'UNSUPPORTED';
  readonly key: string | null;
  readonly keyMode: string | null;
  readonly keyConfidence: number;
  readonly keyStatus: 'DETECTED' | 'ESTIMATED' | 'AMBIGUOUS' | 'UNSUPPORTED';
  readonly keyAlternatives: Array<{ key: string; mode: string; correlation: number }>;
  readonly timeSignature: string | null;
  readonly meterConfidence: number;
  readonly meterStatus: 'DETECTED' | 'ESTIMATED' | 'AMBIGUOUS' | 'UNSUPPORTED';
  readonly chromaDistribution: Record<string, number>;
  readonly chordTimeline: Array<{
    measureNumber: number;
    beat: number;
    tickOffset: number;
    startTimeSec: number;
    endTimeSec: number;
    chord: string;
    root: string;
    quality: string;
    confidence: number;
    status: 'DETECTED' | 'ESTIMATED' | 'AMBIGUOUS' | 'UNSUPPORTED';
    alternativeChord?: string | null;
  }>;
  readonly sections: Array<{
    id: string;
    label: string;
    type: string;
    startMeasure: number;
    measureCount: number;
    startTimeSec: number;
    endTimeSec: number;
    confidence: number;
  }>;
  readonly polyphonyIndex: number;
  readonly monophonicSalience: number;
  readonly noteExtractionStatus: 'DETECTED' | 'ESTIMATED' | 'AMBIGUOUS' | 'UNSUPPORTED';
  readonly noteExtractionReason: string;
  readonly totalNotesDetected: number;
  readonly totalChordsDetected: number;
  readonly overallConfidence: number;
  readonly overallStatus: 'ANALYSIS_COMPLETED' | 'ANALYSIS_PARTIAL' | 'UNSUPPORTED';
  readonly stages: Array<{
    stageNumber: number;
    stageName: string;
    status: 'DETECTED' | 'ESTIMATED' | 'AMBIGUOUS' | 'UNSUPPORTED';
    confidence: number;
    summary: string;
    details: Record<string, unknown>;
  }>;
  readonly warnings: string[];
  readonly tracks?: Array<{
    trackId: string;
    stemName: string;
    displayName: string;
    family: string;
    midiChannel: number;
    isPercussion: boolean;
    confidence: number;
    status: 'DETECTED' | 'ESTIMATED' | 'AMBIGUOUS' | 'UNSUPPORTED';
    notesCount: number;
  }>;
  readonly qualityReport?: AudioQualityReportDTO;
  readonly asrLyrics?: AudioAsrLyricsDTO | null;
  readonly separationModel?: string;
}

export type FriendlyAudioStageCodeDTO =
  | 'RECEIVING'
  | 'ANALYZING'
  | 'IDENTIFYING'
  | 'PREPARING_FORMATS'
  | 'ORGANIZING_STAND'
  | 'READY'
  | 'FAILED'
  | 'CANCELLED';

export interface AudioJobStatusDTO {
  readonly jobId: string;
  readonly status: string;
  readonly progress: number;
  readonly workflowState: AudioConversionWorkflowStateDTO;
  readonly friendlyStageCode?: FriendlyAudioStageCodeDTO;
  readonly friendlyStageLabel?: string;
  readonly title?: string | null;
  readonly proposalId: string | null;
  readonly audioAssetId: string | null;
  readonly songId: string | null;
  readonly needsHumanReview?: boolean;
  readonly autoPreparedForStand?: boolean;
  readonly errorMessage: string | null;
  readonly createdAt: string;
  readonly completedAt: string | null;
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

export interface AudioWorkerHealthDTO {
  readonly ready: boolean;
  readonly workerScriptExists: boolean;
  readonly daemonAlive: boolean;
  readonly daemonBusy: boolean;
}

export interface AudioQualityReportDTO {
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
    readonly status: 'DETECTED' | 'ESTIMATED' | 'AMBIGUOUS' | 'UNSUPPORTED';
    readonly isPercussion: boolean;
  }>;
  readonly missingOrAmbiguous: string[];
  readonly lowConfidenceMeasures: number[];
  readonly warnings: string[];
}

export interface AudioAsrLyricsDTO {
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
  readonly status: 'DETECTED' | 'ESTIMATED' | 'AMBIGUOUS' | 'UNSUPPORTED';
  readonly reason: string;
  readonly source?: 'AI_ASR_DRAFT';
  readonly requiresHumanReview?: boolean;
}

export interface AudioDraftProposalDTO {
  readonly proposalId: string;
  readonly jobId: string | null;
  readonly audioAssetId: string;
  readonly songId: string;
  readonly songTitle: string;
  readonly sourceFilename: string;
  readonly sourceSha256: string;
  readonly workflowState: AudioConversionWorkflowStateDTO;
  readonly reviewStatus: 'DRAFT' | 'PENDING_REVIEW' | 'APPROVED_FOR_IMPORT' | 'REJECTED' | 'COMMITTED';
  readonly isAiDraft: boolean;
  readonly analysisVersion: string;
  readonly transcriptionVersion: string;
  readonly title: string;
  readonly detectedKey: string | null;
  readonly detectedBpm: number | null;
  readonly detectedTimeSignature: string | null;
  readonly overallConfidence: number;
  readonly selectedInstrument: 'GUITAR' | 'BASS' | 'PIANO' | 'VOCAL';
  readonly verifiedLyrics: string;
  readonly proposedChordPro: string;
  readonly proposedCanonicalPayload: CanonicalMusicPayloadJSON;
  readonly analysisSummary: AudioAnalysisSummaryDTO;
  readonly targets: Record<string, GeneratedTargetArtifactDTO>;
  readonly changesMadeDuringReview: AudioDraftReviewChangeRecordDTO[];
  readonly approvalMetadata: AudioDraftApprovalMetadataDTO | null;
  readonly harmonicEvidenceSummary?: HarmonicEvidenceBreakdownDTO;
  readonly qualityReport?: AudioQualityReportDTO | null;
  readonly asrLyrics?: AudioAsrLyricsDTO | null;
  readonly createdAt: string;
  readonly reviewedAt: string | null;
  readonly reviewedByUserId: string | null;
}

export interface DocumentAnalysisSongDTO {
  id: string;
  pageNumber: number;
  title: string;
  artist: string | null;
  rawLines: string[];
  column: 'LEFT' | 'RIGHT' | 'SINGLE';
  hasChords: boolean;
  hasTablature: boolean;
  detectedKey: string | null;
}

export interface DocumentAnalysisResultDTO {
  storageKey: string;
  totalPages: number;
  songs: DocumentAnalysisSongDTO[];
  rawPagesText: Array<{
    pageNumber: number;
    text: string;
    hasTwoColumns: boolean;
  }>;
}

export interface ConvertDocumentSongDTO {
  storageKey: string;
  pageNumber: number;
  title: string;
  artist?: string | undefined;
  key?: string | undefined;
  targetFormat: 'SHEET_MUSIC' | 'CHORDS_WITH_LYRICS' | 'LYRICS_ONLY' | 'TABLATURE';
  chordProContent: string;
  lyricsOnlyContent?: string | undefined;
}

export interface DocumentInspectionResultDTO {
  documentId: string;
  filename: string;
  storageKey: string;
  mimeType: string;
  fileSizeBytes: number;
  checksumSha256: string;
  detectedFormat: 'PDF' | 'IMAGE';
  isVisualOnly: true;
  uploadedAt: string;
  pageCount?: number;
}

export interface ListUsersParams {
  limit?: number | undefined;
  offset?: number | undefined;
  role?: UserRole | undefined;
  status?: AccountStatus | undefined;
  search?: string | undefined;
}

export interface FrontendUserEntity {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  role: UserRole;
  accountStatus: AccountStatus;
  emailVerified: boolean;
  createdAt: string;
}

export interface InviteUserResponseData {
  invitationId?: string;
  userId: string;
  email: string;
  role: UserRole;
  expiresAt: string;
  invitationToken: string;
  deliveryStatus: 'SENT' | 'UNCONFIGURED_MOCK';
  deliveryMessage: string;
}

export interface AudioAssetDTO {
  readonly id: string;
  readonly songId: string;
  readonly title: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly fileSizeBytes: number;
  readonly checksumSha256: string;
  readonly durationSeconds?: number | null;
  readonly createdAt: string;
}

export type CompletionSourceKindDTO =
  | 'MUSICXML'
  | 'MIDI'
  | 'CHORDPRO'
  | 'WRITTEN_NOTES'
  | 'LYRICS_TEXT'
  | 'TABLATURE_ASCII'
  | 'EXISTING_NOTES_FRET_OVERRIDE';

export interface MusicalCompletionPayloadDTO {
  readonly targetFormat: StandReadingFormatId;
  readonly sourceKind: CompletionSourceKindDTO;
  readonly instrumentId?: string;
  readonly filename?: string;
  readonly rawText?: string;
  readonly dataBase64?: string;
  readonly writtenNotes?: Record<string, unknown>;
  readonly lyricsData?: {
    readonly lyricsText: string;
    readonly alignmentMode: 'BY_MEASURE' | 'BY_SECTION' | 'UNALIGNED';
    readonly measureAllocations?: ReadonlyArray<{
      readonly measureNumber: number;
      readonly text: string;
    }>;
    readonly sourceOrigin?: 'MANUAL_ENTRY' | 'TXT_IMPORT' | 'UNVERIFIED_AUDIO_SPEECH';
    readonly verifiedByHuman?: boolean;
  };
  readonly tablatureConfig?: {
    readonly instrumentId: string;
    readonly capoFret?: number;
    readonly fretOverrides?: ReadonlyArray<{
      readonly noteId: string;
      readonly stringNumber: number;
      readonly fret: number;
    }>;
    readonly tablatureVerified?: boolean;
  };
  readonly mergeMode?: 'MERGE_INTO_SONG' | 'REPLACE_DRAFT';
  readonly notes?: string;
}

export interface CompletionProposalSummaryDTO {
  readonly proposalId: string;
  readonly songId: string;
  readonly targetFormat: StandReadingFormatId;
  readonly sourceKind: CompletionSourceKindDTO;
  readonly reviewStatus: 'DRAFT' | 'PENDING_REVIEW' | 'APPROVED_FOR_IMPORT' | 'REJECTED' | 'COMMITTED';
  readonly sourceFilename: string;
  readonly sourceHash: string;
  readonly createdAt: string;
  readonly reviewedAt: string | null;
  readonly notes: string | null;
  readonly capabilitiesPreview: Record<StandReadingFormatId, StandFormatCapabilityDescriptor>;
  readonly approvedVersionId?: string | null;
  readonly approvedVersionNumber?: number | null;
}

export interface SongFormatCapabilitiesDTO {
  readonly songId: string;
  readonly songStatus: 'DRAFT' | 'APPROVED' | 'ARCHIVED';
  readonly versionId: string;
  readonly versionNumber: number;
  readonly instrumentId: string;
  readonly capoFret: number;
  readonly contentSummary: SongContentSummary;
  readonly capabilities: Record<StandReadingFormatId, StandFormatCapabilityDescriptor>;
  readonly proposals: CompletionProposalSummaryDTO[];
}

export interface CompletionPreviewResponseDTO {
  readonly songId: string;
  readonly targetFormat: StandReadingFormatId;
  readonly sourceKind: CompletionSourceKindDTO;
  readonly valid: boolean;
  readonly validationErrors: readonly string[];
  readonly validationWarnings: readonly string[];
  readonly contentSummary: SongContentSummary;
  readonly capabilities: Record<StandReadingFormatId, StandFormatCapabilityDescriptor>;
  readonly candidateCanonicalPayload: CanonicalMusicPayloadJSON;
  readonly diagnostics: ReadonlyArray<{ code: string; severity: string; message: string }>;
}

