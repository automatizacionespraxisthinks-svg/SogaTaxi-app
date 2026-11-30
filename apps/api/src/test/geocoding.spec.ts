import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Redis from 'ioredis';
import { GeocodingService } from '../modules/pricing/geocoding.service';
import type { ZonesService } from '../modules/pricing/zones.service';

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

/** Rectángulo real de la cobertura de Sogamoso, de las zonas sembradas. */
const CAJA = { south: 5.703, west: -73.205, north: 5.837, east: -73.046 };
const EN_EL_CENTRO = { lat: 5.7803, lng: -73.1142 };

function hacerZonas(opciones: { clasifica?: boolean; caja?: typeof CAJA | undefined } = {}) {
  return {
    boundingBox: () => ('caja' in opciones ? opciones.caja : CAJA),
    classify: () => (opciones.clasifica === false ? undefined : { id: 'z1', name: 'Centro' }),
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
    globalThis.fetch = respuestaDeGoogle(UN_RESULTADO(5.72, -73.09));
    const servicio = new GeocodingService(hacerRedis(), hacerZonas({ clasifica: false }));

    expect((await servicio.resolve('Calle 5 # 3-10'))!.point).toEqual({ lat: 5.72, lng: -73.09 });
  });

  it('rechaza un resultado que Google ubica en otro municipio', async () => {
    // Dentro del rectángulo, pero Google dice Duitama.
    const resultado = {
      ...RESULTADO(5.80, -73.05),
      address_components: [{ long_name: 'Duitama', types: ['administrative_area_level_2', 'political'] }],
    };
    globalThis.fetch = respuestaDeGoogle({ status: 'OK', results: [resultado] });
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
      // Nobsa, 6 km al norte: fuera del límite, así que ahí sí decide Google.
      await servicio.cobertura({ lat: 5.7706, lng: -72.9397 });
      expect(llamadas).toHaveBeenCalledTimes(1);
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

    it('si Google no responde, decide el rectángulo de la cobertura', async () => {
      globalThis.fetch = vi.fn(async () => {
        throw new Error('ECONNRESET');
      }) as never;
      const servicio = new GeocodingService(hacerRedis(), hacerZonas({ clasifica: false }));

      expect(await servicio.cobertura(EN_EL_HUECO)).toMatchObject({ dentro: true, como: 'caja' });
      // Tunja queda fuera del rectángulo.
      expect(await servicio.cobertura({ lat: 5.5353, lng: -73.3678 })).toMatchObject({ dentro: false, como: 'caja' });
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
  });
});
