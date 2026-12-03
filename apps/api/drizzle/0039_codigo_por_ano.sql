CREATE TABLE "ride_code_counters" (
	"year" integer PRIMARY KEY NOT NULL,
	"last" integer NOT NULL
);
--> statement-breakpoint
-- Cada año arranca donde va: el contador nunca entrega un número menor que
-- el último código ya usado ese año.
INSERT INTO "ride_code_counters" ("year", "last")
SELECT substring("code" from 3 for 4)::int, max(substring("code" from 8)::int)
FROM "rides"
WHERE "code" ~ '^R-[0-9]{4}-[0-9]{1,9}$'
GROUP BY 1;
