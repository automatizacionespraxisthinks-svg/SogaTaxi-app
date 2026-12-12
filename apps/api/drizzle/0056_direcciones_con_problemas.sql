CREATE TABLE "direcciones_con_problemas" (
	"id" uuid PRIMARY KEY NOT NULL,
	"clave" text NOT NULL,
	"direccion" text NOT NULL,
	"con_nomenclatura" boolean NOT NULL,
	"barrio" text,
	"nivel" text NOT NULL,
	"lat" double precision,
	"lng" double precision,
	"ubicada_como" text,
	"motivo" text,
	"veces" integer DEFAULT 1 NOT NULL,
	"ultima_carrera_id" uuid,
	"primera_vez" timestamp with time zone DEFAULT now() NOT NULL,
	"ultima_vez" timestamp with time zone DEFAULT now() NOT NULL,
	"resuelta_en" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "direcciones_con_problemas" ADD CONSTRAINT "direcciones_con_problemas_ultima_carrera_id_rides_id_fk" FOREIGN KEY ("ultima_carrera_id") REFERENCES "public"."rides"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "direcciones_con_problemas_clave_key" ON "direcciones_con_problemas" USING btree ("clave");--> statement-breakpoint
CREATE INDEX "direcciones_con_problemas_lista_idx" ON "direcciones_con_problemas" USING btree ("resuelta_en","veces");