ALTER TYPE "public"."driver_status" ADD VALUE 'BUSY';--> statement-breakpoint
ALTER TABLE "driver_pauses" ADD COLUMN "ocupado" boolean DEFAULT false NOT NULL;