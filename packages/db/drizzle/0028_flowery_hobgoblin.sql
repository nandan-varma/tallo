CREATE TABLE `blob_gc` (
	`hash` text PRIMARY KEY NOT NULL,
	`queued_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `housekeeping_runs` (
	`id` integer PRIMARY KEY NOT NULL,
	`started_at` integer NOT NULL,
	`finished_at` integer NOT NULL,
	`ms` integer NOT NULL,
	`steps` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `scratch_state` (
	`id` integer PRIMARY KEY NOT NULL,
	`cursor` text NOT NULL
);
