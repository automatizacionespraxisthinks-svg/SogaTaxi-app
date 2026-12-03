-- =============================================================================
-- Catálogo de lugares de SogaTaxi
-- Generado el 2026-12-02 desde «veredas-sogamoso.geojson» · 25 lugares
-- =============================================================================
--
-- ANTES DE EJECUTAR
--   1. Ejecútalo ENTERO como script, en la base «sogataxi»:
--      DBeaver: Alt+X · pgAdmin: F5 · psql: \i ruta/al/archivo.sql
--   2. Al final sale qué pasó con cada lugar. Todo va en una sola transacción.
--      PARA PROBAR SIN GUARDAR NADA: cambia el COMMIT de la última línea por
--      ROLLBACK. Si el resultado cuadra, vuelve a poner COMMIT y ejecútalo.
--
-- Cada lugar entra en la zona donde cae, con el tipo de esa zona. Si no cae en
-- ninguna, entra en la más cercana que lo tenga a su alcance (1 km un barrio,
-- 3 km una vereda), igual que el panel. Si queda lejos de todas, se carga SIN
-- zona: el despacho es por cercanía y no la necesita.
--
-- Se puede ejecutar otra vez: un lugar con el mismo nombre se actualiza en vez
-- de duplicarse. Si una palabra clave ya es de otro lugar de la base, ese lugar
-- no se carga y el resultado dice cuál choca.
-- =============================================================================

begin;

-- Igual que nucleoDe() de la app: minúsculas, sin tildes ni signos, y sin
-- artículos ni preposiciones («la terminal» y «terminal» son la misma).
create function pg_temp.clave(t text) returns text language sql immutable as $$
  select btrim(regexp_replace(regexp_replace(
    ' ' || regexp_replace(
      translate(lower(t), 'áàäâãåāéèëêēíìïîīóòöôõōúùüûūñç', 'aaaaaaaeeeeeiiiiioooooouuuuunc'),
      '[^a-z0-9]+', ' ', 'g') || ' ',
    ' ((el|la|los|las|lo|al|del|de|a|en|y|un|una|unos|unas) )+', ' ', 'g'),
    ' +', ' ', 'g'))
$$;

-- Si un punto cae dentro del polígono de una zona. Mismo cálculo (rayo) que
-- la app; el polígono es GeoJSON, en [lng, lat]. El CASE anidado no es
-- adorno: garantiza que no se divida por cero en una arista horizontal.
create function pg_temp.en_zona(lat float8, lng float8, poligono jsonb) returns boolean language sql immutable as $$
  select coalesce(sum(case when (y1 > lat) <> (y2 > lat)
                           then case when lng < (x2 - x1) * (lat - y1) / (y2 - y1) + x1 then 1 else 0 end
                           else 0 end) % 2 = 1, false)
    from (
      select (a.p->>0)::float8 x1, (a.p->>1)::float8 y1, (b.p->>0)::float8 x2, (b.p->>1)::float8 y2
        from jsonb_array_elements(poligono->'coordinates'->0) with ordinality a(p, i)
        join jsonb_array_elements(poligono->'coordinates'->0) with ordinality b(p, j) on b.j = a.i + 1
    ) aristas
$$;

-- Distancia en km entre dos puntos (haversine), como haversineKm() de la app.
create function pg_temp.km(lat1 float8, lng1 float8, lat2 float8, lng2 float8) returns float8 language sql immutable as $$
  select 2 * 6371 * asin(sqrt(
    power(sin(radians(lat2 - lat1) / 2), 2) +
    cos(radians(lat1)) * cos(radians(lat2)) * power(sin(radians(lng2 - lng1) / 2), 2)))
$$;

-- Centro y radio de cada zona activa, leídos de su polígono como hace
-- centroYRadioDe() en la app: el centro del rectángulo que la envuelve y el
-- vértice más lejano.
create temp table carga_zonas on commit drop as
  with caja as (
    select z.id, z.name, z.kind, z.polygon,
           (min((v->>1)::float8) + max((v->>1)::float8)) / 2 as clat,
           (min((v->>0)::float8) + max((v->>0)::float8)) / 2 as clng
      from zones z, jsonb_array_elements(z.polygon->'coordinates'->0) v
     where z.active
     group by z.id, z.name, z.kind, z.polygon
  )
  select c.*, (select max(pg_temp.km(c.clat, c.clng, (v->>1)::float8, (v->>0)::float8))
                 from jsonb_array_elements(c.polygon->'coordinates'->0) v) as radio
    from caja c;

create temp table carga_lugares (orden int, nombre text, aliases jsonb, lat float8, lng float8) on commit drop;
insert into carga_lugares values
  (1, 'Vereda Alcaparral', '[]'::jsonb, 5.74311, -72.941519),
  (2, 'Vereda Barroblanco', '[]'::jsonb, 5.687501, -72.877833),
  (3, 'Vereda Callejuelas', '[]'::jsonb, 5.658196, -72.944521),
  (4, 'Vereda Cañas', '[]'::jsonb, 5.592458, -72.825242),
  (5, 'Vereda Cruz Blanca', '[]'::jsonb, 5.699064, -72.874823),
  (6, 'Vereda El Crucero', '[]'::jsonb, 5.618256, -72.905613),
  (7, 'Vereda El Hatillo', '[]'::jsonb, 5.667066, -72.888129),
  (8, 'Vereda El Junes', '[]'::jsonb, 5.661522, -72.929631),
  (9, 'Vereda El Papayo', '[]'::jsonb, 5.666389, -72.928214),
  (10, 'Vereda El Portillo', '[]'::jsonb, 5.724499, -72.887591),
  (11, 'Vereda El Resbalon', '[]'::jsonb, 5.672294, -72.926621),
  (12, 'Vereda Enterrada', '[]'::jsonb, 5.644731, -72.926146),
  (13, 'Vereda Fuente Flores', '[]'::jsonb, 5.670679, -72.95638),
  (14, 'Vereda Las Cintas', '[]'::jsonb, 5.617485, -72.873556),
  (15, 'Vereda Milagro y Playita', '[]'::jsonb, 5.688253, -72.924424),
  (16, 'Vereda Morcá', '[]'::jsonb, 5.721039, -72.890928),
  (17, 'Vereda Papaya', '[]'::jsonb, 5.666749, -72.92377),
  (18, 'Vereda Pedregal', '[]'::jsonb, 5.643464, -72.94167),
  (19, 'Vereda Peña Barrancas', '[]'::jsonb, 5.636969, -72.879575),
  (20, 'Vereda Peña De Los Viles', '[]'::jsonb, 5.624138, -72.800214),
  (21, 'Vereda Pinzon', '[]'::jsonb, 5.671343, -72.964956),
  (22, 'Vereda Piscicultura', '[]'::jsonb, 5.612575, -72.863418),
  (23, 'Vereda San Pedro', '[]'::jsonb, 5.727275, -72.888208),
  (24, 'Vereda Vanegas', '[]'::jsonb, 5.664532, -72.965906),
  (25, 'Vereda Venecia', '[]'::jsonb, 5.689415, -72.947272);

create temp table carga_informe (orden int, lugar text, resultado text, zona text, detalle text) on commit drop;

do $$
declare
  r record;
  zona record;
  v_zona uuid;
  v_nombre text;
  v_tipo zone_kind;
  existente uuid;
  choque text;
begin
  for r in select * from carga_lugares order by orden loop
    -- La que lo contiene (si dos vecinas se pisan, la del centro más cercano)
    -- o la más cercana hasta su borde, dentro de su alcance.
    select z.id, z.name, z.kind into zona
      from (
        select cz.*, pg_temp.en_zona(r.lat, r.lng, cz.polygon) as dentro,
               pg_temp.km(r.lat, r.lng, cz.clat, cz.clng) as al_centro
          from carga_zonas cz
      ) z
     where z.dentro or greatest(0, z.al_centro - z.radio) <= case when z.kind::text = 'rural' then 3 else 1 end
     order by z.dentro desc,
              case when z.dentro then z.al_centro else greatest(0, z.al_centro - z.radio) end
     limit 1;
    if found then
      v_zona := zona.id; v_nombre := zona.name; v_tipo := zona.kind;
    else
      v_zona := null; v_nombre := 'Sin zona'; v_tipo := 'rural';
    end if;

    select p.id into existente
      from places p
     where pg_temp.clave(p.name) = pg_temp.clave(r.nombre)
     order by p.active desc
     limit 1;

    -- Ninguna palabra (nombre o palabra clave) puede ser de otro lugar activo.
    select p.name into choque
      from places p
      cross join lateral (select p.name as w union all select jsonb_array_elements_text(p.aliases)) suyas
     where p.active
       and (existente is null or p.id <> existente)
       and pg_temp.clave(suyas.w) in (
         select pg_temp.clave(x) from (select r.nombre as x union all select jsonb_array_elements_text(r.aliases)) nuevas
       )
     limit 1;
    if choque is not null then
      insert into carga_informe values (r.orden, r.nombre, 'Choca', v_nombre,
        format('Comparte nombre o palabra clave con «%s». No se carga.', choque));
      continue;
    end if;

    if existente is null then
      insert into places (id, name, kind, zone_id, lat, lng, aliases)
      values (gen_random_uuid(), r.nombre, v_tipo, v_zona, r.lat, r.lng, r.aliases);
      insert into carga_informe values (r.orden, r.nombre, 'Nuevo', v_nombre, null);
    else
      update places
         set lat = r.lat, lng = r.lng, aliases = r.aliases, zone_id = v_zona, kind = v_tipo, active = true
       where id = existente;
      insert into carga_informe values (r.orden, r.nombre, 'Actualizado', v_nombre, null);
    end if;
  end loop;
end $$;

/* ---------------------------------------------------------------- resultados --- */

-- 1. Resumen
select resultado as "Resultado", count(*) as "Lugares" from carga_informe group by resultado order by 1;

-- 2. Lugar por lugar
select orden as "#", lugar as "Lugar", resultado as "Resultado", coalesce(zona, '—') as "Zona",
       coalesce(detalle, '') as "Detalle"
  from carga_informe
 order by case resultado when 'Choca' then 0 else 1 end, orden;

-- 3. El catálogo como queda, por zona
select coalesce(z.name, 'Sin zona') as "Zona", count(*) as "Lugares activos"
  from places p left join zones z on z.id = p.zone_id
 where p.active
 group by z.name
 order by 2 desc;

-- ¿Todo bien? Deja COMMIT. ¿Era una prueba? Cámbialo por ROLLBACK y no se guarda nada.
commit;
