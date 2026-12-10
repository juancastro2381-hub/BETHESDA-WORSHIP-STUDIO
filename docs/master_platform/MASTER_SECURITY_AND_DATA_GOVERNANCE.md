# Seguridad, Almacenamiento Privado y Gobernanza de Datos

**Proyecto:** Bethesda Worship Studio  
**Rama:** `feat/master-automated-audio-to-music-platform`  
**Alcance:** Seguridad de aplicación, Anti-IDOR, almacenamiento privado, aislamiento de subprocesos Python e invariantes de PostgreSQL

---

## 1. Control de Acceso, Propiedad y Anti-IDOR

1. **Autorización por Rol (RBAC Verificado contra PostgreSQL):**
   - `POST /api/v1/audio/auto-convert`, `POST /api/v1/audio/jobs/:jobId/retry`, `POST /api/v1/songs/:songId/audio`, `POST /api/v1/audio/:id/analyze`: requieren permiso `songs:create` (`WORSHIP_LEADER`, `ADMIN`, `SUPER_ADMIN`). `MUSICIAN` y `VIEWER` reciben `403 Forbidden`.
   - `PATCH /api/v1/audio/:id/drafts/:proposalId` y `POST /api/v1/audio/jobs/:jobId/cancel`: validan `songs:update_draft` y propiedad del recurso.
   - `POST /api/v1/audio/:id/drafts/:proposalId/review` y `/approve`: exclusivos de `WORSHIP_LEADER`, `ADMIN`, `SUPER_ADMIN`.
2. **Protección Anti-IDOR Reforzada (Remediación SEC-L1 & Jobs):**
   - `getAudioJobStatus`, `retryAudioJob`, `cancelAudioJob`: bloquean con `403` cualquier consulta o mutación de trabajos iniciados por otro usuario salvo liderazgo/administración.
   - `getDraftById`, `listDraftsByAudioAsset`, `listDraftsBySongId` y `exportDraftArtifact`: bloquean con `403` el acceso de terceros a borradores **no publicados (`reviewStatus !== 'COMMITTED'`)** (cierre completo de observación `SEC-L1`).
   - `getMusicLibrarySummary`: oculta canciones en borrador (`DRAFT`) salvo para su autor/subidor o roles de liderazgo/administración.
   - Parámetros UUID validados con Zod (`AudioJobIdParamSchema`, `JobIdParamSchema`) evitando errores `22P02` como HTTP `500` (`SEC-L3`).

---

## 2. Almacenamiento Privado, Deduplicación y Validación Binaria

- Las grabaciones se almacenan exclusivamente en rutas locales privadas protegidas por `LocalFileSystemAudioStorageProvider.resolveSafePath()` (bloqueo de traversal, bytes nulos, letras de unidad y escapes por symlink), accesibles únicamente vía endpoints autenticados con soporte RFC 7233 (`Range`).
- Toda ingesta calcula el hash **SHA-256** antes de guardar; clics repetidos o cargas activas duplicadas se deduplican sin crear trabajos duplicados ni corromper copias previas.
- Toda validación de formatos usa verificación real de magic bytes (`inspectAudioSignature`, `IngestionValidator.validateBytes`, bloqueo XXE) sin confiar jamás en la extensión del nombre de archivo.

---

## 3. Aislamiento del Worker Local y Gobernanza de Base de Datos

- `buildSanitizedWorkerEnv()` filtra estrictamente el entorno heredado del proceso hijo Python (y sus subprocesos `ffmpeg`), excluyendo por diseño `JWT_SECRET`, `COOKIE_SECRET`, `DATABASE_URL`, `STORAGE_SIGNING_SECRET` y cualquier credencial de aplicación.
- `AUDIO_WORKER_LOCAL_ONLY=1` garantiza operación offline/cerrada sin intentos de descarga externa.
- El historial inmutable se registra transaccionalmente en `omr_audit_history` y `audit_logs`.
- **Integridad de Migraciones Históricas:** Las migraciones `0000`–`0022` permanecen 100% intactas byte a byte (`git diff = 0`), ejecutando toda certificación destructiva únicamente contra la base de datos desechable verificada `bethesda_worship_r2_cert_tmp`.
