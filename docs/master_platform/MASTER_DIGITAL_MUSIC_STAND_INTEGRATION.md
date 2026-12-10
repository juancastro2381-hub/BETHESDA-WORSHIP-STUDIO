# Integración Automática con el Atril Digital — Bethesda Worship Studio

**Proyecto:** Bethesda Worship Studio  
**Componentes clave:** `MusicalWorkspace.tsx`, `ConversionCenterWorkspace.tsx`, `VisualDocumentStand.tsx`, `AutoscrollControl.tsx`, `use-autoscroll.ts`, `ProjectionService`

---

## 1. Flujo Directo Sin Exportación Manual

Una vez completado el procesamiento de audio o la importación de un archivo estructurado:

1. **Preparación Automática en Segundo Plano (`AudioTranscriptionService.prepareDraftContainerForStand`):**
   - Cuando la canción es un borrador nuevo (`status === 'DRAFT'`), el servidor actualiza su versión inicial con el `CanonicalMusicPayload` multi-instrumento generado y los metadatos de confianza (`autoPreparedForStand: true`, `needsHumanReview`).
   - Las canciones existentes con `status === 'APPROVED'` jamás se sobrescriben automáticamente.
2. **Apertura Directa en 1 Clic (`Abrir en Atril Digital`):**
   - Disponible tanto al concluir la conversión como desde cada tarjeta en la **Biblioteca de canciones** (`MusicalLibraryPanel.tsx`).
   - Carga la canción directamente en `MusicalWorkspace` sin exigir que el músico exporte o vuelva a importar ningún archivo.

---

## 2. Modos de Lectura y Selección de Instrumentos

| Modo de Lectura | Condición Real Requerida (Cero Fabricación) | Renderizador Asociado |
| :--- | :--- | :--- |
| **Partitura** | Notas reales detectadas o importadas (`STANDARD_NOTATION`, `GRAND_STAFF` o `PERCUSSION_NOTATION` con `<unpitched>` para batería) | OpenSheetMusicDisplay (`OsmdAdapter` + `MusicXmlGenerator`) |
| **Cifrado con Letra / Armónico** | Progresión de acordes real (y letra verificada cuando existe; distingue claramente `Cifrado armónico` sin letra) | `LeadSheetDomAdapter` + transposición y cejilla |
| **Letra Sola** | Letra alineada por sílabas o `metadata.unalignedLyrics` (`string` o `string[]`, nunca fabricada desde audio silencioso) | `LeadSheetDomAdapter` (`.bethesda-lyrics-only-lines`) |
| **Tablatura** | Notas con afinación real para instrumento de cuerda (`guitar`, `bass`), conservando posiciones sin inventar rítmica en `.tab` | `AlphaTabAdapter` (`AlphaTexGenerator`) |

- **Selector Rápido de Instrumentos (`InstrumentSelector.tsx`):** Alinea sus pastillas rápidas (`acoustic_guitar`, `acoustic_piano`, `alto_sax`, `lead_vocal`, `bass`, `drums`) con `InstrumentRegistry` y filtra cada parte mediante `ProjectionService.project`.

---

## 3. Autoscroll Aislado al Contenedor Musical

- Implementado en `frontend/src/core/autoscroll/use-autoscroll.ts` y `AutoscrollControl.tsx`.
- `resolveScrollTarget()` localiza estrictamente el contenedor de partitura/atril (`.visual-document-viewport` o `.workspace-viewport-area`), manteniendo fija la barra superior y toda la página exterior.
- Controles activos: **Iniciar / Pausar (`Espacio`)**, **Reanudar**, **Detener (`Escape`)**, **Inicio (`0%`)**, velocidades `0.5x` a `3.0x`, indicador de progreso y pausa automática de cortesía ante desplazamiento manual del músico.
- Los documentos PDF visual-only usan `.visual-pdf-scroll-wrapper` con altura real para permitir desplazamiento continuo sin detención prematura.
