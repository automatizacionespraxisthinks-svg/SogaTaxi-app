CREATE TABLE "cancelaciones_app" (
	"id" uuid PRIMARY KEY NOT NULL,
	"instalacion" uuid NOT NULL,
	"huella" text NOT NULL,
	"pedido_en" timestamp with time zone NOT NULL,
	"creada_en" timestamp with time zone DEFAULT now() NOT NULL,
	"suspendido_hasta" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX "cancelaciones_app_pedido_key" ON "cancelaciones_app" USING btree ("instalacion","pedido_en");--> statement-breakpoint
CREATE INDEX "cancelaciones_app_huella_idx" ON "cancelaciones_app" USING btree ("huella");