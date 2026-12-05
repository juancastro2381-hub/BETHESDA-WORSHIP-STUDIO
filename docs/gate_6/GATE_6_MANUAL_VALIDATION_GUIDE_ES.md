# GATE 6 — Guía de Validación Manual para el Propietario del Proyecto

**Proyecto:** Bethesda Worship Studio  
**Rama / Worktree:** `feat/gate-6-universal-ingestion-audio-to-score` (`C:\dev\bws-wt\gate6`)  
**Idioma:** Español (Guía operativa de aceptación manual)

---

## 1. Requisitos Previos y Arranque Local

Antes de comenzar las pruebas manuales en el navegador:

1. **Verificar PostgreSQL activo** en `127.0.0.1:5432` y un archivo `backend/.env` válido en el worktree (con `PYTHON_WORKER_BIN` apuntando al entorno virtual local `C:\dev\bws-wt\gate6\workers\audio_worker\.venv\Scripts\python.exe`).
2. **Aplicar la migración aditiva `0022` sobre la base de desarrollo** (no afecta datos existentes; solo agrega columnas e índices nullable en `omr_proposals` y `audio_assets`):
   ```powershell
   cd C:\dev\bws-wt\gate6\backend
   npm run migrate
   ```
3. **Compilar paquetes y arrancar Backend (`:3001`) + Frontend (`:5173`)** en dos terminales PowerShell:
   ```powershell
   # Terminal 1 — Backend API (http://localhost:3001)
   cd C:\dev\bws-wt\gate6
   npm run dev:backend
   ```
   ```powershell
   # Terminal 2 — Frontend Vite (http://localhost:5173)
   cd C:\dev\bws-wt\gate6
   npm run dev:frontend
   ```
4. Abrir en el navegador: **http://localhost:5173** e iniciar sesión con una cuenta con permisos de creación/edición (ej. `WORSHIP_LEADER` o `ADMIN`).

---

## 2. Escenarios de Validación Paso a Paso

### Prueba 1 — Ingesta Directa de Archivo MIDI (`.mid`)
- **Archivo sugerido:** `C:\Users\juanc\Downloads\El_Dios_de_Lo_Imposible_converted_by_jukeblocks.mid`
- **Pasos:**
  1. Ir al cargador de archivos (**Importar Partitura / Fuente Musical**) o al **Centro de Conversión**.
  2. Seleccionar o arrastrar el archivo `.mid`.
- **Resultado esperado:**
  - NO debe aparecer `UNSUPPORTED_FORMAT` ni caracteres corruptos.
  - Debe detectarse como **MIDI Estándar (`.mid`)**.
  - Al abrir en el **Atril Digital**, deben visualizarse compases, armadura, tempo/métrica y notas reales.

### Prueba 2 — Ingesta de Tablatura ASCII (`.tab`) y Letra Plana (`.txt`)
- **Archivos sugeridos:**
  - `Tu_Luz_Me_Guiara_Guitarra.tab`
  - `Tu_Luz_Me_Guiara_Letra.txt`
- **Pasos:**
  1. Subir `.tab` en el cargador y abrir en el Atril.
  2. Repetir con `.txt` en el cargador y en el Centro de Conversión.
- **Resultado esperado:**
  - `.tab`: Se acepta sin errores `"Fase 2B"` obsoletos y se abre en modo **Tablatura** conservando trastes/cuerdas sin inventar figuras rítmicas falsas.
  - `.txt`: Se detecta como **Letra en texto plano** (`TXT_LYRICS`), se visualiza en el modo **Letra Sola** con las estrofas íntegras, y NO intenta renderizarse falsamente como tablatura ni partitura inventada.

### Prueba 3 — Partitura Multi-Instrumento MusicXML (`.musicxml`) y Modos del Atril
- **Archivo sugerido:** `Tu_Luz_Me_Guiara.musicxml`
- **Pasos:**
  1. Importar el archivo `.musicxml` y abrirlo en el **Atril Digital**.
  2. Cambiar entre los instrumentos disponibles en el selector rápido (**Voz / Melodía**, **Piano**, **Guitarra**, **Bajo**, **Batería** si existen en el documento).
  3. Alternar entre los 4 modos de lectura: **Partitura**, **Cifrado con Letra**, **Letra Sola**, **Tablatura**.
- **Resultado esperado:**
  - Cada instrumento muestra únicamente su parte correspondiente (sin mezclar notas de batería en instrumentos melódicos ni perder partes secundarias).
  - En **Bajo** y **Guitarra**, las pastillas rápidas del selector responden correctamente y la tablatura proyecta sus cuerdas/trastes reales.

### Prueba 4 — Documento Visual PDF / Imagen y Autoscroll (Honestidad OMR)
- **Pasos:**
  1. Subir un archivo `.pdf` de partitura (o imagen `.png`/`.jpg`).
  2. Verificar el mensaje mostrado sobre extracción simbólica y activar el **Autoscroll** en modo continuo.
- **Resultado esperado:**
  - La aplicación explica de forma transparente que el archivo se preserva como **Atril Visual** y que el reconocimiento óptico automático completo (OMR desde PDF/imagen) está diferido — sin simular notas ni prometer conversión falsa.
  - El contenedor del PDF permite desplazamiento suave y el control de autoscroll avanza sin detenerse inmediatamente por altura cero.

### Prueba 5 — Conversión Real de MP3 a Múltiples Instrumentos y Entrega al Atril
- **Archivo sugerido:** `C:\Users\juanc\Downloads\El Dios de Lo Imposible.mp3` (`4m 38s`, stereo `44.1 kHz`)
- **Pasos:**
  1. En el **Centro de Conversión** (autenticado como Líder/Admin), seleccionar **Audio -> Transcripción Asistida** y cargar `El Dios de Lo Imposible.mp3`.
  2. Iniciar el análisis asíncrono (`ANALYZE`) y observar el progreso por etapas en español (`En cola` -> `Separando pistas con Demucs` -> `Transcribiendo notas` -> `Listo para revisión`).
  3. Inspeccionar el reporte de calidad (`qualityReport`), las pistas extraídas (`Voz`, `Guitarra`, `Piano`, `Bajo`, `Otros`, `Batería`), la tonalidad detectada (`G MAJOR`), el tempo (`~129 BPM`) y la secuencia armónica.
  4. Revisar/editar compases si se desea, aprobar la transcripción o hacer clic en **"Abrir en Atril Digital"**.
  5. Exportar también un **MIDI (`.mid`)** y un **MusicXML (`.musicxml`)** desde la propuesta aprobada/lista.
- **Resultado esperado:**
  - El flujo muestra progreso real sin bloquear la pestaña del navegador ni arrojar timeout a los 90s.
  - Se muestran las pistas separadas reales con advertencia honesta de **borrador asistido por IA (requiere revisión humana)**.
  - Sin ASR habilitado o sin voz confirmada, **Letra Sola** se marca honestamente como no generada automáticamente (cero letras inventadas).
  - **"Abrir en Atril Digital"** hidrata el modelo canónico completo del servidor y permite cambiar de instrumento y modo de lectura en pantalla.
  - Los archivos `.mid` y `.musicxml` descargados son válidos y reimportables en la propia aplicación o en editores externos (MuseScore, DAWs).

### Prueba 6 — Verificación de Permisos y Seguridad Básica (RBAC)
- **Pasos:**
  1. Probar iniciar sesión con un rol de solo lectura (`VIEWER`) o músico estándar (`MUSICIAN`) y entrar al Centro de Conversión.
- **Resultado esperado:**
  - `VIEWER` tiene bloqueados los botones de subida/análisis/aprobación destructiva.
  - `MUSICIAN` no puede aprobar ni publicar borradores ajenos (`403 Forbidden`).

---

## 3. Lista de Verificación de Aceptación Final

| Verificación | Estado actual antes de su prueba manual | Confirmación manual (`OK` / `Observación`) |
| :--- | :--- | :--- |
| 1. Ingesta `.mid` sin `UNSUPPORTED_FORMAT` | `AUTOMATED TESTED` | `[ ]` |
| 2. Ingesta `.tab` y `.txt` con discriminación limpia | `AUTOMATED TESTED` | `[ ]` |
| 3. Partitura Multi-Parte y Selector de Instrumentos en Atril | `AUTOMATED TESTED` | `[ ]` |
| 4. PDF Visual con mensaje honesto + Autoscroll funcional | `AUTOMATED TESTED` | `[ ]` |
| 5. MP3 `El Dios de Lo Imposible.mp3` -> 6 pistas -> Atril Digital | `AUTOMATED TESTED` (Worker + API E2E) | `[ ]` |
| 6. Descarga de `.mid` y `.musicxml` válidos desde conversión | `AUTOMATED TESTED` | `[ ]` |
