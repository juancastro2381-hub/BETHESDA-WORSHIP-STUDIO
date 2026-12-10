# Integración con el Atril Digital — GATE 8

**Componentes clave:**
- `frontend/src/components/workspace/MusicalWorkspace.tsx`
- `frontend/src/components/conversion/ConversionCenterWorkspace.tsx`
- `backend/src/application/audio-transcription-service.ts`

---

## 1. Flujo Completo Hasta el Atril Digital

1. Al concluir la conversión automática en `AudioTranscriptionService`, `prepareDraftContainerForStand()` actualiza de forma segura la versión en borrador (`DRAFT`) de `song_versions` (sin modificar ninguna canción `APPROVED` ni versiones históricas aprobadas).
2. Cuando un revisor edita la canción en `MusicalReviewPanel` o aprueba la versión (`POST /audio/:id/drafts/:proposalId/approve`), la versión resultante queda lista y persistida en PostgreSQL (`songs` + `song_versions` + `song_sources`).
3. Al pulsar **"📖 Abrir en Atril Digital"** desde el Centro de Conversión o desde la Biblioteca (`MusicalLibraryPanel`):
   - `handleOpenPersistedSongInStand` invalida cualquier entrada previa en `songCacheRef` (`songCacheRef.current.delete(songId)`) para garantizar la carga fresca desde servidor sin datos obsoletos.
   - Carga `CanonicalMusicPayload` persistido e invoca `resolveReadingFormatForSong(...)` sobre el instrumento activo, seleccionando automáticamente el primer formato legible realmente disponible (**Partitura**, **Cifrado de acordes / con Letra**, **Tablatura** o **Letra Sola**) sin caer en pantallas en blanco ni obras de demostración.

---

## 2. Preservación de Controles de Lectura y Manejo de Errores

- Se mantienen íntegros selección de instrumento (`availableInstruments`), transposición, cejilla (capo), cifrado americano/latino, selección de versiones históricas y **Autoscroll** confinado al contenedor `.workspace-viewport-area` (`viewportRef`).
- Si ocurre algún fallo al recuperar el artefacto persistido, el atril muestra una alerta clara en español (`standLoadError`) con opciones para reintentar o regresar al convertidor, preservando siempre el archivo fuente y el borrador en base de datos.
