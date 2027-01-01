ALTER TABLE "rides" ADD COLUMN "nombre_cliente" text;--> statement-breakpoint
-- Las carreras de antes quedan con el nombre que muestran hoy: así no cambian
-- cuando otra persona pida desde el mismo celular.
UPDATE "rides" r SET "nombre_cliente" = c."name" FROM "customers" c WHERE c."id" = r."customer_id" AND c."name" IS NOT NULL;
