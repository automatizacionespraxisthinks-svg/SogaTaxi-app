CREATE TABLE "turnos" (
	"driver_id" uuid PRIMARY KEY NOT NULL,
	"cola_id" text NOT NULL,
	"desde" timestamp with time zone DEFAULT now() NOT NULL,
	"fuera_desde" timestamp with time zone,
	"motivo_fuera" text,
	"avisado_fuera" boolean DEFAULT false NOT NULL,
	"ride_id" uuid,
	"avisado_puesto_2" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "turnos_eventos" (
	"id" uuid PRIMARY KEY NOT NULL,
	"driver_id" uuid NOT NULL,
	"cola_id" text NOT NULL,
	"tipo" text NOT NULL,
	"detalle" text,
	"ride_id" uuid,
	"actor" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "dispatch_settings" ADD COLUMN "turnos" jsonb;--> statement-breakpoint
ALTER TABLE "ride_offers" ADD COLUMN "de_turno" text;--> statement-breakpoint
ALTER TABLE "ride_offers" ADD COLUMN "recordatorios" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "rides" ADD COLUMN "cola_id" text;--> statement-breakpoint
ALTER TABLE "rides" ADD COLUMN "despacho_turnos" jsonb;--> statement-breakpoint
ALTER TABLE "turnos" ADD CONSTRAINT "turnos_driver_id_drivers_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."drivers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "turnos" ADD CONSTRAINT "turnos_ride_id_rides_id_fk" FOREIGN KEY ("ride_id") REFERENCES "public"."rides"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "turnos_eventos" ADD CONSTRAINT "turnos_eventos_driver_id_drivers_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."drivers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "turnos_cola_idx" ON "turnos" USING btree ("cola_id","desde");--> statement-breakpoint
CREATE INDEX "turnos_eventos_cola_idx" ON "turnos_eventos" USING btree ("cola_id","at");--> statement-breakpoint
CREATE INDEX "turnos_eventos_conductor_idx" ON "turnos_eventos" USING btree ("driver_id","at");