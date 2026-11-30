import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type Redis from 'ioredis';
import {
  ZONA_HORARIA_LOCAL,
  haversineKm,
  leerDireccion,
  leerVia,
  mismaVia,
  normalizarDireccion,
  type DireccionLeida,
  type Point,
  type ViaLeida,
} from '@tax/shared';
import { REDIS, redisKeys } from '../../redis/redis.module';
import { loadEnv } from '../../config/env';
import { ZonesService } from './zones.service';
import { dentroDelMunicipio } from '../../db/limite-municipal';

export interface DireccionResuelta {
  point: Point;
  /** Lo que el geocodificador entendió, para poder confirmárselo al cliente. */
  formatted: string;
  /** `true` cuando acertó el portal exacto; `false` si se quedó en la calle. */
  exacta: boolean;
}

/**
 * Por qué una dirección se ubicó o no. Va a los registros de cada carrera:
 * con eso se ve de un vistazo si Google está trabajando o no.
 */
export type MotivoGeocodificacion =
  | 'sin_clave'
  | 'corta'
  | 'cache'
  | 'google'
  | 'sin_resultado'
  | 'descartada'
  | 'rechazada'
  | 'sin_respuesta';

export interface PruebaDelGeocodificador {
  en: string;
  direccion: string;
  ms: number;
  resultado: 'ubicada' | 'descartada' | 'sin_resultado' | 'rechazada' | 'sin_respuesta' | 'sin_clave';
  formatted: string | null;
  exacta: boolean | null;
  /** El mensaje de Google o del error, tal cual. */
  detalle: string | null;
}

/**
 * Cómo está el geocodificador, para el panel: como las líneas de WhatsApp.
 *
 *  - `sin_clave`: falta `GOOGLE_GEOCODING_API_KEY`; ninguna dirección escrita
 *    se ubica.
 *  - `sin_verificar`: hay clave, pero Google todavía no ha respondido.
 *  - `ok`: Google respondió la última vez, con o sin resultado.
 *  - `rechazada`: Google rechazó la clave (restricción de IP, API sin
 *    habilitar, facturación) o se pasó la cuota.
 *  - `sin_respuesta`: no se pudo hablar con Google (red o tiempo).
 */
export interface EstadoGeocodificador {
  estado: 'sin_clave' | 'sin_verificar' | 'ok' | 'rechazada' | 'sin_respuesta';
  detalle: string | null;
  /** La última vez que Google contestó algo, bien o mal. */
  respondioEn: string | null;
  ultimaPrueba: PruebaDelGeocodificador | null;
  /** Lo de hoy en Sogamoso. */
  hoy: UsoDelDia;
  /** Lo del mes en curso, sumado día a día. */
  mes: UsoDelDia & { mes: string; dias: number };
  /** Los últimos 30 días, del más reciente al más viejo, con lo que se pagó cada uno. */
  historial: Array<Pick<UsoDelDia, 'dia' | 'consultasAGoogle' | 'direcciones' | 'municipios' | 'pruebas'>>;
  /** `false` si Redis no respondió y las cifras son solo las de este proceso. */
  persistente: boolean;
}

/**
 * El uso de Google en un día.
 *
 * `consultasAGoogle` es lo que Google cobra: cada llamada que salió de la
 * API, sea cual sea su resultado. Se reparte en `direcciones` (dirección
 * escrita → punto), `municipios` (punto → municipio, para decidir si una
 * ubicación compartida es de Paipa) y `pruebas` (la del arranque y el botón
 * «Probar ahora»). Lo demás describe el resultado; `desdeCache` no se paga.
 */
export interface UsoDelDia {
  dia: string;
  consultasAGoogle: number;
  direcciones: number;
  municipios: number;
  pruebas: number;
  ubicadas: number;
  descartadas: number;
  sinResultado: number;
  desdeCache: number;
  sinClave: number;
  fallos: number;
}

type CampoDeUso = Exclude<keyof UsoDelDia, 'dia'>;

const CAMPOS_DE_USO: CampoDeUso[] = [
  'consultasAGoogle',
  'direcciones',
  'municipios',
  'pruebas',
  'ubicadas',
  'descartadas',
  'sinResultado',
  'desdeCache',
  'sinClave',
  'fallos',
];

/**
 * La dirección con la que se prueba la clave: la de la Alcaldía, que Google
 * y OpenStreetMap ubican en el mismo punto. Cada prueba es una consulta que
 * Google cuenta dentro del cupo.
 */
const DIRECCION_DE_PRUEBA = 'Carrera 22 # 25-14';

const diaLocal = (fecha = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: ZONA_HORARIA_LOCAL }).format(fecha);

type Respuesta = { resuelta: DireccionResuelta | null; motivo: MotivoGeocodificacion; detalle?: string };

/**
 * Direcciones a coordenadas.
 *
 * La API no acepta carreras sin punto: sin él no hay radio de oleada ni
 * candidatos, y no se puede despachar. Pero por WhatsApp la gente escribe
 * «Cra. 12 A # 31B-14», no coordenadas, así que alguien tiene que traducir.
 *
 * Ese alguien es la API y no el agente de n8n, a propósito. Un modelo que
 * copia coordenadas de una respuesta a otra puede cambiar un dígito sin que
 * nadie lo note, y un dígito en la cuarta decimal son once metros: el taxi
 * acaba en la otra acera, o en la otra cuadra. Aquí las coordenadas nunca
 * pasan por el modelo: entra texto y sale un punto comprobado.
 *
 * Lo que se comprueba antes de devolverlo:
 *
 *  - que Google lo ubique en Paipa; las zonas no cuentan, porque son para
 *    las estadísticas y no una frontera (ver `cobertura`);
 *  - si Google no dice el municipio, que caiga dentro del rectángulo de la
 *    cobertura, que se le pide también a Google como sesgo de búsqueda.
 *
 * Si algo de eso falla, devuelve `null`. Nunca un punto «aproximado» ni el
 * centro del pueblo: es preferible pedirle la ubicación al cliente que
 * mandarle un taxi a una calle que no es la suya.
 *
 * Al arrancar prueba la clave con una dirección conocida, y cada consulta
 * deja dicho en los registros si Google trabajó o no y por qué.
 */
@Injectable()
export class GeocodingService implements OnModuleInit {
  private readonly logger = new Logger(GeocodingService.name);
  private readonly env = loadEnv();
  /** Un mes: una dirección no se mueve, y así no se paga dos veces. */
  private static readonly CACHE_SEGUNDOS = 60 * 60 * 24 * 30;
  /** Más de esto y se prefiere pedir la ubicación a hacer esperar al cliente. */
  private static readonly TIEMPO_LIMITE_MS = 4000;

  private actual: Pick<EstadoGeocodificador, 'estado' | 'detalle' | 'respondioEn'>;
  private ultimaPrueba: PruebaDelGeocodificador | null = null;
  /**
   * Copia en memoria de lo de hoy, solo para cuando Redis no responde. Lo
   * que vale es lo de Redis: sobrevive a los reinicios y a los despliegues,
   * que es justo cuando antes se perdía la cuenta.
   */
  private hoy: UsoDelDia = GeocodingService.ceros();
  /** Un año y un mes: alcanza para comparar con la factura de cualquier mes. */
  private static readonly USO_SEGUNDOS = 60 * 60 * 24 * 400;

  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    private readonly zones: ZonesService,
  ) {
    this.actual = {
      estado: this.env.GOOGLE_GEOCODING_API_KEY ? 'sin_verificar' : 'sin_clave',
      detalle: null,
      respondioEn: null,
    };
  }

  /**
   * Al arrancar, una línea que dice si las direcciones escritas se van a
   * ubicar o no. La prueba no se espera: Google lento no puede retrasar el
   * arranque de la API.
   */
  onModuleInit(): void {
    if (!this.env.GOOGLE_GEOCODING_API_KEY) {
      this.logger.warn(
        'Geocodificador APAGADO: falta GOOGLE_GEOCODING_API_KEY. Las direcciones escritas quedan «sin ubicar» y se despachan desde el punto de partida.',
      );
      return;
    }
    void this.probar().catch((error: unknown) => this.logger.error({ error }, 'No se pudo probar el geocodificador'));
  }

  /**
   * El estado y el uso, para el panel. El uso sale de Redis, no de la
   * memoria del proceso: antes cada despliegue y cada medianoche lo dejaban
   * en cero y no había forma de saber cuánto se había consultado.
   */
  async estado(): Promise<EstadoGeocodificador> {
    const base = { ...this.actual, ultimaPrueba: this.ultimaPrueba };
    const hoy = diaLocal();
    const dias = Array.from({ length: 31 }, (_, i) => diaLocal(new Date(Date.now() - i * 86_400_000)));

    let usos: UsoDelDia[];
    try {
      const filas = await Promise.all(dias.map((dia) => this.redis.hgetall(redisKeys.geocodeUso(dia))));
      usos = filas.map((fila, i) => GeocodingService.desdeRedis(dias[i]!, fila));
    } catch (error) {
      this.logger.warn({ error }, 'No se pudo leer el uso de Google en Redis: se muestra solo lo de este proceso');
      const vacio = GeocodingService.ceros();
      return {
        ...base,
        hoy: this.contadores(),
        mes: { ...vacio, mes: hoy.slice(0, 7), dias: 1, ...this.contadores() },
        historial: [],
        persistente: false,
      };
    }

    const mes = hoy.slice(0, 7);
    const delMes = usos.filter((u) => u.dia.startsWith(mes));
    const total = GeocodingService.ceros();
    for (const u of delMes) for (const campo of CAMPOS_DE_USO) total[campo] += u[campo];

    return {
      ...base,
      hoy: usos[0]!,
      mes: { ...total, dia: hoy, mes, dias: delMes.length },
      historial: usos
        .slice(0, 30)
        .map(({ dia, consultasAGoogle, direcciones, municipios, pruebas }) => ({
          dia,
          consultasAGoogle,
          direcciones,
          municipios,
          pruebas,
        })),
      persistente: true,
    };
  }

  /**
   * Prueba la clave con una dirección conocida, sin pasar por la caché.
   * Es lo que hace el botón «Probar ahora» del panel.
   */
  async probar(): Promise<PruebaDelGeocodificador> {
    const en = new Date().toISOString();
    if (!this.env.GOOGLE_GEOCODING_API_KEY) {
      this.ultimaPrueba = {
        en,
        direccion: DIRECCION_DE_PRUEBA,
        ms: 0,
        resultado: 'sin_clave',
        formatted: null,
        exacta: null,
        detalle: 'Falta GOOGLE_GEOCODING_API_KEY en la API',
      };
      return this.ultimaPrueba;
    }

    const inicio = performance.now();
    const r = await this.preguntarAGoogle(DIRECCION_DE_PRUEBA.toLowerCase(), 'pruebas');
    const ms = Math.round(performance.now() - inicio);
    const resultado: PruebaDelGeocodificador['resultado'] =
      r.motivo === 'google' ? 'ubicada' : (r.motivo as PruebaDelGeocodificador['resultado']);

    this.ultimaPrueba = {
      en,
      direccion: DIRECCION_DE_PRUEBA,
      ms,
      resultado,
      formatted: r.resuelta?.formatted ?? null,
      exacta: r.resuelta?.exacta ?? null,
      detalle: r.detalle ?? null,
    };

    if (r.motivo === 'rechazada' || r.motivo === 'sin_respuesta') {
      this.logger.error(
        { prueba: DIRECCION_DE_PRUEBA, ms, detalle: r.detalle },
        `Geocodificador SIN SERVICIO: ${r.motivo === 'rechazada' ? 'Google rechazó la clave' : 'Google no respondió'}. Las direcciones escritas quedan «sin ubicar».`,
      );
    } else {
      this.logger.log(
        { prueba: DIRECCION_DE_PRUEBA, ms, resultado, formatted: r.resuelta?.formatted },
        `Geocodificador ENCENDIDO: Google respondió en ${ms} ms`,
      );
    }
    return this.ultimaPrueba;
  }

  async resolve(direccion: string): Promise<DireccionResuelta | null> {
    return (await this.resolverConMotivo(direccion)).resuelta;
  }

  /** Como `resolve`, diciendo por qué. Deja una línea en el registro y cuenta. */
  async resolverConMotivo(direccion: string): Promise<Respuesta> {
    const r = await this.resolverSinContar(direccion);
    this.contar(r.motivo);

    const datos = { direccion, motivo: r.motivo, ...(r.detalle ? { detalle: r.detalle } : {}) };
    switch (r.motivo) {
      case 'sin_clave':
        this.logger.log(datos, 'Dirección sin ubicar: no hay clave de Google, no se consultó');
        break;
      case 'cache':
        this.logger.log(
          { ...datos, ubicada: Boolean(r.resuelta) },
          r.resuelta ? 'Dirección ubicada desde la caché (Google no se consultó)' : 'Dirección sin ubicar desde la caché: Google ya no la había encontrado',
        );
        break;
      case 'google':
        this.logger.log(
          { ...datos, formatted: r.resuelta?.formatted, exacta: r.resuelta?.exacta },
          'Dirección ubicada con Google',
        );
        break;
      case 'sin_resultado':
      case 'descartada':
        this.logger.log(datos, r.motivo === 'descartada' ? 'Dirección sin ubicar: Google respondió, pero no con el sitio exacto' : 'Dirección sin ubicar: Google no la encontró');
        break;
      case 'rechazada':
      case 'sin_respuesta':
        this.logger.warn(datos, 'Dirección sin ubicar: Google no está trabajando');
        break;
      case 'corta':
        break;
    }
    return r;
  }

  /**
   * ¿Se despacha a este punto? Lo que decide es el municipio, no las zonas.
   *
   * Las zonas son para las estadísticas y para afinar el despacho, no una
   * frontera: el municipio es casi todo rural, y cubrir cada vereda con un polígono
   * no se termina nunca. Una carrera no puede perderse porque a alguien se le
   * olvidó dibujar un rincón del municipio; si el punto queda lejos, ya es
   * cosa del conductor aceptarla o no.
   *
   * En orden, del más barato al más caro:
   *
   *  1. Dentro de una zona: es Sogamoso, sin preguntarle a nadie.
   *  1b. Dentro del límite del municipio (`limite-municipal.ts`): también,
   *     y tampoco se le paga a Google. Con zonas por barrio es lo normal.
   *  2. Google, con geocodificación inversa: el municipio del punto. Si dice
   *     Sogamoso, entra; si dice otro (Nobsa, Tibasosa, Duitama), no.
   *  3. Si Google no puede contestar (sin clave, caído, sin resultado), el
   *     rectángulo que envuelve las zonas: no se le niega el taxi a nadie por
   *     una caída de Google, y un punto en otro departamento sigue fuera.
   */
  async cobertura(point: Point): Promise<Cobertura> {
    const zona = this.zones.classify(point);
    if (zona) return { dentro: true, como: 'zona', municipio: MUNICIPIO };
    if (dentroDelMunicipio(point)) return { dentro: true, como: 'limite', municipio: MUNICIPIO };

    const { municipio, motivo } = await this.municipioDe(point);
    if (municipio) {
      const dentro = esElMunicipio(municipio);
      this.logger.log({ point, municipio, motivo, dentro }, 'Punto fuera de las zonas: municipio según Google');
      return { dentro, como: 'google', municipio };
    }

    const caja = this.zones.boundingBox();
    const dentro = Boolean(caja && dentroDe(caja, point));
    this.logger.warn(
      { point, motivo, dentro },
      'Punto fuera de las zonas y Google no dijo el municipio: se decide por el rectángulo de la cobertura',
    );
    return { dentro, como: 'caja', municipio: null };
  }

  /**
   * La dirección de un punto, para «Nueva carrera» (30/11/2026): la operadora
   * marca el punto en el mapa con el campo vacío y la dirección se llena con
   * lo que dice Google, «Cra. 11 #14-20». Es aproximada —la puerta que Google
   * calcula para ese punto— y por eso el panel la muestra como «Cerca de…» y
   * deja corregirla. `null` si Google no tiene una calle para ese punto (una
   * vereda) o no contesta: la operadora escribe la referencia.
   */
  async direccionDe(point: Point): Promise<{ direccion: string | null; municipio: string | null }> {
    if (!this.env.GOOGLE_GEOCODING_API_KEY) return { direccion: null, municipio: null };

    // Cuatro decimales son unos once metros: el mismo frente de casa.
    const clave = redisKeys.geocode(`direccion:${point.lat.toFixed(4)},${point.lng.toFixed(4)}`);
    try {
      const guardado = await this.redis.get(clave);
      if (guardado !== null) {
        void this.anotar({ desdeCache: 1 });
        return JSON.parse(guardado) as { direccion: string | null; municipio: string | null };
      }
    } catch {
      // Sin caché se le pregunta a Google.
    }

    const url = new URL('https://maps.googleapis.com/maps/api/geocode/json');
    url.searchParams.set('latlng', `${point.lat},${point.lng}`);
    url.searchParams.set('language', 'es');
    url.searchParams.set('key', this.env.GOOGLE_GEOCODING_API_KEY);
    void this.anotar({ consultasAGoogle: 1, direcciones: 1 });

    const control = new AbortController();
    const temporizador = setTimeout(() => control.abort(), GeocodingService.TIEMPO_LIMITE_MS);
    let cuerpo: GoogleRespuesta;
    try {
      const respuesta = await fetch(url, { signal: control.signal });
      if (!respuesta.ok) {
        this.sinServicio('sin_respuesta', `Google respondió HTTP ${respuesta.status}`);
        return { direccion: null, municipio: null };
      }
      cuerpo = (await respuesta.json()) as GoogleRespuesta;
    } catch (error) {
      this.logger.warn({ error }, 'No se pudo consultar la dirección del punto');
      this.sinServicio('sin_respuesta', String(error));
      return { direccion: null, municipio: null };
    } finally {
      clearTimeout(temporizador);
    }
    if (cuerpo.status !== 'OK' && cuerpo.status !== 'ZERO_RESULTS') {
      this.logger.error({ status: cuerpo.status, error: cuerpo.error_message }, 'Google rechazó la consulta de la dirección del punto');
      this.sinServicio('rechazada', `${cuerpo.status}${cuerpo.error_message ? `: ${cuerpo.error_message}` : ''}`);
      return { direccion: null, municipio: null };
    }
    this.respondio();

    const resultados = cuerpo.results ?? [];
    const hallado = { direccion: direccionDeResultados(resultados, point), municipio: municipioDeResultados(resultados) };
    try {
      await this.redis.set(clave, JSON.stringify(hallado), 'EX', GeocodingService.CACHE_SEGUNDOS);
    } catch {
      // No guardarlo solo cuesta una consulta más.
    }
    return hallado;
  }

  /** El municipio de un punto según Google, o `null` si no lo pudo decir. */
  async municipioDe(point: Point): Promise<{ municipio: string | null; motivo: MotivoGeocodificacion }> {
    if (!this.env.GOOGLE_GEOCODING_API_KEY) return { municipio: null, motivo: 'sin_clave' };

    // Tres decimales son unos cien metros: el municipio no cambia en esa
    // distancia salvo justo en la raya, y así el mismo cliente no paga dos.
    const clave = redisKeys.geocode(`municipio:${point.lat.toFixed(3)},${point.lng.toFixed(3)}`);
    try {
      const guardado = await this.redis.get(clave);
      if (guardado !== null) {
        void this.anotar({ desdeCache: 1 });
        return { municipio: guardado, motivo: 'cache' };
      }
    } catch {
      // Redis caído no puede impedir pedir un taxi.
    }

    const url = new URL('https://maps.googleapis.com/maps/api/geocode/json');
    url.searchParams.set('latlng', `${point.lat},${point.lng}`);
    // Se cuenta al salir, no al volver: Google la cobra aunque falle.
    void this.anotar({ consultasAGoogle: 1, municipios: 1 });
    url.searchParams.set('language', 'es');
    url.searchParams.set('key', this.env.GOOGLE_GEOCODING_API_KEY);

    const control = new AbortController();
    const temporizador = setTimeout(() => control.abort(), GeocodingService.TIEMPO_LIMITE_MS);
    let cuerpo: GoogleRespuesta;
    try {
      const respuesta = await fetch(url, { signal: control.signal });
      if (!respuesta.ok) {
        this.sinServicio('sin_respuesta', `Google respondió HTTP ${respuesta.status}`);
        return { municipio: null, motivo: 'sin_respuesta' };
      }
      cuerpo = (await respuesta.json()) as GoogleRespuesta;
    } catch (error) {
      this.logger.warn({ error }, 'No se pudo consultar el municipio del punto');
      this.sinServicio('sin_respuesta', String(error));
      return { municipio: null, motivo: 'sin_respuesta' };
    } finally {
      clearTimeout(temporizador);
    }

    if (cuerpo.status === 'ZERO_RESULTS') {
      this.respondio();
      return { municipio: null, motivo: 'sin_resultado' };
    }
    if (cuerpo.status !== 'OK') {
      this.logger.error({ status: cuerpo.status, error: cuerpo.error_message }, 'Google rechazó la consulta del municipio');
      this.sinServicio('rechazada', `${cuerpo.status}${cuerpo.error_message ? `: ${cuerpo.error_message}` : ''}`);
      return { municipio: null, motivo: 'rechazada' };
    }
    this.respondio();

    const municipio = municipioDeResultados(cuerpo.results ?? []);
    if (!municipio) return { municipio: null, motivo: 'sin_resultado' };

    try {
      await this.redis.set(clave, municipio, 'EX', GeocodingService.CACHE_SEGUNDOS);
    } catch {
      // No guardarlo solo cuesta una consulta más.
    }
    return { municipio, motivo: 'google' };
  }

  /* ----------------------------------------------------------- interno */

  private async resolverSinContar(direccion: string): Promise<Respuesta> {
    /*
     * A Google solo va la dirección, en palabras completas (30/11/2026):
     * «Kra 11 N° 14-20, barrio Centro, apto 302» → «carrera 11 # 14-20».
     * Con «kra» no la encontraba, y con el barrio detrás contestaba
     * «coincidencia parcial». Si no trae nomenclatura completa (un sitio
     * con nombre, una vereda), va el texto con las abreviaturas resueltas.
     */
    const consulta = leerDireccion(direccion)?.nucleo ?? normalizarDireccion(direccion);
    if (consulta.length < 4) return { resuelta: null, motivo: 'corta' };
    if (!this.env.GOOGLE_GEOCODING_API_KEY) return { resuelta: null, motivo: 'sin_clave' };

    const enCache = await this.leerDeCache(consulta);
    if (enCache !== undefined) return { resuelta: enCache, motivo: 'cache' };

    const r = await this.preguntarAGoogle(consulta, 'direcciones');

    /*
     * Se guarda lo que Google contestó, también «no existe»: si una dirección
     * no existe hoy, tampoco existirá dentro de un minuto, y el cliente suele
     * reenviarla igual. Pero NO un fallo de Google: con la clave mal puesta,
     * cada dirección de ese rato quedaría un mes como «no existe», aunque la
     * clave se arreglara a los cinco minutos.
     */
    if (r.motivo === 'google' || r.motivo === 'sin_resultado' || r.motivo === 'descartada') {
      await this.guardarEnCache(consulta, r.resuelta);
    }
    return r;
  }

  private async preguntarAGoogle(consulta: string, para: 'direcciones' | 'pruebas'): Promise<Respuesta> {
    const caja = this.zones.boundingBox();

    const url = new URL('https://maps.googleapis.com/maps/api/geocode/json');
    url.searchParams.set('address', `${consulta}, ${MUNICIPIO}, Boyacá, Colombia`);
    url.searchParams.set('components', 'country:CO');
    url.searchParams.set('language', 'es');
    url.searchParams.set('region', 'co');
    if (caja) {
      url.searchParams.set('bounds', `${caja.south},${caja.west}|${caja.north},${caja.east}`);
    }
    url.searchParams.set('key', this.env.GOOGLE_GEOCODING_API_KEY!);
    // Se cuenta al salir, no al volver: Google la cobra aunque falle.
    void this.anotar({ consultasAGoogle: 1, [para]: 1 });

    const control = new AbortController();
    const temporizador = setTimeout(() => control.abort(), GeocodingService.TIEMPO_LIMITE_MS);

    let cuerpo: GoogleRespuesta;
    try {
      const respuesta = await fetch(url, { signal: control.signal });
      if (!respuesta.ok) {
        this.logger.warn({ status: respuesta.status }, 'El geocodificador respondió mal');
        return this.sinServicio('sin_respuesta', `Google respondió HTTP ${respuesta.status}`);
      }
      cuerpo = (await respuesta.json()) as GoogleRespuesta;
    } catch (error) {
      // Red caída o demasiado lento. No es motivo para que falle la carrera:
      // el agente pedirá la ubicación, que además es más precisa.
      this.logger.warn({ error }, 'No se pudo consultar el geocodificador');
      return this.sinServicio(
        'sin_respuesta',
        control.signal.aborted ? `Sin respuesta en ${GeocodingService.TIEMPO_LIMITE_MS / 1000} s` : String(error),
      );
    } finally {
      clearTimeout(temporizador);
    }

    if (cuerpo.status === 'ZERO_RESULTS') {
      this.respondio();
      return { resuelta: null, motivo: 'sin_resultado' };
    }
    if (cuerpo.status !== 'OK') {
      // REQUEST_DENIED, OVER_QUERY_LIMIT: problemas de configuración o de
      // cuenta que hay que ver en los logs, no «no se encontró».
      this.logger.error(
        { status: cuerpo.status, error: cuerpo.error_message },
        'El geocodificador rechazó la consulta',
      );
      return this.sinServicio('rechazada', `${cuerpo.status}${cuerpo.error_message ? `: ${cuerpo.error_message}` : ''}`);
    }
    this.respondio();

    // El primero que sirva, no el primero a secas: con una dirección a medias
    // Google suele poner delante el municipio entero.
    for (const candidato of cuerpo.results ?? []) {
      const point = this.comprobar(consulta, candidato, caja);
      if (point) {
        return {
          resuelta: {
            point,
            formatted: candidato.formatted_address ?? consulta,
            exacta: candidato.geometry?.location_type === 'ROOFTOP',
          },
          motivo: 'google',
        };
      }
    }
    return { resuelta: null, motivo: 'descartada', detalle: cuerpo.results?.[0]?.formatted_address };
  }

  private respondio(): void {
    this.actual = { estado: 'ok', detalle: null, respondioEn: new Date().toISOString() };
  }

  private sinServicio(motivo: 'rechazada' | 'sin_respuesta', detalle: string): Respuesta {
    void this.anotar({ fallos: 1 });
    this.actual = {
      estado: motivo,
      detalle,
      respondioEn: motivo === 'rechazada' ? new Date().toISOString() : this.actual.respondioEn,
    };
    return { resuelta: null, motivo, detalle };
  }

  private static ceros(dia = diaLocal()): UsoDelDia {
    const uso = { dia } as UsoDelDia;
    for (const campo of CAMPOS_DE_USO) uso[campo] = 0;
    return uso;
  }

  private static desdeRedis(dia: string, fila: Record<string, string>): UsoDelDia {
    const uso = GeocodingService.ceros(dia);
    for (const campo of CAMPOS_DE_USO) uso[campo] = Number(fila[campo] ?? 0) || 0;
    return uso;
  }

  private contadores(): UsoDelDia {
    if (this.hoy.dia !== diaLocal()) this.hoy = GeocodingService.ceros();
    return { ...this.hoy };
  }

  /**
   * Suma al uso del día, en Redis y en la copia en memoria. Nunca falla:
   * no poder anotar una consulta no puede tumbar la carrera que la pidió.
   */
  private async anotar(cambios: Partial<Record<CampoDeUso, number>>): Promise<void> {
    const hoy = (this.hoy = this.contadores());
    for (const [campo, n] of Object.entries(cambios) as [CampoDeUso, number][]) hoy[campo] += n;

    const clave = redisKeys.geocodeUso(hoy.dia);
    try {
      const multi = this.redis.multi();
      for (const [campo, n] of Object.entries(cambios)) multi.hincrby(clave, campo, n);
      multi.expire(clave, GeocodingService.USO_SEGUNDOS);
      await multi.exec();
    } catch (error) {
      this.logger.warn({ error, cambios }, 'No se pudo anotar el uso de Google en Redis');
    }
  }

  /**
   * El resultado de una dirección escrita. Que salió a Google ya lo anotó
   * `preguntarAGoogle`, y los fallos `sinServicio`: aquí solo el desenlace.
   */
  private contar(motivo: MotivoGeocodificacion): void {
    const campo: Partial<Record<MotivoGeocodificacion, CampoDeUso>> = {
      sin_clave: 'sinClave',
      cache: 'desdeCache',
      google: 'ubicadas',
      sin_resultado: 'sinResultado',
      descartada: 'descartadas',
    };
    const elegido = campo[motivo];
    if (elegido) void this.anotar({ [elegido]: 1 });
  }

  /**
   * El punto de un resultado de Google, si de verdad es lo que se pidió.
   *
   * Google responde con mucha seguridad a cosas que no son la dirección del
   * cliente. En la prueba de producción del 3 de noviembre, «Carrera 19 #
   * 47 20», que no existe en Paipa, acabó con un punto en el mapa. Lo que no
   * vale, aunque caiga dentro de la cobertura:
   *
   *  - `partial_match`: Google no encontró todo lo pedido y devuelve lo que
   *    se le pareció, casi siempre la calle o el municipio;
   *  - un resultado que es una zona y no un sitio —el municipio, un barrio,
   *    la calle entera—: su punto es el centro de algo que puede medir
   *    kilómetros, y el taxi llegaría a ese centro;
   *  - otra vía: si el cliente escribió «Carrera 19» y Google contesta con la
   *    «Calle 19», es otra dirección.
   *
   * Devolver `null` deja la carrera «sin ubicar» y el agente le pide la
   * ubicación al cliente, que además es más precisa.
   */
  private comprobar(consulta: string, candidato: GoogleResultado, caja: ReturnType<ZonesService['boundingBox']>): Point | null {
    if (!candidato.geometry?.location) return null;
    const point: Point = { lat: candidato.geometry.location.lat, lng: candidato.geometry.location.lng };
    const tipos = candidato.types ?? [];

    if (candidato.partial_match) {
      this.logger.warn({ consulta, tipos }, 'El geocodificador solo encontró una parte de la dirección');
      return null;
    }
    if (!tipos.some((tipo) => TIPOS_PRECISOS.has(tipo))) {
      this.logger.warn({ consulta, tipos }, 'El geocodificador devolvió una zona, no un sitio');
      return null;
    }

    const pedida = leerDireccion(consulta);
    const viaPedida = pedida?.via ?? leerVia(consulta);
    const ruta = candidato.address_components?.find((c) => c.types?.includes('route'));
    const hallada = ruta ? (leerVia(ruta.long_name ?? '') ?? leerVia(ruta.short_name ?? '')) : null;
    // En una esquina, la vía que diga Google tiene que ser una de las dos.
    const pedidas = pedida?.esquina ? [pedida.via, pedida.esquina] : viaPedida ? [viaPedida] : [];
    if (hallada && pedidas.length && !pedidas.some((v) => mismaVia(v, hallada))) {
      this.logger.warn({ consulta, ruta: ruta?.long_name }, 'El geocodificador devolvió otra vía');
      return null;
    }
    const otraPuerta = pedida ? diferenciaConLaPedida(pedida, leerDireccion(candidato.formatted_address ?? '')) : null;
    if (otraPuerta) {
      this.logger.warn({ consulta, hallada: candidato.formatted_address, otraPuerta }, 'El geocodificador devolvió otra dirección');
      return null;
    }

    /*
     * Lo que decide es el municipio, no las zonas: una dirección de Paipa en
     * un rincón sin polígono sigue siendo de Paipa (ver `cobertura`). Google
     * lo dice en el propio resultado; si dice otro municipio, es una calle
     * del mismo nombre en otra parte —`bounds` solo sesga, no limita—. Si no
     * lo dice, se decide por el rectángulo de la cobertura.
     */
    const municipio = municipioDeResultados([candidato]);
    if (municipio) {
      if (!esElMunicipio(municipio)) {
        this.logger.warn({ consulta, point, municipio }, 'El geocodificador devolvió otro municipio');
        return null;
      }
      return point;
    }

    if (caja && !dentroDe(caja, point)) {
      this.logger.warn({ consulta, point }, 'El geocodificador salió de la cobertura');
      return null;
    }

    return point;
  }

  private async leerDeCache(consulta: string): Promise<DireccionResuelta | null | undefined> {
    try {
      const crudo = await this.redis.get(redisKeys.geocode(consulta));
      if (crudo === null) return undefined;
      return crudo === 'null' ? null : (JSON.parse(crudo) as DireccionResuelta);
    } catch {
      // Redis caído no puede impedir pedir un taxi.
      return undefined;
    }
  }

  private async guardarEnCache(consulta: string, valor: DireccionResuelta | null): Promise<void> {
    try {
      await this.redis.set(
        redisKeys.geocode(consulta),
        JSON.stringify(valor),
        'EX',
        GeocodingService.CACHE_SEGUNDOS,
      );
    } catch {
      // Igual: no guardar en caché solo cuesta una consulta más.
    }
  }
}

/**
 * Los tipos de resultado que son un sitio y no una zona: una dirección con
 * número, un cruce, un edificio o un lugar con nombre (un hotel, el parque,
 * la terminal). Fuera quedan `route` (la calle entera), `neighborhood`,
 * `locality` y demás divisiones: su punto es el centro de un área.
 */
const TIPOS_PRECISOS = new Set([
  'street_address',
  'premise',
  'subpremise',
  'intersection',
  'establishment',
  'point_of_interest',
]);

/**
 * Por qué lo que devolvió Google no es lo que pidió el cliente, o null si sí
 * lo es (30/11/2026). En producción Google contestó la Cra. 11A #18-14 a la
 * «carrera 11a # 14-20» y la Cra. 11 #8-14 a la «carrera 11 # 14a-20», sin
 * marcarlas como parciales: la vía coincidía y el taxi iba a otra cuadra.
 * Ahora tienen que coincidir también la vía que cruza (con su letra) y, en
 * una esquina, las dos vías. El número de la puerta no se exige: dentro de
 * la misma cuadra Google a veces se queda con la casa de al lado.
 */
export function diferenciaConLaPedida(pedida: DireccionLeida, hallada: DireccionLeida | null): string | null {
  if (!hallada) return null;
  const mismoCruce = (cruce: { numero: number; letra?: string }, via: ViaLeida) =>
    cruce.numero === via.numero && (cruce.letra ?? '') === (via.letra ?? '');

  if (pedida.esquina) {
    const dos = [pedida.via, pedida.esquina];
    if (hallada.esquina) {
      const halladas = [hallada.via, hallada.esquina];
      return dos.every((v) => halladas.some((h) => mismaVia(v, h))) ? null : 'otra esquina';
    }
    // Google contestó con una puerta: tiene que estar sobre una de las dos
    // vías, y su cruce tiene que ser la otra.
    const sobre = dos.findIndex((v) => mismaVia(v, hallada.via));
    if (sobre < 0) return 'otra esquina';
    if (hallada.cruce && !mismoCruce(hallada.cruce, dos[1 - sobre]!)) return 'otra esquina';
    return null;
  }

  if (hallada.esquina) {
    // Pidió una puerta y Google dio la esquina: vale si es la de esa cuadra.
    const halladas = [hallada.via, hallada.esquina];
    if (!halladas.some((h) => mismaVia(pedida.via, h))) return 'otra vía';
    const otra = halladas.find((h) => !mismaVia(pedida.via, h));
    return pedida.cruce && otra && !mismoCruce(pedida.cruce, otra) ? 'otra vía que cruza' : null;
  }

  if (!mismaVia(pedida.via, hallada.via)) return 'otra vía';
  if (pedida.cruce && hallada.cruce) {
    if (pedida.cruce.numero !== hallada.cruce.numero) return 'otra vía que cruza';
    if ((pedida.cruce.letra ?? '') !== (hallada.cruce.letra ?? '')) return 'otra letra en la vía que cruza';
  }
  return null;
}

/**
 * La dirección corta del mejor resultado de una geocodificación inversa:
 * «Cra. 11 #14-20», sin «Sogamoso, Boyacá, Colombia». Primero una puerta
 * (`street_address`, `premise`), después un cruce y por último la vía sola.
 * Los códigos plus («PX8C+2V») y las zonas no son una dirección. Y tiene que
 * quedar a menos de 150 m del punto: en una vereda Google contesta con la
 * casa numerada más cercana, que puede estar a un kilómetro.
 */
export function direccionDeResultados(resultados: GoogleResultado[], punto?: Point): string | null {
  for (const tipos of [['street_address', 'premise', 'subpremise'], ['intersection'], ['route']]) {
    for (const r of resultados) {
      if (!r.types?.some((t) => tipos.includes(t)) || r.types.includes('plus_code')) continue;
      const donde = r.geometry?.location;
      if (punto && donde && haversineKm(punto, donde) > 0.15) continue;
      const corta = (r.formatted_address ?? '').split(',')[0]?.trim() ?? '';
      // Tiene que nombrar una vía con número: «Cra. 11 #14-20», «Cl. 12».
      if (corta.length >= 4 && leerVia(corta)) return corta;
    }
  }
  return null;
}

/** El municipio donde se presta el servicio. */
export const MUNICIPIO = 'Sogamoso';

export interface Cobertura {
  dentro: boolean;
  /** Qué lo decidió: una zona, el límite del municipio, Google, o el rectángulo si Google no pudo. */
  como: 'zona' | 'limite' | 'google' | 'caja';
  municipio: string | null;
}

const normalizar = (texto: string) =>
  texto
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim();

export function esElMunicipio(nombre: string): boolean {
  return normalizar(nombre) === normalizar(MUNICIPIO);
}

function dentroDe(caja: { south: number; west: number; north: number; east: number }, point: Point): boolean {
  return point.lat >= caja.south && point.lat <= caja.north && point.lng >= caja.west && point.lng <= caja.east;
}

/**
 * El municipio que nombran los resultados de Google. En Colombia es el
 * `administrative_area_level_2`; `locality` es el casco, que en las veredas
 * a veces falta, así que va de respaldo.
 */
export function municipioDeResultados(resultados: GoogleResultado[]): string | null {
  for (const tipo of ['administrative_area_level_2', 'locality']) {
    for (const resultado of resultados) {
      const componente = resultado.address_components?.find((c) => c.types?.includes(tipo));
      const nombre = componente?.long_name ?? componente?.short_name;
      if (nombre) return nombre;
    }
  }
  return null;
}

interface GoogleResultado {
  formatted_address?: string;
  types?: string[];
  partial_match?: boolean;
  address_components?: { long_name?: string; short_name?: string; types?: string[] }[];
  geometry?: { location?: { lat: number; lng: number }; location_type?: string };
}

interface GoogleRespuesta {
  status: string;
  error_message?: string;
  results?: GoogleResultado[];
}
