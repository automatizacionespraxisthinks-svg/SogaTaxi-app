import 'dotenv/config';
import { createHash } from 'node:crypto';
import { Pool } from 'pg';

/**
 * Toda la ficha del conductor se puede cambiar (04/12/2026), contra la API en
 * marcha. Lo que la ficha guarda, y que luego se lee igual:
 *
 *  1. El código: cambia, no se repite y es numérico.
 *  2. Los medios de pago y servicios.
 *  3. Los datos del vehículo: móvil, marca, modelo y puestos.
 *  4. Los documentos del vehículo —SOAT, técnico-mecánica y los agregados—:
 *     fecha y número, y se pueden borrar.
 *  5. El rol en el vehículo: un solo titular por vehículo.
 *  6. Sin «Gestionar conductores» no se cambia nada de esto.
 *
 * Usa al conductor 102 del seed y deja todo como estaba.
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-ficha-editable.ts
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const SUFIJO = Date.now().toString(36);
const ADMIN = '01a20000-0000-7000-8000-0000000a07a1';
const OPERADOR = '01a20000-0000-7000-8000-0000000a07a2';
const TOKENS = { admin: `tok-ficha-admin-${SUFIJO}`, operador: `tok-ficha-oper-${SUFIJO}` };
const CODIGO = '102';
const CODIGO_NUEVO = '99102';

let fallos = 0;
function assert(condicion: boolean, mensaje: string, contexto?: unknown): void {
  if (condicion) {
    console.log(`  ✓ ${mensaje}`);
    return;
  }
  fallos += 1;
  console.error(`  ✗ ${mensaje}`);
  if (contexto !== undefined) console.error('   ', JSON.stringify(contexto).slice(0, 500));
}

async function llamar(ruta: string, o: { sesion?: string; body?: unknown; method?: string } = {}) {
  const headers: Record<string, string> = {};
  if (o.body !== undefined) headers['content-type'] = 'application/json';
  if (o.sesion) headers.cookie = `tax_session=${o.sesion}`;
  const r = await fetch(`${BASE}${ruta}`, {
    method: o.method ?? (o.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
  });
  const texto = await r.text();
  let body: any = {};
  try {
    body = texto ? JSON.parse(texto) : {};
  } catch {
    body = { raw: texto };
  }
  return { status: r.status, body };
}

const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');

interface DocDeVehiculo {
  clave: string;
  nombre: string;
  venceEl: string | null;
  numero: string | null;
}
interface Vehiculo {
  id: string;
  plate: string;
  internalNumber: string | null;
  brand: string | null;
  modelYear: number | null;
  capacity: number;
  role: string;
  documentos: DocDeVehiculo[];
}
interface Ficha {
  id: string;
  code: string;
  vehiculos: Vehiculo[];
}

async function main(): Promise<void> {
  const db = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  await db.query(
    `insert into users (id, email, name, password_hash, role, totp_enabled) values
       ($1, 'e2e-nota@sogataxi.local', 'Prueba Nota', 'x', 'administrador', true),
       ($2, 'e2e-operador@sogataxi.local', 'Prueba Operadora', 'x', 'operador', true)
     on conflict (id) do nothing`,
    [ADMIN, OPERADOR],
  );
  await db.query(
    `insert into sessions (id, user_id, token_hash, expires_at)
     select gen_random_uuid(), u, h, now() + interval '1 hour' from unnest($1::uuid[], $2::text[]) as x(u, h)`,
    [[ADMIN, OPERADOR], [sha(TOKENS.admin), sha(TOKENS.operador)]],
  );

  const { rows } = await db.query<{ id: string; capacidades: string[]; acepta_pago_electronico: boolean }>(
    `select id, capacidades, acepta_pago_electronico from drivers where code = $1`,
    [CODIGO],
  );
  if (!rows[0]) throw new Error(`No está el conductor ${CODIGO} del seed`);
  const id = rows[0].id;
  const capacidadesAntes = rows[0].capacidades;
  const electronicoAntes = rows[0].acepta_pago_electronico;
  // Otro conductor al que se le pone una cédula un momento, para la prueba del código.
  const { rows: [otro] } = await db.query<{ id: string; document_encrypted: string | null; document_hash: string | null }>(
    `select id, document_encrypted, document_hash from drivers where code = '103'`,
  );
  const leer = async () => {
    const r = await llamar(`/v1/admin/documentos/ficha/conductor/${id}`, { sesion: TOKENS.admin });
    if (r.status !== 200) throw new Error(`No se pudo leer la ficha (${r.status})`);
    return r.body as Ficha;
  };
  const antes = await leer();
  const carro = antes.vehiculos[0];
  if (!carro) throw new Error(`El conductor ${CODIGO} no tiene vehículos`);
  const { rows: vinculos } = await db.query<{ id: string; driver_id: string; role: string; origen: string; created_at: Date }>(
    `select id, driver_id, role, origen, created_at from vehicle_drivers where vehicle_id = $1`,
    [carro.id],
  );
  const { rows: [estadoDelOtro] } = await db.query<{ status: string }>(`select status from drivers where code = '103'`);
  let turnoDePrueba: string | null = null;
  let vinculosOtroGuardados: { id: string; vehicle_id: string; role: string; origen: string; created_at: Date }[] | null = null;
  const { rows: documentosAntes } = await db.query<{ id: string }>(`select id from documents where vehicle_id = $1`, [carro.id]);
  const patch = (ruta: string, body: unknown, sesion = TOKENS.admin) => llamar(ruta, { sesion, body, method: 'PATCH' });
  const valor = (body: unknown, sesion = TOKENS.admin) => llamar('/v1/admin/documentos/valor', { sesion, body, method: 'PUT' });

  try {
    console.log('\n1. El código');
    let r = await patch(`/v1/admin/drivers/${id}`, { code: CODIGO_NUEVO });
    assert(r.status === 204, `se cambia (${r.status})`, r.body);
    assert((await leer()).code === CODIGO_NUEVO, 'la ficha lo muestra');
    r = await patch(`/v1/admin/drivers/${id}`, { code: '101' });
    assert(r.status === 400 && /ya es de otro conductor/.test(JSON.stringify(r.body)), `uno repetido se rechaza (${r.status})`, r.body);
    r = await patch(`/v1/admin/drivers/${id}`, { code: '10A' });
    assert(r.status === 400, `uno con letras se rechaza (${r.status})`);
    if (otro) {
      const cedulaDelOtro = '7700112233';
      await patch(`/v1/admin/drivers/${otro.id}`, { cedula: cedulaDelOtro });
      r = await patch(`/v1/admin/drivers/${id}`, { code: cedulaDelOtro });
      assert(r.status === 400 && /cédula de otro conductor/.test(JSON.stringify(r.body)), `uno igual a la cédula de otro se rechaza (${r.status})`, r.body);
    }
    const { rows: retirado } = await db.query(`select 1 from codigos_retirados where code = $1 and driver_id = $2`, [CODIGO, id]);
    assert(retirado.length === 1, `el ${CODIGO} queda reservado a nombre suyo`);
    if (otro) {
      r = await patch(`/v1/admin/drivers/${otro.id}`, { code: CODIGO });
      assert(r.status === 400 && /no se vuelve a usar/.test(JSON.stringify(r.body)), `a otro conductor no se le da el ${CODIGO} (${r.status})`, r.body);
    }
    r = await patch(`/v1/admin/drivers/${id}`, { code: CODIGO });
    assert(r.status === 204 && (await leer()).code === CODIGO, 'él sí puede volver al de antes');
    const { rows: reservados } = await db.query<{ code: string }>(`select code from codigos_retirados where driver_id = $1`, [id]);
    assert(reservados.length === 1 && reservados[0]!.code === CODIGO_NUEVO, `y queda reservado el ${CODIGO_NUEVO}`, reservados);
    if (otro) {
      r = await patch(`/v1/admin/drivers/${otro.id}`, { code: CODIGO_NUEVO });
      assert(r.status === 400, `que tampoco se le da a otro (${r.status})`);
    }
    const { rows: bitacora } = await db.query(
      `select 1 from audit_log where action = 'Cambió el código de un conductor' and at > now() - interval '1 minute'`,
    );
    assert(bitacora.length >= 1, 'queda en la bitácora');

    console.log('\n2. Medios de pago y servicios');
    r = await patch(`/v1/admin/drivers/${id}`, { capacidades: ['nequi', 'mascotas'] });
    assert(r.status === 204, `se guardan (${r.status})`, r.body);
    const { rows: caps } = await db.query<{ capacidades: string[] }>(`select capacidades from drivers where id = $1`, [id]);
    assert([...caps[0]!.capacidades].sort().join() === 'mascotas,nequi', 'quedan las elegidas', caps[0]);
    // Otra persona, con la ficha abierta desde antes (veía solo «nequi»), quita nequi y marca daviplata;
    // mientras tanto alguien había marcado «mascotas»: eso se conserva.
    r = await patch(`/v1/admin/drivers/${id}`, { capacidades: ['daviplata'], capacidadesAntes: ['nequi'] });
    const { rows: caps2 } = await db.query<{ capacidades: string[] }>(`select capacidades from drivers where id = $1`, [id]);
    assert(
      r.status === 204 && [...caps2[0]!.capacidades].sort().join() === 'daviplata,mascotas',
      'guardar con la ficha abierta desde antes solo aplica lo que esa persona cambió',
      caps2[0],
    );

    console.log('\n3. Los datos del vehículo');
    r = await patch(`/v1/admin/vehicles/${carro.id}`, { internalNumber: '977', brand: 'Marca de prueba', modelYear: 2019, capacity: 5 });
    assert(r.status === 204, `se guardan (${r.status})`, r.body);
    let v = (await leer()).vehiculos.find((x) => x.id === carro.id)!;
    assert(v.internalNumber === '977' && v.brand === 'Marca de prueba' && v.modelYear === 2019 && v.capacity === 5, 'la ficha los muestra', v);
    r = await patch(`/v1/admin/vehicles/${carro.id}`, { modelYear: 1900 });
    assert(r.status === 400, `un modelo imposible se rechaza (${r.status})`);

    console.log('\n4. Los documentos del vehículo');
    for (const doc of carro.documentos) {
      r = await valor({ entidad: 'vehiculo', de: carro.id, clave: doc.clave, venceEl: '2031-07-15', numero: `N-${doc.clave}-1` });
      assert(r.status < 300, `${doc.nombre}: fecha y número se guardan (${r.status})`, r.body);
    }
    v = (await leer()).vehiculos.find((x) => x.id === carro.id)!;
    for (const doc of v.documentos) {
      assert(doc.venceEl === '2031-07-15' && doc.numero === `N-${doc.clave}-1`, `${doc.nombre}: la ficha lo muestra`, doc);
    }
    const soat = carro.documentos.find((d) => d.clave === 'soat');
    assert(Boolean(soat), 'el SOAT está entre los documentos del vehículo');
    if (soat) {
      r = await valor({ entidad: 'vehiculo', de: carro.id, clave: 'soat', venceEl: null, numero: null });
      v = (await leer()).vehiculos.find((x) => x.id === carro.id)!;
      const s = v.documentos.find((d) => d.clave === 'soat');
      assert(r.status < 300 && s?.venceEl === null && s?.numero === null, 'el SOAT se puede dejar en blanco', s);
    }
    r = await valor({ entidad: 'vehiculo', de: carro.id, clave: 'licencia', venceEl: '2031-07-15' });
    assert(r.status === 400, `la licencia no es de un vehículo (${r.status})`);

    console.log('\n5. El rol en el vehículo');
    r = await patch(`/v1/admin/drivers/${id}/vehicles/${carro.id}`, { role: 'relevador' });
    assert(r.status === 204, `pasa a relevador (${r.status})`, r.body);
    assert((await leer()).vehiculos.find((x) => x.id === carro.id)?.role === 'relevador', 'la ficha lo muestra');
    r = await patch(`/v1/admin/drivers/${id}/vehicles/${carro.id}`, { role: 'conductor' });
    assert(r.status === 204, `vuelve a conductor (${r.status})`, r.body);
    const { rows: titulares } = await db.query(`select 1 from vehicle_drivers where vehicle_id = $1 and role = 'conductor'`, [carro.id]);
    assert(titulares.length === 1, 'el vehículo queda con un solo titular', titulares.length);
    const { rows: [ajeno] } = await db.query<{ id: string }>(
      `select v.id from vehicles v where not exists (select 1 from vehicle_drivers vd where vd.vehicle_id = v.id and vd.driver_id = $1) limit 1`,
      [id],
    );
    if (ajeno) {
      r = await patch(`/v1/admin/drivers/${id}/vehicles/${ajeno.id}`, { role: 'conductor' });
      assert(r.status === 404, `en un vehículo que no maneja se rechaza (${r.status})`);
    }

    console.log('\n6. Sin «Gestionar conductores»');
    r = await patch(`/v1/admin/drivers/${id}`, { code: CODIGO_NUEVO }, TOKENS.operador);
    assert(r.status === 403, `el código no (${r.status})`);
    r = await patch(`/v1/admin/drivers/${id}/vehicles/${carro.id}`, { role: 'relevador' }, TOKENS.operador);
    assert(r.status === 403, `el rol no (${r.status})`);
    r = await valor({ entidad: 'vehiculo', de: carro.id, clave: 'soat', venceEl: '2031-01-01' }, TOKENS.operador);
    assert(r.status === 403, `el SOAT no (${r.status})`);

    console.log('\n7. Quién lo maneja, desde la ficha del vehículo (05/12/2026)');
    // Lo que tenía «otro» antes de empezar, para dejarlo igual.
    const vinculosDelOtro = otro
      ? (await db.query<{ id: string; vehicle_id: string; role: string; origen: string; created_at: Date }>(
          `select id, vehicle_id, role, origen, created_at from vehicle_drivers where driver_id = $1 and vehicle_id <> $2`,
          [otro.id, carro.id],
        )).rows
      : [];
    vinculosOtroGuardados = vinculosDelOtro;
    const conductoresDelCarro = (cambios: { quitar?: string[]; agregar?: unknown[]; roles?: unknown[] }, sesion = TOKENS.admin) =>
      llamar(`/v1/admin/vehicles/${carro.id}/drivers`, { sesion, body: cambios, method: 'PATCH' });
    const delCarro = async () =>
      (
        await db.query<{ driver_id: string; role: string; origen: string }>(
          `select driver_id, role, origen from vehicle_drivers where vehicle_id = $1`,
          [carro.id],
        )
      ).rows;
    if (otro) {
      r = await conductoresDelCarro({ agregar: [{ driverId: otro.id, role: 'conductor' }] });
      assert(r.status === 204, `se agrega a otro de titular y él pasa a relevador (${r.status})`, r.body);
      let filas = await delCarro();
      assert(filas.length === 2, `quedan los dos (${filas.length})`, filas);
      assert(filas.find((f) => f.driver_id === otro.id)?.role === 'conductor' && filas.find((f) => f.driver_id === otro.id)?.origen === 'panel', 'el nuevo, titular y asignado en el panel', filas);
      assert(filas.find((f) => f.driver_id === id)?.role === 'relevador', 'él, relevador');
      const fichaDelCarro = await llamar(`/v1/admin/documentos/ficha/vehiculo/${carro.id}`, { sesion: TOKENS.admin });
      assert(
        (fichaDelCarro.body.conductores as { id: string; role: string }[]).some((c) => c.id === otro.id && c.role === 'conductor'),
        'la ficha del vehículo lo muestra',
      );
      assert((await leer()).vehiculos.find((x) => x.id === carro.id)?.role === 'relevador', 'y la del conductor también');

      r = await conductoresDelCarro({ roles: [{ driverId: id, role: 'conductor' }, { driverId: otro.id, role: 'conductor' }] });
      assert(r.status === 400, `dos titulares se rechaza (${r.status})`);
      r = await conductoresDelCarro({ quitar: [id], roles: [{ driverId: id, role: 'relevador' }] });
      assert(r.status === 400, `el mismo dos veces se rechaza (${r.status})`);
      r = await conductoresDelCarro({ agregar: [{ driverId: '01a20000-0000-7000-8000-00000000dead', role: 'relevador' }] });
      assert(r.status === 404, `un conductor que no existe se rechaza (${r.status})`);
      assert((await delCarro()).length === 2, 'y lo rechazado no cambia nada');
      r = await conductoresDelCarro({ roles: [{ driverId: id, role: 'conductor' }] }, TOKENS.operador);
      assert(r.status === 403, `sin «Gestionar conductores» no (${r.status})`);

      // Está en turno en este carro, sin carrera: al quitárselo, el turno se cierra.
      const { rows: abiertos } = await db.query(
        `select 1 from driver_shifts where ended_at is null and (driver_id = $1 or vehicle_id = $2)`,
        [otro.id, carro.id],
      );
      if (abiertos.length === 0) {
        const { rows: [turno] } = await db.query<{ id: string }>(
          `insert into driver_shifts (id, driver_id, vehicle_id) values (gen_random_uuid(), $1, $2) returning id`,
          [otro.id, carro.id],
        );
        turnoDePrueba = turno!.id;
        await db.query(`update drivers set status = 'AVAILABLE' where id = $1`, [otro.id]);
      } else {
        console.log('  (hay un turno abierto en ese carro o de ese conductor: no se prueba el cierre)');
      }
      r = await conductoresDelCarro({ quitar: [otro.id], roles: [{ driverId: id, role: 'conductor' }] });
      assert(r.status === 204, `se le quita a otro (${r.status})`, r.body);
      filas = await delCarro();
      assert(filas.length === 1 && filas[0]!.driver_id === id && filas[0]!.role === 'conductor', 'queda solo él, de titular', filas);
      if (turnoDePrueba) {
        const { rows: [turno] } = await db.query<{ ended_at: Date | null; cierre: string | null }>(
          `select ended_at, cierre from driver_shifts where id = $1`,
          [turnoDePrueba],
        );
        assert(turno?.ended_at !== null && turno?.cierre === 'oficina', 'el turno que tenía en ese carro se cerró', turno);
      }

      console.log('\n8. Dos personas guardando a la vez, una en cada ficha');
      // La de la ficha del conductor abrió su editor de vehículos: veía estos.
      const vistosPorElConductor = (
        await db.query<{ vehicle_id: string }>(`select vehicle_id from vehicle_drivers where driver_id = $1`, [otro.id])
      ).rows.map((x) => x.vehicle_id);
      // Mientras tanto, otra persona le asigna este carro desde la ficha del vehículo.
      r = await conductoresDelCarro({ agregar: [{ driverId: otro.id, role: 'relevador' }] });
      assert(r.status === 204, `desde el vehículo se le asigna (${r.status})`, r.body);
      // La primera guarda su editor sin haber tocado nada de esto.
      r = await llamar(`/v1/admin/drivers/${otro.id}/vehicles`, {
        sesion: TOKENS.admin,
        body: { vehicleIds: vistosPorElConductor, antes: vistosPorElConductor },
      });
      assert(r.status < 300, `desde el conductor se guarda (${r.status})`, r.body);
      assert((await delCarro()).some((f) => f.driver_id === otro.id), 'lo que asignó la otra persona no se pierde');
      // Y al revés: quien tiene abierta la ficha del vehículo no lo vio llegar.
      r = await conductoresDelCarro({ roles: [{ driverId: id, role: 'conductor' }] });
      filas = await delCarro();
      assert(r.status === 204 && filas.some((f) => f.driver_id === otro.id) && filas.length === 2, 'guardar desde el vehículo tampoco lo borra', filas);
      assert(filas.filter((f) => f.role === 'conductor').length === 1, 'y sigue con un solo titular', filas);
      // Una persona lo quita; otra, que tenía la ficha abierta, solo le cambia el rol.
      await conductoresDelCarro({ quitar: [otro.id] });
      r = await conductoresDelCarro({ roles: [{ driverId: otro.id, role: 'conductor' }] });
      filas = await delCarro();
      assert(r.status === 204 && !filas.some((f) => f.driver_id === otro.id), 'cambiarle el rol a quien otro quitó no lo vuelve a poner', filas);
      assert(filas.find((f) => f.driver_id === id)?.role === 'conductor', 'y el titular que había no pierde el puesto', filas);

      console.log('\n9. Exactamente al mismo tiempo, desde las dos fichas, diez veces');
      let fallidos = 0;
      for (let vuelta = 0; vuelta < 10; vuelta++) {
        await conductoresDelCarro({ quitar: [otro.id] });
        const vistos = (
          await db.query<{ vehicle_id: string }>(`select vehicle_id from vehicle_drivers where driver_id = $1`, [otro.id])
        ).rows.map((x) => x.vehicle_id);
        const respuestas = await Promise.all([
          llamar(`/v1/admin/drivers/${otro.id}/vehicles`, { sesion: TOKENS.admin, body: { vehicleIds: [...vistos, carro.id], antes: vistos } }),
          conductoresDelCarro({ agregar: [{ driverId: otro.id, role: 'relevador' }] }),
          patch(`/v1/admin/vehicles/${carro.id}`, { brand: `Marca ${vuelta}` }),
          patch(`/v1/admin/vehicles/${carro.id}`, { modelYear: 2000 + vuelta }),
        ]);
        fallidos += respuestas.filter((x) => x.status >= 300).length;
      }
      assert(fallidos === 0, `ningún guardado falla ni se traba (${fallidos} fallaron)`);
      filas = await delCarro();
      assert(filas.filter((f) => f.driver_id === otro.id).length === 1, 'el vínculo queda una sola vez', filas);
      assert(filas.filter((f) => f.role === 'conductor').length === 1, 'con un solo titular', filas);
      const { rows: [carroFinal] } = await db.query<{ brand: string; model_year: number }>(
        `select brand, model_year from vehicles where id = $1`,
        [carro.id],
      );
      assert(carroFinal?.brand === 'Marca 9' && carroFinal?.model_year === 2009, 'la marca y el modelo, guardados a la vez desde dos lados, quedan los dos', carroFinal);

      const { rows: bitacoraVehiculo } = await db.query(
        `select 1 from audit_log where action = 'Cambió quién maneja un vehículo' and at > now() - interval '1 minute'`,
      );
      assert(bitacoraVehiculo.length >= 2, 'queda en la bitácora');

      console.log('\n10. Mientras una carga larga tiene el turno (05/12/2026)');
      await conductoresDelCarro({ quitar: [otro.id] });
      // Otra conexión hace de carga del listado: toma el turno y no lo suelta.
      const carga = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
      const cliente = await carga.connect();
      try {
        await cliente.query('begin');
        await cliente.query('select pg_advisory_xact_lock(7051205)');
        const desde = Date.now();
        r = await conductoresDelCarro({ agregar: [{ driverId: otro.id, role: 'relevador' }] });
        const espero = Date.now() - desde;
        assert(
          r.status === 400 && /otro cambio de conductores y vehículos en curso/.test(String(r.body?.detail ?? '')),
          `se avisa con palabras, no un error genérico (${r.status})`,
          r.body,
        );
        assert(espero >= 7000 && espero < 10_000, `esperó unos 8 segundos (${espero} ms)`);
        assert(!(await delCarro()).some((f) => f.driver_id === otro.id), 'y no cambió nada');
      } finally {
        await cliente.query('rollback');
        cliente.release();
        await carga.end();
      }
      r = await conductoresDelCarro({ agregar: [{ driverId: otro.id, role: 'relevador' }] });
      assert(r.status === 204, `al soltarse el turno, guarda normal (${r.status})`, r.body);
      r = await patch(`/v1/admin/vehicles/${carro.id}`, { brand: 'Marca 9' });
      assert(r.status === 204, `y lo demás de la ficha no se afecta (${r.status})`);
    }
  } finally {
    // Todo como estaba.
    await db.query(`delete from codigos_retirados where driver_id = $1`, [id]);
    await db.query(`update drivers set code = $2, capacidades = $3, acepta_pago_electronico = $4 where id = $1`, [
      id,
      CODIGO,
      capacidadesAntes,
      electronicoAntes,
    ]);
    if (otro) {
      await db.query(`delete from codigos_retirados where driver_id = $1`, [otro.id]);
      await db.query(`update drivers set code = '103', document_encrypted = $2, document_hash = $3 where id = $1`, [
        otro.id,
        otro.document_encrypted,
        otro.document_hash,
      ]);
    }
    await patch(`/v1/admin/vehicles/${carro.id}`, {
      internalNumber: carro.internalNumber,
      brand: carro.brand,
      modelYear: carro.modelYear,
      capacity: carro.capacity,
    });
    for (const doc of carro.documentos) {
      await valor({ entidad: 'vehiculo', de: carro.id, clave: doc.clave, venceEl: doc.venceEl, numero: doc.numero });
    }
    // Los documentos agregados que no tenía antes: fuera, no vacíos.
    await db.query(`delete from documents where vehicle_id = $1 and not (id = any($2::uuid[]))`, [carro.id, documentosAntes.map((d) => d.id)]);
    // Los vínculos del carro, exactamente los de antes.
    await db.query(`delete from vehicle_drivers where vehicle_id = $1`, [carro.id]);
    for (const vinculo of vinculos) {
      await db.query(
        `insert into vehicle_drivers (id, vehicle_id, driver_id, role, origen, created_at) values ($1, $2, $3, $4, $5, $6)`,
        [vinculo.id, carro.id, vinculo.driver_id, vinculo.role, vinculo.origen, vinculo.created_at],
      );
    }
    if (otro && vinculosOtroGuardados) {
      await db.query(`delete from vehicle_drivers where driver_id = $1 and vehicle_id <> $2`, [otro.id, carro.id]);
      for (const v of vinculosOtroGuardados) {
        await db.query(
          `insert into vehicle_drivers (id, vehicle_id, driver_id, role, origen, created_at) values ($1, $2, $3, $4, $5, $6)`,
          [v.id, v.vehicle_id, otro.id, v.role, v.origen, v.created_at],
        );
      }
    }
    if (turnoDePrueba) await db.query(`delete from driver_shifts where id = $1`, [turnoDePrueba]);
    if (otro && estadoDelOtro) await db.query(`update drivers set status = $2 where id = $1`, [otro.id, estadoDelOtro.status]);
    await db.query('delete from sessions where token_hash = any($1)', [[sha(TOKENS.admin), sha(TOKENS.operador)]]);
    await db.end();
  }
  console.log(fallos === 0 ? '\nTodo en orden.' : `\n${fallos} fallo(s).`);
  if (fallos > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
