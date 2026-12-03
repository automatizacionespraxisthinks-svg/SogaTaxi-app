-- La empresa no maneja tarifas desde el sistema (se quitaron el 12/11/2026) y
-- ningún código lee ni escribe esta tabla; ninguna otra la referencia. Se
-- borra por decisión del 03/12/2026. Las columnas fare_* de rides se quedan.
DROP TABLE "fare_rules" CASCADE;
