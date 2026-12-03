CREATE TABLE "driver_pauses" (
	"id" uuid PRIMARY KEY NOT NULL,
	"driver_id" uuid NOT NULL,
	"shift_id" uuid NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "driver_shifts" ADD COLUMN "cierre" text;--> statement-breakpoint
ALTER TABLE "driver_pauses" ADD CONSTRAINT "driver_pauses_driver_id_drivers_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."drivers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_pauses" ADD CONSTRAINT "driver_pauses_shift_id_driver_shifts_id_fk" FOREIGN KEY ("shift_id") REFERENCES "public"."driver_shifts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "driver_pauses_shift_idx" ON "driver_pauses" USING btree ("shift_id");--> statement-breakpoint
CREATE INDEX "driver_pauses_open_idx" ON "driver_pauses" USING btree ("driver_id") WHERE "driver_pauses"."ended_at" is null;--> statement-breakpoint
CREATE INDEX "driver_positions_ride_idx" ON "driver_positions" USING btree ("ride_id","recorded_at") WHERE "driver_positions"."ride_id" is not null;