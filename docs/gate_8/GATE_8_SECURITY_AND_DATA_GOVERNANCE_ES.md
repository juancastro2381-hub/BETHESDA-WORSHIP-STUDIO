# Seguridad y Gobernanza de Datos — GATE 8

**Alcance:** Protección RBAC en servidor, prevención Anti-IDOR, protección SSRF, aislamiento de worker y preservación canónica e histórica de base de datos.

---

## 1. Controles de Autorización en Servidor (No Ocultamiento en UI)

- **`MUSICIAN`:** Puede subir archivos propios (`POST /api/v1/audio/auto-convert`), reintentar sus trabajos (`POST /api/v1/audio/jobs/:jobId/retry`) y registrar enlaces (`POST /api/v1/audio/links/youtube`, `POST /api/v1/audio/links/direct-audio`) mediante permiso `songs:update_draft`. Recibe **`403 Forbidden`** al intentar consultar trabajos o borradores privados ajenos, al intentar revisar/aprobar (`POST /review`, `POST /approve`), o al consultar diagnósticos técnicos (`GET /api/v1/audio/diagnostics`).
- **`WORSHIP_LEADER` y `ADMIN`:** Pueden revisar borradores, editar contenido musical, solicitar correcciones, rechazar borradores y aprobar/publicar versiones oficiales, manteniendo bloqueo **`403`** frente a `GET /api/v1/audio/diagnostics`.
- **`SUPER_ADMIN`:** Único rol autorizado en servidor para acceder a `GET /api/v1/audio/diagnostics`.
- **`VIEWER`:** Recibe **`403 Forbidden`** ante cualquier subida de audio o registro de enlace.

---

## 2. Protección SSRF, Enlaces y Validación Binaria

- `authorized-url-guard.ts` rechaza protocolos inseguros (`http://`, `file://`, `ftp://`, `data:`), `localhost`, dominios internos, direcciones IPv4/IPv6 privadas o reservadas (`127.0.0.1`, `169.254.169.254`, `10.0.0.0/8`, `192.168.0.0/16`, `::1`, `::ffff:127.0.0.1`), resoluciones DNS internas, redirecciones hacia redes privadas y plataformas de streaming bloqueadas (`youtube.com`, `youtu.be`, `googlevideo.com`, `vimeo.com`, `spotify.com`, `soundcloud.com`).
- `authorized-link-ingestion-service.ts` verifica firma binaria real (`validateAudioBuffer`) tras descarga controlada en memoria con límite de bytes (`MAX_AUDIO_FILE_SIZE_BYTES`) antes de preservar el activo.

---

## 3. Aislamiento del Worker, Inmutabilidad Canónica y Migraciones

- `PythonAudioWorkerBridge` conserva `WORKER_ENV_ALLOWLIST` impidiendo propagar secretos (`JWT_SECRET`, `COOKIE_SECRET`, `DATABASE_URL`, `STORAGE_SIGNING_SECRET`) hacia procesos Python o `ffmpeg`.
- Las migraciones históricas `0000`–`0022` permanecen 100% intactas (`HIST_MIG_DIFF_LEN=0`); la tabla `song_sources` ya admite `source_type = 'VIDEO_URL'` y `background_jobs` persiste los trabajos sin migraciones destructivas.
- Las canciones publicadas (`APPROVED`) nunca se sobrescriben automáticamente por nuevas subidas o enlaces.
