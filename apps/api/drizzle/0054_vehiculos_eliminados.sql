-- Vehículos eliminados (06/12/2026). El que tiene turnos o carreras se queda
-- para el historial, marcado con eliminado_at; la placa y el número interno
-- quedan libres para otro vehículo, así que la unicidad es solo entre vigentes.
DROP INDEX "vehicles_plate_key";--> statement-breakpoint
DROP INDEX "vehicles_internal_number_key";--> statement-breakpoint
ALTER TABLE "vehicles" ADD COLUMN "eliminado_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "vehicles_plate_key" ON "vehicles" USING btree ("plate") WHERE eliminado_at is null;--> statement-breakpoint
CREATE UNIQUE INDEX "vehicles_internal_number_key" ON "vehicles" USING btree ("internal_number") WHERE eliminado_at is null;