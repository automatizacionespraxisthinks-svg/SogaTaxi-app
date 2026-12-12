CREATE TABLE "direcciones_fijadas" (
	"id" uuid PRIMARY KEY NOT NULL,
	"clave" text NOT NULL,
	"direccion" text NOT NULL,
	"con_nomenclatura" boolean NOT NULL,
	"lat" double precision NOT NULL,
	"lng" double precision NOT NULL,
	"nota" text,
	"guardada_por_id" uuid,
	"guardada_por_nombre" text NOT NULL,
	"creada_en" timestamp with time zone DEFAULT now() NOT NULL,
	"actualizada_en" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "direcciones_con_problemas" ADD COLUMN "sugerido_por" text;--> statement-breakpoint
ALTER TABLE "direcciones_con_problemas" ADD COLUMN "conductores_lejos" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "direcciones_con_problemas" ADD COLUMN "descartada_en" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "rides" ADD COLUMN "llego_detenido" boolean;--> statement-breakpoint
CREATE UNIQUE INDEX "direcciones_fijadas_clave_key" ON "direcciones_fijadas" USING btree ("clave");