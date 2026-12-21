ALTER TABLE "runs" ADD COLUMN "agent_job_id" uuid;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "lock_retry_at" timestamp with time zone;