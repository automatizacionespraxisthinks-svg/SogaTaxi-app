import { haversineKm, type DireccionLeida, type Point, type TipoDeVia, type ViaLeida } from '@tax/shared';
import { cercaDelMunicipio } from '../../db/limite-municipal';

/**
 * Las direcciones de Sogamoso según el DANE (11/12/2026).
 *
 * El «Nivel Geográfico Direcciones» del Marco Geoestadístico Nacional trae
 * cada dirección hasta la placa, con su punto: 31.904 en Sogamoso, casi todas
 * del catastro. Es la fuente oficial del método de ubicación aprobado el
 * 10/12/2026, junto al callejero de OpenStreetMap: el callejero sabe dónde
 * se cruzan las vías y calcula la puerta; el DANE sabe dónde está la puerta.
 *
 * Tres respuestas, de la más precisa a la menos:
 *
 *  - `placa`: la dirección está tal cual («carrera 11 # 14-20»).
 *  - `cuadra`: está la cuadra («carrera 11 # 14-…») pero no ese número; se
 *    da la puerta de número más parecido, que queda a pocos metros.
 *  - `aproximada`: no está la cuadra. Se deduce de lo que sí está: la vía que
 *    cruza, que tiene direcciones contra la vía pedida; las cuadras anterior
 *    y siguiente de la misma vía; o la misma dirección sobre la diagonal o
 *    transversal del mismo número, que es como figura a veces lo que la gente
 *    llama calle o carrera. Sirve para asignar el taxi, no para la puerta.
 *
 * Lo que NO hace, a propósito:
 *
 *  - No cambia el «sur»: la calle 12 sur queda a más de un kilómetro de la
 *    calle 12. Si se pidió «sur» solo vale una vía o un cruce «sur», y si no
 *    se pidió, ninguno de los dos lo puede ser.
 *  - No estima desde un cruce lejano: medido contra recogidas reales el
 *    10/12/2026, eso dio errores de casi un kilómetro.
 *
 * Es una clase sin Nest a propósito, como `Callejero`: se prueba con unas
 * pocas direcciones de mentira y `DireccionesDaneService` la carga con el
 * archivo de verdad (`pnpm --filter @tax/tiles build:dane`).
 */

/** Una dirección del archivo: [cruce, letra, bis, cuadrante del cruce, placa, lat, lng]. */
export type FilaDelDane = [number, string, 0 | 1, string, number, number, number];

export interface DatosDelDane {
  fuente?: string;
  version?: string;
  municipio?: string;
  generado?: string;
  total?: number;
  /** «KR 11 A», «CL 12 SUR», «TV 9 BIS» → sus direcciones. */
  vias: Record<string, FilaDelDane[]>;
}

export interface UbicadaPorElDane {
  point: Point;
  precision: 'placa' | 'cuadra' | 'aproximada';
  /** Cómo se llegó al punto, para el registro. */
  como: string;
  /**
   * `true` cuando el punto aproximado es una puerta real y no un cálculo: la
   * dirección está, pero sobre la diagonal o transversal del mismo número.
   */
  dePuerta?: boolean;
  /**
   * `true` cuando se dedujo de una cuadra a más de un cruce de distancia
   * (15/12/2026): solo vale si ninguna otra fuente responde, y no sirve para
   * poner en duda lo que diga el mapa.
   */
  deLejos?: boolean;
}

/** Los tipos de vía del DANE. Una avenida con nombre o una circular no tienen equivalente. */
const TIPO: Partial<Record<TipoDeVia, string>> = {
  calle: 'CL',
  carrera: 'KR',
  diagonal: 'DG',
  transversal: 'TV',
  'avenida calle': 'CL',
  'avenida carrera': 'KR',
};
/** Lo que la gente llama calle figura a veces como diagonal, y la carrera como transversal. */
const FIGURA_COMO: Record<string, string> = { CL: 'DG', KR: 'TV', DG: 'CL', TV: 'KR' };
/** Qué vías cruzan a cada una. */
const LA_CRUZAN: Record<string, string[]> = { CL: ['KR', 'TV'], KR: ['CL', 'DG'], DG: ['KR', 'TV'], TV: ['CL', 'DG'] };

/** Más dispersas que esto, las puertas de una misma placa no son un solo sitio. */
const MISMO_SITIO_M = 80;
/** Más regadas que esto, las puertas de una cuadra son de dos sectores distintos. */
const CUADRA_REGADA_M = 250;
/** Con la puerta más parecida a más números que esto, la cuadra ya no dice dónde queda la casa. */
const PUERTA_PARECIDA_MAX = 60;
/** Dos cuadras de la misma vía sirven para estimar la de en medio si están así de cerca… */
const CUADRAS_SEGUIDAS_M = 400;
/** …y sus cruces no distan más que esto en número («la 14» entre «la 13» y «la 15»). */
const CRUCES_SEGUIDOS = 2.5;
/** La cuadra de al lado, cuando solo hay una: el cruce siguiente o el anterior. */
const CRUCE_DE_AL_LADO = 1.1;
/**
 * Y si tampoco está la de al lado, la siguiente (15/12/2026). Medido
 * ocultando cada cuadra que el DANE sí tiene: con una a dos cruces el error
 * es de 221 m de mediana y 561 m en el 95 % de los casos. No sirve para la
 * puerta, pero sí para escoger el taxi, y es mejor que salir desde la plaza.
 */
const CRUCE_MAS_LEJANO = 2.1;
/** Puertas mal puestas en el catastro: si casi todas las de la cuadra están juntas, las demás no cuentan. */
const CASI_TODAS = 0.85;
const MINIMO_DE_PUERTAS_JUNTAS = 4;
/** Si las dos estimaciones se separan más que esto, no se promedian. */
const ESTIMACIONES_DISTINTAS_M = 300;
/** Cuánto puede salirse un punto del límite de Sogamoso y seguir contando. */
const TOLERANCIA_DEL_LIMITE_KM = 0.3;

const m = (a: Point, b: Point) => haversineKm(a, b) * 1000;
const mediana = (v: number[]): number => {
  const o = [...v].sort((a, b) => a - b);
  const medio = Math.floor(o.length / 2);
  return o.length % 2 ? o[medio]! : (o[medio - 1]! + o[medio]!) / 2;
};
const centro = (puntos: Point[]): Point => ({ lat: mediana(puntos.map((p) => p.lat)), lng: mediana(puntos.map((p) => p.lng)) });
/**
 * Las puertas de una cuadra sin las extraviadas (15/12/2026). En «carrera 11
 * # 12», del centro, una sola puerta está puesta en el sur, a tres kilómetros,
 * y por ella se descartaba la cuadra entera. Pasaba en 64 cuadras.
 */
function sinExtraviadas<T>(puertas: T[], punto: (p: T) => Point): T[] {
  if (puertas.length < MINIMO_DE_PUERTAS_JUNTAS) return puertas;
  const medio = centro(puertas.map(punto));
  const juntas = puertas.filter((p) => m(punto(p), medio) <= CUADRA_REGADA_M);
  return juntas.length >= MINIMO_DE_PUERTAS_JUNTAS && juntas.length >= puertas.length * CASI_TODAS ? juntas : puertas;
}
const letraEnNumero = (letra: string) => (letra ? Math.min(letra.toUpperCase().charCodeAt(0) - 64, 8) * 0.1 : 0);
/** El orden de una vía entre sus vecinas: la 13A va después de la 13 y antes de la 14. */
const orden = (numero: number, letra: string, bis: boolean) => numero + letraEnNumero(letra) + (bis ? 0.05 : 0);

interface Cuadra {
  numero: number;
  letra: string;
  bis: boolean;
  cuadrante: string;
  puertas: Array<{ placa: number; punto: Point }>;
  centro: Point;
}

interface NumeroPedido {
  numero: number;
  letra?: string;
  bis?: boolean;
}

export class DireccionesDane {
  /** «KR 11 A» → sus cuadras, cada una con las puertas que el DANE conoce. */
  private readonly vias = new Map<string, Cuadra[]>();
  private direcciones = 0;

  constructor(
    datos: DatosDelDane,
    dentro: (p: Point) => boolean = (p) => cercaDelMunicipio(p, TOLERANCIA_DEL_LIMITE_KM),
  ) {
    for (const [clave, filas] of Object.entries(datos.vias)) {
      const cuadras = new Map<string, Cuadra>();
      for (const [numero, letra, bis, cuadrante, placa, lat, lng] of filas) {
        const punto = { lat, lng };
        if (!dentro(punto)) continue;
        const k = `${numero}|${letra}|${bis}|${cuadrante}`;
        let cuadra = cuadras.get(k);
        if (!cuadra) cuadras.set(k, (cuadra = { numero, letra: letra.toUpperCase(), bis: Boolean(bis), cuadrante, puertas: [], centro: punto }));
        cuadra.puertas.push({ placa, punto });
        this.direcciones += 1;
      }
      for (const cuadra of cuadras.values()) cuadra.centro = centro(cuadra.puertas.map((p) => p.punto));
      if (cuadras.size) this.vias.set(clave, [...cuadras.values()]);
    }
  }

  /** Cuántas direcciones conoce, para el registro del arranque. */
  get tamano(): number {
    return this.direcciones;
  }

  /**
   * Dónde queda una dirección ya leída (`leerDireccion`), o null si el DANE
   * no la conoce ni la puede deducir. Null no es «no existe».
   */
  /**
   * `enElBarrio` (11/12/2026): el barrio que dijo el cliente. Cuando la misma
   * nomenclatura existe en dos sectores, se escoge el que queda en ese
   * barrio; si ninguno queda ahí, se sigue como si no lo hubiera dicho.
   */
  ubicar(leida: DireccionLeida, enElBarrio?: (p: Point) => boolean): UbicadaPorElDane | null {
    const tipo = TIPO[leida.via.tipo];
    if (!tipo) return null;
    if (leida.cruce && leida.puerta !== undefined) return this.placa(tipo, leida.via, leida.cruce, leida.puerta, enElBarrio);
    if (leida.esquina) return this.esquina(tipo, leida.via, leida.esquina);
    return null;
  }

  /* ------------------------------------------------------------ interno */

  private static clave(tipo: string, via: NumeroPedido, cuadrante: string): string {
    return `${tipo} ${via.numero}${(via.letra ?? '').toUpperCase()}${via.bis ? ' BIS' : ''}${cuadrante ? ` ${cuadrante}` : ''}`;
  }

  /**
   * Las cuadras de una vía contra un cruce, respetando el cuadrante pedido.
   *
   * «Carrera 13 # 16-17 sur»: el «sur» puede ser de la carrera o de la calle
   * 16, y el lector se lo deja a la vía. Por eso con «sur» se mira la vía sur
   * con cualquier cruce y, si no, la vía sin sur con el cruce sur. Sin «sur»,
   * ni la vía ni el cruce lo pueden ser; un cruce «este» sí se acepta cuando
   * no hay otro, porque casi nadie lo escribe.
   */
  private cuadras(tipo: string, via: ViaLeida, cruce: NumeroPedido): Cuadra[] {
    const esEse = (c: Cuadra) => c.numero === cruce.numero && c.letra === (cruce.letra ?? '').toUpperCase() && c.bis === Boolean(cruce.bis);
    const cuadrante = (via.cardinal ?? '').toUpperCase();
    if (cuadrante) {
      const deLaVia = (this.vias.get(DireccionesDane.clave(tipo, via, cuadrante)) ?? []).filter(esEse);
      if (deLaVia.length) return deLaVia;
      return (this.vias.get(DireccionesDane.clave(tipo, via, '')) ?? []).filter((c) => esEse(c) && c.cuadrante === cuadrante);
    }
    const todas = (this.vias.get(DireccionesDane.clave(tipo, via, '')) ?? []).filter((c) => esEse(c) && c.cuadrante !== 'SUR');
    const sinCuadrante = todas.filter((c) => !c.cuadrante);
    return sinCuadrante.length ? sinCuadrante : todas;
  }

  private placa(tipo: string, via: ViaLeida, cruce: NumeroPedido, puerta: number, enElBarrio?: (p: Point) => boolean): UbicadaPorElDane | null {
    const todas = this.cuadras(tipo, via, cruce);
    const delBarrio = enElBarrio
      ? todas
          .map((c) => ({ ...c, puertas: c.puertas.filter((p) => enElBarrio(p.punto)) }))
          .filter((c) => c.puertas.length > 0)
      : [];
    const propias = delBarrio.length ? delBarrio : todas;
    const directa = this.enLaCuadra(propias, puerta);
    if (directa) return directa;
    /*
     * La cuadra está pero no se pudo escoger (la misma nomenclatura en dos
     * sectores): tampoco se estima desde las vecinas, que sería escoger uno
     * de los dos sin decirlo.
     *
     * Pero la vía que cruza sí puede decidir (15/12/2026): si sus puertas
     * contra esta vía están todas juntas y quedan junto a uno de los dos
     * grupos, la esquina es esa. «Carrera 11 # 12-16» sale así en el centro.
     */
    if (propias.length) {
      const porElCruce = this.esquinaPorLaOtra(tipo, via, cruce, (via.cardinal ?? '').toUpperCase());
      const junto = porElCruce && propias.some((c) => c.puertas.some((p) => m(p.punto, porElCruce) <= CUADRA_REGADA_M));
      return junto ? { point: porElCruce, precision: 'aproximada', como: 'esquina hallada por la vía que cruza' } : null;
    }

    /*
     * No está la cuadra: lo que se pueda deducir, y nunca más que
     * «aproximada». Primero la misma dirección sobre la diagonal o
     * transversal del mismo número: si existe con esa cuadra, es casi seguro
     * la que el cliente llama calle o carrera.
     */
    const otro = FIGURA_COMO[tipo]!;
    const comoFigura = this.enLaCuadra(this.cuadras(otro, via, cruce), puerta);
    if (comoFigura) {
      return { point: comoFigura.point, precision: 'aproximada', dePuerta: true, como: `${comoFigura.como}, sobre la ${otro === 'DG' || otro === 'TV' ? 'diagonal o transversal' : 'calle o carrera'} del mismo número` };
    }
    return this.estimar(tipo, via, cruce);
  }

  /** La puerta pedida dentro de sus cuadras, o la de número más parecido. */
  private enLaCuadra(cuadras: Cuadra[], puerta: number): UbicadaPorElDane | null {
    const puertas = sinExtraviadas(cuadras.flatMap((c) => c.puertas), (p) => p.punto);
    if (!puertas.length) return null;

    const exactas = puertas.filter((p) => p.placa === puerta).map((p) => p.punto);
    if (exactas.length) {
      const point = centro(exactas);
      // La misma placa en dos sitios (dos sectores con la misma nomenclatura): no se escoge.
      if (exactas.some((p) => m(p, point) > MISMO_SITIO_M)) return null;
      return { point, precision: 'placa', como: 'placa exacta' };
    }

    /*
     * La puerta más parecida, primero entre las del mismo lado de la vía
     * (pares a un lado, impares al otro).
     */
    const distancia = (p: { placa: number }) => Math.abs(p.placa - puerta);
    const delMismoLado = puertas.filter((p) => p.placa % 2 === puerta % 2);
    const cercana = (lista: typeof puertas) => lista.reduce((a, b) => (distancia(b) < distancia(a) ? b : a));
    const vecina = delMismoLado.length ? cercana(delMismoLado) : cercana(puertas);
    // Con dos sectores de la misma nomenclatura (puertas a más de 400 m), la cuadra no es un solo sitio.
    const medio = centro(puertas.map((p) => p.punto));
    const regada = Math.max(...puertas.map((p) => m(p.punto, medio)));
    if (regada > CUADRAS_SEGUIDAS_M) return null;
    /*
     * Una cuadra larga, de las de las afueras: la puerta de número parecido
     * puede quedar a un par de cuadras de la pedida. Sirve para asignar el
     * taxi, no como puerta (medido el 11/12/2026: 215 m en una recogida real).
     */
    if (regada > CUADRA_REGADA_M) return { point: vecina.punto, precision: 'aproximada', como: 'misma cuadra, que es larga: puerta de número parecido' };
    // Un número muy distinto de los que hay: es la cuadra, pero ya no se sabe en qué parte.
    if (distancia(vecina) > PUERTA_PARECIDA_MAX) return { point: vecina.punto, precision: 'aproximada', como: 'misma cuadra, sin una puerta de número parecido' };
    return { point: vecina.punto, precision: 'cuadra', como: `misma cuadra, puerta vecina a ${distancia(vecina)} números` };
  }

  /**
   * La cuadra que el DANE no tiene, deducida de las que sí:
   *
   *  - por la vía que cruza: «calle 9 # 14-…» no está, pero la carrera 14
   *    tiene direcciones «# 9-…», que empiezan en esa misma esquina;
   *  - entre las cuadras anterior y siguiente de la misma vía, si están
   *    seguidas y cerca.
   *
   * Si las dos responden y coinciden, el punto medio; si se contradicen, la
   * de la misma vía. Con una sola cuadra vecina, esa.
   */
  private estimar(tipo: string, via: ViaLeida, cruce: NumeroPedido): UbicadaPorElDane | null {
    const cuadrante = (via.cardinal ?? '').toUpperCase();
    const x = orden(cruce.numero, cruce.letra ?? '', Boolean(cruce.bis));

    const porElCruce = this.esquinaPorLaOtra(tipo, via, cruce, cuadrante);

    const [clave, cuadranteDelCruce] = this.vias.has(DireccionesDane.clave(tipo, via, cuadrante)) ? [DireccionesDane.clave(tipo, via, cuadrante), null] : [DireccionesDane.clave(tipo, via, ''), cuadrante];
    const vecinas = (this.vias.get(clave) ?? [])
      .filter((c) => (cuadranteDelCruce === null ? cuadrante !== '' || c.cuadrante !== 'SUR' : c.cuadrante === cuadranteDelCruce))
      .map((c) => ({ en: orden(c.numero, c.letra, c.bis), punto: c.centro }))
      .filter((c) => c.en !== x)
      .sort((a, b) => a.en - b.en);
    const antes = vecinas.filter((c) => c.en < x).at(-1);
    const despues = vecinas.find((c) => c.en > x);

    let entreCuadras: Point | null = null;
    if (antes && despues && despues.en - antes.en <= CRUCES_SEGUIDOS && m(antes.punto, despues.punto) <= CUADRAS_SEGUIDAS_M) {
      const f = (x - antes.en) / (despues.en - antes.en);
      entreCuadras = {
        lat: antes.punto.lat + f * (despues.punto.lat - antes.punto.lat),
        lng: antes.punto.lng + f * (despues.punto.lng - antes.punto.lng),
      };
    }

    if (entreCuadras && porElCruce) {
      if (m(entreCuadras, porElCruce) > ESTIMACIONES_DISTINTAS_M) return { point: entreCuadras, precision: 'aproximada', como: 'entre dos cuadras de la misma vía' };
      return {
        point: { lat: (entreCuadras.lat + porElCruce.lat) / 2, lng: (entreCuadras.lng + porElCruce.lng) / 2 },
        precision: 'aproximada',
        como: 'entre dos cuadras y por la vía que cruza',
      };
    }
    if (porElCruce) return { point: porElCruce, precision: 'aproximada', como: 'esquina hallada por la vía que cruza' };
    if (entreCuadras) return { point: entreCuadras, precision: 'aproximada', como: 'entre dos cuadras de la misma vía' };

    const deAlLado = [antes, despues]
      .filter((c): c is NonNullable<typeof c> => Boolean(c))
      .map((c) => ({ ...c, lejos: Math.abs(c.en - x) }))
      .sort((a, b) => a.lejos - b.lejos)[0];
    if (deAlLado && deAlLado.lejos <= CRUCE_DE_AL_LADO) return { point: deAlLado.punto, precision: 'aproximada', como: 'cuadra vecina de la misma vía' };
    if (deAlLado && deAlLado.lejos <= CRUCE_MAS_LEJANO) return { point: deAlLado.punto, precision: 'aproximada', deLejos: true, como: 'cuadra más cercana que se conoce de la misma vía' };
    return null;
  }

  /**
   * La esquina de `via` con el cruce, vista desde la otra vía: las
   * direcciones de la vía que cruza cuyo cruce es `via`. Las de placa más
   * baja son las más cercanas a la esquina.
   */
  private esquinaPorLaOtra(tipo: string, via: ViaLeida, cruce: NumeroPedido, cuadrante: string): Point | null {
    const esLaVia = (c: Cuadra) => c.numero === via.numero && c.letra === (via.letra ?? '').toUpperCase() && c.bis === Boolean(via.bis);
    for (const otro of LA_CRUZAN[tipo] ?? []) {
      /*
       * Con «sur»: la otra vía es la sur (y entonces el cruce puede no
       * decirlo), o es el cruce el que lo dice. Sin «sur»: ninguno.
       */
      const candidatas: Cuadra[] = cuadrante
        ? [
            ...(this.vias.get(DireccionesDane.clave(otro, cruce, cuadrante)) ?? []).filter(esLaVia),
            ...(this.vias.get(DireccionesDane.clave(otro, cruce, '')) ?? []).filter((c) => esLaVia(c) && c.cuadrante === cuadrante),
          ]
        : (this.vias.get(DireccionesDane.clave(otro, cruce, '')) ?? []).filter((c) => esLaVia(c) && c.cuadrante !== 'SUR');
      const puertas = sinExtraviadas(candidatas.flatMap((c) => c.puertas).map((p) => p.punto), (p) => p);
      if (!puertas.length) continue;
      /*
       * El punto medio de esa cuadra de la otra vía: queda a media cuadra de
       * la esquina, que para un punto aproximado basta. Las placas no siempre
       * crecen ordenadas desde la esquina, así que no se escogen «las
       * primeras». Si las puertas están regadas es que hay dos sectores con
       * la misma nomenclatura, y no se escoge.
       */
      const point = centro(puertas);
      if (puertas.some((p) => m(p, point) > CUADRA_REGADA_M)) continue;
      return point;
    }
    return null;
  }

  /**
   * Una esquina («calle 12 con carrera 10») cuando el mapa no la tiene: el
   * punto medio entre lo que cada vía sabe de su cruce con la otra.
   */
  private esquina(tipo: string, via: ViaLeida, otra: ViaLeida): UbicadaPorElDane | null {
    const tipoDeLaOtra = TIPO[otra.tipo];
    if (!tipoDeLaOtra || !(LA_CRUZAN[tipo] ?? []).includes(tipoDeLaOtra)) return null;
    const cuadrante = (via.cardinal ?? otra.cardinal ?? '').toUpperCase();
    const desde = (t: string, a: ViaLeida, b: ViaLeida): Point | null => {
      const puertas = sinExtraviadas(
        this.cuadras(t, { ...a, cardinal: cuadrante ? (cuadrante.toLowerCase() as ViaLeida['cardinal']) : undefined }, b)
          .flatMap((c) => c.puertas)
          .map((p) => p.punto),
        (p) => p,
      );
      if (!puertas.length) return null;
      const point = centro(puertas);
      return puertas.some((p) => m(p, point) > CUADRA_REGADA_M) ? null : point;
    };
    const a = desde(tipo, via, otra);
    const b = desde(tipoDeLaOtra, otra, via);
    if (a && b) {
      if (m(a, b) > ESTIMACIONES_DISTINTAS_M / 2) return null;
      return { point: { lat: (a.lat + b.lat) / 2, lng: (a.lng + b.lng) / 2 }, precision: 'aproximada', como: 'esquina entre las cuadras de las dos vías' };
    }
    const una = a ?? b;
    if (una) return { point: una, precision: 'aproximada', como: 'esquina por la cuadra de una de las vías' };
    // Ninguna de las dos cuadras está: entre las vecinas, como una placa (15/12/2026).
    // Solo con la vía que de verdad cruza en la cuadrícula: «calle 30 con transversal 26» no es con la carrera 26.
    if (tipoDeLaOtra !== LA_CRUZAN[tipo]?.[0]) return null;
    return this.estimar(tipo, { ...via, ...(cuadrante ? { cardinal: cuadrante.toLowerCase() as ViaLeida['cardinal'] } : {}) }, otra);
  }
}
