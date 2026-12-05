-- GATE 6: Additive audio transcription linkage, indexed ownership queries, and CAS externalization metadata.
-- Historical migrations 0000-0021 remain strictly unmodified.

ALTER TABLE "omr_proposals"
  ADD COLUMN IF NOT EXISTS "audio_asset_id" uuid REFERENCES "public"."audio_assets"("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "omr_proposals"
  ADD COLUMN IF NOT EXISTS "song_id" uuid REFERENCES "public"."songs"("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "omr_proposals"
  ADD COLUMN IF NOT EXISTS "cas_analysis_key" text;
--> statement-breakpoint
ALTER TABLE "omr_proposals"
  ADD COLUMN IF NOT EXISTS "quality_report" jsonb;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_omr_proposals_audio_asset_id" ON "omr_proposals" USING btree ("audio_asset_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_omr_proposals_song_id" ON "omr_proposals" USING btree ("song_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_audio_assets_song_checksum" ON "audio_assets" USING btree ("song_id", "checksum_sha256");
