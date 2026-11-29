# BETHESDA WORSHIP STUDIO
## Documento 05: Arquitectura de Datos, Diagrama Entidad-Relación (ERD), API y Seguridad

*(Actualizado y sincronizado con **POD-02 Option A (`SINGLE_TENANT_MODE`)**, **POD-07 Option A** y **Migration `0021`** — Arquitectura R2 de 22 tablas sobre PostgreSQL + Drizzle ORM + Fastify 5.)*

---

## 1. Arquitectura de Datos y Estrategia de Persistencia

Bethesda Worship Studio implementa un esquema híbrido (**Relacional Normalizado + Grafo Canónico JSONB**) sobre **PostgreSQL 18+** administrado con **Drizzle ORM** y migraciones SQL versionadas (`0000`–`0021`):

- **Modelo de Despliegue R2 (`POD-02 Option A` — `SINGLE_TENANT_MODE`):** Cada despliegue de base de datos atiende exclusivamente a **una única congregación / iglesia** (`Iglesia Cristiana Bethesda`). En consecuencia, no existen tablas `organizations` ni políticas PostgreSQL RLS multi-inquilino en R2, y el índice único parcial `idx_setlists_single_active` opera de forma global sobre la instancia para garantizar a lo sumo un setlist `ACTIVE` en el altar. La evolución multi-inquilino (`community_id` / `organization_id` + RLS) queda explícitamente planificada de forma aditiva para **`R3+`**.
- **Capa Relacional Normalizada (`22` tablas en `public` + esquema `pgboss`):** Modela identidad y RBAC (`users`, `refresh_tokens`, `password_reset_tokens`, `user_invitations`, `audit_logs`), catálogo musical y trazabilidad (`songs`, `song_versions`, `song_sources`, `song_metadata`, `visual_documents`), planificación litúrgica y atril (`worship_services`, `setlists`, `setlist_items`, `user_view_preferences`), audio y multipistas (`audio_assets`, `multitrack_sessions`, `multitrack_tracks`), colas/retención (`background_jobs`, `cas_deletion_intents`) y borradores OMR/IA inmutables (`omr_proposals`, `omr_proposal_measures`, `omr_audit_history`).
- **Capa de Modelo Canónico JSONB (`song_versions.canonical_payload`):** Almacena el grafo canónico de `480 TPQN` (compases, voces polifónicas, notas, silencios, digitaciones, ligaduras, acordes y sílabas líricas).

> [!IMPORTANT]
> **Invariante Canónico de Letras y Versionado:**  
> *"Ningún contenido lírico musical se persiste fuera de `song_versions.canonical_payload`. A partir de la Migración `0021`, `song_versions.song_id` impone `ON DELETE RESTRICT` (`POD-07 A`), las columnas de contenido de `song_versions` y todos los registros de `audit_logs` y `omr_audit_history` están protegidos por triggers PostgreSQL inmutables (`ERRCODE 55000`, permitiendo únicamente transiciones de puntero `is_current` en `song_versions`)."*

---

## 2. Diagrama Entidad-Relación (ERD — R2 Single-Church 22 Tablas)

```mermaid
erDiagram
    users ||--o{ refresh_tokens : holds
    users ||--o{ password_reset_tokens : requests
    users ||--o{ user_invitations : invites
    users ||--o{ user_view_preferences : configures
    users ||--o{ audit_logs : logs_restrict
    users ||--o{ omr_audit_history : audits_restrict
    users ||--o{ songs : creates_updates
    users ||--o{ song_versions : authors
    users ||--o{ visual_documents : uploads
    users ||--o{ setlists : directs
    users ||--o{ worship_services : coordinates

    songs ||--o{ song_versions : versions_restrict
    songs |o--o| song_versions : current_version
    songs ||--o| song_metadata : metadata
    songs ||--o{ song_sources : sources
    songs ||--o{ visual_documents : visual_docs
    songs ||--o{ audio_assets : audio
    songs ||--o{ multitrack_sessions : stems
    songs ||--o{ setlist_items : scheduled_in_restrict
    songs ||--o{ omr_proposals : drafts_restrict

    worship_services ||--o{ setlists : groups
    setlists ||--o{ setlist_items : contains
    setlist_items }o--o| songs : references

    background_jobs ||--o{ cas_deletion_intents : tracks_prune
    background_jobs ||--o{ song_sources : produces
    background_jobs ||--o{ omr_proposals : generates

    omr_proposals ||--o{ omr_proposal_measures : measures
    omr_proposals ||--o{ omr_audit_history : audit_trail_restrict
    multitrack_sessions ||--o{ multitrack_tracks : tracks
```

---

## 3. Arquitectura de API RESTful (Node.js + Fastify 5 + Zod + Worker Python Opcional)

El backend expone API REST JSON sobre `/api/v1` (y validación estricta con `Zod`), con worker Python separado vía `stdio` JSON-lines para inspección/análisis de audio DSP (`workers/audio_worker/`):

### Principales Módulos Implementados / En Endurecimiento R2:
- **Autenticación, Invitaciones y Usuarios (`/api/v1/auth/*`, `/api/v1/users/*`):** Hashing Argon2id, JWT HS256 con verificación en tiempo real de `users.tokenVersion` y `accountStatus`, tokens opacos de un solo uso con rotación por familia, y matriz RBAC de 5 roles (`SUPER_ADMIN`, `ADMIN`, `WORSHIP_LEADER`, `MUSICIAN`, `VIEWER`).
- **Catálogo Musical y Versiones (`/api/v1/songs/*`):** Creación de borradores (`DRAFT`), historial inmutable `song_versions`, activación de `current_version_id`, y archivo lógico (`POD-07 Option A`: `status = 'ARCHIVED'` para canciones referenciadas o con versiones; `DELETE` físico reservado solo a `DRAFT` vacíos sin referencias).
- **Documentos Visuales (`/api/v1/documents/*`):** Validación por magic bytes (`PDF`, `PNG`, `JPEG`, `TIFF`, `WEBP`), almacenamiento en disco con clave única y tabla persistente `visual_documents` (`0021`) para trazabilidad de propietario y prevención IDOR.
- **Setlists y Servicios Litúrgicos (`/api/v1/setlists/*`, `/api/v1/worship-services/*`):** Garantía de un único setlist `ACTIVE` en el despliegue (`idx_setlists_single_active`), restricción diferible `uq_setlist_items_setlist_sequence` (`DEFERRABLE INITIALLY DEFERRED`) para reordenamientos atómicos, y sobrescrituras de tono/BPM/formato/instrumento sin mutar el grafo canónico.
- **Audio, Conversión y OMR (`/api/v1/audio/*`, `/api/v1/conversion/*`, `/api/v1/omr/*`):** Preservación inmutable de audio (`0o444` + SHA-256 + streaming Range `206`), colas `pg-boss` con fencing leases (`background_jobs`), y propuestas OMR/IA siempre aisladas en revisión humana obligatoria (motor OMR óptico real diferido a **`R3+`** bajo **`POD-09`**).

---

## 4. Estrategia Offline-First y PWA

1. **Service Worker (`frontend/public/sw.js`):** Precachea App Shell (`/`, `/index.html`, `/manifest.webmanifest`, fuentes y recursos estáticos) y falla de forma segura (`503`) ante peticiones `/api/v1/*` sin red.
2. **Cache Local e Identidad (`frontend/src/core/offline/`):** Persiste setlists y canciones autorizadas localmente con control de expiración y bloqueo de mutaciones en modo offline de solo lectura (`offline-session-identity.ts`).

---

## 5. Seguridad, Mínimo Privilegio PostgreSQL y Evolución Multi-Tenant (`R3+`)

### A. Seguridad Operacional en R2 (`GATE 2`–`GATE 4`):
- **Rol de Ejecución Restringido (`bethesda_app_runtime`):** Provisionado mediante `backend/src/db/scripts/provision_app_runtime_role.sql` (`NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`, cero `CREATE` en `public`/`pgboss`).
  - `19` tablas operativas con `SELECT, INSERT, UPDATE, DELETE`.
  - `song_versions` con **`SELECT, INSERT, UPDATE` únicamente** (`DELETE` y `TRUNCATE` revocados; trigger `trg_song_versions_immutability` bloquea cambios a payload/metadatos y solo permite transiciones de `is_current`).
  - `audit_logs` y `omr_audit_history` estrictamente **append-only** (`SELECT, INSERT` únicamente + triggers incondicionales `ERRCODE = '55000'` con `search_path = pg_catalog, public` y `ON DELETE RESTRICT` hacia `users`).
- **Aislamiento de Pruebas (`disposable-test-guard.ts` + `NF-01`):** Las suites de certificación DDL y backend se ejecutan exclusivamente contra `bethesda_worship_r2_cert_tmp`, rechazando `bethesda_worship_dev`, `bethesda_worship_test` o cualquier base de producción.

### B. Hoja de Ruta Aditiva Multi-Inquilino (`R3+` — Fuera de Alcance R2):
- Si en **`R3+`** se aprueba habilitar múltiples congregaciones dentro de un mismo clúster PostgreSQL, se requerirá una migración aditiva dedicada que introduzca `organizations` (`communities`), `organization_id` en todas las tablas de dominio, índices por organización (reemplazando `idx_setlists_single_active` por `(organization_id) WHERE status = 'ACTIVE'`) y políticas nativas **PostgreSQL RLS** auditadas de extremo a extremo.
