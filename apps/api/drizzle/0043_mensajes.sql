CREATE TABLE "driver_messages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"driver_id" uuid NOT NULL,
	"de" text NOT NULL,
	"texto" text NOT NULL,
	"rapida" text,
	"user_id" uuid,
	"user_name" text,
	"client_id" text NOT NULL,
	"difusion_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delivered_at" timestamp with time zone,
	"read_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "driver_messages" ADD CONSTRAINT "driver_messages_driver_id_drivers_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."drivers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "driver_messages_driver_idx" ON "driver_messages" USING btree ("driver_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "driver_messages_client_idx" ON "driver_messages" USING btree ("driver_id","de","client_id");--> statement-breakpoint
CREATE INDEX "driver_messages_unread_idx" ON "driver_messages" USING btree ("driver_id","de") WHERE "driver_messages"."read_at" is null;--> statement-breakpoint
CREATE INDEX "driver_messages_created_idx" ON "driver_messages" USING btree ("created_at");--> statement-breakpoint
-- Las operadoras ya atienden a los conductores: el permiso nuevo se le da a
-- todo rol que hoy puede despachar. A los demás se les da desde Sistema · Roles.
UPDATE "roles" SET "permissions" = "permissions" || '["mensajes.conductores"]'::jsonb
 WHERE jsonb_exists("permissions", 'carreras.despachar') AND NOT jsonb_exists("permissions", 'mensajes.conductores');
