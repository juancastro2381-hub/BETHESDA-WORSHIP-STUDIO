# Pipeline Local de Procesamiento de Audio a Música

**Proyecto:** Bethesda Worship Studio  
**Ubicación:** `workers/audio_worker/` + `backend/src/infrastructure/python-worker/python-audio-worker-bridge.ts`

---

## 1. Etapas Técnicas Internas (Ocultas al Músico) vs Etapas Amigables en Español

El sistema ejecuta el pipeline completo de extracción y materialización en segundo plano y traduce el avance hacia 6 estados comprensibles:

| Etapa Amigable (UI en Español) | Rango (%) | Procesamiento Interno Ejecutado |
| :--- | :---: | :--- |
| 1. `Recibiendo tu canción` | 0 – 10 | Validación de firma binaria, hash SHA-256, preservación privada y encolamiento FIFO |
| 2. `Analizando la música` | 11 – 34 | Decodificación estéreo 44.1 kHz mediante `imageio-ffmpeg` aislado, clipping/silencio, BPM y pulso (`librosa.beat`) |
| 3. `Identificando instrumentos y acordes` | 35 – 74 | Separación de fuentes con Demucs `htdemucs_6s`, croma CQT, Viterbi HMM (tríadas, 7mas, sus, inversiones) y detección de secciones |
| 4. `Preparando partituras y cifrados` | 75 – 88 | Transcripción polifónica ONNX con Basic Pitch (`nmp.onnx`), detector espectral de batería (canal 10) y construcción de `CanonicalMusicPayload` |
| 5. `Organizando el material para el atril` | 89 – 99 | Generación multi-parte MusicXML, SMF MIDI con validación round-trip, ChordPro, Tablatura, reporte de calidad y preparación del borrador para el Atril |
| 6. `Tu material musical está listo` | 100 | Persistencia transaccional en PostgreSQL (`omr_proposals`, `omr_audit_history`, `song_versions`, `background_jobs`) |

---

## 2. Stack Open-Source Local y Gestión de Recursos

| Componente | Tecnología Verificada | Licencia | Optimización de Iglesia Única |
| :--- | :--- | :---: | :--- |
| Separación multi-instrumento | `demucs 4.1.0` (`htdemucs_6s` / respaldo `htdemucs`) + `torch 2.15.0` | MIT / BSD-3 | Caché de modelo en memoria `_DEMUCS_MODEL_CACHE`; hilos CPU acotados (`<=6`); bandera `AUDIO_WORKER_LOCAL_ONLY=1` |
| Transcripción polifónica neural | Spotify Basic Pitch `nmp.onnx` sobre `onnxruntime 1.32.0` | Apache-2.0 / MIT | Sesión ONNX reutilizada en caché; ventanas solapadas por lotes de 16 para acotar RAM |
| Análisis armónico y rítmico | `librosa 1.0.1`, `scipy 1.18.1`, `numpy 2.5.5`, `soundfile 0.14.0` | ISC / BSD-3 | Decodificación directa sin descargas; cota de duración (`420s`) y medidas |
| Batería y percusión | Detector espectral multibanda (`percussion_transcriber.py`) | Interno / BSD | Bombo (MIDI 36), tarola (MIDI 38), hi-hat (MIDI 42) en canal MIDI 9 |
| Letra vocal opcional | `faster-whisper 1.2.1` + `ctranslate2 4.9.2` (solo pista `vocals`) | MIT | Desactivado por defecto; marcado `AI_ASR_DRAFT` con revisión humana |
| Ciclo de vida y concurrencia | `PythonAudioWorkerBridge --daemon` + cola FIFO en `AudioTranscriptionService` | Interno | Máx. `1` trabajo simultáneo (`MAX_CONCURRENT_AUDIO_JOBS`, configurable `1..2`), TTL inactivo y cancelación por `AbortSignal` |
