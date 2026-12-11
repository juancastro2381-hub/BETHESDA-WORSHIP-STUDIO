# Diagnóstico de Runtime y Despliegue Visual — GATE 8

**Proyecto:** Bethesda Worship Studio  
**Repositorio:** `juancastro2381-hub/BETHESDA-WORSHIP-STUDIO`  
**Pull Request:** **PR #15** (`feat/gate-8-intuitive-conversion-experience` → `feat/master-automated-audio-to-music-platform`, abierto sin fusionar)  
**Worktree objetivo:** `C:\dev\bws-wt\gate8-experience`  
**Fecha de diagnóstico y validación:** 2026-12-10

---

## 1. Procesos Originales Detectados y Directorio de Trabajo

Al inspeccionar los puertos TCP locales `5173` y `3001` y los procesos `node.exe` / `cmd.exe` activos en Windows:

- **Puerto `5173` (Vite Frontend original):**
  - `PID 13168` (padre `cmd.exe` `5316` ← `npm` `12904`)
  - Línea de comando: `"node" "C:\Users\juanc\OneDrive\Documentos\Desarrollo proyectos\Sistema Musical - Partituras\BETHESDA WORSHIP STUDIO\node_modules\.bin\\..\vite\bin\vite.js"`
- **Puerto `3001` (Backend original):**
  - `PID 4520` (padre `tsx` `17808` ← `cmd.exe` `12480` ← `npm` `17608`)
  - Línea de comando: `"C:\Program Files\nodejs\node.exe" ... src/server.ts` ejecutado desde `C:\Users\juanc\OneDrive\Documentos\Desarrollo proyectos\Sistema Musical - Partituras\BETHESDA WORSHIP STUDIO`.
- **Rama y commit que estaban sirviendo:** rama `main`, commit `1bbe2fc38d02a31a767b85c35735aed1f96989bc`.

---

## 2. Causa Raíz de la Discrepancia

1. **Servidores obsoletos desde el repositorio principal (`main`):** Aunque **GATE 8** estaba implementado y verificado en el worktree aislado `C:\dev\bws-wt\gate8-experience`, el navegador en `http://localhost:5173` estaba conectado a los servidores previos de desarrollo iniciados desde el repositorio original en `main` (sin los componentes ni rutas de GATE 8).
2. **Archivo de entorno `.env` faltante en el worktree:** `C:\dev\bws-wt\gate8-experience\backend\.env` no existía inicialmente por estar excluido en `.gitignore`, necesario para conectar el backend de GATE 8 con PostgreSQL (`bethesda_worship_dev`), el almacenamiento local preservado y el virtualenv Python local del worktree.
3. **Caché de módulos Vite y Service Worker (`/sw.js`) en navegador:** Al reemplazar Vite en `:5173`, una sesión de navegador con caché previa mantuvo referencias al árbol antiguo hasta ejecutar una recarga dura sin caché (`Ctrl + F5` / `ignoreCache: true`), momento en que el cliente Vite cargó limpiamente `/@fs/C:/dev/bws-wt/gate8-experience/packages/music-core/dist/...` y se estabilizó sin errores de React.

---

## 3. Rama Git y Commit Servidos Actualmente

- **Directorio activo de ejecución:** `C:\dev\bws-wt\gate8-experience`
- **Rama Git verificada:** `feat/gate-8-intuitive-conversion-experience`
- **Commit de código servido:** `4d8e978127dcad7c6ba083f9244a3d91ea43396d`
- **Estado previo del código fuente:** árbol limpio, cero modificaciones en `main`, cero merges sobre PR #12, PR #13, PR #14 o PR #15.

---

## 4. Entorno de Desarrollo Corregido

Se detuvieron **únicamente** los procesos obsoletos asociados al repositorio principal en `:5173` y `:3001` (preservando PostgreSQL, procesos del IDE y otros servicios no relacionados), y se lanzaron ambos servicios desde `C:\dev\bws-wt\gate8-experience` (`npm run dev:backend` y `npm run dev:frontend`):

- **Archivo `.env` local (ignorado por Git en `.gitignore:4`):** configurado con conexión a `bethesda_worship_dev`, `PYTHON_WORKER_BIN=C:\dev\bws-wt\gate8-experience\workers\audio_worker\.venv\Scripts\python.exe`, `AUDIO_STORAGE_PATH` apuntando al almacenamiento local preservado y `AUDIO_WORKER_LOCAL_ONLY=1`.
- **PIDs activos verificados:**
  - **Puerto `5173` (Vite GATE 8):** `PID 12480` → `"node" "C:\dev\bws-wt\gate8-experience\node_modules\.bin\\..\vite\bin\vite.js"`
  - **Puerto `3001` (Backend GATE 8):** `PID 3708` → `C:\dev\bws-wt\gate8-experience\node_modules\tsx\dist\... src/server.ts`
- **Conexión HMR verificada:** `GET http://127.0.0.1:5173/@vite/client` → `HTTP 200` y logs de consola en Chrome `[vite] connecting...` → `[vite] connected.`.

---

## 5. Verificación de Conexión Frontend ↔ Backend ↔ Base de Datos ↔ Worker

- `GET http://127.0.0.1:3001/api/v1/health` → `HTTP 200` (`database: "connected"`).
- `GET http://127.0.0.1:5173/api/v1/health` (proxy Vite `/api`) → `HTTP 200`.
- Autenticación real probada vía proxy de Vite (`POST /api/v1/auth/login`) tanto para `SUPER_ADMIN` como para `MUSICIAN`.
- `ConversionCenterWorkspace.tsx` (`HTTP 200` desde `:5173`), `AuthorizedLinkInputPanel.tsx` (`HTTP 200`) y `SuperAdminDiagnosticsPanel.tsx` (`HTTP 200`) servidos directamente desde el worktree GATE 8.
- Diagnósticos reales consultados en pantalla desde `GET /api/v1/audio/diagnostics` (protegido para `SUPER_ADMIN`):
  - **Worker de Audio Python:** `Script presente: Sí`, `Listo: Sí`
  - **Cola de Procesamiento:** `Trabajos activos: 0`, `En espera (FIFO): 0`, `Concurrencia máxima: 1`
  - **Modelos Locales:** `Basic Pitch ONNX: Disponible`, `Caché Demucs: Disponible`

---

## 6. Resultados Exactos de Aceptación Visual en Chrome (`http://localhost:5173`)

### 6.1 Vista `SUPER_ADMIN`
- Marcadores visibles verificados en el DOM tras abrir **"🔄 Centro de Conversión"**:
  - `"Convierte tu canción en material musical"` — **PRESENTE**
  - `"Sube una canción o proporciona un enlace autorizado. Worship Studio preparará automáticamente el material disponible para tus músicos."` — **PRESENTE**
  - `"Subir archivo musical"` — **PRESENTE**
  - `"Utilizar un enlace de canción"` — **PRESENTE**
  - Pestaña `"🛠️ Diagnósticos técnicos"` — **PRESENTE**
  - Controles heredados antiguos (`Preservar Audio`, `WS-AUDIO`, `DSP`, `NOT_GENERATABLE`, `REVIEW_REQUIRED`) — **AUSENTES** en el flujo principal.
- **Opción A — Subir archivo musical:** Selector interactivo con la lista de formatos compatibles del registro centralizado (`MUSICXML`, `XML`, `MID`, `MIDI`, `CHORDPRO`, `TAB`, `TXT`, `PDF`, imágenes, `MP3`, `WAV`, `M4A`, `FLAC`, `OGG`) y lógica `"Convertir canción"` presente en el bundle Vite cargado. *(Nota: la inyección automatizada de archivo en el diálogo nativo vía herramienta MCP fue bloqueada por la restricción de sandbox de rutas del servidor Chrome DevTools, por lo que la subida interactiva de MP3 queda para validación manual del Propietario del Proyecto.)*
- **Opción B — Enlace de YouTube conforme a políticas (`https://www.youtube.com/watch?v=aqz-KE-bpKQ`):**
  - Renderizó `AuthorizedLinkInputPanel` con botón `"Continuar con este enlace"`.
  - Tras enviar el enlace, mostró ficha `"Referencia oficial vinculada"`, reproductor embebido oficial `https://www.youtube-nocookie.com/embed/aqz-KE-bpKQ`, explicación explícita en español de que no se descarga ni extrae audio de YouTube, y botón `"Subir archivo de audio propio para esta canción"`.
- **Opción B — Error amigable en enlace directo inseguro (`http://127.0.0.1/test.mp3`):**
  - Mostró alerta clara: *"No pudimos completar esta operación — Por seguridad solo se permiten enlaces cifrados con protocolo HTTPS para descargar audio."*, sin stack traces ni siglas técnicas (`SSRF`, `WS-AUDIO`, `DSP`).
- **Pestaña `"🛠️ Diagnósticos técnicos"`:** Mostró métricas reales en vivo de `GET /api/v1/audio/diagnostics`.

### 6.2 Vista `MUSICIAN`
- Marcadores visibles: `"Convierte tu canción en material musical"`, `"Subir archivo musical"`, `"Utilizar un enlace de canción"`, `"Biblioteca de canciones"`.
- Marcadores estrictamente ausentes del DOM: `"Diagnósticos técnicos"`, `"Revisar música"`, `WS-AUDIO`, `DSP`, `DEMUCS`, `NOT_GENERATABLE` y `REVIEW_REQUIRED`.

---

## 7. Capturas de Pantalla Verificadas

1. **Centro de Conversión GATE 8 (`SUPER_ADMIN`):**  
   ![Centro de Conversión GATE 8](screenshots/gate8_superadmin_conversion_center.png)
2. **Referencia Conforme de YouTube (`youtube-nocookie` sin extracción de audio):**  
   ![Vista previa conforme de YouTube](screenshots/gate8_youtube_compliant_preview.png)
3. **Mensaje Amigable ante Enlace Inseguro (`http://127.0.0.1/test.mp3`):**  
   ![Mensaje amigable ante enlace inseguro](screenshots/gate8_direct_link_friendly_error.png)
4. **Panel Exclusivo de Diagnósticos Técnicos (`SUPER_ADMIN`):**  
   ![Panel técnico de Super Administrador](screenshots/gate8_superadmin_diagnostics.png)
5. **Vista Limpia de Músico (`MUSICIAN`, sin diagnósticos ni revisión):**  
   ![Vista limpia para Músico](screenshots/gate8_musician_view_no_diagnostics.png)

---

## 8. Observaciones Finales y Recomendación de Recarga

- **Recomendación para el navegador del Propietario del Proyecto:** Si la pestaña abierta previamente en `http://localhost:5173` conservaba caché del Service Worker `/sw.js` o módulos antiguos de Vite, ejecutar una recarga dura (`Ctrl + F5` o `Ctrl + Shift + R`) para que cargue inmediatamente la nueva interfaz GATE 8 sin artefactos en caché.
- **Estado de cuentas temporales usadas en validación Chrome:** Se utilizaron únicamente cuentas temporales dedicadas (`validacion.superadmin@bethesda.org` y `validacion.musico@bethesda.org`), las cuales quedaron en estado `SUSPENDED` al finalizar sin modificar `admin@bethesda.org` ni canciones oficiales aprobadas.
- **Gobernanza:** Los servidores de desarrollo GATE 8 quedan activos en `:3001` y `:5173`. **PR #15** permanece abierto sin fusionar y la aceptación manual del Propietario del Proyecto sigue pendiente.
