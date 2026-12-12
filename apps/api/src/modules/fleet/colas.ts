import type { Point } from '@tax/shared';
import { haversineKm } from '@tax/shared';
import { centroDelPueblo, puebloDe, type Pueblo } from '../../db/municipios-vecinos';

/**
 * Las colas de turnos (etapa 2 del plan de arranque; reglas aprobadas el
 * 10/12/2026).
 *
 * Son 61: el terminal de transporte, 57 de barrios y los tres pueblos.
 * Los nombres son los de las zonas con que los conductores ya trabajaban, y
 * los barrios oficiales que sobraban se unieron al vecino (lista aprobada el
 * 10/12/2026). Los límites salen del plano oficial de barrios (POT 2016),
 * los mismos con que se comprueba la ubicación del cliente.
 *
 * Dos reglas mandan aquí:
 *
 *  - cada cliente en un solo sitio: un punto pertenece a una sola cola, y el
 *    paradero gana sobre el barrio que lo rodea;
 *  - un punto fuera de todos los límites no tiene cola: esa carrera sale por
 *    cercanía.
 */

export type TipoDeCola = 'paradero' | 'barrio' | 'pueblo';

export interface Cola {
  /** Estable: es lo que se guarda en la base. */
  id: string;
  nombre: string;
  tipo: TipoDeCola;
  /** Los barrios oficiales que la forman (vacío en paraderos y pueblos). */
  barrios: string[];
}

/** Lo que las colas necesitan saber de los barrios (`BarriosService`). */
export interface LimitesDeBarrios {
  barrioDe(punto: Point): string | null;
  dentroDe(punto: Point, nombre: string): boolean;
  centroDe(nombre: string): Point | null;
}

interface Paradero {
  id: string;
  nombre: string;
  centro: Point;
  radioM: number;
}

/** Por ahora el único paradero es el terminal (decisión del 10/12/2026). */
export const PARADEROS: readonly Paradero[] = [
  { id: 'terminal', nombre: 'Terminal de Transportes', centro: { lat: 5.718486, lng: -72.93374 }, radioM: 100 },
];

/** Margen para no sacar de un paradero a un taxi por el vaivén del GPS. */
const HOLGURA_DEL_PARADERO_M = 40;

/** Barrio oficial → el barrio a cuya cola se unió. */
const SE_UNE_A: Readonly<Record<string, string>> = {
  Campoamor: 'Luna Park',
  'San Rafael': 'Valdés Tavera',
  'Santa Martha': 'San Martín',
  'El Jardín': 'Colombia',
  'El Carmen': 'Siete de Agosto',
  'El Nogal': 'Los Libertadores',
  'Los Libertadores II': 'Los Libertadores',
  'Juan José Rondón II': 'Juan Jose Rondón',
  'N.T.': 'Chapinero',
  'Chapinero II': 'Chapinero',
  'La Villita II': 'La Villita',
  'Alvaro González Santana II': 'Alvaro González Santana',
  Fundecentro: 'Alvaro González Santana',
};

/** Las colas que los conductores conocen por otro nombre que el del barrio oficial. */
const NOMBRE_DE_LA_COLA: Readonly<Record<string, string>> = {
  Sucre: 'Las Marías',
  'Alvaro González Santana': 'Ciudad Verde',
  'Jorge Eliécer Gaitán': 'Asodea',
  'Benjamín Herrera': 'Romboy Trans 20',
  'Juan Jose Rondón': 'Juan José Rondón',
};

const PUEBLOS: readonly Pueblo[] = ['Nobsa', 'Nazareth', 'Firavitoba'];

export const idDeCola = (nombre: string): string =>
  nombre
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

export class Colas {
  private readonly lista: Cola[];
  private readonly porSuId = new Map<string, Cola>();
  /** Barrio oficial → id de su cola. */
  private readonly delBarrio = new Map<string, string>();

  /** `barriosDelPlano`: los nombres de los barrios con límite del plano oficial. */
  constructor(
    private readonly limites: LimitesDeBarrios,
    barriosDelPlano: readonly string[],
  ) {
    const deBarrio = new Map<string, Cola>();
    for (const barrio of barriosDelPlano) {
      const cabeza = SE_UNE_A[barrio] ?? barrio;
      let cola = deBarrio.get(cabeza);
      if (!cola) {
        const nombre = NOMBRE_DE_LA_COLA[cabeza] ?? cabeza;
        cola = { id: idDeCola(nombre), nombre, tipo: 'barrio', barrios: [] };
        deBarrio.set(cabeza, cola);
      }
      // La cabeza primero: su centro es el de la cola.
      if (barrio === cabeza) cola.barrios.unshift(barrio);
      else cola.barrios.push(barrio);
      this.delBarrio.set(barrio, cola.id);
    }
    this.lista = [
      ...PARADEROS.map((p): Cola => ({ id: p.id, nombre: p.nombre, tipo: 'paradero', barrios: [] })),
      ...[...deBarrio.values()].sort((a, b) => a.nombre.localeCompare(b.nombre, 'es')),
      ...PUEBLOS.map((p): Cola => ({ id: idDeCola(p), nombre: p, tipo: 'pueblo', barrios: [] })),
    ];
    for (const cola of this.lista) this.porSuId.set(cola.id, cola);
  }

  todas(): readonly Cola[] {
    return this.lista;
  }

  porId(id: string): Cola | null {
    return this.porSuId.get(id) ?? null;
  }

  /** La cola a la que pertenece un punto; null si no cae en ninguna. */
  colaDe(punto: Point): Cola | null {
    for (const p of PARADEROS) {
      if (haversineKm(punto, p.centro) * 1000 <= p.radioM) return this.porSuId.get(p.id)!;
    }
    const barrio = this.limites.barrioDe(punto);
    if (barrio) return this.porSuId.get(this.delBarrio.get(barrio) ?? '') ?? null;
    const pueblo = puebloDe(punto);
    return pueblo ? (this.porSuId.get(idDeCola(pueblo)) ?? null) : null;
  }

  /**
   * Si un taxi enturnado en esa cola sigue en ella. Más holgada que
   * `colaDe`: el GPS de un taxi quieto baila unos metros, y por eso no se le
   * puede dar por salido en el borde.
   */
  sigueEn(punto: Point, idCola: string): boolean {
    const cola = this.porSuId.get(idCola);
    if (!cola) return false;
    if (this.colaDe(punto)?.id === idCola) return true;
    if (cola.tipo === 'paradero') {
      const p = PARADEROS.find((x) => x.id === idCola)!;
      return haversineKm(punto, p.centro) * 1000 <= p.radioM + HOLGURA_DEL_PARADERO_M;
    }
    if (cola.tipo === 'barrio') return cola.barrios.some((b) => this.limites.dentroDe(punto, b));
    return false;
  }

  /** Un punto de referencia de la cola, para medir distancias a ella. */
  centroDe(idCola: string): Point | null {
    const cola = this.porSuId.get(idCola);
    if (!cola) return null;
    if (cola.tipo === 'paradero') return PARADEROS.find((p) => p.id === idCola)!.centro;
    if (cola.tipo === 'pueblo') return centroDelPueblo(cola.nombre as Pueblo);
    return cola.barrios[0] ? this.limites.centroDe(cola.barrios[0]) : null;
  }
}
