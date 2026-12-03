ALTER TYPE "public"."ride_status" ADD VALUE 'SCHEDULED' BEFORE 'PENDING';--> statement-breakpoint
ALTER TABLE "rides" ADD COLUMN "scheduled_for" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "rides" ADD COLUMN "scheduled_lead_minutes" integer;--> statement-breakpoint
ALTER TABLE "rides" ADD COLUMN "reservada_en" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "rides_scheduled_for_idx" ON "rides" USING btree ("scheduled_for") WHERE "rides"."scheduled_for" is not null and "rides"."reservada_en" is null;