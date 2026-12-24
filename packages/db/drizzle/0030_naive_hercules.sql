DROP INDEX `runs_pack_idx`;--> statement-breakpoint
ALTER TABLE `runs` DROP COLUMN `raw_key`;--> statement-breakpoint
ALTER TABLE `runs` DROP COLUMN `raw_uploaded`;