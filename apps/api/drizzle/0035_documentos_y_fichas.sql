CREATE TABLE "documents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"type_id" uuid NOT NULL,
	"driver_id" uuid,
	"vehicle_id" uuid,
	"numero" text,
	"vence_el" date,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "documents_un_dueno_check" CHECK (("documents"."driver_id" is null) <> ("documents"."vehicle_id" is null))
);
--> statement-breakpoint
CREATE TABLE "document_exceptions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"driver_id" uuid,
	"vehicle_id" uuid,
	"motivo" text NOT NULL,
	"hasta" timestamp with time zone NOT NULL,
	"created_by" uuid,
	"created_by_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by_name" text,
	CONSTRAINT "document_exceptions_un_dueno_check" CHECK (("document_exceptions"."driver_id" is null) <> ("document_exceptions"."vehicle_id" is null))
);
--> statement-breakpoint
CREATE TABLE "document_reminders" (
	"id" uuid PRIMARY KEY NOT NULL,
	"driver_id" uuid NOT NULL,
	"clave" text NOT NULL,
	"vehicle_id" uuid,
	"vence_el" date NOT NULL,
	"plazo" integer NOT NULL,
	"shown_at" timestamp with time zone DEFAULT now() NOT NULL,
	"seen_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "document_types" (
	"id" uuid PRIMARY KEY NOT NULL,
	"clave" text NOT NULL,
	"nombre" text NOT NULL,
	"entidad" text NOT NULL,
	"avisa" boolean DEFAULT true NOT NULL,
	"bloquea" boolean DEFAULT false NOT NULL,
	"fijo" boolean DEFAULT false NOT NULL,
	"activo" boolean DEFAULT true NOT NULL,
	"orden" integer DEFAULT 100 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_types_entidad_check" CHECK ("document_types"."entidad" in ('conductor', 'vehiculo'))
);
--> statement-breakpoint
ALTER TABLE "drivers" ADD COLUMN "license_number" text;--> statement-breakpoint
ALTER TABLE "drivers" ADD COLUMN "license_category" text;--> statement-breakpoint
ALTER TABLE "drivers" ADD COLUMN "address" text;--> statement-breakpoint
ALTER TABLE "drivers" ADD COLUMN "birth_date" date;--> statement-breakpoint
ALTER TABLE "drivers" ADD COLUMN "emergency_name" text;--> statement-breakpoint
ALTER TABLE "drivers" ADD COLUMN "emergency_phone" text;--> statement-breakpoint
ALTER TABLE "fleet_rules" ADD COLUMN "dias_de_aviso" integer[] DEFAULT '{30,15,7,1}'::integer[] NOT NULL;--> statement-breakpoint
ALTER TABLE "fleet_rules" ADD COLUMN "avisar_al_conductor" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "fleet_rules" ADD COLUMN "avisar_a_la_oficina" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "vehicles" ADD COLUMN "soat_number" text;--> statement-breakpoint
ALTER TABLE "vehicles" ADD COLUMN "rto_number" text;--> statement-breakpoint
ALTER TABLE "vehicles" ADD COLUMN "owner_phone" text;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_type_id_document_types_id_fk" FOREIGN KEY ("type_id") REFERENCES "public"."document_types"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_driver_id_drivers_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."drivers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_vehicle_id_vehicles_id_fk" FOREIGN KEY ("vehicle_id") REFERENCES "public"."vehicles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_exceptions" ADD CONSTRAINT "document_exceptions_driver_id_drivers_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."drivers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_exceptions" ADD CONSTRAINT "document_exceptions_vehicle_id_vehicles_id_fk" FOREIGN KEY ("vehicle_id") REFERENCES "public"."vehicles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_exceptions" ADD CONSTRAINT "document_exceptions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_reminders" ADD CONSTRAINT "document_reminders_driver_id_drivers_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."drivers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_reminders" ADD CONSTRAINT "document_reminders_vehicle_id_vehicles_id_fk" FOREIGN KEY ("vehicle_id") REFERENCES "public"."vehicles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "documents_driver_key" ON "documents" USING btree ("type_id","driver_id") WHERE "documents"."driver_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "documents_vehicle_key" ON "documents" USING btree ("type_id","vehicle_id") WHERE "documents"."vehicle_id" is not null;--> statement-breakpoint
CREATE INDEX "documents_vence_idx" ON "documents" USING btree ("vence_el");--> statement-breakpoint
CREATE INDEX "document_exceptions_driver_idx" ON "document_exceptions" USING btree ("driver_id","hasta");--> statement-breakpoint
CREATE INDEX "document_exceptions_vehicle_idx" ON "document_exceptions" USING btree ("vehicle_id","hasta");--> statement-breakpoint
CREATE UNIQUE INDEX "document_reminders_key" ON "document_reminders" USING btree ("driver_id","clave",coalesce("vehicle_id", '00000000-0000-0000-0000-000000000000'::uuid),"vence_el","plazo");--> statement-breakpoint
CREATE INDEX "document_reminders_driver_idx" ON "document_reminders" USING btree ("driver_id","shown_at");--> statement-breakpoint
CREATE UNIQUE INDEX "document_types_clave_key" ON "document_types" USING btree ("clave");--> statement-breakpoint
-- Los documentos de partida. Los tres primeros son los de siempre: su fecha
-- sigue en su columna (license_expires_on, soat_expires_on, rto_expires_on).
-- Los otros tres son nuevos y guardan la fecha en "documents".
INSERT INTO "document_types" ("id", "clave", "nombre", "entidad", "avisa", "bloquea", "fijo", "orden") VALUES
  ('0d0c0000-0000-4000-8000-000000000001', 'licencia', 'Licencia de conducción', 'conductor', true, true, true, 10),
  ('0d0c0000-0000-4000-8000-000000000002', 'soat', 'SOAT', 'vehiculo', true, true, true, 20),
  ('0d0c0000-0000-4000-8000-000000000003', 'tecnomecanica', 'Técnico-mecánica', 'vehiculo', true, true, true, 30),
  ('0d0c0000-0000-4000-8000-000000000004', 'tarjeta_operacion', 'Tarjeta de operación', 'vehiculo', true, true, false, 40),
  ('0d0c0000-0000-4000-8000-000000000005', 'poliza_contractual', 'Póliza contractual', 'vehiculo', true, false, false, 50),
  ('0d0c0000-0000-4000-8000-000000000006', 'poliza_extracontractual', 'Póliza extracontractual', 'vehiculo', true, false, false, 60)
ON CONFLICT DO NOTHING;
