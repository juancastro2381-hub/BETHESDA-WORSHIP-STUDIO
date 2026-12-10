# Informe Objetivo de Calidad y Precisión Musical — Bethesda Worship Studio

**Proyecto:** Bethesda Worship Studio  
**Motor evaluado:** `workers/audio_worker` (`ws-audio-02-v2.0`, Demucs `htdemucs_6s` + Spotify Basic Pitch `nmp.onnx` + `librosa` CQT/Viterbi HMM + detector espectral de batería)  
**Criterio:** Honestidad epistémica estricta (cero afirmaciones de 100% precisión sin evidencia objetiva)

---

## 1. Caso de Prueba Real 1 — `El Dios de Lo Imposible.mp3`

1. **Fuente original:** `C:\Users\juanc\Downloads\El Dios de Lo Imposible.mp3` (`6,682,677` bytes, `278.371 s`, MP3 estéreo `44.1 kHz`).
2. **Resultado real de procesamiento:** `ANALYSIS_COMPLETED` en `507.48 s` (CPU portátil, modo separación completa `htdemucs_6s`). Clipping: `0`; silencio: `0.002`.
3. **Información musical detectada:**
   - **Tempo:** `129 BPM` (`129.2` exacto; confianza `0.94`).
   - **Tonalidad y compás:** `G MAJOR` (confianza `0.618`), compás `4/4` (confianza `0.907`).
   - **Compases / Acordes / Secciones:** `151` compases, `166` acordes (`['G', 'G', 'Em', 'Em', 'C', 'C', 'D', 'D', 'G', 'G', 'Em', 'Em']`), `14` secciones detectadas por novedad acústica (`Intro` 1..8, `Verso 1..4`, `Coro`, etc.).
4. **Formatos e instrumentos generados (`6` pistas reales):**
   - `Voz Principal` (`VOCALS`): `945` eventos, confianza `0.752` (`DETECTED`)
   - `Guitarra` (`GUITAR`): `2,541` eventos, confianza `0.655` (`DETECTED`)
   - `Piano / Teclado` (`KEYS`): `929` eventos, confianza `0.473` (`ESTIMATED`)
   - `Bajo Eléctrico` (`BASS`): `1,133` eventos, confianza `0.726` (`DETECTED`)
   - `Otros Instrumentos` (`OTHER`): `2,066` eventos, confianza `0.539` (`ESTIMATED`)
   - `Batería / Percusión` (`DRUMS`): `1,755` golpes canal 10 (`isPercussion: true`), confianza `0.845` (`DETECTED`)
   - **Letra Sola (`LYRICS_ONLY`):** `generatable: false` (con `enableLyricsAsr=False`, el sistema **no inventa letra**).
5. **Comparación objetiva contra referencia MIDI externa (`El_Dios_de_Lo_Imposible_converted_by_jukeblocks.mid`):**
   - El archivo externo contiene `3,139` eventos `note_on` repartidos en apenas `2` pistas genéricas a tempo fijo predeterminado `120.0 BPM` (`ticksPerBeat: 220`, duración `276.486 s`).
   - Nuestro motor local identifica con mayor fidelidad el tempo real cercano (`129.2 BPM` vs `120.0` genérico), progresión armónica `I–vi–IV–V` (`G–Em–C–D`) y separa **6 partes instrumentales** (`Voz`, `Guitarra`, `Piano`, `Bajo`, `Otros`, `Batería`) en lugar de colapsar todo en 2 pistas.
6. **Confianza e incertidumbre:** Confianza global `0.731`; `harmony: 0.583`, `melodyAndNotes: 0.665`. Se reportaron explícitamente `111` compases con incertidumbre armónica moderada por densidad de mezcla en vivo/reverberación.
7. **Correcciones humanas soportadas:** Desde **Revisar música** el líder puede ajustar compases ambiguos, renombrar secciones (`Coro Principal`), confirmar tonalidad/BPM e introducir la letra verificada.
8. **Resultado en el Atril Digital:** El músico selecciona libremente **Voz**, **Guitarra**, **Piano**, **Bajo** o **Batería** y visualiza su parte filtrada o el cifrado armónico sin fabricación.

---

## 2. Caso de Prueba Real 2 — `El Señor Esta en Este Lugar.mp3`

1. **Fuente original:** `C:\Users\juanc\Downloads\El Señor Esta en Este Lugar.mp3` (`8,532,773` bytes, `355.451 s`).
2. **Resultado real de procesamiento:** `ANALYSIS_COMPLETED` en `548.52 s` (`htdemucs_6s`). Clipping leve detectado: `9` muestras; silencio: `0.001`.
3. **Información musical detectada:**
   - **Tempo:** `70 BPM` (`69.84` exacto; confianza `0.94`).
   - **Tonalidad y compás:** `Em NATURAL_MINOR` (`keyConfidence: 0.905`), `4/4` (`meterConfidence: 0.95`).
   - **Compases / Acordes / Secciones:** `104` compases, `166` acordes (inicio en tónica menor `Em`), `8` secciones (`Verso 1..5`, `Coro`, `Coro 2`, `Final`).
4. **Pistas generadas (`6` pistas reales):**
   - `Voz Principal`: `718` eventos (`0.696`, `DETECTED`)
   - `Guitarra`: `2,310` eventos (`0.532`, `ESTIMATED`)
   - `Piano / Teclado`: `1,387` eventos (`0.519`, `ESTIMATED`)
   - `Bajo Eléctrico`: `981` eventos (`0.712`, `DETECTED`)
   - `Otros Instrumentos`: `2,020` eventos (`0.605`, `ESTIMATED`)
   - `Batería / Percusión`: `2,712` eventos canal 10 (`0.867`, `DETECTED`)
5. **Confianza e incertidumbre:** Confianza global `0.843` (`harmony: 0.647`, `melodyAndNotes: 0.655`), `41` compases marcados en `lowConfidenceMeasures` para revisión rápida. `LYRICS_ONLY.generatable: false` (cero letras fabricadas).

---

## 3. Discrepancias y Limitaciones Conocidas (Honestidad Técnica)

1. La transcripción polifónica desde mezclas maestras (con reverberación y coros doblados) conserva bleed armónico parcial entre `guitar`, `piano` y `other`; por ello se etiquetan como `DETECTED` o `ESTIMATED` y requieren confirmación humana para publicación oficial (`APPROVED`).
2. `El Señor Esta en Este Lugar.mp3` presentó `9` muestras con clipping en la fuente original; el motor lo reporta honestamente en `qualityReport`.
3. La captura automática de letra cantada (`faster-whisper`) es opcional y siempre borrador (`AI_ASR_DRAFT`): no sustituye la transcripción verificada de letra en mezclas con acompañamiento denso.
