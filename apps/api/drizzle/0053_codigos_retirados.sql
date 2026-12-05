-- Los códigos retirados (05/12/2026). Cuando a un conductor se le cambia el
-- código en su ficha, el anterior queda aquí y no se le vuelve a dar a nadie:
-- la bitácora nombra a cada conductor por su código y no se borra, así que
-- dos personas con el mismo código se mezclarían. El mismo conductor sí puede
-- volver a tomar uno suyo.
CREATE TABLE "codigos_retirados" (
	"code" text PRIMARY KEY NOT NULL,
	"driver_id" uuid NOT NULL,
	"retirado_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "codigos_retirados" ADD CONSTRAINT "codigos_retirados_driver_id_drivers_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."drivers"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- La base también lo hace cumplir, para lo que no pasa por la API (las
-- herramientas de línea de comandos, el SQL del listado maestro): un código
-- retirado de otro conductor no entra en `drivers`. Sale como violación de
-- unicidad con el nombre de la tabla, para que la API dé un mensaje claro.
CREATE FUNCTION "codigo_no_retirado"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "codigos_retirados" WHERE "code" = NEW."code" AND "driver_id" <> NEW."id") THEN
    RAISE EXCEPTION 'El código % fue de otro conductor y no se vuelve a usar', NEW."code"
      USING ERRCODE = 'unique_violation', CONSTRAINT = 'codigos_retirados_pkey';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER "drivers_codigo_no_retirado" BEFORE INSERT OR UPDATE OF "code" ON "drivers"
  FOR EACH ROW EXECUTE FUNCTION "codigo_no_retirado"();
