# Arquitectura de Ingesta Universal y Registro de Formatos

**Proyecto:** Bethesda Worship Studio  
**Registro autoritativo:** `SUPPORTED_FORMAT_REGISTRY` (`packages/music-core/src/ingestion/validation.ts`)  
**Endpoint público de sincronización:** `GET /api/v1/ingestion/formats` (`registryVersion: 'gate-6.0'`)

---

## 1. Matriz Completa de Formatos Soportados (Paridad Total Frontend + Backend + Core)

| Categoría | ID de Registro | Extensiones | Validación Real (Firma / Estructura) | Límite de Tamaño | Comportamiento |
| :--- | :--- | :--- | :--- | :---: | :--- |
| Audio | `AUDIO` | `.mp3`, `.wav`, `.m4a`, `.flac`, `.ogg` | `inspectAudioSignature`: trama MPEG + ID3v2, `RIFF WAVE`, `fLaC`, `OggS`, marcas `ftyp` M4A/M4B/M4P/aac | `50 MiB` | Preservación SHA-256 + cola de conversión automática a música |
| Notación | `MUSIC_XML` | `.musicxml`, `.xml` | Cabecera XML + `<score-partwise` / `<score-timewise` (bloqueo XXE) | `5 MiB` | Importación multipista completa y exportación round-trip |
| Notación | `MIDI` | `.mid`, `.midi` | Cabecera binaria `MThd` (>=14 bytes); lectura por `Uint8Array` (cero `file.text()`) | `5 MiB` | Parseo SMF 0/1, canales, batería canal 10, tempos y polifonía |
| Notación | `CHORD_PRO` | `.chordpro`, `.chopro`, `.pro`, `.crd`, `.cho` | Directivas `{title:`, `{key:`, `{soc:` o acordes reales `[A-G]...` | `5 MiB` | Cifrado con letra, transposición y vista previa |
| Tablatura | `TABLATURE` | `.tab`, `.ascii` (y `.txt` con líneas de cuerda estrictas) | Patrones de cuerdas/trastes (`TAB_STRING_PREFIX_RE`, `TAB_LINE_RE`); prioridad `.tab`/`.ascii` antes de corchetes `[Am]` | `5 MiB` | Conserva trastes/cuerdas sin inventar figuras rítmicas ausentes |
| Letra | `TXT_LYRICS` | `.txt` | Texto plano sin directivas ChordPro ni líneas TAB; reconoce encabezados `[Coro]`/`[Final]` | `5 MiB` | Persistencia `TXT_LYRICS` + proyección limpia en modo `Letra Sola` |
| Documento visual | `PDF` | `.pdf` | Firma `%PDF` | `15 MiB` | Preservado como **Atril Visual** (OMR simbólico automático `DEFERRED` — sin fabricación) |
| Documento visual | `IMAGE` | `.png`, `.jpg`, `.jpeg`, `.webp`, `.tiff`, `.tif` | Magic bytes PNG/JPEG/RIFF-WEBP/TIFF (`II*`/`MM*`) | `15 MiB` | Preservado como **Atril Visual** (descarga explícita para TIFF) |

---

## 2. Garantías Fail-Closed

- Un archivo `.ogg` o `.mp3` falso que contenga texto o cabecera inválida es rechazado antes de entrar al worker.
- Un `.xml` no musical (p. ej., catálogo XML arbitrario) es rechazado como formato no soportado.
- Los patrones `<!ENTITY` y `SYSTEM "..."` son bloqueados por prevención XXE tanto en `IngestionValidator` como en `XmlParser`.
- En `UniversalIngestionService`, `TXT_LYRICS` mapea directamente a `SongSourceFormat = 'TXT_LYRICS'` y extensión `.txt` segura.
