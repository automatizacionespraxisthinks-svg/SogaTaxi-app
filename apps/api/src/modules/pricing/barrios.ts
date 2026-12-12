import { pointInPolygon, type Point } from '@tax/shared';

/**
 * Los barrios de Sogamoso con su límite (11/12/2026, estándar de direcciones §5).
 *
 * Sirven para dos cosas, y ninguna ubica una dirección por sí sola:
 *
 *  - comprobar un punto contra el barrio que dijo el cliente: si la dirección
 *    cae fuera de ese barrio, algo no cuadra (la misma nomenclatura existe en
 *    dos sectores, o la fuente se equivocó);
 *  - decir en qué barrio cae un punto, para el registro de direcciones.
 *
 * Los límites salen del plano oficial del POT. Los que no se pudieron trazar
 * bien (`confiable: false`) solo se usan para lo segundo: con un límite
 * dudoso no se le rebaja la confianza a ninguna dirección.
 *
 * Clase pura, sin base de datos ni archivos: se prueba con datos de mentira.
 */

export interface DatosDeBarrios {
  barrios: Array<{
    nombre: string;
    confiable: boolean;
    poligono: [number, number][];
    /** Otros nombres del barrio, o sectores que quedan dentro de él («Manantial» es de La Villita). */
    otros?: string[];
    /**
     * Un sector de las afueras que el plano no delimita: su «límite» es un
     * círculo alrededor de donde queda. Sirve para notar un punto que cae
     * lejos, no para decir en qué barrio cae un punto, y solo se reconoce
     * con «barrio» delante.
     */
    aproximado?: boolean;
  }>;
}

export interface BarrioDicho {
  nombre: string;
  /** Si el límite sirve para comprobar un punto. */
  confiable: boolean;
}

/** Un punto así de cerca del borde cuenta como dentro: los límites pasan por el eje de la calle (§5). */
export const TOLERANCIA_DEL_BORDE_M = 40;

/** Minúsculas, sin tildes ni signos, con un espacio a cada lado; «II» es «2», «Sta.» es «santa». */
const paraBuscar = (texto: string) =>
  ` ${texto.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9ñ]+/g, ' ').replace(/\bii\b/g, '2').replace(/\bsta\b/g, 'santa').replace(/\b(?:sn|sto)\b/g, 'san').trim()} `;

/** Lo que la gente escribe antes del nombre de un barrio. */
const ANTES_DEL_NOMBRE = '(?:barrio|brr|br|b|urbanizacion|urb|sector)';

/**
 * Nombres de una sola palabra que también son otra cosa («centro comercial»,
 * «hotel Colombia», «la iglesia del Carmen»): solo cuentan con «barrio»
 * delante. Un falso barrio le rebajaría la confianza a una dirección buena.
 */
const TAMBIEN_SON_OTRA_COSA = new Set([
  'centro', 'colombia', 'sol', 'isla', 'sucre', 'magdalena', 'carmen', 'universitario', 'jardin', 'prado',
  'nogal', 'diamante', 'oriente', 'pradera', 'durazno', 'florida', 'castellana', 'esmeralda', 'americas',
  'alpes', 'libertadores', 'rosario', 'recreo', 'laguito', 'cortez', 'rosales', 'alisos', 'arrayanes',
  // También un colegio, un hotel y el terminal; también una vereda.
  'sugamuxi', 'monquira', 'chicamocha', 'campoamor',
]);

interface Barrio {
  nombre: string;
  confiable: boolean;
  poligono: Point[];
  /** El nombre para buscar, con artículo («el recreo»). */
  completo: string;
  aproximado: boolean;
}

/** Una manera de nombrar un barrio, o varios: un sector puede tocar dos. */
interface Nombre {
  frase: string;
  barrios: Set<Barrio>;
  /**
   * `propio`: el nombre oficial, vale sin «barrio» delante si no se confunde.
   * `corto`: el oficial sin artículo; a secas solo si tiene más de una palabra.
   * `otro`: un sector u otra forma de decirlo; solo con «barrio» delante.
   */
  tipo: 'propio' | 'corto' | 'otro';
}

const ARTICULO = /^(?:el|la|los|las) /;
/** Palabras que no bastan para reconocer un barrio por una parte de su nombre. */
const NO_DICEN_NADA = new Set(['el', 'la', 'los', 'las', 'de', 'del', 'y', 'san', 'santa', 'villa', 'sur', 'norte', 'alta', 'centro']);

/** Letras de diferencia entre dos palabras; cambiar dos de sitio cuenta una. */
export function letrasDeDiferencia(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const costo = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + costo);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
    }
  }
  return d[a.length]![b.length]!;
}

/** Cuántas letras mal se le perdonan a un nombre, según su largo. */
const seLePerdonan = (frase: string) => (frase.length >= 9 ? 2 : frase.length >= 5 ? 1 : 0);

/** Metros de un punto al tramo a–b. */
function alTramo(p: Point, a: Point, b: Point): number {
  const k = Math.cos((p.lat * Math.PI) / 180);
  const ax = (a.lng - p.lng) * k;
  const ay = a.lat - p.lat;
  const bx = (b.lng - p.lng) * k;
  const by = b.lat - p.lat;
  const dx = bx - ax;
  const dy = by - ay;
  const largo = dx * dx + dy * dy;
  const t = largo === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / largo));
  return Math.hypot(ax + t * dx, ay + t * dy) * 111_320;
}

/** Metros de un punto al borde de un polígono. */
export function metrosAlBorde(p: Point, poligono: Point[]): number {
  let menor = Infinity;
  for (let i = 0; i < poligono.length; i++) {
    menor = Math.min(menor, alTramo(p, poligono[i]!, poligono[(i + 1) % poligono.length]!));
  }
  return menor;
}

export class Barrios {
  private readonly barrios: Barrio[] = [];
  /** Todas las maneras de nombrar un barrio, las más largas primero. */
  private readonly nombres: Nombre[] = [];

  constructor(datos: DatosDeBarrios) {
    const porFrase = new Map<string, Nombre>();
    const anotar = (frase: string, barrio: Barrio, tipo: Nombre['tipo']) => {
      // «N.T.» y similares no se pueden reconocer en un texto.
      if (frase.replace(/ /g, '').length < 4) return;
      const ya = porFrase.get(frase);
      if (!ya) porFrase.set(frase, { frase, barrios: new Set([barrio]), tipo });
      else {
        ya.barrios.add(barrio);
        // El nombre oficial de un barrio manda sobre el sector de otro que se llame igual.
        if (tipo === 'propio' || (tipo === 'corto' && ya.tipo === 'otro')) ya.tipo = tipo;
      }
    };
    for (const b of datos.barrios) {
      if (b.poligono.length < 3) continue;
      const completo = paraBuscar(b.nombre).trim();
      const barrio: Barrio = { nombre: b.nombre, confiable: b.confiable, poligono: b.poligono.map(([lat, lng]) => ({ lat, lng })), completo, aproximado: b.aproximado === true };
      this.barrios.push(barrio);
      anotar(completo, barrio, barrio.aproximado ? 'otro' : 'propio');
      anotar(completo.replace(ARTICULO, ''), barrio, barrio.aproximado ? 'otro' : 'corto');
      for (const otro of b.otros ?? []) {
        const frase = paraBuscar(otro).trim();
        anotar(frase, barrio, 'otro');
        anotar(frase.replace(ARTICULO, ''), barrio, 'otro');
      }
    }
    /*
     * Quien dice «La Villita» puede vivir en La Villita II: la gente no
     * distingue las etapas. Vale para cualquier manera de nombrarlo.
     */
    for (const n of porFrase.values()) {
      for (const b of [...n.barrios]) {
        for (const etapa of this.barrios) if (etapa.completo === `${b.completo} 2`) n.barrios.add(etapa);
      }
    }
    // Los nombres largos primero: «San Martín Centro» antes que «San Martín» y que «Centro».
    this.nombres = [...porFrase.values()].sort((a, b) => b.frase.length - a.frase.length);
  }

  get tamano(): number {
    return this.barrios.length;
  }

  /**
   * Los barrios que nombra un texto: «barrio El Recreo», «Santa Bárbara»,
   * «b/ Centro», «urbanización Villa Margarita» (que es del Universitario).
   *
   * Después de «barrio» se perdona lo mal escrito («barrio chicamoca») y el
   * nombre a medias («barrio Gustavo», «barrio Rondón»), siempre que apunte a
   * un solo barrio. Sin esa palabra delante solo vale el nombre oficial bien
   * escrito y que no se confunda con otra cosa.
   */
  nombrados(texto: string): BarrioDicho[] {
    let t = paraBuscar(texto);
    const dichos = new Set<Barrio>();
    for (const n of this.nombres) {
      const hallado = this.buscar(t, n);
      if (!hallado) continue;
      for (const b of n.barrios) dichos.add(b);
      // Lo ya reconocido se quita: «San Martín Centro» no es además «Centro».
      t = t.replace(hallado, ' · ');
    }
    // Lo que sigue a un «barrio» que nadie reconoció: mal escrito o a medias.
    const suelto = new RegExp(` ${ANTES_DEL_NOMBRE} ((?:[a-zñ0-9]+ ){1,4})`, 'g');
    for (const m of t.matchAll(suelto)) {
      for (const b of this.parecido(m[1]!.trim().split(' '))) dichos.add(b);
    }
    return [...dichos].map(({ nombre, confiable }) => ({ nombre, confiable }));
  }

  /** El trozo del texto que nombra el barrio, o null. */
  private buscar(t: string, n: Nombre): string | null {
    const conPrefijo = new RegExp(` ${ANTES_DEL_NOMBRE} ${n.frase} `).exec(t);
    if (conPrefijo) return conPrefijo[0];
    /*
     * Sin «barrio» delante. Los otros nombres no valen: «El Bosque» o «Las
     * Marías» a secas son también un conjunto, un negocio o una finca en otra
     * parte (medido con pedidos reales: uno quedaba a 4,5 km).
     */
    if (n.tipo === 'otro') return null;
    const unaPalabra = !n.frase.replace(ARTICULO, '').includes(' ');
    if (unaPalabra && (n.tipo === 'corto' || TAMBIEN_SON_OTRA_COSA.has(n.frase.replace(ARTICULO, '')))) return null;
    return t.includes(` ${n.frase} `) ? ` ${n.frase} ` : null;
  }

  /**
   * El barrio al que se parece lo que viene después de «barrio». Se prueban
   * las primeras cuatro, tres, dos y una palabras; cada tanda, primero como
   * nombre mal escrito y luego como parte de un nombre. Si lo dicho sirve
   * para dos barrios distintos no se escoge ninguno.
   */
  private parecido(palabras: string[]): Barrio[] {
    for (let k = Math.min(4, palabras.length); k >= 1; k--) {
      const dicho = palabras.slice(0, k).join(' ').replace(ARTICULO, '');
      if (!dicho || /^\d/.test(dicho)) continue;
      // Mal escrito: a una o dos letras de un nombre.
      const tope = seLePerdonan(dicho);
      if (tope > 0) {
        let mejor: { n: Nombre; d: number } | null = null;
        let empate = false;
        for (const n of this.nombres) {
          const frase = n.frase.replace(ARTICULO, '');
          if (Math.abs(frase.length - dicho.length) > tope) continue;
          const d = letrasDeDiferencia(dicho, frase);
          if (d > tope) continue;
          if (!mejor || d < mejor.d) {
            mejor = { n, d };
            empate = false;
          } else if (d === mejor.d && !mismos(n.barrios, mejor.n.barrios)) empate = true;
        }
        if (mejor && !empate) return [...mejor.n.barrios];
        if (mejor) return [];
      }
      // A medias: palabras seguidas del nombre oficial de un solo barrio.
      if (dicho.split(' ').every((p) => NO_DICEN_NADA.has(p) || p.length < 4)) continue;
      const deQuien = new Set<Barrio>();
      for (const n of this.nombres) {
        if (n.tipo !== 'propio' || !` ${n.frase} `.includes(` ${dicho} `)) continue;
        for (const b of n.barrios) deQuien.add(b);
      }
      const familias = new Set([...deQuien].map((b) => b.completo.replace(/ 2$/, '')));
      if (familias.size === 1) return [...deQuien];
      if (familias.size > 1) return [];
    }
    return [];
  }

  /** El centro de un barrio, como pista para escoger entre dos sitios posibles. */
  centroDe(nombre: string): Point | null {
    const b = this.barrios.find((x) => x.nombre === nombre);
    if (!b) return null;
    // Centro del área (no el promedio de los vértices, que se va hacia el lado más dibujado).
    let area = 0, x = 0, y = 0;
    for (let i = 0; i < b.poligono.length; i++) {
      const p = b.poligono[i]!, q = b.poligono[(i + 1) % b.poligono.length]!;
      const cruz = p.lng * q.lat - q.lng * p.lat;
      area += cruz;
      x += (p.lng + q.lng) * cruz;
      y += (p.lat + q.lat) * cruz;
    }
    if (area === 0) return b.poligono[0]!;
    return { lat: y / (3 * area), lng: x / (3 * area) };
  }

  /** Si el punto queda dentro de ese barrio, o a 40 m de su borde. */
  dentroDe(punto: Point, nombre: string): boolean {
    const b = this.barrios.find((x) => x.nombre === nombre);
    if (!b) return false;
    return pointInPolygon(punto, b.poligono) || metrosAlBorde(punto, b.poligono) <= TOLERANCIA_DEL_BORDE_M;
  }

  /**
   * Qué dice el barrio que nombró el cliente sobre un punto:
   *
   *  - `sin_barrio`: no nombró ninguno, o ninguno con el límite confiable;
   *  - `coincide`: el punto queda en uno de los que nombró;
   *  - `fuera`: queda fuera de todos, y a cuántos metros del más cercano.
   */
  comprobar(punto: Point, dichos: BarrioDicho[]): { resultado: 'sin_barrio' } | { resultado: 'coincide'; barrio: string } | { resultado: 'fuera'; barrio: string; metros: number } {
    const confiables = dichos.filter((d) => d.confiable);
    if (confiables.length === 0) return { resultado: 'sin_barrio' };
    let cerca: { barrio: string; metros: number } | null = null;
    for (const d of confiables) {
      if (this.dentroDe(punto, d.nombre)) return { resultado: 'coincide', barrio: d.nombre };
      const b = this.barrios.find((x) => x.nombre === d.nombre)!;
      const m = metrosAlBorde(punto, b.poligono);
      if (!cerca || m < cerca.metros) cerca = { barrio: d.nombre, metros: m };
    }
    return { resultado: 'fuera', barrio: cerca!.barrio, metros: Math.round(cerca!.metros) };
  }

  /** Los barrios con límite del plano oficial (los sectores de las afueras, que solo tienen un punto, no). */
  delPlano(): string[] {
    return this.barrios.filter((b) => !b.aproximado).map((b) => b.nombre);
  }

  /** En qué barrio cae un punto, por el límite; null si en ninguno. */
  barrioDe(punto: Point): string | null {
    return this.barrios.find((b) => !b.aproximado && pointInPolygon(punto, b.poligono))?.nombre ?? null;
  }
}

const mismos = (a: Set<Barrio>, b: Set<Barrio>) => a.size === b.size && [...a].every((x) => b.has(x));
