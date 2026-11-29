-- Rollback 0021: Reverts structural hardening added in Migration 0021 cleanly (preserving rows)
-- Bethesda Worship Studio - GATE 4 Stage 2A

-- 1. Eliminar triggers y funciones introducidos en 0021
DROP TRIGGER IF EXISTS "trg_song_versions_immutability" ON "song_versions";
--> statement-breakpoint
DROP FUNCTION IF EXISTS "trg_prevent_song_versions_modification"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "trg_audit_logs_immutability" ON "audit_logs";
--> statement-breakpoint
DROP FUNCTION IF EXISTS "trg_prevent_audit_logs_modification"();
--> statement-breakpoint

-- 2. Eliminar índices introducidos en 0021 y restaurar índices previos de schema 0000..0020
DROP INDEX IF EXISTS "idx_users_email_lower_unique";
--> statement-breakpoint
DROP INDEX IF EXISTS "idx_song_metadata_song_id_unique";
--> statement-breakpoint
DROP INDEX IF EXISTS "idx_song_versions_single_current";
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_song_sources_job_id" ON "song_sources" USING btree ("job_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_cas_deletion_intents_key" ON "cas_deletion_intents" USING btree ("storage_key");
--> statement-breakpoint

-- 3. Eliminar restricciones agregadas en setlist_items, songs, audit_logs y song_versions
ALTER TABLE "setlist_items" DROP CONSTRAINT IF EXISTS "uq_setlist_items_setlist_sequence";
--> statement-breakpoint
ALTER TABLE "setlist_items" DROP CONSTRAINT IF EXISTS "setlist_items_type_song_check";
--> statement-breakpoint
ALTER TABLE "songs" DROP CONSTRAINT IF EXISTS "songs_status_check";
--> statement-breakpoint
ALTER TABLE "songs" DROP CONSTRAINT IF EXISTS "songs_current_version_id_song_versions_id_fk";
--> statement-breakpoint

ALTER TABLE "audit_logs" DROP CONSTRAINT IF EXISTS "audit_logs_user_id_users_id_fk";
--> statement-breakpoint
ALTER TABLE "audit_logs"
  ADD CONSTRAINT "audit_logs_user_id_users_id_fk"
  FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
--> statement-breakpoint

ALTER TABLE "song_versions" DROP CONSTRAINT IF EXISTS "song_versions_song_id_songs_id_fk";
--> statement-breakpoint
ALTER TABLE "song_versions"
  ADD CONSTRAINT "song_versions_song_id_songs_id_fk"
  FOREIGN KEY ("song_id") REFERENCES "public"."songs"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
--> statement-breakpoint

-- 4. Eliminar tabla visual_documents
DROP TABLE IF EXISTS "visual_documents";
