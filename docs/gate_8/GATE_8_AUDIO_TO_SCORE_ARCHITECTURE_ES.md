# Arquitectura de Procesamiento Audio-a-Partitura y Optimización de Recursos — GATE 8

**Proyecto:** Bethesda Worship Studio  
**Motor reutilizado:** `workers/audio_worker` + `AudioTranscriptionService` (`@bethesda/music-core`)  
**Filosofía:** Procesamiento 100% local, open-source, reutilización de pesos locales y cero servicios comerciales pagos.

---

## 1. Cadena Unificada de Procesamiento Local

La arquitectura preserva el daemon Python persistente (`workers/audio_worker/main.py --daemon`) comunicado por líneas JSON sobre `stdin/stdout` a través de `PythonAudioWorkerBridge`:
1. Validación binaria fail-closed compartida (`inspectAudioSignature` en TypeScript y `signature_inspector.py` en Python).
2. Preservación inmutable del archivo original con verificación `SHA-256` en almacenamiento privado local.
3. Cola FIFO acotada (`MAX_CONCURRENT_AUDIO_JOBS`) en `AudioTranscriptionService`.
4. Separación de fuentes local opcional/automática con Demucs (`htdemucs_6s`, pesos cacheados en memoria `_DEMUCS_MODEL_CACHE` y soporte offline con `AUDIO_WORKER_LOCAL_ONLY=1` y `HF_HUB_OFFLINE=1`).
5. Transcripción polifónica por pista mediante Spotify Basic Pitch (`nmp.onnx`), detector espectral de percusión y análisis armónico/rítmico (`librosa` CQT/Viterbi).
6. Construcción única de `CanonicalMusicPayload` y serialización round-trip validada a ChordPro, MusicXML, MIDI y Tablatura.

---

## 2. Disponibilidad Honesta por Formato (`FormatAvailabilityStatus`)

Cada formato objetivo informa su estado real mediante `availabilityStatus`, traducido en interfaz mediante `mapAvailabilityToSpanishBadge` sin mostrar identificadores técnicos:

| Estado Interno (`availabilityStatus`) | Condición Objetiva | Presentación al Músico |
| :--- | :--- | :--- |
| `GENERATED` | Evidencia suficiente + validación round-trip superada + letra verificada (cuando aplica). | *Disponible para usar* (descargable y legible). |
| `GENERATED_REQUIRES_REVIEW` | Material generado con incertidumbre armónica/melódica moderada. | *Listo (revisión sugerida)*. |
| `PARTIALLY_GENERATED` | Ejemplo: progresión armónica sin letra verificada (`CHORD_PRO`) o guion armónico sin notas individuales (`MUSIC_XML`). | *Material parcial (armónico / sin letra)*. |
| `NOT_GENERATABLE` | Sin notas melódicas verificables (`MIDI`/`TABLATURE`) o sin letra confirmada (`LYRICS_ONLY`). | *No disponible para esta grabación* (botón de descarga oculto). |

---

## 3. Resiliencia ante Reinicios del Servidor

- Al iniciar el servidor (`backend/src/server.ts`), `AudioTranscriptionService.recoverInterruptedAudioJobs()` detecta trabajos `AUDIO_TRANSCRIPTION` que permanecían en `PENDING` o `PROCESSING` sin controlador activo en memoria tras un corte o reinicio.
- Los marca de forma segura como `FAILED` con código `WORKER_RESTART_INTERRUPTED` y mensaje amigable para que el músico pueda usar **Reintentar** (`POST /api/v1/audio/jobs/:jobId/retry`) sin volver a subir el audio ni corromper canciones previas.

---

## 4. Optimización para Una Sola Iglesia y Hardware Observado

- **Concurrencia controlada:** Cola FIFO con límite por defecto `1` trabajo simultáneo en CPU para evitar saturación de RAM/CPU.
- **Reutilización de daemon y caché:** Evita recargar PyTorch/Demucs/ONNX en cada canción, reduciendo la duración en `El Dios de Lo Imposible.mp3` (`278.371 s`) de ~507 s (arranque en frío) a **`156.64 s` (`~2.6 min`)** en corrida cálida local dentro de la batería de integración en CPU portátil.
- **Hardware mínimo recomendado:** CPU x64 de 4+ núcleos, 8 GB RAM (16 GB recomendado para `htdemucs_6s` simultáneo con otros servicios), 2 GB libres en caché de modelos locales y PostgreSQL 16+.
