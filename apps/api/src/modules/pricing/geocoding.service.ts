import { AsyncLocalStorage } from 'node:async_hooks';
import { Inject, Injectable, Logger, Optional, type OnModuleInit } from '@nestjs/common';
import type Redis from 'ioredis';
import {
  ZONA_HORARIA_LOCAL,
  cuadraDe,
  haversineKm,
  leerDireccion,
  leerSinTipoDeVia,
  leerVia,
  mismaVia,
  mismoCruce,
  normalizarDireccion,
  textoDeVia,
  type DireccionLeida,
  type Point,
  type ViaLeida, puntoDeCodigoPlus } from '@tax/shared';
import { REDIS, redisKeys } from '../../redis/redis.module';
import { loadEnv } from '../../config/env';
import { ZonesService } from './zones.service';
import { CallejeroService } from './callejero.service';
import type { UbicadaPorElCallejero } from './callejero';
import { DireccionesDaneService } from './direcciones-dane.service';
import { BarriosService } from './barrios.service';
import type { BarrioDicho } from './barrios';
import { unirFuentes, type NivelDeUbicacion, type PuntoUnido } from './unir-fuentes';
import { cercaDelMunicipio, dentroDelMunicipio } from '../../db/limite-municipal';
import { centroDelPueblo, esMunicipioAtendido, municipioAtendidoDe, puebloNombrado, quedaEnElMunicipio, type MunicipioConocido, type PuebloConocido } from '../../db/municipios-vecinos';

export interface DireccionResuelta {
  point: Point;
  /** Lo que el geocodificador entendió, para poder confirmárselo al cliente. */
  formatted: string;
  /** `true` cuando acertó el portal exacto; `false` si se quedó en la calle. */
  exacta: boolean;
  /**
   * Qué tanto se le cree al punto (11/12/2026), cuando lo ubicaron el DANE y
   * el mapa de calles: ver `unirFuentes`. Lo de Google no lo trae.
   */
  nivel?: NivelDeUbicacion;
  /** De dónde salió el punto, con el mismo criterio. */
  fuente?: PuntoUnido['fuente'];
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
  /** Ubicada con el callejero de OpenStreetMap, sin pagarle a Google (05/12/2026). */
  | 'callejero'
  /** Ubicada con las direcciones del DANE, solas o junto al callejero (11/12/2026). */
  | 'dane'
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
  historial: Array<Pick<UsoDelDia, 'dia' | 'consultasAGoogle' | 'direcciones' | 'inversas' | 'municipios' | 'pruebas'>>;
  /** `false` si Redis no respondió y las cifras son solo las de este proceso. */
  persistente: boolean;
}

/**
 * El uso de Google en un día.
 *
 * `consultasAGoogle` es lo que Google cobra: cada llamada que salió de la
 * API, sea cual sea su resultado. Se reparte en `direcciones` (dirección
 * escrita → punto, y las esquinas con que se ubica una casa cuya puerta
 * Google no conoce), `inversas` (punto → dirección, cuando la operadora
 * marca el punto en el mapa), `municipios` (punto → municipio, para decidir
 * si una ubicación compartida es del municipio) y `pruebas` (la del arranque
 * y el botón «Probar ahora»). Lo demás describe el resultado; `desdeCache`
 * no se paga.
 *
 * `inversas` existe desde el 02/12/2026: antes esas consultas se sumaban a
 * `direcciones`, y el tablero decía «direcciones escritas» de algo que no lo
 * era. Los días anteriores las siguen teniendo dentro de `direcciones`. Es un
 * campo más del hash de Redis: no necesita migración.
 */
export interface UsoDelDia {
  dia: string;
  consultasAGoogle: number;
  direcciones: number;
  inversas: number;
  municipios: number;
  pruebas: number;
  ubicadas: number;
  descartadas: number;
  sinResultado: number;
  desdeCache: number;
  sinClave: number;
  fallos: number;
  /** Ubicadas con el callejero propio, sin consultar a Google (05/12/2026). */
  delCallejero: number;
}

type CampoDeUso = Exclude<keyof UsoDelDia, 'dia'>;

const CAMPOS_DE_USO: CampoDeUso[] = [
  'consultasAGoogle',
  'direcciones',
  'inversas',
  'municipios',
  'pruebas',
  'ubicadas',
  'descartadas',
  'sinResultado',
  'desdeCache',
  'sinClave',
  'fallos',
  'delCallejero',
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
 * Una excepción medida (02/12/2026): si Google no conoce la puerta pero sí
 * las dos esquinas de su cuadra, la casa se ubica entre ellas (ver
 * `entreEsquinas`). Sale marcada como no exacta, y solo cuando las esquinas
 * son de verdad las pedidas.
 *
 * Al arrancar prueba la clave con una dirección conocida, y cada consulta
 * deja dicho en los registros si Google trabajó o no y por qué.
 */
/**
 * Quien ubica con cupo pone aquí a quién preguntarle antes de cada llamada a
 * Google (24/12/2026): la aplicación del cliente, que es pública. Así el cupo
 * se gasta solo en lo que Google cobra, y cuando se acaba siguen sirviendo el
 * callejero, los sitios y lo ya consultado.
 */
export const cupoDeGoogle = new AsyncLocalStorage<() => Promise<boolean>>();

const sinCupo = async (): Promise<boolean> => {
  const cabe = cupoDeGoogle.getStore();
  return cabe ? !(await cabe()) : false;
};

@Injectable()
export class GeocodingService implements OnModuleInit {
  private readonly logger = new Logger(GeocodingService.name);
  private readonly env = loadEnv();
  /** Un mes: una dirección no se mueve, y así no se paga dos veces. */
  private static readonly CACHE_SEGUNDOS = 60 * 60 * 24 * 30;
  /** Más de esto y se prefiere pedir la ubicación a hacer esperar al cliente. */
  private static readonly TIEMPO_LIMITE_MS = 4000;
  /**
   * El tope de toda la resolución de una dirección —la puerta y, si hace
   * falta, sus esquinas— (02/12/2026). n8n está esperando la respuesta con
   * el cliente al otro lado: pasado esto se devuelve lo que haya.
   */
  private static readonly TIEMPO_TOTAL_MS = 8000;
  /** Con menos de esto por delante ya no vale la pena salir a Google. */
  private static readonly TIEMPO_MINIMO_MS = 250;
  /**
   * Entre qué distancias dos esquinas son las de una misma cuadra. Menos de
   * 30 m es el mismo cruce contestado dos veces; más de 200 m es que una de
   * las dos no es la que se pidió (o hay una vía sin número en medio).
   */
  private static readonly CUADRA_MINIMA_M = 30;
  private static readonly CUADRA_MAXIMA_M = 200;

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
    // Opcional: las pruebas del geocodificador lo prueban sin callejero.
    @Optional() private readonly callejero?: CallejeroService,
    // Opcional por lo mismo; sin él las direcciones se ubican como antes del 11/12/2026.
    @Optional() private readonly dane?: DireccionesDaneService,
    // Opcional por lo mismo; sin él, lo que diga el cliente del barrio no se mira.
    @Optional() private readonly barrios?: BarriosService,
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
        .map(({ dia, consultasAGoogle, direcciones, inversas, municipios, pruebas }) => ({
          dia,
          consultasAGoogle,
          direcciones,
          inversas,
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

  /** Los barrios o sectores que nombra un texto, como pistas (ver `Callejero.lugaresEn`). */
  lugaresEn(texto: string): Point[] {
    return this.callejero?.lugaresEn(texto) ?? [];
  }

  async resolve(direccion: string): Promise<DireccionResuelta | null> {
    return (await this.resolverConMotivo(direccion)).resuelta;
  }

  /**
   * Como `resolve`, diciendo por qué. Deja una línea en el registro y cuenta
   * UN desenlace por dirección, aunque para ubicarla se hayan consultado
   * también sus esquinas.
   *
   * `esquinas: false` es para la vista previa del panel, que consulta cada
   * vez que la operadora deja de escribir 0,7 s: ahí solo se pregunta la
   * puerta, para no pagar hasta cuatro consultas más por cada pausa. La
   * carrera, al crearse, sí intenta las esquinas.
   *
   * `pistas` (05/12/2026): puntos que ayudan a escoger cuando lo escrito
   * sirve para dos sitios —las recogidas anteriores del cliente, el sitio o
   * el barrio que nombró—. Ver `Callejero.ubicar`.
   */
  async resolverConMotivo(
    direccion: string,
    opciones: { esquinas?: boolean; pistas?: Point[]; contexto?: string } = {},
  ): Promise<Respuesta> {
    /*
     * El barrio que dijo el cliente (11/12/2026, estándar §5), en la dirección
     * o en `contexto` (la referencia). Sirve para escoger cuando la misma
     * nomenclatura existe en dos sectores, y para no creerle a un punto que
     * cae fuera de ese barrio.
     */
    // Los barrios son los de Sogamoso: en una dirección de Nobsa o Firavitoba no se buscan.
    const dichos =
      !puebloNombrado(direccion) ? (this.barrios?.nombrados([direccion, opciones.contexto].filter(Boolean).join('. ')) ?? []) : [];
    const confiables = dichos.filter((d) => d.confiable);
    const enElBarrio = confiables.length ? (p: Point) => confiables.some((d) => this.barrios!.dentroDe(p, d.nombre)) : undefined;
    // El centro del barrio dicho es una pista más para el mapa de calles, cuando lo escrito sirve para dos sitios.
    const delBarrio = confiables.map((d) => this.barrios!.centroDe(d.nombre)).filter((p): p is Point => p !== null);
    const r = this.contraElBarrio(
      await this.resolverSinContar(direccion, opciones.esquinas !== false, [...(opciones.pistas ?? []), ...delBarrio], enElBarrio),
      dichos,
    );
    this.contar(r.motivo);

    // La dirección del cliente, solo al depurar (24/12/2026): los registros los guarda el servidor aparte.
    const detallado = this.env.LOG_LEVEL === 'debug' || this.env.LOG_LEVEL === 'trace';
    const datos = { ...(detallado ? { direccion } : {}), motivo: r.motivo, ...(r.detalle ? { detalle: r.detalle } : {}) };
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
          { ...datos, exacta: r.resuelta?.exacta },
          'Dirección ubicada con Google',
        );
        break;
      case 'callejero':
        this.logger.log(
          { ...datos, exacta: r.resuelta?.exacta, ...(r.resuelta?.nivel ? { nivel: r.resuelta.nivel } : {}) },
          'Dirección ubicada con el callejero (Google no se consultó)',
        );
        break;
      case 'dane':
        this.logger.log(
          { ...datos, nivel: r.resuelta?.nivel, fuente: r.resuelta?.fuente },
          'Dirección ubicada con las direcciones del DANE (Google no se consultó)',
        );
        break;
      case 'sin_resultado':
      case 'descartada':
        this.logger.log(
          datos,
          r.motivo === 'descartada'
            ? 'Dirección sin ubicar: Google respondió, pero no con el sitio exacto'
            : r.detalle
              ? // Con detalle es que se decidió aquí, sin salir a Google (11/12/2026).
                'Dirección sin ubicar: no se le preguntó a Google (ver detalle)'
              : 'Dirección sin ubicar: Google no la encontró',
        );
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
   *  1c. Dentro de Nobsa o de Firavitoba, por el límite oficial del DANE
   *     (`municipios-vecinos.ts`): también se recoge allí (10/12/2026). Y en el
   *     casco de Tibasosa, Corrales o Monguí (15/12/2026).
   *  2. Google, con geocodificación inversa: el municipio del punto. Si dice
   *     Sogamoso o uno de esos, entra; si dice otro (Duitama, Iza), no.
   *  3. Si Google no puede contestar (sin clave, caído, sin resultado), la
   *     cercanía al límite: entra si está a no más de `TOLERANCIA_DEL_LIMITE_KM`
   *     del borde, por si el trazo está corrido. Hasta el 02/12/2026 decidía
   *     el rectángulo que envuelve las zonas, y como el paso 1b ya había
   *     descartado el municipio, lo único que ese rectángulo aceptaba eran
   *     las franjas de los municipios vecinos que caben en sus esquinas: con
   *     Google caído se despachaba a Nobsa o a Tibasosa.
   */
  async cobertura(point: Point): Promise<Cobertura> {
    const zona = this.zones.classify(point);
    /*
     * Solo el casco urbano entra sin más preguntas (03/12/2026). El círculo
     * de una vereda es grande y, puesto junto al límite, se sale a Nobsa,
     * Tibasosa o Firavitoba: ese punto sigue el mismo camino que cualquier
     * otro —el límite municipal y, si hace falta, Google—.
     */
    if (zona?.kind === 'urbano') return { dentro: true, como: 'zona', municipio: MUNICIPIO };
    if (dentroDelMunicipio(point)) return { dentro: true, como: 'limite', municipio: MUNICIPIO };
    /*
     * Nobsa (con Nazareth) y Firavitoba (pieza 6, aprobado el 10/12/2026):
     * también se recoge allí. Lo dice el límite oficial del DANE, sin
     * preguntarle a Google. Desde el 15/12/2026, también el casco de
     * Tibasosa, Corrales y Monguí; sus veredas las dice Google, abajo. Los
     * demás municipios se siguen rechazando.
     */
    const vecino = municipioAtendidoDe(point);
    if (vecino) return { dentro: true, como: 'limite', municipio: vecino };

    const { municipio, motivo } = await this.municipioDe(point);
    if (municipio) {
      const dentro = esElMunicipio(municipio) || esMunicipioAtendido(municipio) !== null;
      this.logger.log({ municipio, motivo, dentro }, 'Punto fuera de las zonas: municipio según Google');
      return { dentro, como: 'google', municipio };
    }

    const dentro = cercaDelMunicipio(point, TOLERANCIA_DEL_LIMITE_KM);
    this.logger.warn(
      { motivo, dentro },
      'Punto fuera de las zonas y Google no dijo el municipio: se decide por la cercanía al límite municipal',
    );
    return { dentro, como: 'cerca', municipio: null };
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
    if (await sinCupo()) return { direccion: null, municipio: null };

    const url = new URL('https://maps.googleapis.com/maps/api/geocode/json');
    url.searchParams.set('latlng', `${point.lat},${point.lng}`);
    url.searchParams.set('language', 'es');
    url.searchParams.set('key', this.env.GOOGLE_GEOCODING_API_KEY);
    // Con su propio contador (02/12/2026): no es una dirección escrita.
    void this.anotar({ consultasAGoogle: 1, inversas: 1 });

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
    if (await sinCupo()) return { municipio: null, motivo: 'sin_respuesta' };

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

  /**
   * Un punto que cae fuera del barrio que dijo el cliente (a más de 40 m de
   * su borde) no se da por bueno:
   *
   *  - si lo ubicaron el DANE o el mapa de calles, se conserva —sirve para
   *    asignar el taxi— pero baja a «aproximada»: el conductor llega con la
   *    dirección escrita y la dirección entra a la lista de la oficina;
   *  - si lo dio Google (un sitio con nombre), se descarta: Google contesta
   *    con otro sitio de nombre parecido en cualquier parte de la ciudad.
   */
  private contraElBarrio(r: Respuesta, dichos: BarrioDicho[]): Respuesta {
    if (!r.resuelta || !this.barrios || dichos.length === 0) return r;
    const c = this.barrios.comprobar(r.resuelta.point, dichos);
    if (c.resultado !== 'fuera') return r;
    const porQue = `queda a ${c.metros} m del barrio ${c.barrio}, que fue el que dijo el cliente`;
    if (r.motivo === 'dane' || r.motivo === 'callejero') {
      if (r.resuelta.nivel === 'aproximada' || !r.resuelta.exacta) return r;
      const nucleo = r.resuelta.formatted;
      return { ...r, resuelta: { ...r.resuelta, exacta: false, nivel: 'aproximada', formatted: `${nucleo} (aproximada: ${porQue})` } };
    }
    return { resuelta: null, motivo: 'descartada', detalle: `El punto ${porQue}` };
  }

  /**
   * «Carrera 10 212» puede ser la # 2-12 o la # 21-2 (15/12/2026). Se escoge
   * con las puertas del DANE y con lo que se midió contra el código postal de
   * 3.300 direcciones así: con tres cifras que empiezan en 1 o 2 casi siempre
   * son las vías 10 a 29 (171 de 203), y desde el 3 la primera cifra sola. Con
   * cuatro cifras son dos y dos (1.220 de 1.260): la otra forma, solo si de
   * esta no se conoce ni la cuadra. Si las dos existen y quedan lejos, el
   * punto no es seguro: sale como aproximado (`dosLecturas`).
   */
  private laLecturaQueExiste(leida: DireccionLeida | null): (DireccionLeida & { lecturaElegida?: boolean; dosLecturas?: boolean }) | null {
    const otra = leida?.otraLectura;
    if (!leida || !otra || !this.dane) return leida;
    const puntos = { placa: 2, cuadra: 1, aproximada: 0 } as const;
    const [una, dos] = [this.dane.ubicar(leida), this.dane.ubicar(otra)];
    const [laPrimera, laOtra] = [una, dos].map((r) => (r ? puntos[r.precision] : -1)) as [number, number];
    const tresCifras = (otra.puerta ?? 0) < 100;
    const gana =
      tresCifras && (leida.cruce?.numero ?? 0) <= 2 && laOtra >= puntos.cuadra
        ? true
        : laPrimera < puntos.cuadra && laOtra > laPrimera && (laPrimera >= 0 || !this.callejero?.ubicar(leida.nucleo));
    const dosLecturas = tresCifras && laPrimera >= puntos.cuadra && laOtra >= puntos.cuadra && haversineKm(una!.point, dos!.point) * 1000 > LECTURAS_DISTINTAS_M;
    return { ...(gana ? { ...otra, lecturaElegida: true } : leida), dosLecturas };
  }

  private async resolverSinContar(
    direccion: string,
    conEsquinas = true,
    pistas: Point[] = [],
    enElBarrio?: (p: Point) => boolean,
  ): Promise<Respuesta> {
    /*
     * A Google solo va la dirección, en palabras completas (30/11/2026):
     * «Kra 11 N° 14-20, barrio Centro, apto 302» → «carrera 11 # 14-20».
     * Con «kra» no la encontraba, y con el barrio detrás contestaba
     * «coincidencia parcial». Si no trae nomenclatura completa (un sitio
     * con nombre, una vereda), va el texto con las abreviaturas resueltas.
     */
    /*
     * El código de ubicación de Google, «P3G2+MG Tibasosa» (15/12/2026): es
     * el punto escrito en letras, con unos 14 m de precisión. Llega copiado
     * de Google Maps, sobre todo en las afueras, donde no hay nomenclatura.
     */
    const delCodigo = puntoDeCodigoPlus(direccion);
    if (delCodigo) return { resuelta: { point: delCodigo, formatted: direccion, exacta: true, nivel: 'confiable' }, motivo: 'callejero' };

    const enPueblo = puebloNombrado(direccion);
    if (enPueblo) return this.enOtroMunicipio(enPueblo.sinElPueblo, enPueblo.pueblo, enPueblo.municipio);

    const leida = this.laLecturaQueExiste(leerDireccion(direccion));
    const consulta = leida?.nucleo ?? normalizarDireccion(direccion);
    if (consulta.length < 4) return { resuelta: null, motivo: 'corta' };

    /*
     * El callejero de OpenStreetMap (05/12/2026). Una esquina sale de ahí,
     * exacta y gratis: es el punto donde las dos vías se cruzan en el mapa.
     * También lo que no dice el tipo de vía («la 13 con 10», «diagonal 3 con
     * 2»), si solo una lectura existe. Una placa, en cambio, se le sigue
     * preguntando primero a Google, que puede conocer la puerta; el cálculo
     * del callejero entra cuando Google no la conoce, en lugar de pagarle
     * las esquinas, o cuando Google no está.
     */
    const delCallejero = this.callejero?.ubicar(leida?.lecturaElegida ? leida.nucleo : direccion, pistas) ?? null;

    /*
     * Ubicación híbrida (11/12/2026, método aprobado el 10/12). Una dirección
     * con nomenclatura se ubica con lo que saben el DANE y el mapa de calles,
     * y lleva su nivel de confianza (`unirFuentes`). A Google ya no se le
     * pregunta por ellas: en producción ignoró el «sur» de dos direcciones y
     * mandó el punto a más de 1,3 km, y lo que ninguna de las dos fuentes
     * conoce tampoco lo conocía él. Queda para los sitios con nombre.
     *
     * Lo que no nombra el tipo de vía («la 13 con 10») sigue abajo, igual que
     * antes: solo el callejero sabe cuál de las dos lecturas existe.
     */
    if (leida && this.dane) {
      let delDane = this.dane.ubicar(leida, enElBarrio);
      let delMapa = delCallejero;
      /*
       * El barrio dicho desempata (11/12/2026): si una fuente pone la
       * dirección dentro del barrio y la otra fuera, vale la de dentro. Sin
       * esto ganaba siempre el DANE, aunque su punto quedara en otro sector.
       */
      if (enElBarrio && delDane && delMapa && enElBarrio(delDane.point) !== enElBarrio(delMapa.point)) {
        if (enElBarrio(delDane.point)) delMapa = null;
        else delDane = null;
      }
      const unida = unirFuentes(delDane, delMapa);
      if (unida && leida.dosLecturas) return conLasFuentes({ ...unida, nivel: 'aproximada', como: 'el número pegado se puede leer de dos formas' }, leida.nucleo);
      if (unida) return conLasFuentes(unida, leida.nucleo);
      /*
       * La vía de al lado (15/12/2026): «carrera 17A», «calle 30 bis» o
       * «carrera 10B1» que ninguna fuente conoce quedan junto a la 17, la 30 y
       * la 10B. Medido con 6.100 puertas del DANE: yerra de 50 a 105 m en la
       * mitad de los casos y menos de 365 m en 95 de cada 100. Sirve para
       * escoger el taxi, siempre como aproximada.
       */
      for (const vecina of conLaViaDeAlLado(leida)) {
        const cerca = unirFuentes(this.dane.ubicar(vecina, enElBarrio), null);
        if (cerca) return conLasFuentes({ ...cerca, nivel: 'aproximada', como: 'sobre la vía de al lado' }, leida.nucleo);
      }
      return { resuelta: null, motivo: 'sin_resultado', detalle: 'Ni el DANE ni el mapa de calles conocen esa dirección' };
    }

    if (delCallejero?.exacta) return conElCallejero(delCallejero);
    /*
     * «La 13 con 10» sin el tipo de vía y sin una pista que diga cuál es
     * (05/12/2026): no se le pregunta a Google. Google escogería una de las
     * dos lecturas sin decirlo, y como el texto no nombra la vía no hay con
     * qué comprobar su respuesta. Queda sin ubicar y el conductor la lee.
     */
    if (!leida && !delCallejero && leerSinTipoDeVia(direccion)) {
      return { resuelta: null, motivo: 'sin_resultado', detalle: 'Sin el tipo de vía y con dos lecturas posibles: no se adivina' };
    }
    const oElCallejero = (r: Respuesta): Respuesta => (!r.resuelta && delCallejero ? conElCallejero(delCallejero) : r);

    if (!this.env.GOOGLE_GEOCODING_API_KEY) return oElCallejero({ resuelta: null, motivo: 'sin_clave' });

    // El tope es de toda la resolución: la puerta y las esquinas.
    const limite = Date.now() + GeocodingService.TIEMPO_TOTAL_MS;
    // La cuadra de la dirección, si se puede deducir sin inventar nada.
    const cuadra = conEsquinas && leida ? cuadraDe(leida) : null;

    /*
     * Un «no» guardado de una dirección cuya cuadra se conoce no cierra el
     * caso (02/12/2026): las direcciones que fallaron antes de esta mejora
     * están guardadas como «no» por 30 días, y la vista previa del panel
     * guarda el «no» de la puerta sin haber mirado las esquinas. Se eligió
     * esto y no cambiar el prefijo de la clave (`geo:q3:`) porque ese prefijo
     * lo comparten los municipios y las direcciones de un punto: cambiarlo
     * obligaba a pagar de nuevo todo lo guardado, también lo que está bien.
     */
    let puerta: Respuesta;
    let salio = false;
    const enCache = await this.leerDeCache(consulta);
    if (enCache !== undefined) {
      if (enCache || !cuadra || delCallejero) return oElCallejero({ resuelta: enCache, motivo: 'cache' });
      puerta = { resuelta: null, motivo: 'cache' };
    } else {
      puerta = await this.preguntarAGoogle(consulta, 'direcciones');
      salio = true;

      /*
       * Se guarda lo que Google contestó, también «no existe»: si una dirección
       * no existe hoy, tampoco existirá dentro de un minuto, y el cliente suele
       * reenviarla igual. Pero NO un fallo de Google: con la clave mal puesta,
       * cada dirección de ese rato quedaría un mes como «no existe», aunque la
       * clave se arreglara a los cinco minutos.
       */
      if (puerta.motivo === 'google' || puerta.motivo === 'sin_resultado' || puerta.motivo === 'descartada') {
        await this.guardarEnCache(consulta, puerta.resuelta);
      }
      if (!cuadra || delCallejero || (puerta.motivo !== 'sin_resultado' && puerta.motivo !== 'descartada')) return oElCallejero(puerta);
    }

    /*
     * Google no conoce la puerta (02/12/2026). Antes la carrera salía «sin
     * ubicar»; ahora se ubica la casa entre las dos esquinas de su cuadra.
     * El motivo es «caché» solo si ninguna consulta salió a Google.
     */
    const entre = await this.entreEsquinas(leida!, cuadra, limite);
    salio ||= entre.salio;
    if (entre.resuelta) return { resuelta: entre.resuelta, motivo: salio ? 'google' : 'cache' };
    if (!salio) return { resuelta: null, motivo: 'cache' };
    // Sin esquina: queda lo que dijo la puerta, o lo que pasó con la esquina
    // si el «no» de la puerta venía de la caché.
    return puerta.motivo === 'cache' ? { resuelta: null, motivo: entre.motivo ?? 'sin_resultado' } : puerta;
  }

  /**
   * La casa entre las dos esquinas de su cuadra (02/12/2026).
   *
   * «Calle 19A # 17B-15»: el número después del guion son, en la
   * nomenclatura colombiana, los metros desde la esquina de la vía que cruza
   * (la carrera 17B) hacia la siguiente (la carrera 18). Si las dos esquinas
   * existen y de verdad son las de una cuadra, la casa se pone a esos metros
   * sobre la línea que las une. Si no —falta la segunda, quedan demasiado
   * cerca o demasiado lejos, o la puerta no cabe en la cuadra—, se queda en
   * la primera esquina, que es donde el conductor empieza a buscar el número.
   *
   * Nunca es `exacta`: es un cálculo, no una puerta que Google conozca. El
   * texto que lee el conductor no cambia; esto solo mueve el punto del mapa.
   */
  private async entreEsquinas(
    leida: DireccionLeida,
    cuadra: { primera: ViaLeida; segunda: ViaLeida },
    limite: number,
  ): Promise<{ resuelta: DireccionResuelta | null; salio: boolean; motivo?: MotivoGeocodificacion }> {
    const puerta = leida.puerta!;
    const primera = await this.esquina(leida.via, cuadra.primera, limite, ['con', '&']);
    if (!primera.resuelta) return { resuelta: null, salio: primera.salio, motivo: primera.motivo };

    const enLaEsquina: DireccionResuelta = {
      point: primera.resuelta.point,
      formatted: `${leida.nucleo} (aproximada: esquina con la ${textoDeVia(cuadra.primera)})`,
      exacta: false,
    };
    // Una puerta que no cabe en ninguna cuadra: no se paga la segunda esquina.
    if (puerta > GeocodingService.CUADRA_MAXIMA_M) return { resuelta: enLaEsquina, salio: primera.salio };

    // La forma de preguntar que sirvió con la primera va delante en la segunda.
    const formas: Array<'con' | '&'> = primera.forma === '&' ? ['&', 'con'] : ['con', '&'];
    const segunda = await this.esquina(leida.via, cuadra.segunda, limite, formas);
    const salio = primera.salio || segunda.salio;
    if (!segunda.resuelta) return { resuelta: enLaEsquina, salio };

    const a = primera.resuelta.point;
    const b = segunda.resuelta.point;
    const metros = haversineKm(a, b) * 1000;
    if (metros < GeocodingService.CUADRA_MINIMA_M || metros > GeocodingService.CUADRA_MAXIMA_M || puerta > metros) {
      return { resuelta: enLaEsquina, salio };
    }

    const avance = puerta / metros;
    return {
      resuelta: {
        point: { lat: a.lat + (b.lat - a.lat) * avance, lng: a.lng + (b.lng - a.lng) * avance },
        formatted: `${leida.nucleo} (aproximada: a ${puerta} m de la ${textoDeVia(cuadra.primera)} hacia la ${textoDeVia(cuadra.segunda)})`,
        exacta: false,
      },
      salio,
    };
  }

  /**
   * El punto donde se cruzan dos vías, o null si Google no lo da como cruce.
   *
   * Se pregunta «calle 19a con carrera 17b» y, si no, «calle 19a & carrera
   * 17b». Cada pregunta pasa por `preguntarAGoogle`, que es donde se anota
   * lo pagado; aquí no se cuenta ningún desenlace, que es uno por dirección.
   *
   * Tiene su propia entrada en la caché, distinta de la de cualquier
   * dirección: la misma esquina sirve a todas las casas de la cuadra, y a
   * las de la cuadra anterior como esquina siguiente. Solo se guarda una
   * respuesta de Google, nunca un fallo ni un «se acabó el tiempo».
   */
  private async esquina(
    via: ViaLeida,
    otra: ViaLeida,
    limite: number,
    formas: Array<'con' | '&'>,
  ): Promise<{ resuelta: DireccionResuelta | null; salio: boolean; forma?: 'con' | '&'; motivo?: MotivoGeocodificacion }> {
    const clave = `esquina:${textoDeVia(via)} con ${textoDeVia(otra)}`;
    const enCache = await this.leerDeCache(clave);
    if (enCache !== undefined) return { resuelta: enCache, salio: false };

    let salio = false;
    let motivo: MotivoGeocodificacion | undefined;
    for (const forma of formas) {
      const queda = limite - Date.now();
      if (queda < GeocodingService.TIEMPO_MINIMO_MS) return { resuelta: null, salio, motivo };

      const r = await this.preguntarAGoogle(`${textoDeVia(via)} ${forma} ${textoDeVia(otra)}`, 'direcciones', {
        limiteMs: queda,
        soloCruce: true,
      });
      salio = true;
      motivo = r.motivo;
      if (r.resuelta) {
        await this.guardarEnCache(clave, r.resuelta);
        return { resuelta: r.resuelta, salio, forma, motivo };
      }
      // Google falló o no hubo tiempo: no es un «no existe», no se guarda.
      if (r.motivo !== 'sin_resultado' && r.motivo !== 'descartada') return { resuelta: null, salio, motivo };
    }
    await this.guardarEnCache(clave, null);
    return { resuelta: null, salio, motivo };
  }

  /**
   * Una dirección que nombra un pueblo cercano (pieza 6, 11/12/2026;
   * ampliado el 15/12). En Sogamoso existe la misma «calle 5 # 3-20», así que
   * solo se busca en los datos de ese pueblo y, si no está, en Google
   * diciéndole el municipio: su respuesta vale únicamente si cae allá. Si
   * nadie la conoce se le pide la ubicación al cliente, como con cualquier
   * dirección sin ubicar.
   */
  private async enOtroMunicipio(sinElPueblo: string, pueblo: PuebloConocido, municipio: MunicipioConocido): Promise<Respuesta> {
    const leida = leerDireccion(sinElPueblo);
    const consulta = leida?.nucleo ?? normalizarDireccion(sinElPueblo);
    const detalle = `La dirección es de ${pueblo}`;
    // Solo «Nobsa», sin calle ni sitio: no hay qué ubicar.
    if (consulta.length < 4) return { resuelta: null, motivo: 'sin_resultado', detalle: `${detalle}, pero no dice en qué parte` };
    /*
     * Desde el 15/12/2026 primero las direcciones oficiales y las calles de
     * ese pueblo, con el mismo método que en Sogamoso. Google queda para los
     * sitios con nombre y lo que ellas no conozcan.
     */
    const delMapa = this.callejero?.ubicarEn(pueblo, sinElPueblo) ?? null;
    const local = leida ? unirFuentes(this.dane?.ubicarEn(pueblo, leida) ?? null, delMapa) : null;
    if (local) return conLasFuentes(local, `${leida!.nucleo}, ${pueblo}`);
    if (!this.env.GOOGLE_GEOCODING_API_KEY) return { resuelta: null, motivo: 'sin_clave', detalle };

    const clave = `${pueblo.toLowerCase()}: ${consulta}`;
    const enCache = await this.leerDeCache(clave);
    if (enCache !== undefined) return { resuelta: enCache, motivo: 'cache', ...(enCache ? {} : { detalle }) };
    const r = await this.preguntarAGoogle(consulta, 'direcciones', { pueblo, municipio });
    if (r.motivo === 'google' || r.motivo === 'sin_resultado' || r.motivo === 'descartada') await this.guardarEnCache(clave, r.resuelta);
    return r.resuelta ? r : { ...r, detalle: r.detalle ? `${detalle}. ${r.detalle}` : detalle };
  }

  /**
   * Una consulta a Google. Toda consulta de dirección pasa por aquí, y aquí
   * se anota como pagada.
   *
   * `limiteMs` recorta la espera cuando queda menos del tope total de la
   * resolución. `soloCruce` es para las esquinas (02/12/2026): la respuesta
   * solo vale si Google la da como cruce (`intersection`) o si es una
   * dirección que se puede leer —y entonces `comprobar` exige que sus vías
   * sean las pedidas—. Un establecimiento sobre una de las dos calles, o un
   * punto cuya dirección no se entiende, no es la esquina.
   */
  private async preguntarAGoogle(
    consulta: string,
    para: 'direcciones' | 'pruebas',
    opciones: { limiteMs?: number; soloCruce?: boolean; pueblo?: PuebloConocido; municipio?: MunicipioConocido } = {},
  ): Promise<Respuesta> {
    // «Sin respuesta» no se guarda en la caché: mañana se vuelve a preguntar.
    if (await sinCupo()) return { resuelta: null, motivo: 'sin_respuesta', detalle: 'Se acabó el cupo de consultas de hoy' };
    const espera = Math.min(GeocodingService.TIEMPO_LIMITE_MS, opciones.limiteMs ?? GeocodingService.TIEMPO_LIMITE_MS);
    // En otro municipio la búsqueda se sesga hacia su casco (unos 3 km a la redonda), no hacia Sogamoso.
    const centro = opciones.pueblo ? centroDelPueblo(opciones.pueblo) : null;
    const caja = centro ? { south: centro.lat - 0.027, west: centro.lng - 0.027, north: centro.lat + 0.027, east: centro.lng + 0.027 } : this.zones.boundingBox();
    const donde = opciones.pueblo && opciones.pueblo !== opciones.municipio ? `${opciones.pueblo}, ${opciones.municipio}` : (opciones.municipio ?? MUNICIPIO);

    const url = new URL('https://maps.googleapis.com/maps/api/geocode/json');
    url.searchParams.set('address', `${consulta}, ${donde}, Boyacá, Colombia`);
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
    const temporizador = setTimeout(() => control.abort(), espera);

    let cuerpo: GoogleRespuesta;
    try {
      const respuesta = await fetch(url, { signal: control.signal });
      if (!respuesta.ok) {
        this.logger.warn({ status: respuesta.status }, 'El geocodificador respondió mal');
        return this.sinServicio('sin_respuesta', `Google respondió HTTP ${respuesta.status}`);
      }
      cuerpo = (await respuesta.json()) as GoogleRespuesta;
    } catch (error) {
      /*
       * Se cortó porque se acabó el tope de toda la resolución, no porque
       * Google tardara sus 4 s (02/12/2026): no es un fallo de Google, y no
       * puede poner el tablero en «Google no responde».
       */
      if (control.signal.aborted && espera < GeocodingService.TIEMPO_LIMITE_MS) {
        this.logger.warn({ consulta, espera }, 'Se acabó el tiempo para ubicar la dirección: se devuelve lo que haya');
        return { resuelta: null, motivo: 'sin_respuesta', detalle: 'Se acabó el tiempo de la resolución' };
      }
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
      if (opciones.soloCruce && !esUnCruce(candidato)) continue;
      const point = this.comprobar(consulta, candidato, opciones.municipio);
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
      callejero: 'delCallejero',
      // Las fuentes propias se cuentan juntas: lo que importa es que no se le pagó a Google.
      dane: 'delCallejero',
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
  private comprobar(consulta: string, candidato: GoogleResultado, vecino?: MunicipioConocido): Point | null {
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
     * lo dice, se decide por el límite municipal, con la misma tolerancia
     * que en `cobertura` (02/12/2026): el rectángulo de la cobertura, que
     * decidía antes, deja pasar las franjas de los municipios vecinos.
     */
    /*
     * Una dirección de Nobsa o de Firavitoba (11/12/2026): el punto tiene que
     * caer en ese municipio según el límite oficial. Lo que diga Google del
     * municipio no basta: en los bordes se equivoca.
     */
    if (vecino) {
      if (!quedaEnElMunicipio(point, vecino)) {
        this.logger.warn({ consulta, point, vecino }, 'El geocodificador salió del municipio que nombró el cliente');
        return null;
      }
      return point;
    }

    const municipio = municipioDeResultados([candidato]);
    if (municipio) {
      if (!esElMunicipio(municipio)) {
        this.logger.warn({ consulta, point, municipio }, 'El geocodificador devolvió otro municipio');
        return null;
      }
      return point;
    }

    if (!cercaDelMunicipio(point, TOLERANCIA_DEL_LIMITE_KM)) {
      this.logger.warn({ consulta, point }, 'El geocodificador salió del límite municipal');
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
 * Lo que ubicaron el DANE y el mapa de calles, como respuesta del
 * geocodificador. `exacta` es lo que ya entendía el resto del sistema: la
 * puerta, y no un punto deducido.
 */
/** Con las dos formas de leer un número pegado más lejos que esto, no se sabe a cuál va. */
const LECTURAS_DISTINTAS_M = 300;

function conLasFuentes(u: PuntoUnido, nucleo: string): Respuesta {
  const formatted = u.nivel === 'aproximada' ? `${nucleo} (aproximada: ${u.como})` : nucleo;
  return {
    resuelta: { point: u.point, formatted, exacta: u.nivel !== 'aproximada', nivel: u.nivel, fuente: u.fuente },
    motivo: u.fuente === 'callejero' ? 'callejero' : 'dane',
  };
}

/** Lo que ubicó el callejero, como respuesta del geocodificador. */
function conElCallejero(u: UbicadaPorElCallejero): Respuesta {
  return { resuelta: { point: u.point, formatted: u.formatted, exacta: u.exacta }, motivo: 'callejero' };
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
  // `mismoCruce` (de @tax/shared) compara también el «bis» desde el 02/12/2026.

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
    // La «17 bis» no es la 17 (02/12/2026): queda media cuadra más allá.
    if (Boolean(pedida.cruce.bis) !== Boolean(hallada.cruce.bis)) return 'otro «bis» en la vía que cruza';
  }
  return null;
}

/**
 * ¿Este resultado puede ser una esquina? (02/12/2026). Solo si Google lo da
 * como cruce o si su dirección se puede leer; qué vías son lo comprueba
 * después `comprobar`. Sin esto valía un negocio sobre una de las dos calles,
 * cuya dirección no se entiende y por eso no se podía rechazar.
 */
function esUnCruce(candidato: GoogleResultado): boolean {
  if (candidato.types?.includes('intersection')) return true;
  return leerDireccion(candidato.formatted_address ?? '') !== null;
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

/**
 * La misma dirección con las vías principales de al lado, de la que menos
 * cambia a la que más: sin «bis», sin la segunda letra («10B1» → «10B»), sin
 * la letra del cruce, sin la de la vía y sin ninguna.
 */
export function conLaViaDeAlLado(leida: DireccionLeida): DireccionLeida[] {
  type Via = { letra?: string; bis?: boolean };
  const sinBis = <T extends Via>(v: T): T => ({ ...v, bis: undefined, letra: v.letra?.[0] });
  const sinLetra = <T extends Via>(v: T): T => ({ ...v, bis: undefined, letra: undefined });
  const cambiar = (via: <T extends Via>(v: T) => T, otra: <T extends Via>(v: T) => T): DireccionLeida => ({
    ...leida,
    via: via(leida.via),
    ...(leida.cruce ? { cruce: otra(leida.cruce) } : {}),
    ...(leida.esquina ? { esquina: otra(leida.esquina) } : {}),
  });
  const huella = (d: DireccionLeida) => JSON.stringify([d.via, d.cruce, d.esquina], (_, v) => v || undefined);
  const vistas = new Set([huella(leida)]);
  return [cambiar(sinBis, sinBis), cambiar(sinBis, sinLetra), cambiar(sinLetra, sinBis), cambiar(sinLetra, sinLetra)].filter((d) => {
    const h = huella(d);
    return !vistas.has(h) && vistas.add(h);
  });
}

/** El municipio donde se presta el servicio. */
export const MUNICIPIO = 'Sogamoso';

export interface Cobertura {
  dentro: boolean;
  /**
   * Qué lo decidió: una zona, el límite del municipio, Google, o —si Google
   * no pudo— la cercanía al límite (`cerca`; hasta el 02/12/2026 era `caja`,
   * el rectángulo de la cobertura).
   */
  como: 'zona' | 'limite' | 'google' | 'cerca';
  municipio: string | null;
}

/**
 * Hasta dónde se le cree al límite municipal cuando Google no contesta
 * (02/12/2026): medio kilómetro por fuera del trazo de OpenStreetMap. Cubre
 * un trazo corrido y la casa que queda justo en el borde, sin llegar a los
 * cascos de los municipios vecinos.
 */
const TOLERANCIA_DEL_LIMITE_KM = 0.5;

const normalizar = (texto: string) =>
  texto
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim();

export function esElMunicipio(nombre: string): boolean {
  return normalizar(nombre) === normalizar(MUNICIPIO);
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
