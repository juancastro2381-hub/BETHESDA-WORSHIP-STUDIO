# Arquitectura de Producto y Experiencia de Usuario — GATE 8

**Proyecto:** Bethesda Worship Studio  
**Rama:** `feat/gate-8-intuitive-conversion-experience`  
**Idioma de interfaz:** Español (para músicos de una sola iglesia sin conocimientos técnicos)

---

## 1. Principio Central de Producto

El músico aporta una canción (archivo musical o enlace autorizado) y Worship Studio prepara de forma automática los materiales legibles disponibles para el Atril Digital, ocultando completamente cualquier complejidad de procesamiento acústico, motores internos o bases de datos.

---

## 2. Rediseño del Centro de Conversión (`ConversionCenterWorkspace.tsx`)

### 2.1 Encabezado y Flujo Principal en Dos Opciones Claras
- **Título principal:** *"Convierte tu canción en material musical"*
- **Subtítulo:** *"Sube una canción o proporciona un enlace autorizado. Worship Studio preparará automáticamente el material disponible para tus músicos."*
- **Opción A — Subir archivo musical:**
  - Selector y zona arrastrable conectada directamente al registro centralizado `SUPPORTED_FORMAT_REGISTRY` (`@bethesda/music-core/ingestion`): MP3, WAV, M4A, FLAC, OGG, MIDI, MusicXML, ChordPro/PRO/CRD, TAB, TXT, PDF e imágenes.
  - Al seleccionar un archivo se muestra una ficha previa limpia con: nombre, tamaño (`formatFileSizeSpanish`), duración estimada cuando está disponible (`probeAudioFileDurationSeconds`), acciones **"Cambiar archivo"**, **"Quitar"** y botón primario **"Convertir canción"** con prevención de envíos duplicados y deduplicación por `SHA-256`.
- **Opción B — Utilizar un enlace de canción (`AuthorizedLinkInputPanel.tsx`):**
  - Campo único amigable que distingue automáticamente enlaces de YouTube frente a enlaces HTTPS directos de audio autorizado.

### 2.2 Progreso Amigable en 6 Etapas Reales (`friendly-status-mapper.ts`)
El músico visualiza únicamente etapas claras impulsadas por eventos reales de `background_jobs` (sin porcentajes inventados):
1. *Recibiendo tu canción*
2. *Preparando el material musical*
3. *Identificando acordes, ritmo e instrumentos*
4. *Organizando los formatos musicales*
5. *Preparando tu atril digital*
6. *Tu material musical está listo*

- El estado persiste en `sessionStorage` + `GET /api/v1/audio/jobs` tras recargar el navegador (`F5`).
- Ofrece botones claros para cancelar (`Cancelar procesamiento`), reintentar (`Intentar nuevamente`) y abrir directamente en el atril (`📖 Abrir en Atril Digital`).

---

## 3. Separación de Experiencias por Rol (RBAC)

| Rol | Vista y Capacidades Permitidas | Restricciones Aplicadas |
| :--- | :--- | :--- |
| **`MUSICIAN`** | Subir audio (`POST /audio/auto-convert`), usar enlaces autorizados, ver progreso de sus trabajos, abrir canciones listas en Atril Digital. | No aprueba versiones oficiales (`403`), no accede a revisión ni a diagnósticos técnicos (`403`), no lee trabajos privados ajenos (`403`). |
| **`WORSHIP_LEADER` / `ADMIN`** | Todas las capacidades de músico más pestaña `✏️ Revisar música` (`MusicalReviewPanel`) para editar acordes, tempo, tonalidad, secciones, letra y aprobar/rechazar versiones. | Sin acceso al panel técnico exclusivo de Super Administrador (`GET /audio/diagnostics` responde `403`). |
| **`SUPER_ADMIN`** | Acceso completo más pestaña dedicada `🛠️ Diagnósticos técnicos` (`SuperAdminDiagnosticsPanel`). | Protegido en servidor por verificación explícita de rol `SUPER_ADMIN`. |
| **`VIEWER`** | Solo lectura de biblioteca autorizada y Atril Digital. | Bloqueado (`403`) en carga de archivos y registro de enlaces. |
