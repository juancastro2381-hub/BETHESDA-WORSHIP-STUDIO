-- Migration 0021: Database Structural Hardening, Visual Documents & Immutability
-- Bethesda Worship Studio - GATE 4 Stage 2A (WS-R2.3-DDL)
-- Freeze Guarantee: 0000..0020 remain strictly unmodified. This migration is additive and idempotent.

-- 0. Retirar temporalmente triggers de inmutabilidad propios de 0021 para garantizar re-ejecución idempotente
DROP TRIGGER IF EXISTS "trg_song_versions_immutability" ON "song_versions";
--> statement-breakpoint
DROP TRIGGER IF EXISTS "trg_audit_logs_immutability" ON "audit_logs";
--> statement-breakpoint

-- 1. Crear tabla persistente visual_documents (22da tabla del esquema - POD-02 A single-tenant)
CREATE TABLE IF NOT EXISTS "visual_documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"storage_key" varchar(512) NOT NULL,
	"filename" varchar(255) NOT NULL,
	"mime_type" varchar(100) NOT NULL,
	"file_size_bytes" integer NOT NULL,
	"checksum_sha256" varchar(64) NOT NULL,
	"detected_format" varchar(32) NOT NULL,
	"page_count" integer,
	"uploaded_by_user_id" uuid,
	"song_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "visual_documents_storage_key_unique" UNIQUE("storage_key")
);
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'visual_documents_uploaded_by_user_id_users_id_fk'
  ) THEN
    ALTER TABLE "visual_documents"
      ADD CONSTRAINT "visual_documents_uploaded_by_user_id_users_id_fk"
      FOREIGN KEY ("uploaded_by_user_id") REFERENCES "public"."users"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'visual_documents_song_id_songs_id_fk'
  ) THEN
    ALTER TABLE "visual_documents"
      ADD CONSTRAINT "visual_documents_song_id_songs_id_fk"
      FOREIGN KEY ("song_id") REFERENCES "public"."songs"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END
$$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_visual_documents_uploaded_by" ON "visual_documents" USING btree ("uploaded_by_user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_visual_documents_song_id" ON "visual_documents" USING btree ("song_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_visual_documents_checksum" ON "visual_documents" USING btree ("checksum_sha256");
--> statement-breakpoint

-- 2. Sanitización segura e idempotente de registros heredados antes de validar restricciones (RR-03)
UPDATE "songs" s
SET "current_version_id" = NULL
WHERE s."current_version_id" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "song_versions" v
    WHERE v."id" = s."current_version_id"
      AND v."song_id" = s."id"
  );
--> statement-breakpoint
UPDATE "songs" s
SET "status" = 'DRAFT'
WHERE s."status" NOT IN ('DRAFT', 'APPROVED', 'ARCHIVED');
--> statement-breakpoint
UPDATE "song_versions" sv
SET "is_current" = false
WHERE sv."is_current" = true
  AND sv."id" <> COALESCE(
    (
      SELECT s."current_version_id"
      FROM "songs" s
      WHERE s."id" = sv."song_id"
        AND s."current_version_id" IS NOT NULL
    ),
    (
      SELECT v2."id"
      FROM "song_versions" v2
      WHERE v2."song_id" = sv."song_id"
        AND v2."is_current" = true
      ORDER BY v2."version_number" DESC, v2."created_at" DESC, v2."id" DESC
      LIMIT 1
    )
  );
--> statement-breakpoint
UPDATE "songs" s
SET "current_version_id" = (
  SELECT v."id"
  FROM "song_versions" v
  WHERE v."song_id" = s."id"
  ORDER BY v."is_current" DESC, v."version_number" DESC, v."created_at" DESC, v."id" DESC
  LIMIT 1
)
WHERE s."current_version_id" IS NULL
  AND EXISTS (SELECT 1 FROM "song_versions" v WHERE v."song_id" = s."id");
--> statement-breakpoint
DELETE FROM "song_metadata" m
WHERE m."id" IN (
  SELECT "id" FROM (
    SELECT "id",
           ROW_NUMBER() OVER (
             PARTITION BY "song_id"
             ORDER BY "updated_at" DESC, "id" DESC
           ) AS "rn"
    FROM "song_metadata"
  ) ranked_meta
  WHERE ranked_meta."rn" > 1
);
--> statement-breakpoint
UPDATE "setlist_items"
SET "song_id" = NULL
WHERE "item_type" = 'SERVICE_MOMENT'
  AND "song_id" IS NOT NULL;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "setlist_items"
    GROUP BY "setlist_id", "sequence_order"
    HAVING COUNT(*) > 1
  ) THEN
    ALTER TABLE "setlist_items" DROP CONSTRAINT IF EXISTS "uq_setlist_items_setlist_sequence";
    WITH ranked_items AS (
      SELECT "id",
             ROW_NUMBER() OVER (
               PARTITION BY "setlist_id"
               ORDER BY "sequence_order" ASC, "created_at" ASC, "id" ASC
             ) AS "new_seq"
      FROM "setlist_items"
    )
    UPDATE "setlist_items" si
    SET "sequence_order" = r."new_seq"
    FROM ranked_items r
    WHERE si."id" = r."id"
      AND si."sequence_order" <> r."new_seq";
  END IF;
END
$$;
--> statement-breakpoint
UPDATE "audit_logs"
SET "user_id" = NULL
WHERE "user_id" IS NOT NULL
  AND "user_id" NOT IN (SELECT "id" FROM "users");
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "users"
    GROUP BY LOWER(TRIM("email"))
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'Migration 0021 aborted: duplicate case-insensitive user emails detected';
  END IF;
END
$$;
--> statement-breakpoint
UPDATE "users"
SET "email" = LOWER(TRIM("email"))
WHERE "email" <> LOWER(TRIM("email"));
--> statement-breakpoint

-- 3. Endurecimiento de Integridad Referencial y Restricciones Relacionales (POD-07 A)
ALTER TABLE "song_versions" DROP CONSTRAINT IF EXISTS "song_versions_song_id_songs_id_fk";
--> statement-breakpoint
ALTER TABLE "song_versions" DROP CONSTRAINT IF EXISTS "song_versions_song_id_fkey";
--> statement-breakpoint
ALTER TABLE "song_versions"
  ADD CONSTRAINT "song_versions_song_id_songs_id_fk"
  FOREIGN KEY ("song_id") REFERENCES "public"."songs"("id") ON DELETE RESTRICT ON UPDATE NO ACTION NOT VALID;
--> statement-breakpoint
ALTER TABLE "song_versions" VALIDATE CONSTRAINT "song_versions_song_id_songs_id_fk";
--> statement-breakpoint

ALTER TABLE "songs" DROP CONSTRAINT IF EXISTS "songs_current_version_id_song_versions_id_fk";
--> statement-breakpoint
ALTER TABLE "songs"
  ADD CONSTRAINT "songs_current_version_id_song_versions_id_fk"
  FOREIGN KEY ("current_version_id") REFERENCES "public"."song_versions"("id") ON DELETE SET NULL ON UPDATE NO ACTION NOT VALID;
--> statement-breakpoint
ALTER TABLE "songs" VALIDATE CONSTRAINT "songs_current_version_id_song_versions_id_fk";
--> statement-breakpoint

ALTER TABLE "audit_logs" DROP CONSTRAINT IF EXISTS "audit_logs_user_id_users_id_fk";
--> statement-breakpoint
ALTER TABLE "audit_logs" DROP CONSTRAINT IF EXISTS "audit_logs_user_id_fkey";
--> statement-breakpoint
ALTER TABLE "audit_logs"
  ADD CONSTRAINT "audit_logs_user_id_users_id_fk"
  FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION NOT VALID;
--> statement-breakpoint
ALTER TABLE "audit_logs" VALIDATE CONSTRAINT "audit_logs_user_id_users_id_fk";
--> statement-breakpoint

ALTER TABLE "songs" DROP CONSTRAINT IF EXISTS "songs_status_check";
--> statement-breakpoint
ALTER TABLE "songs"
  ADD CONSTRAINT "songs_status_check"
  CHECK ("status" IN ('DRAFT', 'APPROVED', 'ARCHIVED')) NOT VALID;
--> statement-breakpoint
ALTER TABLE "songs" VALIDATE CONSTRAINT "songs_status_check";
--> statement-breakpoint

ALTER TABLE "setlist_items" DROP CONSTRAINT IF EXISTS "setlist_items_type_song_check";
--> statement-breakpoint
ALTER TABLE "setlist_items"
  ADD CONSTRAINT "setlist_items_type_song_check"
  CHECK (("item_type" = 'SONG' AND "song_id" IS NOT NULL) OR ("item_type" = 'SERVICE_MOMENT' AND "song_id" IS NULL)) NOT VALID;
--> statement-breakpoint
ALTER TABLE "setlist_items" VALIDATE CONSTRAINT "setlist_items_type_song_check";
--> statement-breakpoint

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'uq_setlist_items_setlist_sequence'
  ) THEN
    ALTER TABLE "setlist_items"
      ADD CONSTRAINT "uq_setlist_items_setlist_sequence"
      UNIQUE ("setlist_id", "sequence_order") DEFERRABLE INITIALLY DEFERRED;
  END IF;
END
$$;
--> statement-breakpoint

-- 4. Índices únicos aprobados y limpieza de índices redundantes
CREATE UNIQUE INDEX IF NOT EXISTS "idx_song_versions_single_current"
  ON "song_versions" USING btree ("song_id") WHERE "is_current" = true;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_song_metadata_song_id_unique"
  ON "song_metadata" USING btree ("song_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_users_email_lower_unique"
  ON "users" USING btree (LOWER("email"));
--> statement-breakpoint
DROP INDEX IF EXISTS "idx_song_sources_job_id";
--> statement-breakpoint
DROP INDEX IF EXISTS "idx_cas_deletion_intents_key";
--> statement-breakpoint

-- 5. Triggers de Inmutabilidad con search_path fijo (pg_catalog, public) y ERRCODE 55000
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_proc WHERE proname = 'trg_prevent_omr_audit_modification'
  ) THEN
    ALTER FUNCTION "trg_prevent_omr_audit_modification"() SET search_path = pg_catalog, public;
  END IF;
END
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION "trg_prevent_audit_logs_modification"()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs records are immutable: UPDATE and DELETE operations are strictly prohibited'
    USING ERRCODE = '55000';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "trg_audit_logs_immutability"
BEFORE UPDATE OR DELETE ON "audit_logs"
FOR EACH ROW
EXECUTE FUNCTION "trg_prevent_audit_logs_modification"();
--> statement-breakpoint
REVOKE TRUNCATE, UPDATE, DELETE ON TABLE "audit_logs" FROM PUBLIC;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION "trg_prevent_song_versions_modification"()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'song_versions records are immutable: DELETE operations are strictly prohibited'
      USING ERRCODE = '55000';
  END IF;

  IF (
    NEW."id" IS DISTINCT FROM OLD."id" OR
    NEW."song_id" IS DISTINCT FROM OLD."song_id" OR
    NEW."version_number" IS DISTINCT FROM OLD."version_number" OR
    NEW."name" IS DISTINCT FROM OLD."name" OR
    NEW."description" IS DISTINCT FROM OLD."description" OR
    NEW."source_format" IS DISTINCT FROM OLD."source_format" OR
    NEW."canonical_payload" IS DISTINCT FROM OLD."canonical_payload" OR
    NEW."total_measures" IS DISTINCT FROM OLD."total_measures" OR
    NEW."total_notes" IS DISTINCT FROM OLD."total_notes" OR
    NEW."total_chords" IS DISTINCT FROM OLD."total_chords" OR
    NEW."created_by_user_id" IS DISTINCT FROM OLD."created_by_user_id" OR
    NEW."created_at" IS DISTINCT FROM OLD."created_at"
  ) THEN
    RAISE EXCEPTION 'song_versions content and provenance columns are immutable; only is_current pointer transitions are allowed'
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "trg_song_versions_immutability"
BEFORE UPDATE OR DELETE ON "song_versions"
FOR EACH ROW
EXECUTE FUNCTION "trg_prevent_song_versions_modification"();
--> statement-breakpoint
REVOKE TRUNCATE, DELETE ON TABLE "song_versions" FROM PUBLIC;
