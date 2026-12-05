DROP INDEX IF EXISTS "idx_audio_assets_song_checksum";
--> statement-breakpoint
DROP INDEX IF EXISTS "idx_omr_proposals_song_id";
--> statement-breakpoint
DROP INDEX IF EXISTS "idx_omr_proposals_audio_asset_id";
--> statement-breakpoint
ALTER TABLE "omr_proposals" DROP COLUMN IF EXISTS "quality_report";
--> statement-breakpoint
ALTER TABLE "omr_proposals" DROP COLUMN IF EXISTS "cas_analysis_key";
--> statement-breakpoint
ALTER TABLE "omr_proposals" DROP COLUMN IF EXISTS "song_id";
--> statement-breakpoint
ALTER TABLE "omr_proposals" DROP COLUMN IF EXISTS "audio_asset_id";
