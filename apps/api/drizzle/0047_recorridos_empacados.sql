CREATE TABLE "driver_tracks" (
	"shift_id" uuid PRIMARY KEY NOT NULL,
	"driver_id" uuid NOT NULL,
	"desde" timestamp with time zone NOT NULL,
	"hasta" timestamp with time zone NOT NULL,
	"puntos" integer NOT NULL,
	"ultima_lat" double precision NOT NULL,
	"ultima_lng" double precision NOT NULL,
	"datos" bytea NOT NULL,
	"empacado_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "driver_tracks" ADD CONSTRAINT "driver_tracks_shift_id_driver_shifts_id_fk" FOREIGN KEY ("shift_id") REFERENCES "public"."driver_shifts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_tracks" ADD CONSTRAINT "driver_tracks_driver_id_drivers_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."drivers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "driver_tracks_driver_idx" ON "driver_tracks" USING btree ("driver_id","hasta");--> statement-breakpoint
CREATE INDEX "driver_tracks_hasta_idx" ON "driver_tracks" USING btree ("hasta");--> statement-breakpoint
-- Los datos ya van comprimidos: que Postgres no intente comprimirlos otra vez.
ALTER TABLE "driver_tracks" ALTER COLUMN "datos" SET STORAGE EXTERNAL;