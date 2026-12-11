# Informe de Pruebas Automatizadas y Criterios de Aceptación — GATE 8

**Worktree certificado:** `C:\dev\bws-wt\gate8-experience` (`feat/gate-8-intuitive-conversion-experience`)  
**Base de partida verificada:** `4f01d33830f8cf2a9082fb5463caa31e89af1b1b`

---

## 1. Resumen de Certificación Automatizada Post-Edición Final

| Verificación | Resultado | Detalle / Cobertura | Fallos / Omitidos |
| :--- | :--- | :--- | :--- |
| Migraciones históricas `0000`–`0022` | **PASS** (`HIST_MIG_DIFF_LEN=0`) | Sin alteraciones respecto a base `4f01d33` | `0` diffs |
| TypeScript monorepo (`npm run typecheck`) | **PASS** | `@bethesda/music-core`, `backend`, `frontend` | `0` errores |
| Build completo (`npm run build`) | **PASS** | `tsc` + `vite build` (`183` módulos) | `0` errores |
| Núcleo musical (`npm run test:core`) | **17 / 17 PASS** | `4` suites (`1,449.11 ms`) | `0` fail / `0` skip |
| Interfaz y UX (`npm run test:frontend`) | **640 / 640 PASS** | `91` suites (`6,551.52 ms`), incluye `gate8-ux-and-links.test.ts` | `0` fail / `0` skip |
| Worker local Python (`pytest`) | **27 / 27 PASS** | `test_gate6_mir.py`, `test_master_worker_daemon.py`, `test_worker.py` (`24.98 s`) | `0` fail / `0` skip |
| Backend secuencial PostgreSQL (`tsx --test --test-concurrency=1`) | **836 / 836 PASS** | `134` suites en DB desechable `bethesda_worship_r2_cert_tmp` (`729,595.92 ms` / `732.32 s`) | `0` fail / `0` skip |
| Smoke test compilado producción (`NODE_ENV=production node dist/server.js`) | **SMOKE_OK=True** | Rol `bethesda_smoke_runtime_tmp` (`NOSUPERUSER`), `GET /api/v1/health` `200 OK`, Swagger `404` | `0` errores |

**Total acumulado post-edición final:** **`1,520 / 1,520` pruebas automatizadas aprobadas** (`0` fallos, `0` omitidas, `0` canceladas).

---

## 2. Cobertura Específica de GATE 8 Verificada

1. **`backend/src/__tests__/gate8-intuitive-conversion-and-links.test.ts` (`4 / 4 PASS` en `6,454.00 ms`):**
   - Validación de YouTube (`watch`, `youtu.be`, `youtube-nocookie`) y rechazo SSRF de `http://`, `localhost`, `127.0.0.1`, `169.254.169.254`, `10.0.0.0/8`, `::1`, `::ffff:127.0.0.1`, DNS hacia red privada y dominio fuera de allowlist.
   - Matriz RBAC real en servidor: `VIEWER` -> `403`, `MUSICIAN` -> `202` en `/auto-convert`, `403` Anti-IDOR entre músicos, `403` en `/approve`, `403` en `/review`, `403` en `/diagnostics`; `ADMIN` y `WORSHIP_LEADER` -> `403` en `/diagnostics`; `SUPER_ADMIN` -> `200` en `/diagnostics`.
   - Registro conforme `POST /audio/links/youtube` (`YOUTUBE_REFERENCE_ONLY`, fila `song_sources` con `sourceType='VIDEO_URL'`) y bloqueo `400` en `POST /audio/links/direct-audio` ante YouTube/SSRF + prueba de streaming HTTPS seguro rechazando redirección a IP interna `10.0.0.5`.
   - Recuperación tras reinicio `recoverInterruptedAudioJobs()` marcando trabajo `PROCESSING` huérfano como `WORKER_RESTART_INTERRUPTED` recuperable sin dañar canciones ni activos de audio.
2. **Caso real `El Dios de Lo Imposible.mp3` en integración completa (`gate6-audio-to-score-and-security.test.ts`):** **PASS en `156,635.58 ms`** (daemon cálido Demucs `htdemucs_6s` offline + Basic Pitch ONNX, multi-track MusicXML, MIDI, Tablatura, `LYRICS_ONLY.generatable === false`, Anti-IDOR y `omr_audit_history`).
3. **Referencia dual-MP3 preservada (`El Dios de Lo Imposible.mp3` y `El Señor Esta en Este Lugar.mp3`):** Documentada en `docs/master_platform/MASTER_MUSICAL_QUALITY_AND_ACCURACY_REPORT.md` con tiempos reales, métricas de compases/acordes/pistas e informe honesto de bleed polifónico y ausencia de fabricación de letra.

---

## 3. Integridad Verificada de Bases de Datos Primarias

- **`bethesda_worship_dev` (PRE vs POST):** `songs=426 | song_versions=550 | song_sources=152 | audio_assets=5 | omr_proposals=10 | users=656 | visual_documents=0` (**sin cambios**).
- **`bethesda_worship_test` (PRE vs POST):** `songs=1239 | song_versions=1250 | song_sources=722 | audio_assets=0 | omr_proposals=2681 | users=1705 | visual_documents=N/A` (**sin cambios**).
- Base temporal `bethesda_worship_r2_cert_tmp` y rol temporal `bethesda_smoke_runtime_tmp` eliminados limpiamente tras finalizar.

---

## 4. Distinción Honesta de Estado

- **Automatización completa:** **CERTIFICADA (`1,520 / 1,520 PASS`)**.
- **Aceptación manual interactiva por el Propietario del Proyecto:** Pendiente de ejecución en navegador siguiendo `docs/gate_8/GATE_8_MANUAL_VALIDATION_GUIDE_ES.md`.
