PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_sources` (
	`id` text PRIMARY KEY NOT NULL,
	`platform` text NOT NULL,
	`key` text NOT NULL,
	`company` text NOT NULL,
	`company_slug` text NOT NULL,
	`params` text NOT NULL,
	`last_run_at` integer,
	`last_complete_run_at` integer,
	`last_listed_at` integer,
	`last_status` text,
	`consecutive_failures` integer DEFAULT 0 NOT NULL,
	`failure_count` integer DEFAULT 0 NOT NULL,
	`listing_validator` text,
	`status` text DEFAULT 'active' NOT NULL,
	`next_due_at` integer DEFAULT 0 NOT NULL,
	`tier` text DEFAULT 'normal' NOT NULL
);
--> statement-breakpoint
INSERT INTO `__new_sources`("id", "platform", "key", "company", "company_slug", "params", "last_run_at", "last_complete_run_at", "last_listed_at", "last_status", "consecutive_failures", "failure_count", "listing_validator", "status", "next_due_at", "tier") SELECT "id", "platform", "key", "company", "company_slug", "params", "last_run_at", "last_complete_run_at", "last_listed_at", "last_status", "consecutive_failures", "failure_count", "listing_validator", "status", "next_due_at", "tier" FROM `sources`;--> statement-breakpoint
DROP TABLE `sources`;--> statement-breakpoint
ALTER TABLE `__new_sources` RENAME TO `sources`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `sources_next_due_idx` ON `sources` (`next_due_at`);--> statement-breakpoint
CREATE INDEX `sources_last_listed_idx` ON `sources` (`last_listed_at`);