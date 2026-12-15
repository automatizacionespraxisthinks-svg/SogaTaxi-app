import {
  haversineKm,
  leerDireccion,
  leerEsquinaAbierta,
  leerSinTipoDeVia,
  leerVia,
  textoDeVia,
  type NumeroDeVia,
  type Point,
  type TipoDeVia,
  type ViaLeida,
} from '@tax/shared';
import { cercaDelMunicipio } from '../../db/limite-municipal';

/**
 * El callejero de Sogamoso (05/12/2026): esquinas y placas ubicadas con el
 * trazado de las vías de OpenStreetMap, sin preguntarle a Google.
 *
 * Por qué: Google no conoce muchas puertas de Sogamoso, y para ubicar una
 * casa entre sus dos esquinas pagaba hasta cuatro consultas más. Las
 * esquinas, en cambio, están todas en OpenStreetMap: dos vías que se cruzan
 * comparten un punto. Con eso:
 *
 *  - una esquina («calle 13 con carrera 10») es ese punto, exacto;
 *  - una placa («calle 13 # 10-25») es el punto a 25 m de la esquina con la
 *    carrera 10, caminando POR LA VÍA hacia la esquina con la carrera 11 (por
 *    su trazado real, no en línea recta);
 *  - lo que no dice el tipo de la otra vía («diagonal 3 con 2», «la 13 con
 *    10») se busca entre las vías con ese número que de verdad se cruzan, y
 *    solo se ubica si hay UNA. Si hay dos posibles, no se adivina.
 *
 * Solo cuenta lo que queda en Sogamoso: la caja de la descarga alcanza a
 * Nobsa, Tibasosa y Monguí, que tienen su propia «calle 5 con carrera 3».
 *
 * Es una clase sin Nest a propósito: se prueba con un callejero de mentira,
 * y `CallejeroService` la carga con el archivo de verdad.
 */

export interface DatosDelCallejero {
  fuente?: string;
  datosDe?: string | null;
  vias: Array<{ id: number; nombre: string; alternos?: string[]; g: Array<[number, number]> }>;
  /** Barrios y sectores con nombre, para desempatar (05/12/2026). */
  lugares?: Array<{ nombre: string; lat: number; lng: number }>;
}

export interface UbicadaPorElCallejero {
  point: Point;
  /** Lo que se entendió, para la operadora y el conductor. */
  formatted: string;
  /** Una esquina es exacta; una placa es un cálculo. */
  exacta: boolean;
  como: 'esquina' | 'placa' | 'placa_en_esquina';
}

interface Via {
  clave: string;
  via: ViaLeida;
  nodos: Map<string, Point>;
  vecinos: Map<string, Array<{ nodo: string; m: number }>>;
}

/** Más separados que esto, los puntos donde se tocan dos vías son dos esquinas distintas. */
const MISMA_ESQUINA_M = 80;
/** Dos vías que no comparten punto pero pasan así de cerca se cruzan (un nodo que falta en OSM). */
const CASI_SE_TOCAN_M = 12;
/** Una cuadra: más corta es el mismo cruce, más larga es que falta una vía en medio. */
const CUADRA_MINIMA_M = 25;
const CUADRA_MAXIMA_M = 300;
/** Lo que se le perdona a una puerta que se pasa del largo medido de la cuadra. */
const HOLGURA_DE_PUERTA_M = 15;
/** Hasta dónde se prolonga una vía que el mapa dejó corta para hallar su cruce (07/12/2026). */
const PROLONGA_MAXIMA_M = 300;
/**
 * Desempate por pistas (05/12/2026): de dos sitios posibles gana el que
 * queda a menos de esto de una pista (una recogida anterior del cliente, el
 * barrio o el sitio que nombró)…
 */
const CERCA_DE_UNA_PISTA_M = 250;
/** …y solo si el otro queda al menos esto más lejos. Si no, sigue sin saberse. */
const VENTAJA_SOBRE_EL_OTRO_M = 250;
/** Cuánto puede salirse un punto del límite de Sogamoso y seguir contando. */
const TOLERANCIA_DEL_LIMITE_KM = 0.3;
/** Una pista a esta distancia basta para creer que la dirección es del sur aunque no lo diga. */
const PISTA_DEL_SUR_M = 700;

const m = (a: Point, b: Point) => haversineKm(a, b) * 1000;
const tipoBase = (t: TipoDeVia): string => t.replace('avenida ', '');
const textoDeNumero = (n: NumeroDeVia) => `${n.numero}${n.letra ?? ''}${n.bis ? ' bis' : ''}`;
const claveDeVia = (v: ViaLeida) => `${tipoBase(v.tipo)} ${textoDeNumero(v)}${v.cardinal ? ` ${v.cardinal}` : ''}`;
/** En la cuadrícula la calle cruza carreras y la carrera cruza calles. */
const queCruza = (v: ViaLeida): string | undefined => ({ calle: 'carrera', carrera: 'calle' })[tipoBase(v.tipo)];

type Esquina = { punto: Point } | 'ambigua' | null;
const centro = (puntos: Point[]): Point => ({
  lat: puntos.reduce((s, p) => s + p.lat, 0) / puntos.length,
  lng: puntos.reduce((s, p) => s + p.lng, 0) / puntos.length,
});
/** Para buscar nombres de barrios en un texto: minúsculas, sin tildes ni signos. */
const paraBuscar = (texto: string) =>
  ` ${texto.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9ñ]+/g, ' ').trim()} `;
/** Palabras que preceden al nombre y no son parte de él. */
const SIN_PREFIJO = /^ (?:barrio|urbanizacion|urb|sector|conjunto|vereda) /;
type NumeroConCardinal = NumeroDeVia & { cardinal?: ViaLeida['cardinal'] };

export class Callejero {
  private readonly vias = new Map<string, Via>();
  /** «13a» → las vías con ese número, de cualquier tipo: calle 13a, carrera 13a… */
  private readonly porNumero = new Map<string, string[]>();
  /** Barrios y sectores de Sogamoso: el nombre ya en forma de búsqueda. */
  private readonly lugares: Array<{ nombre: string; punto: Point }> = [];
  /**
   * Las pistas de la consulta en curso. `ubicar` es síncrono, así que no hay
   * dos consultas a la vez que se las pisen.
   */
  private pistas: Point[] = [];

  constructor(
    datos: DatosDelCallejero,
    dentro: (p: Point) => boolean = (p) => cercaDelMunicipio(p, TOLERANCIA_DEL_LIMITE_KM),
  ) {
    const principales = new Map<string, Via>();
    const alternas = new Map<string, Via>();
    // Muchos tramos se llaman igual: cada nombre se lee una vez.
    const leidos = new Map<string, ViaLeida | null>();
    const leer = (nombre: string) => {
      if (!leidos.has(nombre)) leidos.set(nombre, leerVia(nombre));
      return leidos.get(nombre)!;
    };
    for (const tramo of datos.vias) {
      const puntos = tramo.g.map(([lat, lng]) => ({ lat, lng }));
      const via = tramo.nombre ? leer(tramo.nombre) : null;
      if (via) Callejero.agregar(principales, via, puntos, dentro);
      for (const otro of tramo.alternos ?? []) {
        const alterna = leer(otro);
        if (alterna) Callejero.agregar(alternas, alterna, puntos, dentro);
      }
    }
    /*
     * Un nombre alterno solo cuenta si ninguna vía lo lleva como principal:
     * en OSM hay tramos llamados «Calle 10» con un alterno «Carrera 9», y
     * mezclarlos inventaría esquinas.
     */
    for (const [clave, via] of principales) if (via.nodos.size) this.vias.set(clave, via);
    for (const [clave, via] of alternas) if (via.nodos.size && !this.vias.has(clave)) this.vias.set(clave, via);
    for (const via of this.vias.values()) {
      const numero = textoDeNumero(via.via);
      this.porNumero.set(numero, [...(this.porNumero.get(numero) ?? []), via.clave]);
    }
    for (const l of datos.lugares ?? []) {
      const punto = { lat: l.lat, lng: l.lng };
      const nombre = paraBuscar(l.nombre).replace(SIN_PREFIJO, ' ');
      // Un nombre de dos letras («El») encontraría barrios en cualquier texto.
      if (nombre.trim().length >= 4 && dentro(punto)) this.lugares.push({ nombre, punto });
    }
  }

  /**
   * Los barrios o sectores que nombra un texto, por su punto: «barrio El
   * Recreo», «por el Centro». Solo se usan como pista para desempatar, nunca
   * para ubicar: el centro de un barrio puede estar a cuadras de la casa.
   */
  lugaresEn(texto: string): Point[] {
    const t = paraBuscar(texto);
    return this.lugares.filter((l) => t.includes(l.nombre)).map((l) => l.punto);
  }

  /** Cuántas vías con número conoce, para el registro del arranque. */
  get tamano(): number {
    return this.vias.size;
  }

  private static agregar(vias: Map<string, Via>, via: ViaLeida, puntos: Point[], dentro: (p: Point) => boolean): void {
    const clave = claveDeVia(via);
    let v = vias.get(clave);
    if (!v) vias.set(clave, (v = { clave, via: { ...via, ...(via.tipo === 'avenida calle' ? { tipo: 'calle' } : via.tipo === 'avenida carrera' ? { tipo: 'carrera' } : {}) }, nodos: new Map(), vecinos: new Map() }));
    const nombre = (p: Point) => `${p.lat},${p.lng}`;
    for (let i = 0; i < puntos.length; i++) {
      const p = puntos[i]!;
      if (!dentro(p)) continue;
      v.nodos.set(nombre(p), p);
      const antes = puntos[i - 1];
      if (antes && v.nodos.has(nombre(antes))) {
        const d = m(antes, p);
        const a = nombre(antes);
        const b = nombre(p);
        v.vecinos.set(a, [...(v.vecinos.get(a) ?? []), { nodo: b, m: d }]);
        v.vecinos.set(b, [...(v.vecinos.get(b) ?? []), { nodo: a, m: d }]);
      }
    }
  }

  /**
   * Dónde queda lo escrito, o null si el callejero no lo sabe con certeza.
   * Null no es «no existe»: es que lo decida Google.
   *
   * `pistas` (05/12/2026): puntos que ayudan a escoger cuando lo escrito
   * sirve para dos sitios —«la 13 con 10» puede ser la calle 13 con
   * carrera 10 o la carrera 13 con calle 10—: las recogidas anteriores del
   * cliente o el sitio que nombró. Los barrios que nombre el propio texto se
   * agregan solos. Sin una pista clara, sigue sin adivinar.
   */
  ubicar(texto: string, pistas: Point[] = []): UbicadaPorElCallejero | null {
    this.pistas = [...pistas, ...this.lugaresEn(texto)];
    try {
      return this.leer(texto);
    } finally {
      this.pistas = [];
    }
  }

  /**
   * De varios sitios posibles, el que señalan las pistas; null si ninguna
   * señala uno con claridad. Varios en el mismo punto son uno solo.
   */
  private desempatar<T>(opciones: T[], punto: (o: T) => Point): T | null {
    if (!opciones.length) return null;
    const primero = opciones[0]!;
    if (opciones.every((o) => m(punto(o), punto(primero)) < 30)) return primero;
    if (!this.pistas.length) return null;
    const medidas = opciones
      .map((o) => ({ o, d: Math.min(...this.pistas.map((p) => m(p, punto(o)))) }))
      .sort((a, b) => a.d - b.d);
    const [mejor, segundo] = medidas as [{ o: T; d: number }, { o: T; d: number }];
    return mejor.d <= CERCA_DE_UNA_PISTA_M && segundo.d - mejor.d >= VENTAJA_SOBRE_EL_OTRO_M ? mejor.o : null;
  }

  private leer(texto: string): UbicadaPorElCallejero | null {
    const leida = leerDireccion(texto);
    if (leida?.cruce && leida.puerta !== undefined) {
      const { cruce, puerta, nucleo } = leida;
      const via = this.vias.get(claveDeVia(leida.via));
      if (via) return this.placa(via, cruce, puerta, nucleo);
      /*
       * «Carrera 13 # 16-17 sur»: el sur es de la calle 16, no de la
       * carrera. Si la vía con ese sur no existe, se le pasa al cruce.
       */
      const { cardinal, ...sinCardinal } = leida.via;
      const sinSur = cardinal ? this.vias.get(claveDeVia(sinCardinal)) : undefined;
      return sinSur ? this.placa(sinSur, { ...cruce, cardinal }, puerta, nucleo) : null;
    }
    if (leida) {
      const via = this.vias.get(claveDeVia(leida.via));
      if (!via) return null;
      if (leida.esquina) {
        if (!leida.esquinaSupuesta) {
          const otra = this.vias.get(claveDeVia(leida.esquina));
          const e = otra ? this.esquinaEntre(via, otra) : null;
          return e && e !== 'ambigua' ? { point: e.punto, formatted: leida.nucleo, exacta: true, como: 'esquina' } : null;
        }
        // «Calle 13 con 10»: la carrera 10 si existe; si no, la vía 10 que la cruce.
        const hallada = this.conNumero(via, leida.esquina, tipoBase(leida.esquina.tipo));
        return hallada ? this.comoEsquina(via, hallada) : null;
      }
      return null;
    }

    const abierta = leerEsquinaAbierta(texto);
    if (abierta) {
      const via = this.vias.get(claveDeVia(abierta.via));
      const hallada = via ? this.conNumero(via, abierta.otra) : null;
      return via && hallada ? this.comoEsquina(via, hallada) : null;
    }

    /*
     * «La 13 con 10», «13 # 10-25»: se prueban las vías con ese número.
     * Solo vale si una sola lectura existe; en el centro suelen existir las
     * dos («calle 13 con carrera 10» y «carrera 13 con calle 10») y entonces
     * no se adivina.
     */
    const sinTipo = leerSinTipoDeVia(texto);
    if (!sinTipo) return null;
    const halladas: UbicadaPorElCallejero[] = [];
    for (const clave of this.porNumero.get(textoDeNumero(sinTipo.a)) ?? []) {
      const via = this.vias.get(clave)!;
      if (sinTipo.forma === 'esquina') {
        const hallada = this.conNumero(via, sinTipo.b, queCruza(via.via));
        if (hallada) halladas.push(this.comoEsquina(via, hallada));
      } else {
        const r = this.placa(via, sinTipo.cruce, sinTipo.puerta, `${textoDeVia(via.via)} # ${textoDeNumero(sinTipo.cruce)}-${sinTipo.puerta}`);
        if (r) halladas.push(r);
      }
    }
    return this.desempatar(halladas, (h) => h.point);
  }

  private comoEsquina(via: Via, hallada: { otra: Via; punto: Point }): UbicadaPorElCallejero {
    return { point: hallada.punto, formatted: `${textoDeVia(via.via)} con ${textoDeVia(hallada.otra.via)}`, exacta: true, como: 'esquina' };
  }

  /**
   * La casa entre las dos esquinas de su cuadra, por el trazado de la vía.
   * Sin la segunda esquina (o si la cuadra mide algo raro), en la primera,
   * que es donde el conductor empieza a buscar el número.
   */
  private placa(via: Via, cruce: NumeroConCardinal, puerta: number, nucleo: string): UbicadaPorElCallejero | null {
    const primera = this.conNumero(via, cruce, queCruza(via.via));
    if (!primera) return this.placaSinEsquina(via, cruce, puerta, nucleo);
    /*
     * Cruza una vía con ese número, pero de otro tipo (15/12/2026): «carrera
     * 11 # 12-16» salía en la esquina con la TRANSVERSAL 12, a tres
     * kilómetros de la calle 12. Si la esperada casi llega, es esa.
     */
    if (tipoBase(primera.otra.via.tipo) !== queCruza(via.via)) {
      const laEsperada = this.placaSinEsquina(via, cruce, puerta, nucleo, true);
      if (laEsperada) return laEsperada;
    }
    const enLaEsquina: UbicadaPorElCallejero = {
      point: primera.punto,
      formatted: `${nucleo} (aproximada: esquina con la ${textoDeVia(primera.otra.via)})`,
      exacta: false,
      como: 'placa_en_esquina',
    };

    const { tipo, cardinal } = primera.otra.via;
    const deLaCuadra = (numero: number): ViaLeida => ({ tipo, numero, ...(cardinal ? { cardinal } : {}) });
    const siguiente = deLaCuadra(cruce.numero + 1);
    const otra = this.vias.get(claveDeVia(siguiente));
    const segunda = otra ? this.esquinaEntre(via, otra) : null;
    if (segunda && segunda !== 'ambigua') {
      // Si el trazado no une las dos esquinas (una vía doble, una glorieta), en línea recta.
      const camino = this.camino(via, primera.punto, segunda.punto) ?? [primera.punto, segunda.punto];
      const largo = Callejero.largo(camino);
      if (largo >= CUADRA_MINIMA_M && largo <= CUADRA_MAXIMA_M && puerta <= largo + HOLGURA_DE_PUERTA_M) {
        return {
          point: Callejero.avanzar(camino, Math.min(puerta, largo)),
          formatted: `${nucleo} (aproximada: a ${puerta} m de la ${textoDeVia(primera.otra.via)} hacia la ${textoDeVia(siguiente)})`,
          exacta: false,
          como: 'placa',
        };
      }
      return enLaEsquina;
    }

    /*
     * Sin la esquina siguiente (la vía no tiene nombre en el mapa, o no
     * llega): se camina la puerta por la vía, alejándose de la esquina
     * anterior. La anterior de la 17B o de la 17 bis es la 17.
     */
    const anterior = deLaCuadra(cruce.letra || cruce.bis ? cruce.numero : cruce.numero - 1);
    const previa = this.vias.get(claveDeVia(anterior));
    const cero = previa ? this.esquinaEntre(via, previa) : null;
    if (!cero || cero === 'ambigua') return enLaEsquina;
    const atras = this.camino(via, cero.punto, primera.punto);
    if (!atras || atras.length < 2) return enLaEsquina;
    const largo = Callejero.largo(atras);
    if (largo < CUADRA_MINIMA_M || largo > CUADRA_MAXIMA_M || puerta > CUADRA_MAXIMA_M) return enLaEsquina;
    const punto = this.seguir(via, primera.punto, atras[atras.length - 2]!, puerta);
    return punto
      ? {
          point: punto,
          formatted: `${nucleo} (aproximada: a ${puerta} m de la ${textoDeVia(primera.otra.via)}, alejándose de la ${textoDeVia(anterior)})`,
          exacta: false,
          como: 'placa',
        }
      : enLaEsquina;
  }

  /**
   * La placa cuando el mapa no une la vía con la que cruza (07/12/2026).
   *
   * «Calle 49 # 12A-79»: la calle 49 y la carrera 12A existen, pero en
   * OpenStreetMap la 12A se acaba 224 m antes de llegar. No había esquina y
   * la carrera salía «sin ubicar». Ahora:
   *
   *  1. Se prolonga la vía que cruza, derecho desde su punta, hasta tocar la
   *     vía de la dirección: ese es el cruce que el mapa no dibujó. La puerta
   *     se camina desde ahí, alejándose de la esquina anterior (la 12) o
   *     hacia la siguiente (la 13). Sin ninguna de las dos no se sabe hacia
   *     dónde, y el punto queda en el cruce.
   *  2. Si ni prolongada llega y el cruce lleva letra o «bis», se mide desde
   *     la vía del mismo número («12A» → la 12): la 12A queda entre la 12 y
   *     la 13, así que el error es de una cuadra como mucho.
   *
   * Siempre aproximada: es un cálculo sobre un mapa incompleto.
   */
  private placaSinEsquina(via: Via, cruce: NumeroConCardinal, puerta: number, nucleo: string, soloProlongada = false): UbicadaPorElCallejero | null {
    const tipo = queCruza(via.via);
    if (!tipo) return null;
    const nombreDelCruce = `${tipo} ${textoDeNumero(cruce)}`;
    const otra = this.vias.get(`${nombreDelCruce}${cruce.cardinal ? ` ${cruce.cardinal}` : ''}`);
    const toque = otra ? this.prolongada(otra, via) : null;
    if (toque) {
      const hacia = (numero: number, alejarse: boolean): Point | null => {
        const ref = this.vias.get(`${tipo} ${numero}${cruce.cardinal ? ` ${cruce.cardinal}` : ''}`);
        const e = ref ? this.esquinaEntre(via, ref) : null;
        if (!e || e === 'ambigua') return null;
        const porA = this.camino(via, e.punto, toque.a);
        const porB = this.camino(via, e.punto, toque.b);
        if (!porA || !porB) return null;
        const aEsMasLejos = Callejero.largo(porA) > Callejero.largo(porB);
        // El extremo del tramo hacia donde se camina.
        const destino = aEsMasLejos === alejarse ? toque.a : toque.b;
        const origen = destino === toque.a ? toque.b : toque.a;
        const hastaElNodo = m(toque.punto, destino);
        if (puerta <= hastaElNodo) {
          const t = puerta / (hastaElNodo || 1);
          return { lat: toque.punto.lat + (destino.lat - toque.punto.lat) * t, lng: toque.punto.lng + (destino.lng - toque.punto.lng) * t };
        }
        return this.seguir(via, destino, origen, puerta - hastaElNodo) ?? destino;
      };
      const anterior = cruce.letra || cruce.bis ? cruce.numero : cruce.numero - 1;
      const punto = puerta <= CUADRA_MAXIMA_M ? (hacia(anterior, true) ?? hacia(cruce.numero + 1, false)) : null;
      return punto
        ? { point: punto, formatted: `${nucleo} (aproximada: a ${puerta} m de donde llegaría la ${nombreDelCruce})`, exacta: false, como: 'placa' }
        : { point: toque.punto, formatted: `${nucleo} (aproximada: donde llegaría la ${nombreDelCruce})`, exacta: false, como: 'placa_en_esquina' };
    }
    if (!soloProlongada && (cruce.letra || cruce.bis)) {
      const base = this.placa(via, { numero: cruce.numero, ...(cruce.cardinal ? { cardinal: cruce.cardinal } : {}) }, puerta, nucleo);
      if (base) return { ...base, formatted: `${nucleo} (aproximada: medida desde la ${tipo} ${cruce.numero}; la ${nombreDelCruce} no llega en el mapa)` };
    }
    return null;
  }

  /**
   * Dónde tocaría `otra` a `via` si siguiera derecho desde una de sus puntas,
   * y entre qué dos nodos de `via` cae. La prolongación más corta, y nunca
   * más de `PROLONGA_MAXIMA_M`: más lejos ya no es «le falta un pedazo».
   */
  private prolongada(otra: Via, via: Via): { punto: Point; a: Point; b: Point } | null {
    let mejor: { punto: Point; a: Point; b: Point; largo: number } | null = null;
    for (const [k, punta] of otra.nodos) {
      const vecinos = otra.vecinos.get(k) ?? [];
      if (vecinos.length !== 1) continue;
      const atras = otra.nodos.get(vecinos[0]!.nodo)!;
      // Plano local en metros, con la punta en el origen.
      const kx = Math.cos((punta.lat * Math.PI) / 180) * 111_320;
      const xy = (p: Point) => ({ x: (p.lng - punta.lng) * kx, y: (p.lat - punta.lat) * 110_540 });
      const d = xy(atras);
      const n = Math.hypot(d.x, d.y);
      if (n < 1) continue;
      const u = { x: -d.x / n, y: -d.y / n };
      const vistos = new Set<string>();
      for (const [ka, vecinosDeA] of via.vecinos) {
        for (const { nodo: kb } of vecinosDeA) {
          const clave = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
          if (vistos.has(clave)) continue;
          vistos.add(clave);
          const a = via.nodos.get(ka)!;
          const b = via.nodos.get(kb)!;
          const pa = xy(a);
          const pb = xy(b);
          const s = { x: pb.x - pa.x, y: pb.y - pa.y };
          const det = u.x * s.y - u.y * s.x;
          if (Math.abs(det) < 1e-9) continue;
          // punta + u·t = a + s·w
          const t = (pa.x * s.y - pa.y * s.x) / det;
          const w = (pa.x * u.y - pa.y * u.x) / det;
          if (t <= 0 || t > PROLONGA_MAXIMA_M || w < 0 || w > 1) continue;
          if (!mejor || t < mejor.largo) {
            mejor = { punto: { lat: a.lat + (b.lat - a.lat) * w, lng: a.lng + (b.lng - a.lng) * w }, a, b, largo: t };
          }
        }
      }
    }
    return mejor ? { punto: mejor.punto, a: mejor.a, b: mejor.b } : null;
  }

  private static largo(camino: Point[]): number {
    return camino.reduce((suma, p, i) => (i ? suma + m(camino[i - 1]!, p) : 0), 0);
  }

  /**
   * Camina `metros` por la vía desde `desde`, siguiendo de frente: en cada
   * nodo toma el tramo que menos se desvía del rumbo que trae (más de 60°
   * no es seguir de frente, y se para). El rumbo inicial es el que va de
   * `de` a `desde`.
   */
  private seguir(via: Via, desde: Point, de: Point, metros: number): Point | null {
    const plano = (a: Point, b: Point) => ({
      x: (b.lng - a.lng) * Math.cos((a.lat * Math.PI) / 180) * 111_320,
      y: (b.lat - a.lat) * 110_540,
    });
    const coseno = (u: { x: number; y: number }, v: { x: number; y: number }) =>
      (u.x * v.x + u.y * v.y) / (Math.hypot(u.x, u.y) * Math.hypot(v.x, v.y) || 1);

    let nodo: string | null = null;
    let cerca = Infinity;
    for (const [k, q] of via.nodos) {
      const d = m(desde, q);
      if (d < cerca) [nodo, cerca] = [k, d];
    }
    if (!nodo || cerca > CASI_SE_TOCAN_M) return null;

    let rumbo = plano(de, desde);
    let aqui = desde;
    let queda = metros;
    const vistos = new Set<string>([nodo]);
    while (queda > 0) {
      let mejor: { k: string; p: Point; c: number } | null = null;
      for (const { nodo: k } of via.vecinos.get(nodo) ?? []) {
        if (vistos.has(k)) continue;
        const p = via.nodos.get(k)!;
        const c = coseno(rumbo, plano(aqui, p));
        if (!mejor || c > mejor.c) mejor = { k, p, c };
      }
      if (!mejor || mejor.c < 0.5) return null;
      const tramo = m(aqui, mejor.p);
      if (tramo >= queda) {
        const t = queda / tramo;
        return { lat: aqui.lat + (mejor.p.lat - aqui.lat) * t, lng: aqui.lng + (mejor.p.lng - aqui.lng) * t };
      }
      queda -= tramo;
      rumbo = plano(aqui, mejor.p);
      aqui = mejor.p;
      nodo = mejor.k;
      vistos.add(nodo);
    }
    return aqui;
  }

  /**
   * La vía con ese número que cruza a `via`, y dónde. Si se sabe qué tipo
   * debería ser (`preferido`) y existe, esa; si no, la única que la cruce.
   * Varias que la cruzan en sitios distintos: null, no se adivina.
   */
  private conNumero(via: Via, numero: NumeroConCardinal, preferido?: string): { otra: Via; punto: Point } | null {
    const halladas: Array<{ otra: Via; punto: Point }> = [];
    for (const clave of this.porNumero.get(textoDeNumero(numero)) ?? []) {
      if (clave === via.clave) continue;
      const otra = this.vias.get(clave)!;
      // Con sur o este escrito, solo la vía que lo lleva.
      if (numero.cardinal && otra.via.cardinal !== numero.cardinal) continue;
      /*
       * Dos vías del mismo tipo no forman la esquina de una placa
       * (15/12/2026): «carrera 15 # 17-60» salía donde la carrera 15 toca la
       * carrera 17, en el sur, a casi tres kilómetros de la calle 17.
       */
      if (preferido && tipoBase(otra.via.tipo) === tipoBase(via.via.tipo)) continue;
      const e = this.esquinaEntre(via, otra);
      if (e && e !== 'ambigua' && !this.esDelSurSinDecirlo(via, otra, numero, e.punto)) halladas.push({ otra, punto: e.punto });
    }
    const delTipo = preferido ? halladas.filter((h) => tipoBase(h.otra.via.tipo) === preferido) : [];
    if (delTipo.length === 1) return delTipo[0]!;
    // Del tipo esperado hay varias (la calle 4 y la 4 sur): se escoge entre ellas.
    return this.desempatar(delTipo.length ? delTipo : halladas, (h) => h.punto);
  }

  /**
   * El cruce hallado es con una vía «sur» que nadie nombró (15/12/2026):
   * «Cra. 11 # 12-16», del centro, salía en la calle 12 SUR, a dos
   * kilómetros, porque en el mapa la calle 12 no llega hasta la carrera 11.
   *
   * Si existe la misma vía sin «sur», lo escrito se refiere a esa y el cruce
   * del sur no vale. Solo se acepta cuando una pista (el barrio que dijo, una
   * recogida anterior) queda cerca: en el sur mucha gente no dice «sur».
   */
  private esDelSurSinDecirlo(via: Via, otra: Via, numero: NumeroConCardinal, punto: Point): boolean {
    if (numero.cardinal || otra.via.cardinal !== 'sur' || via.via.cardinal === 'sur') return false;
    if (!this.vias.has(claveDeVia({ ...otra.via, cardinal: undefined }))) return false;
    return !this.pistas.some((p) => m(p, punto) <= PISTA_DEL_SUR_M);
  }

  /** Dónde se cruzan dos vías: el punto que comparten, o el centro de los que comparten si es una vía doble. */
  private esquinaEntre(a: Via, b: Via): Esquina {
    const puntos = [...a.nodos.keys()].filter((k) => b.nodos.has(k)).map((k) => a.nodos.get(k)!);
    if (!puntos.length) {
      // Sin punto común: dos nodos casi encima (OSM a veces no los une).
      for (const p of a.nodos.values()) {
        for (const q of b.nodos.values()) {
          if (m(p, q) <= CASI_SE_TOCAN_M) puntos.push({ lat: (p.lat + q.lat) / 2, lng: (p.lng + q.lng) / 2 });
        }
      }
    }
    if (!puntos.length) return null;
    /*
     * Una vía que cruza a otra dos veces (una diagonal que da la vuelta) no
     * tiene UNA esquina: se agrupan los puntos y deciden las pistas.
     */
    if (puntos.some((p) => puntos.some((q) => m(p, q) > MISMA_ESQUINA_M))) {
      const grupos: Point[][] = [];
      for (const p of puntos) {
        const grupo = grupos.find((g) => m(g[0]!, p) <= MISMA_ESQUINA_M);
        if (grupo) grupo.push(p);
        else grupos.push([p]);
      }
      const elegido = this.desempatar(grupos.map(centro), (p) => p);
      return elegido ? { punto: elegido } : 'ambigua';
    }
    return { punto: centro(puntos) };
  }

  /** El camino más corto por la vía entre dos puntos suyos (Dijkstra sobre sus nodos). */
  private camino(via: Via, desde: Point, hasta: Point): Point[] | null {
    const cercano = (p: Point) => {
      let mejor: string | null = null;
      let dist = Infinity;
      for (const [k, q] of via.nodos) {
        const d = m(p, q);
        if (d < dist) [mejor, dist] = [k, d];
      }
      return dist <= MISMA_ESQUINA_M ? mejor : null;
    };
    const inicio = cercano(desde);
    const fin = cercano(hasta);
    if (!inicio || !fin) return null;

    const distancia = new Map<string, number>([[inicio, 0]]);
    const previo = new Map<string, string>();
    const pendientes = new Set<string>([inicio]);
    while (pendientes.size) {
      let actual = '';
      let menor = Infinity;
      for (const k of pendientes) {
        const d = distancia.get(k)!;
        if (d < menor) [actual, menor] = [k, d];
      }
      pendientes.delete(actual);
      if (actual === fin) break;
      // Más allá de una cuadra larga no hay nada que buscar.
      if (menor > CUADRA_MAXIMA_M * 2) return null;
      for (const { nodo, m: paso } of via.vecinos.get(actual) ?? []) {
        const d = menor + paso;
        if (d < (distancia.get(nodo) ?? Infinity)) {
          distancia.set(nodo, d);
          previo.set(nodo, actual);
          pendientes.add(nodo);
        }
      }
    }
    if (!distancia.has(fin)) return null;
    const camino: Point[] = [];
    for (let k: string | undefined = fin; k; k = previo.get(k)) camino.unshift(via.nodos.get(k)!);
    // Los extremos son las esquinas, no el nodo más cercano a ellas.
    camino[0] = desde;
    camino[camino.length - 1] = hasta;
    return camino;
  }

  /** El punto a `metros` del comienzo de un camino. */
  private static avanzar(camino: Point[], metros: number): Point {
    let queda = metros;
    for (let i = 1; i < camino.length; i++) {
      const a = camino[i - 1]!;
      const b = camino[i]!;
      const tramo = m(a, b);
      if (tramo >= queda && tramo > 0) {
        const t = queda / tramo;
        return { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t };
      }
      queda -= tramo;
    }
    return camino[camino.length - 1]!;
  }
}
