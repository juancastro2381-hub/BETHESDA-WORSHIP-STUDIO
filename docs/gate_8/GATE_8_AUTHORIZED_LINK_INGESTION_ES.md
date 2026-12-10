# Ingesta de Enlaces Autorizados y Cumplimiento de Políticas — GATE 8

**Módulos responsables:**
- `backend/src/domain/security/authorized-url-guard.ts`
- `backend/src/application/authorized-link-ingestion-service.ts`
- `frontend/src/components/conversion/AuthorizedLinkInputPanel.tsx`

---

## 1. Integración Conforme con YouTube

En estricto cumplimiento de los Términos de Servicio de YouTube y Políticas de Desarrolladores:
- **Prohibiciones garantizadas:**
  - Cero uso de `yt-dlp`, `youtube-dl`, extractores de MP3 ni descargas de flujos audiovisuales protegidos.
  - Los hostnames `youtube.com`, `youtu.be`, `googlevideo.com`, `youtube-nocookie.com`, `vimeo.com`, `spotify.com` y `soundcloud.com` están explícitamente bloqueados en `isYouTubeOrBlockedStreamingHost()` para cualquier descarga directa.
- **Capacidades implementadas (`POST /api/v1/audio/links/youtube`):**
  1. Validación estricta de sintaxis y extracción de identificador de 11 caracteres (`parseAndValidateYouTubeUrl`).
  2. Consulta oficial de metadatos `https://www.youtube.com/oembed` con timeout acotado (respaldo seguro si el servidor opera offline).
  3. Registro de procedencia no destructivo en `song_sources` con `sourceType: 'VIDEO_URL'` (`complianceMode: 'YOUTUBE_REFERENCE_ONLY'`), creando un contenedor `DRAFT` si no se vincula a una canción previa.
  4. Reproductor embebido oficial `https://www.youtube-nocookie.com/embed/<videoId>` e instrucción clara al músico para adjuntar su grabación original si dispone de ella y desea generar partituras automáticamente.

---

## 2. Ingesta Segura de Enlaces HTTPS Directos de Audio (`POST /api/v1/audio/links/direct-audio`)

Para grabaciones propias alojadas en almacenamiento institucional HTTPS autorizado:
1. **Protocolo y credenciales:** Rechaza `http://`, `file://`, `ftp://`, `data:`, `javascript:` y URLs con usuario/contraseña embebidos.
2. **Protección SSRF multicapa (`assertSafePublicHttpsAudioUrl`):**
   - Bloquea `localhost`, `*.localhost`, `*.local`, `*.internal`, `*.localdomain`.
   - Valida rangos IPv4 privados/reservados (`127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16` incluyendo metadatos cloud `169.254.169.254`, CGNAT `100.64.0.0/10`, multicast/broadcast) e IPv6 (`::`, `::1`, `fc00::/7`, `fe80::/10`, `::ffff:*`).
   - Verifica DNS (`dns.promises.lookup(..., { all: true })`) antes de conectar y vuelve a validar **cada salto de redirección** (`3xx Location`, máximo 3 saltos).
   - Soporta lista blanca opcional configurable vía `AUTHORIZED_AUDIO_URL_ALLOWLIST`.
3. **Control de flujo y contenido real:**
   - Timeout de descarga (`30 s`), rechazo de tipos incompatibles (`text/*`, `application/json`, `image/*`, etc.), límite estricto por streaming frente a `MAX_AUDIO_FILE_SIZE_BYTES`.
   - Nunca confía en la extensión de la URL: inspecciona la firma binaria real con `validateAudioBuffer`, calcula `SHA-256`, evita duplicados y dispara `autoConvertAudioUpload`.
