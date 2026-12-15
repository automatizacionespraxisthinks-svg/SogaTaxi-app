CREATE TABLE "clientes_app" (
	"id" uuid PRIMARY KEY NOT NULL,
	"token_hash" text NOT NULL,
	"nombre" text NOT NULL,
	"celular" text NOT NULL,
	"instalacion" uuid NOT NULL,
	"push_subscription" text,
	"bloqueado_en" timestamp with time zone,
	"cerrado_en" timestamp with time zone,
	"creado_en" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "rides" ADD COLUMN "cliente_app_id" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "clientes_app_token_key" ON "clientes_app" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "clientes_app_celular_idx" ON "clientes_app" USING btree ("celular");--> statement-breakpoint
CREATE INDEX "clientes_app_instalacion_idx" ON "clientes_app" USING btree ("instalacion");--> statement-breakpoint
ALTER TABLE "rides" ADD CONSTRAINT "rides_cliente_app_id_clientes_app_id_fk" FOREIGN KEY ("cliente_app_id") REFERENCES "public"."clientes_app"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "rides_cliente_app_idx" ON "rides" USING btree ("cliente_app_id","created_at") WHERE "rides"."cliente_app_id" is not null;