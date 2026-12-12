CREATE TABLE "emergencias" (
	"id" uuid PRIMARY KEY NOT NULL,
	"driver_id" uuid NOT NULL,
	"vehicle_id" uuid,
	"ride_id" uuid,
	"lat" double precision,
	"lng" double precision,
	"clave_del_telefono" text,
	"oprimida_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"atendida_por_id" uuid,
	"atendida_por" text,
	"atendida_at" timestamp with time zone,
	"cerrada_por_id" uuid,
	"cerrada_por" text,
	"cerrada_at" timestamp with time zone,
	"resultado" text,
	"nota" text
);
--> statement-breakpoint
ALTER TABLE "drivers" ADD COLUMN "en_emergencia" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "emergencias" ADD CONSTRAINT "emergencias_driver_id_drivers_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."drivers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emergencias" ADD CONSTRAINT "emergencias_vehicle_id_vehicles_id_fk" FOREIGN KEY ("vehicle_id") REFERENCES "public"."vehicles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emergencias" ADD CONSTRAINT "emergencias_ride_id_rides_id_fk" FOREIGN KEY ("ride_id") REFERENCES "public"."rides"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emergencias" ADD CONSTRAINT "emergencias_atendida_por_id_users_id_fk" FOREIGN KEY ("atendida_por_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "emergencias" ADD CONSTRAINT "emergencias_cerrada_por_id_users_id_fk" FOREIGN KEY ("cerrada_por_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "emergencias_abierta_uq" ON "emergencias" USING btree ("driver_id") WHERE "emergencias"."cerrada_at" is null;--> statement-breakpoint
CREATE INDEX "emergencias_fecha_idx" ON "emergencias" USING btree ("created_at");