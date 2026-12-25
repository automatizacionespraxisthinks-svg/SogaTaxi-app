import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Redis from 'ioredis';
import { cupoDeGoogle, GeocodingService } from '../modules/pricing/geocoding.service';
import type { ZonesService } from '../modules/pricing/zones.service';
import { CAJA_DEL_MUNICIPIO, cercaDelMunicipio, dentroDelMunicipio, distanciaAlBordeKm } from '../db/limite-municipal';

/**
 * El filtro que separa una dirección resuelta de un taxi mal mandado.
 *
 * La llamada a Google no se prueba aquí —eso solo probaría a Google—, sino
 * lo que se hace con su respuesta, que es donde está el riesgo: Google
 * responde con mucha seguridad a cosas que no son lo que se le pidió. El
 * parámetro `bounds` solo sesga la búsqueda, no la limita, así que una
 * «Carrera 21» puede llegar perfectamente desde Tunja o desde Bogotá.
 *
 * Aceptar uno de esos puntos manda un taxi a otro municipio. Devolver `null`
 * solo hace que el agente pida la ubicación, que además es más precisa.
 */

/*
 * El rectángulo que envuelve el límite de Sogamoso. Desde el 02/12/2026 solo
 * sesga la búsqueda de Google: lo que decide cuando Google no nombra el
 * municipio es el límite real, con medio kilómetro de tolerancia. Por eso los
 * puntos de estas pruebas son del Sogamoso de verdad —antes eran de otro
 * sitio y pasaban solo porque caían en un rectángulo inventado—.
 */
const CAJA = CAJA_DEL_MUNICIPIO;
/** La Plaza de la Villa. */
const EN_EL_CENTRO = { lat: 5.7148, lng: -72.9279 };
/**
 * Dos puntos al occidente, fuera del límite y los dos DENTRO del rectángulo:
 * uno a unos 280 m del borde (el trazo puede estar corrido) y otro a 2,1 km,
 * ya en Tibasosa. El rectángulo aceptaba los dos.
 */
const A_300_M_DEL_BORDE = { lat: 5.72, lng: -72.948 };
const A_2_KM_DEL_BORDE = { lat: 5.72, lng: -72.966 };

function hacerZonas(opciones: { clasifica?: boolean; caja?: typeof CAJA | undefined } = {}) {
  return {
    boundingBox: () => ('caja' in opciones ? opciones.caja : CAJA),
    classify: () => (opciones.clasifica === false ? undefined : { id: 'z1', name: 'Centro', kind: 'urbano' }),
  } as unknown as ZonesService;
}

/**
 * Redis en memoria: cada prueba parte de cero, salvo que comparta el
 * almacén —así se prueba que el uso sobrevive a un reinicio de la API—.
 */
function hacerRedis(almacen = new Map<string, string>(), hashes = new Map<string, Record<string, string>>()) {
  const hincrby = (k: string, campo: string, n: number) => {
    const h = hashes.get(k) ?? {};
    h[campo] = String(Number(h[campo] ?? 0) + n);
    hashes.set(k, h);
  };
  return {
    get: async (k: string) => almacen.get(k) ?? null,
    set: async (k: string, v: string) => {
      almacen.set(k, v);
      return 'OK';
    },
    hgetall: async (k: string) => ({ ...(hashes.get(k) ?? {}) }),
    multi: () => {
      const ops: Array<() => void> = [];
      const m = {
        hincrby: (k: string, campo: string, n: number) => (ops.push(() => hincrby(k, campo, n)), m),
        expire: () => m,
        exec: async () => ops.map((op) => [null, op()]),
      };
      return m;
    },
  } as unknown as Redis;
}

/**
 * Lo que contesta Google. Un resultado sin `formatted_address` la toma de la
 * consulta, como hace Google cuando halla la puerta pedida: así cada prueba
 * no tiene que repetir la dirección, y la comprobación de la vía que cruza
 * (`diferenciaConLaPedida`) ve lo que vería en la realidad.
 */
function respuestaDeGoogle(cuerpo: unknown, ok = true) {
  return vi.fn(async (url: URL | string) => {
    const pedida = new URL(String(url)).searchParams.get('address') ?? '';
    const c = cuerpo as { results?: { formatted_address?: string }[] };
    const conDireccion = c?.results
      ? { ...c, results: c.results.map((r) => ({ ...r, formatted_address: r.formatted_address ?? pedida })) }
      : cuerpo;
    return { ok, status: ok ? 200 : 500, json: async () => conDireccion };
  }) as never;
}

/** Un resultado sin `formatted_address` la toma de la consulta, como arriba. */
function conLaDireccionPedida(cuerpo: unknown, pedida: string): unknown {
  const c = cuerpo as { results?: { formatted_address?: string }[] };
  return c?.results ? { ...c, results: c.results.map((r) => ({ ...r, formatted_address: r.formatted_address ?? pedida })) } : cuerpo;
}

const COLA = ', Sogamoso, Boyacá, Colombia';

/**
 * Un Google que contesta según lo que se le pregunte (02/12/2026), para las
 * direcciones que se ubican con varias consultas: la puerta y sus esquinas.
 * La consulta llega sin «, Sogamoso, Boyacá, Colombia».
 */
function respuestaPorConsulta(responder: (consulta: string) => unknown) {
  return vi.fn(async (url: URL | string) => {
    const pedida = new URL(String(url)).searchParams.get('address') ?? '';
    const cuerpo = conLaDireccionPedida(responder(pedida.replace(COLA, '')), pedida);
    return { ok: true, status: 200, json: async () => cuerpo };
  }) as never;
}

/** Lo mismo, con una tabla: lo que no esté en ella, Google no lo encuentra. */
const googlePorConsulta = (respuestas: Record<string, unknown>) =>
  respuestaPorConsulta((consulta) => respuestas[consulta] ?? { status: 'ZERO_RESULTS', results: [] });

/** Lo que se le preguntó a Google, en orden y sin la cola del municipio. */
const consultasDe = (google: unknown): string[] =>
  (google as { mock: { calls: unknown[][] } }).mock.calls.map((c) =>
    (new URL(String(c[0])).searchParams.get('address') ?? '').replace(COLA, ''),
  );

interface Extra {
  types?: string[];
  partial_match?: boolean;
  /** La vía que Google dice haber encontrado («Carrera 19»). */
  ruta?: string;
  /** La dirección que Google dice haber encontrado; sin ella, la pedida. */
  direccion?: string;
}

const RESULTADO = (lat: number, lng: number, tipo = 'ROOFTOP', extra: Extra = {}) => ({
  ...(extra.direccion ? { formatted_address: extra.direccion } : {}),
  types: extra.types ?? ['street_address'],
  ...(extra.partial_match ? { partial_match: true } : {}),
  ...(extra.ruta ? { address_components: [{ long_name: extra.ruta, short_name: extra.ruta, types: ['route'] }] } : {}),
  geometry: { location: { lat, lng }, location_type: tipo },
});

const UN_RESULTADO = (lat: number, lng: number, tipo = 'ROOFTOP', extra: Extra = {}) => ({
  status: 'OK',
  results: [RESULTADO(lat, lng, tipo, extra)],
});

const fetchOriginal = globalThis.fetch;

describe('GeocodingService', () => {
  beforeEach(() => {
    process.env.GOOGLE_GEOCODING_API_KEY = 'clave-de-prueba-suficientemente-larga';
  });

  afterEach(() => {
    globalThis.fetch = fetchOriginal;
    vi.restoreAllMocks();
  });

  it('acepta una dirección que cae dentro de la cobertura', async () => {
    globalThis.fetch = respuestaDeGoogle(UN_RESULTADO(EN_EL_CENTRO.lat, EN_EL_CENTRO.lng));
    const servicio = new GeocodingService(hacerRedis(), hacerZonas());

    const r = await servicio.resolve('Cra. 12 A # 31B-14');

    expect(r).not.toBeNull();
    expect(r!.point).toEqual(EN_EL_CENTRO);
    expect(r!.exacta).toBe(true);
  });

  it('marca como no exacta la que Google interpola entre dos números', async () => {
    globalThis.fetch = respuestaDeGoogle(
      UN_RESULTADO(EN_EL_CENTRO.lat, EN_EL_CENTRO.lng, 'RANGE_INTERPOLATED'),
    );
    const servicio = new GeocodingService(hacerRedis(), hacerZonas());

    const r = await servicio.resolve('Carrera 21 # 24-18');

    expect(r!.exacta).toBe(false);
  });

  /*
   * Lo que pasó en producción el 3/11/2026: una dirección que no existe
   * acabó con un punto en el mapa. Google no dice «no existe»: devuelve lo
   * que se le parece y lo marca como coincidencia parcial.
   */
  it('rechaza una coincidencia parcial: la dirección no existe tal cual', async () => {
    globalThis.fetch = respuestaDeGoogle(
      UN_RESULTADO(EN_EL_CENTRO.lat, EN_EL_CENTRO.lng, 'GEOMETRIC_CENTER', {
        types: ['route'],
        partial_match: true,
        ruta: 'Carrera 19',
      }),
    );
    const servicio = new GeocodingService(hacerRedis(), hacerZonas());

    expect(await servicio.resolve('Carrera 19 # 47 20')).toBeNull();
  });

  it('rechaza la calle entera: su punto es el centro de varios kilómetros de vía', async () => {
    globalThis.fetch = respuestaDeGoogle(
      UN_RESULTADO(EN_EL_CENTRO.lat, EN_EL_CENTRO.lng, 'GEOMETRIC_CENTER', { types: ['route'], ruta: 'Carrera 21' }),
    );
    const servicio = new GeocodingService(hacerRedis(), hacerZonas());

    expect(await servicio.resolve('Carrera 21')).toBeNull();
  });

  it('rechaza el municipio o un barrio entero', async () => {
    const servicio = new GeocodingService(hacerRedis(), hacerZonas());

    globalThis.fetch = respuestaDeGoogle(
      UN_RESULTADO(EN_EL_CENTRO.lat, EN_EL_CENTRO.lng, 'APPROXIMATE', { types: ['locality', 'political'] }),
    );
    expect(await servicio.resolve('donde la señora Rosa')).toBeNull();

    globalThis.fetch = respuestaDeGoogle(
      UN_RESULTADO(EN_EL_CENTRO.lat, EN_EL_CENTRO.lng, 'APPROXIMATE', { types: ['neighborhood', 'political'] }),
    );
    expect(await servicio.resolve('barrio el carmen')).toBeNull();
  });

  it('rechaza otra vía: «Carrera 19» no es la «Calle 19»', async () => {
    globalThis.fetch = respuestaDeGoogle(
      UN_RESULTADO(EN_EL_CENTRO.lat, EN_EL_CENTRO.lng, 'ROOFTOP', { ruta: 'Calle 19' }),
    );
    const servicio = new GeocodingService(hacerRedis(), hacerZonas());

    expect(await servicio.resolve('Carrera 19 # 47-20')).toBeNull();
  });

  it('acepta la misma vía escrita de otra forma', async () => {
    globalThis.fetch = respuestaDeGoogle(
      UN_RESULTADO(EN_EL_CENTRO.lat, EN_EL_CENTRO.lng, 'ROOFTOP', { ruta: 'Carrera 12A' }),
    );
    const servicio = new GeocodingService(hacerRedis(), hacerZonas());

    expect(await servicio.resolve('Kra 12 a # 31B-14')).not.toBeNull();
  });

  it('rechaza otra cuadra de la misma vía: el taxi iría cuatro cuadras más allá (caso real)', async () => {
    globalThis.fetch = respuestaDeGoogle(
      UN_RESULTADO(EN_EL_CENTRO.lat, EN_EL_CENTRO.lng, 'ROOFTOP', { ruta: 'Carrera 11a', direccion: 'Cra. 11a # 18-14, Sogamoso, Boyacá, Colombia' }),
    );
    const servicio = new GeocodingService(hacerRedis(), hacerZonas());

    expect(await servicio.resolve('carrera 11a # 14-20')).toBeNull();
  });

  it('a Google le llega la dirección en palabras completas y sin el barrio', async () => {
    const google = respuestaDeGoogle(UN_RESULTADO(EN_EL_CENTRO.lat, EN_EL_CENTRO.lng, 'ROOFTOP', { ruta: 'Carrera 11' }));
    globalThis.fetch = google;
    const servicio = new GeocodingService(hacerRedis(), hacerZonas());

    expect(await servicio.resolve('Kra 11 N° 14-20, barrio Centro, apto 302')).not.toBeNull();
    const url = new URL(String((google as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]![0]));
    expect(url.searchParams.get('address')).toBe('carrera 11 # 14-20, Sogamoso, Boyacá, Colombia');
  });

  it('acepta un sitio con nombre aunque no tenga nomenclatura', async () => {
    globalThis.fetch = respuestaDeGoogle(
      UN_RESULTADO(EN_EL_CENTRO.lat, EN_EL_CENTRO.lng, 'GEOMETRIC_CENTER', {
        types: ['lodging', 'establishment', 'point_of_interest'],
      }),
    );
    const servicio = new GeocodingService(hacerRedis(), hacerZonas());

    expect(await servicio.resolve('Hotel Lanceros')).not.toBeNull();
  });

  it('se queda con el primer resultado que sirva, no con el primero', async () => {
    globalThis.fetch = respuestaDeGoogle({
      status: 'OK',
      results: [
        RESULTADO(5.7787, -73.1171, 'APPROXIMATE', { types: ['locality', 'political'] }),
        RESULTADO(EN_EL_CENTRO.lat, EN_EL_CENTRO.lng, 'ROOFTOP'),
      ],
    });
    const servicio = new GeocodingService(hacerRedis(), hacerZonas());

    expect((await servicio.resolve('Carrera 21 # 24-18'))!.point).toEqual(EN_EL_CENTRO);
  });

  it('rechaza un punto de otro municipio aunque Google lo dé por bueno', async () => {
    // Tunja, a 40 km. `bounds` sesga la búsqueda pero no la limita.
    globalThis.fetch = respuestaDeGoogle(UN_RESULTADO(5.5353, -73.3678));
    const servicio = new GeocodingService(hacerRedis(), hacerZonas());

    expect(await servicio.resolve('Carrera 21')).toBeNull();
  });

  it('acepta un punto de Sogamoso que cae en un hueco sin zona', async () => {
    // Las zonas son para las estadísticas, no una frontera: un rincón del
    // municipio sin polígono sigue siendo de Sogamoso.
    globalThis.fetch = respuestaDeGoogle(UN_RESULTADO(5.7, -72.9));
    const servicio = new GeocodingService(hacerRedis(), hacerZonas({ clasifica: false }));

    expect((await servicio.resolve('Calle 5 # 3-10'))!.point).toEqual({ lat: 5.7, lng: -72.9 });
  });

  it('rechaza un resultado que Google ubica en otro municipio', async () => {
    // Pegado al borde, pero Google dice Tibasosa: manda lo que dice Google.
    const resultado = {
      ...RESULTADO(A_300_M_DEL_BORDE.lat, A_300_M_DEL_BORDE.lng),
      address_components: [{ long_name: 'Tibasosa', types: ['administrative_area_level_2', 'political'] }],
    };
    globalThis.fetch = respuestaDeGoogle({ status: 'OK', results: [resultado] });
    const servicio = new GeocodingService(hacerRedis(), hacerZonas({ clasifica: false }));

    expect(await servicio.resolve('Calle 5 # 3-10')).toBeNull();
  });

  /*
   * Cuando el resultado de Google no nombra el municipio (02/12/2026). Antes
   * decidía el rectángulo de la cobertura, que incluye franjas de los
   * municipios vecinos: una «Calle 5» de Tibasosa salía como de Sogamoso.
   */
  it('si Google no nombra el municipio, acepta un punto a 300 m del límite', async () => {
    globalThis.fetch = respuestaDeGoogle(UN_RESULTADO(A_300_M_DEL_BORDE.lat, A_300_M_DEL_BORDE.lng));
    const servicio = new GeocodingService(hacerRedis(), hacerZonas({ clasifica: false }));

    expect((await servicio.resolve('Calle 5 # 3-10'))!.point).toEqual(A_300_M_DEL_BORDE);
  });

  it('si Google no nombra el municipio, rechaza un punto a 2 km del límite aunque caiga en el rectángulo', async () => {
    globalThis.fetch = respuestaDeGoogle(UN_RESULTADO(A_2_KM_DEL_BORDE.lat, A_2_KM_DEL_BORDE.lng));
    const servicio = new GeocodingService(hacerRedis(), hacerZonas({ clasifica: false }));

    expect(await servicio.resolve('Calle 5 # 3-10')).toBeNull();
  });

  it('devuelve null cuando Google no encuentra nada', async () => {
    globalThis.fetch = respuestaDeGoogle({ status: 'ZERO_RESULTS', results: [] });
    const servicio = new GeocodingService(hacerRedis(), hacerZonas());

    expect(await servicio.resolve('asdfgh qwerty')).toBeNull();
  });

  it('devuelve null si la clave está mal, sin tumbar la carrera', async () => {
    globalThis.fetch = respuestaDeGoogle({ status: 'REQUEST_DENIED', error_message: 'clave inválida' });
    const servicio = new GeocodingService(hacerRedis(), hacerZonas());

    expect(await servicio.resolve('Carrera 21')).toBeNull();
  });

  it('devuelve null si el geocodificador no responde', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error('ECONNRESET');
    }) as never;
    const servicio = new GeocodingService(hacerRedis(), hacerZonas());

    expect(await servicio.resolve('Carrera 21')).toBeNull();
  });

  it('sin clave configurada no inventa nada', async () => {
    /*
     * La configuración se lee una vez al arrancar y se memoriza, que es lo
     * correcto en producción. Para probar el arranque sin clave hay que
     * volver a cargar los módulos, no basta con borrar la variable: si solo
     * se borrara, esta prueba pasaría por la clave que puso la de antes y no
     * estaría comprobando nada.
     */
    vi.resetModules();
    delete process.env.GOOGLE_GEOCODING_API_KEY;
    const { GeocodingService: SinClave } = await import('../modules/pricing/geocoding.service');

    const llamadas = respuestaDeGoogle(UN_RESULTADO(EN_EL_CENTRO.lat, EN_EL_CENTRO.lng));
    globalThis.fetch = llamadas;

    expect(await new SinClave(hacerRedis(), hacerZonas()).resolve('Carrera 21')).toBeNull();
    expect(llamadas).not.toHaveBeenCalled();
  });

  it('no vuelve a preguntar por una dirección que ya resolvió', async () => {
    const llamadas = respuestaDeGoogle(UN_RESULTADO(EN_EL_CENTRO.lat, EN_EL_CENTRO.lng));
    globalThis.fetch = llamadas;
    const redis = hacerRedis();

    const primera = new GeocodingService(redis, hacerZonas());
    await primera.resolve('Carrera 21 # 24-18');
    // Mismo texto con otro espaciado y otras mayúsculas: es la misma dirección.
    const segunda = new GeocodingService(redis, hacerZonas());
    const r = await segunda.resolve('  CARRERA 21  #   24-18 ');

    expect(llamadas).toHaveBeenCalledTimes(1);
    expect(r!.point).toEqual(EN_EL_CENTRO);
  });

  it('tampoco vuelve a preguntar por una que no existe', async () => {
    const llamadas = respuestaDeGoogle({ status: 'ZERO_RESULTS', results: [] });
    globalThis.fetch = llamadas;
    const redis = hacerRedis();

    await new GeocodingService(redis, hacerZonas()).resolve('direccion que no existe');
    const r = await new GeocodingService(redis, hacerZonas()).resolve('direccion que no existe');

    expect(llamadas).toHaveBeenCalledTimes(1);
    expect(r).toBeNull();
  });

  it('ignora un texto demasiado corto para ser una dirección', async () => {
    const llamadas = respuestaDeGoogle(UN_RESULTADO(EN_EL_CENTRO.lat, EN_EL_CENTRO.lng));
    globalThis.fetch = llamadas;
    const servicio = new GeocodingService(hacerRedis(), hacerZonas());

    expect(await servicio.resolve('ahí')).toBeNull();
    expect(llamadas).not.toHaveBeenCalled();
  });

  it('con Redis caído resuelve igual, solo sin caché', async () => {
    globalThis.fetch = respuestaDeGoogle(UN_RESULTADO(EN_EL_CENTRO.lat, EN_EL_CENTRO.lng));
    const redisRoto = {
      get: async () => {
        throw new Error('Redis caído');
      },
      set: async () => {
        throw new Error('Redis caído');
      },
    } as unknown as Redis;

    const r = await new GeocodingService(redisRoto, hacerZonas()).resolve('Carrera 21 # 24-18');

    expect(r!.point).toEqual(EN_EL_CENTRO);
  });

  /*
   * Con la clave mal restringida, Google responde REQUEST_DENIED. Si eso se
   * guardara como «no existe», cada dirección de ese rato quedaría un mes sin
   * ubicarse aunque la clave se arreglara enseguida.
   */
  it('no guarda en la caché un rechazo de Google: arreglada la clave, se vuelve a buscar', async () => {
    const redis = hacerRedis();
    globalThis.fetch = respuestaDeGoogle({ status: 'REQUEST_DENIED', error_message: 'This IP is not authorized' });
    expect(await new GeocodingService(redis, hacerZonas()).resolve('Carrera 21 # 24-18')).toBeNull();

    const llamadas = respuestaDeGoogle(UN_RESULTADO(EN_EL_CENTRO.lat, EN_EL_CENTRO.lng));
    globalThis.fetch = llamadas;
    const r = await new GeocodingService(redis, hacerZonas()).resolve('Carrera 21 # 24-18');

    expect(llamadas).toHaveBeenCalledTimes(1);
    expect(r!.point).toEqual(EN_EL_CENTRO);
  });

  it('el estado dice si Google trabaja, y por qué no', async () => {
    const servicio = new GeocodingService(hacerRedis(), hacerZonas());
    expect((await servicio.estado()).estado).toBe('sin_verificar');

    globalThis.fetch = respuestaDeGoogle({ status: 'REQUEST_DENIED', error_message: 'This IP is not authorized' });
    await servicio.resolve('Carrera 21 # 24-18');
    expect((await servicio.estado()).estado).toBe('rechazada');
    expect((await servicio.estado()).detalle).toContain('This IP is not authorized');

    globalThis.fetch = respuestaDeGoogle(UN_RESULTADO(EN_EL_CENTRO.lat, EN_EL_CENTRO.lng));
    await servicio.resolve('Carrera 22 # 25-14');
    expect((await servicio.estado()).estado).toBe('ok');
  });

  it('cuenta lo de hoy: lo que fue a Google y lo que salió de la caché', async () => {
    const servicio = new GeocodingService(hacerRedis(), hacerZonas());
    globalThis.fetch = respuestaDeGoogle(UN_RESULTADO(EN_EL_CENTRO.lat, EN_EL_CENTRO.lng));

    expect((await servicio.resolverConMotivo('Carrera 21 # 24-18')).motivo).toBe('google');
    expect((await servicio.resolverConMotivo('carrera 21 # 24-18')).motivo).toBe('cache');

    const hoy = (await servicio.estado()).hoy;
    expect(hoy.consultasAGoogle).toBe(1);
    expect(hoy.ubicadas).toBe(1);
    expect(hoy.desdeCache).toBe(1);
  });

  it('la prueba de la clave va a Google aunque la dirección esté en la caché', async () => {
    const llamadas = respuestaDeGoogle(UN_RESULTADO(EN_EL_CENTRO.lat, EN_EL_CENTRO.lng));
    globalThis.fetch = llamadas;
    const servicio = new GeocodingService(hacerRedis(), hacerZonas());

    await servicio.resolve('Carrera 22 # 25-14');
    const prueba = await servicio.probar();

    expect(llamadas).toHaveBeenCalledTimes(2);
    expect(prueba.resultado).toBe('ubicada');
    expect((await servicio.estado()).ultimaPrueba?.resultado).toBe('ubicada');
  });

  /*
   * Lo que decide si se crea una carrera con ubicación compartida: el
   * municipio, no las zonas. El caso real: (5.7545, -73.1090), al sur del
   * casco, queda en un hueco entre el Centro, el Lago y Canocas, y la carrera
   * se rechazaba aunque era Sogamoso.
   */
  describe('cobertura', () => {
    const EN_EL_HUECO = { lat: 5.754511833190918, lng: -73.1090087890625 };
    const MUNICIPIO = (nombre: string) => ({
      status: 'OK',
      results: [
        {
          formatted_address: `${nombre}, Boyacá, Colombia`,
          types: ['route'],
          address_components: [{ long_name: nombre, types: ['administrative_area_level_2', 'political'] }],
          geometry: { location: EN_EL_HUECO },
        },
      ],
    });

    it('dentro de una zona entra sin preguntarle a Google', async () => {
      const llamadas = respuestaDeGoogle(MUNICIPIO('Sogamoso'));
      globalThis.fetch = llamadas;
      const servicio = new GeocodingService(hacerRedis(), hacerZonas());

      expect(await servicio.cobertura(EN_EL_CENTRO)).toMatchObject({ dentro: true, como: 'zona' });
      expect(llamadas).not.toHaveBeenCalled();
    });

    it('fuera de las zonas pero dentro del límite de Sogamoso entra sin preguntarle a Google', async () => {
      const llamadas = respuestaDeGoogle(MUNICIPIO('Sogamoso'));
      globalThis.fetch = llamadas;
      const servicio = new GeocodingService(hacerRedis(), hacerZonas({ clasifica: false }));

      // La Plaza de la Villa, sin ninguna zona que la contenga.
      expect(await servicio.cobertura({ lat: 5.71478, lng: -72.92772 })).toEqual({
        dentro: true,
        como: 'limite',
        municipio: 'Sogamoso',
      });
      // Duitama: fuera del límite y no atendida, así que ahí sí decide Google.
      await servicio.cobertura({ lat: 5.826, lng: -73.033 });
      expect(llamadas).toHaveBeenCalledTimes(1);
    });

    it('Nobsa, Nazareth y Firavitoba entran por su límite oficial, sin preguntarle a Google (pieza 6)', async () => {
      const llamadas = respuestaDeGoogle(MUNICIPIO('Duitama'));
      globalThis.fetch = llamadas;
      const servicio = new GeocodingService(hacerRedis(), hacerZonas({ clasifica: false }));

      expect(await servicio.cobertura({ lat: 5.7697, lng: -72.9401 })).toEqual({ dentro: true, como: 'limite', municipio: 'Nobsa' });
      expect(await servicio.cobertura({ lat: 5.7682, lng: -72.8965 })).toEqual({ dentro: true, como: 'limite', municipio: 'Nobsa' });
      expect(await servicio.cobertura({ lat: 5.6689, lng: -72.9936 })).toEqual({ dentro: true, como: 'limite', municipio: 'Firavitoba' });
      expect(llamadas).not.toHaveBeenCalled();
    });

    it('los demás municipios se siguen rechazando, y un vecino atendido entra si lo dice Google', async () => {
      const servicio = new GeocodingService(hacerRedis(), hacerZonas({ clasifica: false }));
      globalThis.fetch = respuestaDeGoogle(MUNICIPIO('Iza'));
      expect(await servicio.cobertura({ lat: 5.6122, lng: -72.9795 })).toMatchObject({ dentro: false, municipio: 'Iza' });
      globalThis.fetch = respuestaDeGoogle(MUNICIPIO('Nobsa'));
      expect(await servicio.cobertura(EN_EL_HUECO)).toMatchObject({ dentro: true, como: 'google', municipio: 'Nobsa' });
    });

    it('Tibasosa, Corrales y Monguí: el casco entra sin preguntar y la vereda si lo dice Google (15/12/2026)', async () => {
      const servicio = new GeocodingService(hacerRedis(), hacerZonas({ clasifica: false }));
      const llamadas = respuestaDeGoogle(MUNICIPIO('Duitama'));
      globalThis.fetch = llamadas;
      for (const [municipio, plaza] of [
        ['Tibasosa', { lat: 5.7472, lng: -72.9997 }],
        ['Corrales', { lat: 5.8294, lng: -72.844 }],
        ['Monguí', { lat: 5.7236, lng: -72.8492 }],
      ] as const) {
        expect(await servicio.cobertura(plaza)).toEqual({ dentro: true, como: 'limite', municipio });
      }
      expect(llamadas).not.toHaveBeenCalled();
      globalThis.fetch = respuestaDeGoogle(MUNICIPIO('Mongui'));
      expect(await servicio.cobertura({ lat: 5.7, lng: -72.83 })).toMatchObject({ dentro: true, como: 'google' });
    });

    it('fuera de las zonas entra si Google dice Sogamoso', async () => {
      globalThis.fetch = respuestaDeGoogle(MUNICIPIO('Sogamoso'));
      const servicio = new GeocodingService(hacerRedis(), hacerZonas({ clasifica: false }));

      expect(await servicio.cobertura(EN_EL_HUECO)).toEqual({ dentro: true, como: 'google', municipio: 'Sogamoso' });
    });

    it('no entra si Google dice otro municipio', async () => {
      globalThis.fetch = respuestaDeGoogle(MUNICIPIO('Duitama'));
      const servicio = new GeocodingService(hacerRedis(), hacerZonas({ clasifica: false }));

      expect(await servicio.cobertura({ lat: 5.826, lng: -73.033 })).toEqual({
        dentro: false,
        como: 'google',
        municipio: 'Duitama',
      });
    });

    it('guarda el municipio: el mismo punto no se paga dos veces', async () => {
      const llamadas = respuestaDeGoogle(MUNICIPIO('Sogamoso'));
      globalThis.fetch = llamadas;
      const servicio = new GeocodingService(hacerRedis(), hacerZonas({ clasifica: false }));

      await servicio.cobertura(EN_EL_HUECO);
      expect(await servicio.cobertura(EN_EL_HUECO)).toMatchObject({ dentro: true });
      expect(llamadas).toHaveBeenCalledTimes(1);
    });

    /*
     * Hasta el 02/12/2026 aquí decidía el rectángulo de la cobertura. Como el
     * límite ya se revisó antes, lo único que el rectángulo aceptaba eran las
     * franjas de los vecinos: con Google caído se despachaba a otro municipio.
     */
    describe('si Google no responde, decide la cercanía al límite municipal', () => {
      const dentroDeLaCaja = (p: { lat: number; lng: number }) =>
        p.lat >= CAJA.south && p.lat <= CAJA.north && p.lng >= CAJA.west && p.lng <= CAJA.east;

      beforeEach(() => {
        globalThis.fetch = vi.fn(async () => {
          throw new Error('ECONNRESET');
        }) as never;
      });

      it('a 300 m por fuera del borde entra: el trazo puede estar corrido', async () => {
        const servicio = new GeocodingService(hacerRedis(), hacerZonas({ clasifica: false }));

        expect(dentroDelMunicipio(A_300_M_DEL_BORDE)).toBe(false);
        expect(await servicio.cobertura(A_300_M_DEL_BORDE)).toEqual({ dentro: true, como: 'cerca', municipio: null });
      });

      it('a 2 km por fuera no entra, aunque caiga dentro del rectángulo', async () => {
        const servicio = new GeocodingService(hacerRedis(), hacerZonas({ clasifica: false }));

        // El caso del defecto: el rectángulo lo habría aceptado.
        expect(dentroDeLaCaja(A_2_KM_DEL_BORDE)).toBe(true);
        expect(await servicio.cobertura(A_2_KM_DEL_BORDE)).toEqual({ dentro: false, como: 'cerca', municipio: null });
      });

      it('tampoco entra un punto lejano, y da igual que no haya rectángulo', async () => {
        const servicio = new GeocodingService(hacerRedis(), hacerZonas({ clasifica: false, caja: undefined }));

        // Tunja, y el hueco de la instalación anterior, a 18 km.
        expect(await servicio.cobertura({ lat: 5.5353, lng: -73.3678 })).toMatchObject({ dentro: false, como: 'cerca' });
        expect(await servicio.cobertura(EN_EL_HUECO)).toMatchObject({ dentro: false, como: 'cerca' });
        // Y a 300 m sigue entrando: el rectángulo ya no pinta nada aquí.
        expect(await servicio.cobertura(A_300_M_DEL_BORDE)).toMatchObject({ dentro: true, como: 'cerca' });
      });
    });
  });

  /* La medida en la que se apoya ese respaldo (02/12/2026). */
  describe('distancia al límite municipal', () => {
    it('mide en km hasta el borde, por fuera y por dentro', () => {
      expect(distanciaAlBordeKm(A_300_M_DEL_BORDE)).toBeCloseTo(0.28, 1);
      expect(distanciaAlBordeKm(A_2_KM_DEL_BORDE)).toBeCloseTo(2.1, 1);
      // La plaza está dentro, a unos 2 km del borde más cercano.
      expect(distanciaAlBordeKm(EN_EL_CENTRO)).toBeCloseTo(2.0, 1);
    });

    it('cerca del municipio es dentro o a no más de la tolerancia', () => {
      expect(cercaDelMunicipio(EN_EL_CENTRO, 0)).toBe(true);
      expect(cercaDelMunicipio(A_300_M_DEL_BORDE, 0.5)).toBe(true);
      expect(cercaDelMunicipio(A_300_M_DEL_BORDE, 0.2)).toBe(false);
      expect(cercaDelMunicipio(A_2_KM_DEL_BORDE, 0.5)).toBe(false);
    });
  });

  /*
   * El uso que pinta el panel. Antes vivía en la memoria del proceso: cada
   * despliegue y cada medianoche lo dejaban en cero, y las consultas para
   * saber el municipio y las pruebas de la clave ni se contaban.
   */
  describe('uso de Google', () => {
    const SOGAMOSO = {
      status: 'OK',
      results: [
        {
          types: ['route'],
          address_components: [{ long_name: 'Sogamoso', types: ['administrative_area_level_2', 'political'] }],
          geometry: { location: { lat: 5.75, lng: -73.1 } },
        },
      ],
    };

    it('cuenta cada llamada a Google: direcciones, municipios y pruebas', async () => {
      const servicio = new GeocodingService(hacerRedis(), hacerZonas({ clasifica: false }));

      globalThis.fetch = respuestaDeGoogle(UN_RESULTADO(EN_EL_CENTRO.lat, EN_EL_CENTRO.lng));
      await servicio.resolve('Carrera 21 # 24-18');
      await servicio.probar();
      globalThis.fetch = respuestaDeGoogle(SOGAMOSO);
      await servicio.cobertura({ lat: 5.7545, lng: -73.109 });
      await servicio.cobertura({ lat: 5.7545, lng: -73.109 }); // de la caché: no se paga

      const { hoy, mes, historial, persistente } = await servicio.estado();
      expect(persistente).toBe(true);
      expect(hoy).toMatchObject({ consultasAGoogle: 3, direcciones: 1, municipios: 1, pruebas: 1, ubicadas: 1, desdeCache: 1 });
      expect(mes.consultasAGoogle).toBe(3);
      expect(historial).toHaveLength(30);
      expect(historial[0]).toMatchObject({ consultasAGoogle: 3 });
    });

    it('un fallo de Google también se cuenta como consulta', async () => {
      const servicio = new GeocodingService(hacerRedis(), hacerZonas());
      globalThis.fetch = respuestaDeGoogle({ status: 'OVER_QUERY_LIMIT' });
      await servicio.resolve('Carrera 21 # 24-18');

      expect((await servicio.estado()).hoy).toMatchObject({ consultasAGoogle: 1, direcciones: 1, fallos: 1 });
    });

    it('sobrevive a un reinicio de la API', async () => {
      const almacen = new Map<string, string>();
      const hashes = new Map<string, Record<string, string>>();
      globalThis.fetch = respuestaDeGoogle(UN_RESULTADO(EN_EL_CENTRO.lat, EN_EL_CENTRO.lng));
      await new GeocodingService(hacerRedis(almacen, hashes), hacerZonas()).resolve('Carrera 21 # 24-18');

      const despuesDelReinicio = new GeocodingService(hacerRedis(almacen, hashes), hacerZonas());
      expect((await despuesDelReinicio.estado()).hoy.consultasAGoogle).toBe(1);
    });

    it('suma el mes con los días anteriores', async () => {
      const hashes = new Map<string, Record<string, string>>();
      const dia = (atras: number) =>
        new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date(Date.now() - atras * 86_400_000));
      const hoy = dia(0);
      // Los días anteriores de este mes, si los hay, cuentan; los del mes pasado, no.
      for (let atras = 1; atras <= 40; atras++) hashes.set(`geo:uso:${dia(atras)}`, { consultasAGoogle: '10' });
      const anteriores = Array.from({ length: 30 }, (_, i) => dia(i + 1)).filter((d) => d.startsWith(hoy.slice(0, 7))).length;

      const servicio = new GeocodingService(hacerRedis(new Map(), hashes), hacerZonas());
      const { mes, historial } = await servicio.estado();
      expect(mes.consultasAGoogle).toBe(anteriores * 10);
      expect(historial[1]!.consultasAGoogle).toBe(10);
    });

    it('si Redis no responde, muestra lo de este proceso sin fallar', async () => {
      const roto = {
        get: async () => null,
        set: async () => 'OK',
        hgetall: async () => {
          throw new Error('ECONNREFUSED');
        },
        multi: () => {
          throw new Error('ECONNREFUSED');
        },
      } as unknown as Redis;
      globalThis.fetch = respuestaDeGoogle(UN_RESULTADO(EN_EL_CENTRO.lat, EN_EL_CENTRO.lng));
      const servicio = new GeocodingService(roto, hacerZonas());
      await servicio.resolve('Carrera 21 # 24-18');

      const estado = await servicio.estado();
      expect(estado.persistente).toBe(false);
      expect(estado.hoy.consultasAGoogle).toBe(1);
    });

    /*
     * 02/12/2026: punto → dirección se sumaba a «direcciones escritas», y el
     * tablero decía algo falso. Ahora tiene su contador.
     */
    it('la dirección de un punto del mapa se cuenta aparte de las direcciones escritas', async () => {
      const servicio = new GeocodingService(hacerRedis(), hacerZonas());
      globalThis.fetch = respuestaDeGoogle({
        status: 'OK',
        results: [{ formatted_address: 'Cra. 11 #14-20, Sogamoso, Boyacá, Colombia', types: ['street_address'], geometry: { location: EN_EL_CENTRO } }],
      });

      expect((await servicio.direccionDe(EN_EL_CENTRO)).direccion).toBe('Cra. 11 #14-20');

      const { hoy, historial } = await servicio.estado();
      expect(hoy).toMatchObject({ consultasAGoogle: 1, inversas: 1, direcciones: 0 });
      expect(historial[0]).toMatchObject({ inversas: 1, direcciones: 0 });
    });
  });

  /*
   * El «bis» de la vía que cruza (02/12/2026). Se perdía al leer: «Calle 19
   * # 17 bis-15» se preguntaba como «calle 19 # 17-15» y se aceptaba una
   * respuesta en la 17, a media cuadra.
   */
  describe('con cupo (la aplicación del cliente)', () => {
    const direccion = 'Calle 19A # 17B-15';
    const agotado = <T>(hacer: () => Promise<T>) => cupoDeGoogle.run(async () => false, hacer);

    it('agotado no se llama a Google, y eso no se guarda: con cupo se vuelve a preguntar', async () => {
      const google = respuestaDeGoogle({
        status: 'OK',
        results: [{ geometry: { location: EN_EL_CENTRO, location_type: 'ROOFTOP' }, types: ['street_address'] }],
      });
      globalThis.fetch = google;
      const servicio = new GeocodingService(hacerRedis(), hacerZonas());

      expect((await agotado(() => servicio.resolverConMotivo(direccion))).resuelta).toBeNull();
      expect((await agotado(() => servicio.municipioDe(EN_EL_CENTRO))).municipio).toBeNull();
      expect((await agotado(() => servicio.direccionDe(EN_EL_CENTRO))).direccion).toBeNull();
      expect(google).not.toHaveBeenCalled();

      expect((await servicio.resolverConMotivo(direccion)).resuelta?.point).toEqual(EN_EL_CENTRO);
      expect(google).toHaveBeenCalled();
      // Lo ya preguntado sirve aunque el cupo se haya acabado.
      expect((await agotado(() => servicio.resolverConMotivo(direccion))).resuelta?.point).toEqual(EN_EL_CENTRO);
    });

    it('el cupo se gasta por llamada a Google, no por consulta', async () => {
      globalThis.fetch = respuestaDeGoogle({
        status: 'OK',
        results: [{ geometry: { location: EN_EL_CENTRO, location_type: 'ROOFTOP' }, types: ['street_address'] }],
      });
      const servicio = new GeocodingService(hacerRedis(), hacerZonas());
      const cabe = vi.fn(async () => true);
      await cupoDeGoogle.run(cabe, () => servicio.resolverConMotivo(direccion));
      const gastado = cabe.mock.calls.length;
      expect(gastado).toBeGreaterThan(0);
      await cupoDeGoogle.run(cabe, () => servicio.resolverConMotivo(direccion));
      expect(cabe).toHaveBeenCalledTimes(gastado);
    });
  });

  describe('el «bis» de la vía que cruza', () => {
    it('va en lo que se le pregunta a Google', async () => {
      const google = respuestaDeGoogle(UN_RESULTADO(EN_EL_CENTRO.lat, EN_EL_CENTRO.lng));
      globalThis.fetch = google;
      const servicio = new GeocodingService(hacerRedis(), hacerZonas());

      expect(await servicio.resolve('Calle 19 # 17 bis-15')).not.toBeNull();
      expect(consultasDe(google)).toEqual(['calle 19 # 17 bis-15']);
    });

    it('rechaza la respuesta en la 17 cuando se pidió la 17 bis, y al revés', async () => {
      const servicio = new GeocodingService(hacerRedis(), hacerZonas());

      globalThis.fetch = respuestaDeGoogle(UN_RESULTADO(EN_EL_CENTRO.lat, EN_EL_CENTRO.lng, 'ROOFTOP', { direccion: 'Cl. 19 #17-15, Sogamoso, Boyacá, Colombia' }));
      expect(await servicio.resolve('Calle 19 # 17 bis-15')).toBeNull();

      globalThis.fetch = respuestaDeGoogle(UN_RESULTADO(EN_EL_CENTRO.lat, EN_EL_CENTRO.lng, 'ROOFTOP', { direccion: 'Cl. 20 #17 Bis-15, Sogamoso, Boyacá, Colombia' }));
      expect(await servicio.resolve('Calle 20 # 17-15')).toBeNull();
    });
  });

  /*
   * La casa entre dos esquinas (02/12/2026). «Calle 19A # 17B-15» sin puerta
   * en Google salía «sin ubicar». Ahora se preguntan las dos esquinas de la
   * cuadra y la casa se pone a 15 m de la primera hacia la segunda.
   */
  describe('la casa entre dos esquinas, cuando Google no conoce la puerta', () => {
    /** La esquina de la carrera 17B y, cien metros al oriente, la de la 18. */
    const ESQUINA_17B = EN_EL_CENTRO;
    const ESQUINA_18 = { lat: EN_EL_CENTRO.lat, lng: EN_EL_CENTRO.lng + 100 / (111_320 * Math.cos((EN_EL_CENTRO.lat * Math.PI) / 180)) };
    const CRUCE = (p: { lat: number; lng: number }, extra: Extra = {}) =>
      UN_RESULTADO(p.lat, p.lng, 'GEOMETRIC_CENTER', { types: ['intersection'], ...extra });
    const NADA = { status: 'ZERO_RESULTS', results: [] };
    /** Metros entre dos puntos cercanos, sin depender del código que se prueba. */
    const metros = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) =>
      Math.hypot((a.lat - b.lat) * 110_574, (a.lng - b.lng) * 111_320 * Math.cos((a.lat * Math.PI) / 180));

    const LAS_DOS = { 'calle 19a con carrera 17b': CRUCE(ESQUINA_17B), 'calle 19a con carrera 18': CRUCE(ESQUINA_18) };

    it('la ubica a los metros de la puerta, desde la primera esquina hacia la segunda', async () => {
      const google = googlePorConsulta(LAS_DOS);
      globalThis.fetch = google;
      const servicio = new GeocodingService(hacerRedis(), hacerZonas());

      const r = await servicio.resolverConMotivo('Calle 19A # 17B-15');

      // De la 17B la siguiente es la 18, sin letra.
      expect(consultasDe(google)).toEqual(['calle 19a # 17b-15', 'calle 19a con carrera 17b', 'calle 19a con carrera 18']);
      expect(r.motivo).toBe('google');
      expect(r.resuelta!.exacta).toBe(false);
      expect(metros(r.resuelta!.point, ESQUINA_17B)).toBeCloseTo(15, 0);
      expect(metros(r.resuelta!.point, ESQUINA_18)).toBeCloseTo(85, 0);
    });

    it('cuenta un solo desenlace y las tres consultas pagadas; la segunda vez no paga nada', async () => {
      const google = googlePorConsulta(LAS_DOS);
      globalThis.fetch = google;
      const servicio = new GeocodingService(hacerRedis(), hacerZonas());

      await servicio.resolverConMotivo('Calle 19A # 17B-15');
      expect((await servicio.estado()).hoy).toMatchObject({
        consultasAGoogle: 3,
        direcciones: 3,
        ubicadas: 1,
        sinResultado: 0,
        descartadas: 0,
        desdeCache: 0,
        fallos: 0,
      });

      const otraVez = await servicio.resolverConMotivo('calle 19a # 17b-15');
      expect(otraVez.motivo).toBe('cache');
      expect(metros(otraVez.resuelta!.point, ESQUINA_17B)).toBeCloseTo(15, 0);
      expect(google).toHaveBeenCalledTimes(3);
      expect((await servicio.estado()).hoy).toMatchObject({ consultasAGoogle: 3, ubicadas: 1, desdeCache: 1 });
    });

    it('las esquinas se guardan aparte: otra casa de la misma cuadra solo paga su puerta', async () => {
      const google = googlePorConsulta(LAS_DOS);
      globalThis.fetch = google;
      const servicio = new GeocodingService(hacerRedis(), hacerZonas());

      await servicio.resolve('Calle 19A # 17B-15');
      const vecina = await servicio.resolverConMotivo('Calle 19A # 17B-60');

      expect(google).toHaveBeenCalledTimes(4);
      expect(vecina.motivo).toBe('google');
      expect(metros(vecina.resuelta!.point, ESQUINA_17B)).toBeCloseTo(60, 0);
    });

    it('si «con» no da la esquina, pregunta con «&»', async () => {
      const google = googlePorConsulta({ 'calle 19a & carrera 17b': CRUCE(ESQUINA_17B), 'calle 19a & carrera 18': CRUCE(ESQUINA_18) });
      globalThis.fetch = google;
      const servicio = new GeocodingService(hacerRedis(), hacerZonas());

      const r = await servicio.resolve('Calle 19A # 17B-15');

      // La forma que sirvió con la primera va delante en la segunda.
      expect(consultasDe(google)).toEqual(['calle 19a # 17b-15', 'calle 19a con carrera 17b', 'calle 19a & carrera 17b', 'calle 19a & carrera 18']);
      expect(metros(r!.point, ESQUINA_17B)).toBeCloseTo(15, 0);
    });

    it('también cuando Google contesta la puerta con otra cuadra (descartada)', async () => {
      globalThis.fetch = googlePorConsulta({
        'calle 19a # 17b-15': UN_RESULTADO(5.72, -72.93, 'ROOFTOP', { direccion: 'Cl. 19A #22-15, Sogamoso, Boyacá, Colombia' }),
        ...LAS_DOS,
      });
      const servicio = new GeocodingService(hacerRedis(), hacerZonas());

      const r = await servicio.resolve('Calle 19A # 17B-15');
      expect(metros(r!.point, ESQUINA_17B)).toBeCloseTo(15, 0);
    });

    describe('se queda en la primera esquina si la cuadra no cuadra', () => {
      const enLaEsquina = async (direccion: string, respuestas: Record<string, unknown>, consultas: number) => {
        const google = googlePorConsulta(respuestas);
        globalThis.fetch = google;
        const r = await new GeocodingService(hacerRedis(), hacerZonas()).resolverConMotivo(direccion);
        expect(r.motivo).toBe('google');
        expect(r.resuelta).toMatchObject({ point: ESQUINA_17B, exacta: false });
        expect(google).toHaveBeenCalledTimes(consultas);
      };

      it('falta la segunda esquina', async () => {
        // La puerta, la primera esquina y la segunda con «con» y con «&».
        await enLaEsquina('Calle 19A # 17B-15', { 'calle 19a con carrera 17b': CRUCE(ESQUINA_17B) }, 4);
      });

      it('las esquinas quedan a más de 200 m: no son de la misma cuadra', async () => {
        const lejos = { lat: ESQUINA_17B.lat, lng: ESQUINA_17B.lng + 0.003 };
        await enLaEsquina('Calle 19A # 17B-15', { ...LAS_DOS, 'calle 19a con carrera 18': CRUCE(lejos) }, 3);
      });

      it('las esquinas quedan a menos de 30 m: es el mismo cruce dos veces', async () => {
        const pegada = { lat: ESQUINA_17B.lat, lng: ESQUINA_17B.lng + 0.0001 };
        await enLaEsquina('Calle 19A # 17B-15', { ...LAS_DOS, 'calle 19a con carrera 18': CRUCE(pegada) }, 3);
      });

      it('la puerta no cabe en la cuadra', async () => {
        await enLaEsquina('Calle 19A # 17B-150', LAS_DOS, 3);
      });

      it('la puerta pasa de 200: ni se paga la segunda esquina', async () => {
        await enLaEsquina('Calle 19A # 17B-250', LAS_DOS, 2);
      });
    });

    describe('no inventa una esquina cuando no se puede saber cuál es', () => {
      // Google daría las esquinas si se le preguntaran: no se le preguntan.
      const TODO_ES_CRUCE = () => respuestaPorConsulta((consulta) => (consulta.includes('#') ? NADA : CRUCE(ESQUINA_17B)));
      const sinEsquina = async (direccion: string) => {
        const google = TODO_ES_CRUCE();
        globalThis.fetch = google;
        const r = await new GeocodingService(hacerRedis(), hacerZonas()).resolverConMotivo(direccion);
        expect(r.resuelta, direccion).toBeNull();
        expect(r.motivo, direccion).toBe('sin_resultado');
        expect(google, direccion).toHaveBeenCalledTimes(1);
      };

      it('con cardinal: la «Calle 19A Sur» no es la del norte', async () => {
        await sinEsquina('Calle 19A Sur # 17B-15');
        await sinEsquina('Carrera 4 # 15-40 este');
      });

      it('con «bis» en la vía que cruza', async () => {
        await sinEsquina('Calle 19 # 17 bis-15');
      });

      it('en diagonal, transversal o circular: no se sabe qué vía cruza', async () => {
        await sinEsquina('Diagonal 19 # 17-15');
        await sinEsquina('Transversal 3 # 2-15');
        await sinEsquina('Circular 2 # 4-10');
      });
    });

    describe('una respuesta solo vale como esquina si es el cruce pedido', () => {
      const sinUbicar = async (esquina: unknown) => {
        globalThis.fetch = googlePorConsulta({ 'calle 19a con carrera 17b': esquina, 'calle 19a & carrera 17b': esquina });
        expect(await new GeocodingService(hacerRedis(), hacerZonas()).resolve('Calle 19A # 17B-15')).toBeNull();
      };

      it('rechaza un negocio sobre una de las dos calles', async () => {
        await sinUbicar(
          UN_RESULTADO(ESQUINA_17B.lat, ESQUINA_17B.lng, 'GEOMETRIC_CENTER', {
            types: ['establishment', 'point_of_interest'],
            direccion: 'Panadería La Esquina, Sogamoso, Boyacá, Colombia',
            ruta: 'Calle 19A',
          }),
        );
      });

      it('rechaza la calle entera y el barrio', async () => {
        await sinUbicar(UN_RESULTADO(ESQUINA_17B.lat, ESQUINA_17B.lng, 'GEOMETRIC_CENTER', { types: ['route'], direccion: 'Cl. 19A, Sogamoso, Boyacá, Colombia' }));
        await sinUbicar(UN_RESULTADO(ESQUINA_17B.lat, ESQUINA_17B.lng, 'APPROXIMATE', { types: ['neighborhood', 'political'] }));
      });

      it('rechaza otro cruce de la misma calle, y una puerta de otra cuadra', async () => {
        await sinUbicar(CRUCE(ESQUINA_17B, { direccion: 'Cl. 19A & Cra. 17, Sogamoso, Boyacá, Colombia' }));
        await sinUbicar(UN_RESULTADO(ESQUINA_17B.lat, ESQUINA_17B.lng, 'ROOFTOP', { direccion: 'Cl. 19A #20-05, Sogamoso, Boyacá, Colombia' }));
      });

      it('rechaza una coincidencia parcial aunque diga que es un cruce', async () => {
        await sinUbicar(CRUCE(ESQUINA_17B, { partial_match: true }));
      });

      it('rechaza la esquina de otro municipio, como cualquier resultado', async () => {
        await sinUbicar(CRUCE(A_2_KM_DEL_BORDE));
        await sinUbicar({
          status: 'OK',
          results: [
            {
              ...RESULTADO(A_300_M_DEL_BORDE.lat, A_300_M_DEL_BORDE.lng, 'GEOMETRIC_CENTER', { types: ['intersection'] }),
              address_components: [{ long_name: 'Tibasosa', types: ['administrative_area_level_2', 'political'] }],
            },
          ],
        });
      });

      it('acepta una dirección legible que es de esa esquina', async () => {
        globalThis.fetch = googlePorConsulta({
          'calle 19a con carrera 17b': UN_RESULTADO(ESQUINA_17B.lat, ESQUINA_17B.lng, 'RANGE_INTERPOLATED', {
            direccion: 'Cl. 19A #17B-02, Sogamoso, Boyacá, Colombia',
          }),
        });
        const r = await new GeocodingService(hacerRedis(), hacerZonas()).resolve('Calle 19A # 17B-15');
        expect(r).toMatchObject({ point: ESQUINA_17B, exacta: false });
      });
    });

    it('un «no» guardado de antes de la mejora no impide intentar las esquinas', async () => {
      const almacen = new Map([['geo:q3:calle 19a # 17b-15', 'null']]);
      const google = googlePorConsulta(LAS_DOS);
      globalThis.fetch = google;
      const servicio = new GeocodingService(hacerRedis(almacen), hacerZonas());

      const r = await servicio.resolverConMotivo('Calle 19A # 17B-15');

      // La puerta no se vuelve a pagar: solo las dos esquinas.
      expect(consultasDe(google)).toEqual(['calle 19a con carrera 17b', 'calle 19a con carrera 18']);
      expect(r.motivo).toBe('google');
      expect(metros(r.resuelta!.point, ESQUINA_17B)).toBeCloseTo(15, 0);
    });

    it('un «no» guardado de una dirección sin cuadra conocida sí cierra el caso', async () => {
      const almacen = new Map([['geo:q3:diagonal 19 # 17-15', 'null']]);
      const google = googlePorConsulta(LAS_DOS);
      globalThis.fetch = google;

      const r = await new GeocodingService(hacerRedis(almacen), hacerZonas()).resolverConMotivo('Diagonal 19 # 17-15');
      expect(r).toMatchObject({ resuelta: null, motivo: 'cache' });
      expect(google).not.toHaveBeenCalled();
    });

    it('si tampoco hay esquina, la segunda vez no se le paga nada a Google', async () => {
      const google = googlePorConsulta({});
      globalThis.fetch = google;
      const servicio = new GeocodingService(hacerRedis(), hacerZonas());

      expect((await servicio.resolverConMotivo('Calle 19A # 17B-15')).motivo).toBe('sin_resultado');
      expect(google).toHaveBeenCalledTimes(3); // la puerta, «con» y «&»
      expect((await servicio.resolverConMotivo('Calle 19A # 17B-15')).motivo).toBe('cache');
      expect(google).toHaveBeenCalledTimes(3);
      expect((await servicio.estado()).hoy).toMatchObject({ consultasAGoogle: 3, sinResultado: 1, desdeCache: 1, ubicadas: 0 });
    });

    it('la vista previa del panel no consulta las esquinas; la carrera, después, sí', async () => {
      const google = googlePorConsulta(LAS_DOS);
      globalThis.fetch = google;
      const servicio = new GeocodingService(hacerRedis(), hacerZonas());

      const previa = await servicio.resolverConMotivo('Calle 19A # 17B-15', { esquinas: false });
      expect(previa).toMatchObject({ resuelta: null, motivo: 'sin_resultado' });
      expect(google).toHaveBeenCalledTimes(1);
      // Otra pausa de la operadora con el mismo texto: de la caché.
      expect((await servicio.resolverConMotivo('Calle 19A # 17B-15', { esquinas: false })).motivo).toBe('cache');
      expect(google).toHaveBeenCalledTimes(1);

      const alCrear = await servicio.resolverConMotivo('Calle 19A # 17B-15');
      expect(consultasDe(google)).toEqual(['calle 19a # 17b-15', 'calle 19a con carrera 17b', 'calle 19a con carrera 18']);
      expect(metros(alCrear.resuelta!.point, ESQUINA_17B)).toBeCloseTo(15, 0);
    });

    it('si Google rechaza la clave en la puerta, no pregunta esquinas', async () => {
      const google = respuestaDeGoogle({ status: 'REQUEST_DENIED', error_message: 'clave inválida' });
      globalThis.fetch = google;

      const r = await new GeocodingService(hacerRedis(), hacerZonas()).resolverConMotivo('Calle 19A # 17B-15');
      expect(r.motivo).toBe('rechazada');
      expect(google).toHaveBeenCalledTimes(1);
    });

    /*
     * n8n está esperando con el cliente al otro lado: toda la resolución
     * —puerta y esquinas— tiene un tope de 8 s. Aquí cada respuesta de Google
     * tarda 3 s: la puerta (3 s), la primera esquina (6 s) y a la segunda se
     * le acaba el tiempo a los 8 s. Se devuelve la primera esquina, sin lanzar.
     */
    it('con Google lento respeta el tope total y devuelve lo que haya', async () => {
      vi.useFakeTimers();
      try {
        const lento = vi.fn(
          (url: URL | string, init?: { signal?: AbortSignal }) =>
            new Promise((resolve, reject) => {
              const consulta = (new URL(String(url)).searchParams.get('address') ?? '').replace(', Sogamoso, Boyacá, Colombia', '');
              const cuerpo = (LAS_DOS as Record<string, unknown>)[consulta] ?? NADA;
              const espera = setTimeout(() => resolve({ ok: true, status: 200, json: async () => conLaDireccionPedida(cuerpo, consulta) }), 3000);
              init?.signal?.addEventListener('abort', () => {
                clearTimeout(espera);
                reject(new Error('This operation was aborted'));
              });
            }),
        );
        globalThis.fetch = lento as never;
        const almacen = new Map<string, string>();
        const servicio = new GeocodingService(hacerRedis(almacen), hacerZonas());

        const inicio = Date.now();
        let tardo = Infinity;
        const pendiente = servicio.resolverConMotivo('Calle 19A # 17B-15').finally(() => (tardo = Date.now() - inicio));
        await vi.advanceTimersByTimeAsync(20_000);
        const r = await pendiente;

        expect(tardo).toBeLessThanOrEqual(8000);
        expect(r.motivo).toBe('google');
        expect(r.resuelta).toMatchObject({ point: ESQUINA_17B, exacta: false });
        expect(lento).toHaveBeenCalledTimes(3);
        // Lo que no se supo por falta de tiempo no se guarda como «no existe».
        expect(almacen.has('geo:q3:esquina:calle 19a con carrera 18')).toBe(false);
        expect(almacen.has('geo:q3:esquina:calle 19a con carrera 17b')).toBe(true);
        // El corte fue nuestro, no un fallo de Google: el tablero sigue en «ok».
        const estado = await servicio.estado();
        expect(estado.estado).toBe('ok');
        expect(estado.hoy).toMatchObject({ consultasAGoogle: 3, ubicadas: 1, fallos: 0 });
      } finally {
        vi.useRealTimers();
      }
    });

    it('si el tiempo se acaba antes de la primera esquina, queda sin ubicar y sin lanzar', async () => {
      vi.useFakeTimers();
      try {
        // La puerta tarda 3,9 s y la esquina tardaría 5 s: Google no la
        // contesta en sus 4 s, y tras un fallo no se insiste con el «&».
        let n = 0;
        const lento = vi.fn(
          (_url: URL | string, init?: { signal?: AbortSignal }) =>
            new Promise((resolve, reject) => {
              const espera = setTimeout(() => resolve({ ok: true, status: 200, json: async () => NADA }), n++ === 0 ? 3900 : 5000);
              init?.signal?.addEventListener('abort', () => {
                clearTimeout(espera);
                reject(new Error('This operation was aborted'));
              });
            }),
        );
        globalThis.fetch = lento as never;
        const servicio = new GeocodingService(hacerRedis(), hacerZonas());

        const inicio = Date.now();
        let tardo = Infinity;
        const pendiente = servicio.resolverConMotivo('Calle 19A # 17B-15').finally(() => (tardo = Date.now() - inicio));
        await vi.advanceTimersByTimeAsync(20_000);
        const r = await pendiente;

        expect(tardo).toBeLessThanOrEqual(8000);
        expect(r).toMatchObject({ resuelta: null, motivo: 'sin_resultado' });
        expect(lento).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
