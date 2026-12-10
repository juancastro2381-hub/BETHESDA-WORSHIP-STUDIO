# Modelo Musical Canónico Compartido — Bethesda Worship Studio

**Proyecto:** Bethesda Worship Studio  
**Ubicación fuente:** `packages/music-core/src/canonical-model/`  
**Resolución temporal canónica:** `CANONICAL_TPQN = 480` ticks por negra

---

## 1. Fuente Única de Verdad (`CanonicalMusicPayload`)

Todos los flujos de entrada (audio transcrito, `.mid`, `.musicxml`, `.chordpro`, `.tab`, `.txt`, o edición humana) convergen en un único objeto `CanonicalMusicPayload` antes de proyectar el Atril Digital o exportar `.musicxml`, `.mid`, `.cho` o `.tab`.

### Entidades Principales Presenvadas
- **`Timeline` y `TempoMap`:** Resolución fija `480 TPQN`, eventos de tempo (`TempoEvent`) y duración total en ticks.
- **`Section`:** Secciones estructurales (`INTRO`, `VERSE`, `PRE_CHORUS`, `CHORUS`, `BRIDGE`, `INSTRUMENTAL`, `INTERLUDE`, `TAG`, `OUTRO`, `CUSTOM`) con compás inicial y conteo.
- **`Measure`:** Compases secuenciales `1..N` con `timeSignature`, `keySignature`, `voices[]`, `chords[]` y `lyrics[]`.
- **`Voice`, `Note`, `Rest`:** Voces independientes por instrumento; notas simultáneas agrupadas mediante `chordId` con intervalos vacíos cubiertos por `Rest` explícitos para satisfacer `TemporalValidator` y `MidiExportGatekeeper`.
- **`ChordEvent`:** Acorde estructurado (`Chord`) con procedencia epistémica explícita: `'DETECTED'`, `'ESTIMATED'`, `'AMBIGUOUS'` o `'HUMAN_VERIFIED'`.
- **`InstrumentTrack`:** Pista instrumental con `id`, `name`, `family` (`VOCALS`, `GUITAR`, `BASS`, `KEYS`, `DRUMS`, `OTHER`), `voiceIds[]`, `clef` (`TREBLE`, `BASS`, `PERCUSSION`), `isPercussion` y `channel` (`9` para canal 10 MIDI de batería).
- **`metadata`:** Proveniencia completa (`isAudioDerived`, `isVisualOnly`, `sourceAudioAssetId`, `sourceAudioSha256`, `autoPreparedForStand`, `needsHumanReview`, `unalignedLyrics`).

---

## 2. Regla de Cero Fabricación y Procedencia

1. **Silencios y confianza insuficiente:** Nunca se rellenan notas o acordes sintéticos para simular una partitura completa.
2. **Diferenciación entre formatos derivados:**
   - Una progresión armónica sin melodía individual habilita **Cifrado armónico** (o **Cifrado con Letra** si hay letra), bloqueando **Partitura** y **Tablatura** hasta contar con notas reales verificadas.
   - Una letra capturada automáticamente por voz (`AI_ASR_DRAFT`) exige revisión humana (`requiresHumanReview: true`) antes de mostrarse como letra verificada.
3. **Historial y preservación:** Toda edición humana en `MusicalReviewPanel` queda auditada en `omr_audit_history` (acción `UPDATE_MEASURE`), regenera los formatos afectados y jamás altera el archivo de audio original ni las versiones aprobadas existentes en `song_versions`.
