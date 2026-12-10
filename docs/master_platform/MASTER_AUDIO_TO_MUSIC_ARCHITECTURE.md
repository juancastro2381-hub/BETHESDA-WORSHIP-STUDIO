# Arquitectura Integral de Conversión de Audio a Música — Bethesda Worship Studio

**Proyecto:** Bethesda Worship Studio  
**Rama de trabajo:** `feat/master-automated-audio-to-music-platform`  
**Base verificada:** `17f29e03dc0875ab11193f839d97d5344e1479e3` (`feat/gate-6-universal-ingestion-audio-to-score`)  
**Modelo operativo:** Monolito modular de iglesia única · Procesamiento 100% local y gratuito  
**Idioma de interfaz:** Español

---

## 1. Visión Arquitectónica General

Bethesda Worship Studio está diseñado para servir a los músicos de una sola iglesia con cero costos de APIs comerciales externas, privacidad completa sobre grabaciones locales y una experiencia tan simple como **"Subir la canción, dejar que Worship Studio trabaje y abrir el resultado en el Atril Digital"**.

La plataforma mantiene la separación estricta de tres workspaces npm (`@bethesda/music-core`, `@bethesda/backend`, `@bethesda/frontend`) y un worker local aislado en Python (`workers/audio_worker`):

```
[Músico en Navegador (React + Vite)]
   │  Arrastra MP3 / WAV / M4A / FLAC / OGG / MIDI / MusicXML / ChordPro / TAB / TXT / PDF / Imagen
   ▼
[POST /api/v1/audio/auto-convert (Multipart / Base64) + Auth RBAC]
   │  1. Validación binaria fail-closed (inspectAudioSignature / validateAudioBuffer)
   │  2. Checksum SHA-256 + deduplicación de clics repetidos en jobs activos
   │  3. Contenedor DRAFT automático + preservación inmutable en almacenamiento local privado
   │  4. Cola FIFO acotada (MAX_CONCURRENT_AUDIO_JOBS=1..2) + background_jobs persistente
   ▼
[PythonAudioWorkerBridge (Daemon persistente --daemon + entorno allowlist sin secretos)]
   │  Reutiliza pesos locales en memoria:
   │  - Demucs htdemucs_6s (MIT) -> 6 pistas (vocals, drums, bass, guitar, piano, other)
   │  - Spotify Basic Pitch nmp.onnx (Apache-2.0) -> transcripción polifónica por pista
   │  - librosa CQT + Viterbi HMM + Beat Tracking -> BPM, tonalidad, compás, acordes e inversiones
   │  - Detector espectral de percusión -> Batería Canal 10 GM (isPercussion: true)
   │  - faster-whisper opcional (MIT) -> Borrador de letra (AI_ASR_DRAFT, requiere revisión)
   ▼
[CanonicalMusicPayload + Materialización automática de borrador en Atril]
   │  Genera formatos reales según evidencia (Cero Fabricación):
   │  Partitura · Cifrado con Letra / Cifrado armónico · Letra Sola · Tablatura · MIDI · MusicXML
   ▼
[Atril Digital / Biblioteca de Canciones / Revisión Musical Humana]
```

---

## 2. Capas del Sistema y Contratos Preservados

1. **`@bethesda/music-core` (Dominio Puro — Cero Dependencias de Node/DOM):**
   - Registro autoritativo `SUPPORTED_FORMAT_REGISTRY`, `IngestionValidator`, `FormatCapabilitiesEvaluator`.
   - `CanonicalMusicPayload`, `Measure`, `Voice`, `Note`, `Rest`, `ChordEvent`, `LyricSyllable`, `InstrumentTrack`, `TemporalValidator`, `MidiExportGatekeeper`.
   - Importadores (`MidiImporter`, `MusicXmlImporter`, `ChordProImporter`, `AsciiTabImporter`, `TxtLyricsImporter`) y serializadores (`CanonicalToMusicXmlSerializer`, `CanonicalToMidiSerializer`, `CanonicalToChordProSerializer`, `CanonicalToTablatureSerializer`, `CanonicalToLyricsSerializer`).
   - Proyección filtrada por pista e instrumento (`ProjectionService`, `InstrumentRegistry`, `StandFormatCapabilityResolver`).

2. **`@bethesda/backend` (Fastify + Drizzle ORM + PostgreSQL 18):**
   - Orquestación automática en 1 paso (`AudioTranscriptionService.autoConvertAudioUpload`), mapeo de 6 etapas amigables (`FRIENDLY_AUDIO_STAGES`), reintento/cancelación persistente (`retryAudioJob`, `cancelAudioJob`, `listAudioJobs`), resumen de biblioteca (`getMusicLibrarySummary`), preparación automática de borradores no aprobados para el Atril (`prepareDraftContainerForStand`) e historial inmutable `omr_audit_history`.
   - Protección absoluta de canciones aprobadas: jamás se sobrescribe una canción con `status === 'APPROVED'` sin revisión y publicación explícita (`approveAndPublishDraft`).

3. **`workers/audio_worker` (Python 3.14 Local):**
   - Modo subproceso puntual y modo daemon persistente (`--daemon` + comando `SHUTDOWN`) con caché en memoria `_DEMUCS_MODEL_CACHE`, soporte `AUDIO_WORKER_LOCAL_ONLY=1` y decodificación segura mediante binario local `imageio-ffmpeg`.

4. **`@bethesda/frontend` (React 19 + OSMD + AlphaTab + DOM LeadSheet):**
   - `ConversionCenterWorkspace` rediseñado para músicos sin jerga técnica (`Convierte tu canción en material musical`), `friendly-status-mapper.ts`, `MusicalLibraryPanel.tsx`, `MusicalReviewPanel.tsx`, recuperación automática tras recargar la página y panel técnico `DiagnosticPanel` oculto salvo rol administrativo.
