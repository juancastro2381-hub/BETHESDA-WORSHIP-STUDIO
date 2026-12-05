# GATE 6 — Format Registry and Compatibility Matrix

**Project:** Bethesda Worship Studio  
**Milestone:** GATE 6 — Universal Music Ingestion, AI Audio-to-Score Conversion & Digital Atril Fidelity  
**Branch:** `feat/gate-6-universal-ingestion-audio-to-score`  
**Date:** 2026-12-04

---

## 1. Authoritative Registry Architecture

GATE 6 eliminates format split-brain across `@bethesda/music-core`, `backend`, `SourceFileUploader`, `ConversionCenterWorkspace`, and the REST API (`GET /api/v1/ingestion/formats`) by establishing a single canonical registry (`SUPPORTED_FORMAT_REGISTRY`) in `packages/music-core/src/ingestion/validation.ts` paired with fail-closed validation in `FormatCapabilitiesEvaluator` (`packages/music-core/src/conversion/format-capabilities.ts`).

### Size & Transport Boundaries
- Structured text & MIDI: `MAX_SAFE_FILE_SIZE_BYTES = 5 MiB` (`5,242,880` bytes)
- Visual score documents & images: `MAX_DOCUMENT_FILE_SIZE_BYTES = 15 MiB` (`15,728,640` bytes)
- Audio recordings: `MAX_AUDIO_FILE_SIZE_BYTES = 50 MiB` (`52,428,800` bytes)

---

## 2. Canonical Format Compatibility Matrix

| ID | Category | Extensions | Primary Detection | Core Importer / Handler | Binary Safe | Backend Route Support | Atril / Conversion Targets |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `MUSIC_XML` | `NOTATION` | `.musicxml`, `.xml` | XML `<score-partwise` / `<score-timewise` structural check | `MusicXmlImporter` (`UnifiedMusicImporter`) | UTF-8 text | `/songs/import`, `/ingestion/upload`, `/conversion/*` | `Partitura`, `Cifrado`, `Letra`, `Tablatura`, `MIDI`, `ChordPro`, `MusicXML` |
| `MIDI` | `NOTATION` | `.mid`, `.midi` | `MThd` header magic bytes (`0x4D 0x54 0x68 0x64`, `>=14B`) | `MidiImporter` (`importBytes` / `importBinarySource`) | `Uint8Array` / Base64 | `/songs/import`, `/ingestion/upload`, `/conversion/*`, `MidiIngestionAdapter` | `Partitura`, `Cifrado`, `Tablatura`, `MusicXML`, `MIDI` |
| `CHORD_PRO` | `NOTATION` | `.chordpro`, `.chopro`, `.pro`, `.crd`, `.cho` | Directives `{title:`, `{key:`, `{soc:`, `[Chord]` tokens | `ChordProImporter` (`UnifiedMusicImporter`) | UTF-8 text | `/songs/import`, `/ingestion/upload`, `/conversion/*` | `Cifrado con Letra`, `Letra Sola`, `MusicXML` (lead sheet) |
| `TABLATURE` | `TABLATURE` | `.tab`, `.ascii`, `.txt` (when strict tab lines match) | Strict string/fret bar matching (`TAB_STRING_PREFIX_RE` / `TAB_LINE_RE`) | `AsciiTabImporter` (`UnifiedMusicImporter`) | UTF-8 text | `/songs/import`, `/ingestion/upload`, `/conversion/*`, `TablatureIngestionAdapter` | `Tablatura`, `Partitura` (only if timed rhythm present), `MusicXML` |
| `TXT_LYRICS` | `LYRICS` | `.txt` | Text lines without strict ChordPro directives or ASCII TAB structure | `TxtLyricsImporter` (`UnifiedMusicImporter`) | UTF-8 text | `/songs/import`, `/ingestion/upload`, `TxtLyricsIngestionAdapter` | `Letra Sola` (`unalignedLyrics`), `CHORD_PRO` draft scaffold |
| `PDF` | `DOCUMENT` | `.pdf` | `%PDF` magic bytes (`0x25 0x50 0x44 0x46`) | `IngestionService.importBrowserFile` (`isVisualOnly: true`) | Binary Blob | `/documents/inspect`, `/ingestion/upload` (`VisualScoreIngestionAdapter`) | `VisualDocumentStand` (Visual Atril with scroll wrapper; Real OMR **DEFERRED**) |
| `IMAGE` | `IMAGE` | `.png`, `.jpg`, `.jpeg`, `.webp`, `.tiff`, `.tif` | PNG / JPEG / RIFF-WEBP / TIFF (`II*` / `MM*`) magic bytes | `IngestionService.importBrowserFile` (`isVisualOnly: true`) | Binary Blob | `/documents/inspect`, `/ingestion/upload` (`VisualScoreIngestionAdapter`) | `VisualDocumentStand` (TIFF browser limitation surfaced honestly; Real OMR **DEFERRED**) |
| `AUDIO` | `AUDIO` | `.mp3`, `.wav`, `.m4a`, `.flac` | Audio magic signature (`ID3`/`0xFF 0xFB` MP3, `RIFF WAVE`, `fLaC`, ISO-BMFF `ftyp`) | Local Python Audio Worker (`workers/audio_worker`) | Binary stream / SHA-256 CAS | `/audio/songs/draft`, `/audio/:id/analyze`, `/audio/jobs/:jobId`, `/audio/:id/drafts*` | Multi-track `Partitura`, `Cifrado con Letra`, `Tablatura` (per instrument), `MIDI`, `MusicXML`, Human Review Workflow |

---

## 3. Fail-Closed Guarantees & Deferred Capability Boundaries

1. **Zero-Fabrication Rule:**
   - ChordPro / plain lyrics sources never synthesize melodic staff notation or tablature.
   - Unmeasured ASCII `.tab` preserves `rhythmicProvenance: 'NONE'` (`null` tick durations) cleanly.
   - Plain `.txt` lyrics never fabricate measure timings or artificial barlines (`lyricAlignmentStatus: 'UNALIGNED'`).
   - Audio silence or sub-threshold confidence produces explicit empty stem tracks and `NOT_GENERATABLE` capability flags (`LYRICS_ONLY.generatable === false` unless local verified ASR succeeds).
2. **Real OMR (POD-09) Explicitly Preserved as `DEFERRED`:**
   - PDF and raster image scores are preserved bit-for-bit and rendered in `VisualDocumentStand`, with explicit UI messaging explaining that symbolic note extraction from PDF/images requires a dedicated OMR engine deferred beyond GATE 6.
3. **Stateless Text Conversion Queue Compatibility:**
   - Server-side `ConversionJobService.mapCategoryToFormat` maps `'MUSIC_XML'`, `'CHORD_PRO'`, `'MIDI'`, `'TABLATURE'`, and `'LYRICS_ONLY'` -> `'TXT_LYRICS'` accurately while preserving expected `SOURCE_CATEGORY_DEFERRED_PHASE` / `conversion-api.test.ts` contracts for non-applicable targets.
