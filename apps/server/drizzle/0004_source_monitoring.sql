ALTER TABLE "sources" ADD COLUMN "monitoring" jsonb;--> statement-breakpoint
ALTER TABLE "sources" ADD COLUMN "availability" jsonb;--> statement-breakpoint
ALTER TABLE "sources" ADD COLUMN "preparation" jsonb;--> statement-breakpoint
ALTER TABLE "sources" ADD COLUMN "preparation_token_hash" text;--> statement-breakpoint
ALTER TABLE "sources" ADD COLUMN "deliveries" jsonb;--> statement-breakpoint
ALTER TABLE "sources" ADD CONSTRAINT "sources_preparation_token_hash_unique" UNIQUE("preparation_token_hash");