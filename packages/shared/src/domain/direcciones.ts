/**
 * Cómo se lee una dirección colombiana (30/11/2026).
 *
 * El cliente escribe «kra 11 n° 14-20», «K11 #14-20», «cll 12 x cra 10» o
 * «Carrera 11 No. 14 - 20, barrio Centro, apto 302». Google no entiende todas
 * las abreviaturas —con «kra», «krr» o «call» devuelve otra cosa, y «c 12»
 * lo toma por la carrera 12—, así que antes de preguntarle se pasa todo a
 * palabras completas y se le manda solo la dirección: la vía, la vía que
 * cruza y el número. Lo demás (barrio, apartamento, «casa esquinera») hace
 * que Google conteste «coincidencia parcial» aunque haya hallado la puerta.
 *
 * Las abreviaturas salen de la nomenclatura oficial (DANE, DIAN, IGAC: CL,
 * KR, DG, TV, AC, AK, AV) y de cómo se escribe en la calle (cra, kra, k,
 * cll, clle, c…). Una letra sola, como «k» o «c», solo cuenta como vía si
 * le sigue un número: «manzana C casa 4» no es la calle 4.
 *
 * La misma lectura sirve para comprobar lo que devolvió Google: la vía, su
 * letra, el «bis» y la vía que cruza tienen que ser las que pidió el
 * cliente. Si Google devuelve la Cra. 11A #18-14 cuando se pidió la Carrera
 * 11A #14-20, el taxi iría cuatro cuadras más allá: se rechaza y el
 * asistente le pide la ubicación al cliente.
 */

export type TipoDeVia =
  | 'calle'
  | 'carrera'
  | 'diagonal'
  | 'transversal'
  | 'avenida'
  | 'avenida calle'
  | 'avenida carrera'
  | 'circular';

export interface ViaLeida {
  tipo: TipoDeVia;
  numero: number;
  /** La letra de la vía: «Carrera 11A» → «a». */
  letra?: string;
  bis?: boolean;
  /** «Calle 12 Sur». */
  cardinal?: 'sur' | 'este' | 'norte' | 'oeste';
}

export interface DireccionLeida {
  via: ViaLeida;
  /**
   * La vía que cruza, el «14» de «# 14-20». Con su «bis» (02/12/2026): la
   * «17 bis» queda media cuadra más allá de la 17, y antes se perdía.
   */
  cruce?: { numero: number; letra?: string; bis?: boolean };
  /** El número de la puerta, el «20» de «# 14-20». */
  puerta?: number;
  /** La otra vía de una esquina: «calle 12 con carrera 10». */
  esquina?: ViaLeida;
  /** Lo que se le pregunta a Google: solo la dirección, en palabras completas. */
  nucleo: string;
}

/*
 * Abreviatura → palabra completa. Van de la más larga a la más corta para que
 * «avenida calle» no quede como «avenida» + «calle», ni «cra» como «c» + «ra».
 * Todas piden un número detrás, salvo la avenida con nombre.
 */
const VIAS: { tipo: TipoDeVia; formas: string[]; conNumero: boolean }[] = [
  { tipo: 'avenida calle', formas: ['avenida calle', 'av calle', 'avda calle', 'ac'], conNumero: true },
  { tipo: 'avenida carrera', formas: ['avenida carrera', 'av carrera', 'avda carrera', 'av cra', 'av kra', 'ak'], conNumero: true },
  {
    tipo: 'carrera',
    formas: ['carreras', 'carrera', 'carrerra', 'carrrera', 'carerra', 'carera', 'carrea', 'carreara', 'karrera', 'kra', 'krr', 'kr', 'cra', 'crr', 'cr', 'k'],
    conNumero: true,
  },
  { tipo: 'calle', formas: ['calles', 'calle', 'callle', 'cale', 'kalle', 'clle', 'cll', 'call', 'cl', 'c'], conNumero: true },
  { tipo: 'diagonal', formas: ['diagonales', 'diagonal', 'diag', 'dgl', 'dg'], conNumero: true },
  {
    tipo: 'transversal',
    formas: ['transversales', 'transversal', 'tranversal', 'transverzal', 'trasversal', 'transv', 'trans', 'trv', 'tv', 'tr'],
    conNumero: true,
  },
  { tipo: 'circular', formas: ['circular', 'circ', 'cq'], conNumero: true },
  // «Av Libertadores» también es una avenida, aunque no lleve número. «Ave»
  // no: «Ave María» es un barrio y un colegio.
  { tipo: 'avenida', formas: ['avenida', 'avda', 'av'], conNumero: false },
];

const TIPOS = VIAS.map((v) => v.tipo)
  .sort((a, b) => b.length - a.length)
  .join('|');

/*
 * Una letra sola («c», «k») no es vía cuando nombra otra cosa: «Manzana C 5»,
 * «Torre C 2», «Bloque K 3», «Casa C 4» son la letra de la manzana o la
 * torre, no la calle 5 ni la carrera 3.
 */
const NO_ES_VIA_DESPUES_DE =
  '(?<!\\b(?:manzana|mz|mza|torre|to|bloque|bl|blq|casa|cs|apartamento|apto|ap|interior|int|etapa|et|lote|lt|sector|local|lc|piso|oficina|of|edificio|ed|unidad|conjunto|portal|letra|zona|parqueadero)\\.?\\s{0,2})';

const sinTildes = (texto: string) => texto.normalize('NFD').replace(/[̀-ͯ]/g, '');

/**
 * La dirección con las abreviaturas en palabras completas, en minúsculas y
 * sin tildes: «Kra. 11 N° 14 – 20» → «carrera 11 # 14-20».
 */
export function normalizarDireccion(texto: string): string {
  let t = sinTildes(texto).toLowerCase();

  // Guiones largos.
  t = t.replace(/[‐-―−]/g, '-');

  // Las vías. Una forma pegada al número también cuenta: «k11», «cl12».
  for (const via of VIAS) {
    for (const forma of [...via.formas].sort((a, b) => b.length - a.length)) {
      const patron = forma.replace(/ /g, '\\.?\\s+');
      const guarda = forma.length === 1 ? NO_ES_VIA_DESPUES_DE : '';
      const detras = via.conNumero ? '(?=\\d)' : '(?=[a-z0-9])';
      t = t.replace(new RegExp(`(^|[^a-z0-9])${guarda}${patron}\\b\\.?\\s*${detras}`, 'g'), `$1${via.tipo} `);
      if (via.conNumero) {
        t = t.replace(new RegExp(`(^|[^a-z0-9])${guarda}${patron}\\.?(?=\\d)`, 'g'), `$1${via.tipo} `);
      }
    }
  }

  // El signo de número, solo detrás del número de la vía: «carrera 11 No 14»,
  // «11a N° 14», «11 nro. 14». «Manzana N 4» no lleva vía delante y no cambia.
  t = t.replace(new RegExp(`((?:${TIPOS})\\s+\\d{1,3}(?:\\s*[a-h](?![a-z]))?(?:\\s*bis)?(?:\\s*[a-h](?![a-z]))?(?:\\s+(?:sur|este|norte|oeste))?)\\s*(?:n\\s*[°º]|nro|num|numero|no|n)\\s*\\.?\\s*(?=\\d)`, 'g'), '$1 # ');
  t = t.replace(/[°º]/g, ' ');

  // Una esquina: «calle 12 x carrera 10», «cl 12 y kr 10», «calle 12 & carrera 10».
  t = t.replace(new RegExp(`\\s*(?:\\bx\\b|\\by\\b|&|\\bcon\\b|\\besquina(?:\\s+con)?\\b|\\besq\\b\\.?(?:\\s+con)?)\\s*(?=(?:${TIPOS})\\s+\\d)`, 'g'), ' con ');

  // «14 - 20» → «14-20» y «#14» → «# 14».
  t = t.replace(/(\d[a-z]?)\s*-\s*(?=\d)/g, '$1-');
  t = t.replace(/\s*#\s*/g, ' # ');

  return t.replace(/\s+/g, ' ').trim();
}

/*
 * Una vía: tipo, número (sin partirlo: «11» nunca es «1» + «1»), letra, «bis»
 * y sur o este. El punto cardinal solo cuenta si va antes del «#» o al final:
 * en «Cra 11 # 14-20 este es el portón», «este» no es el oriente.
 */
const CARDINAL_DE_VIA = '(?:\\s+(sur|este|norte|oeste)(?=\\s*(?:$|[,.;#\\d-])))?';
const VIA = `(${TIPOS})\\s+(\\d{1,3})(?!\\d)(?:\\s*([a-h])(?![a-z]))?(?:\\s*(bis)\\b)?(?:\\s*([a-h])(?![a-z]))?${CARDINAL_DE_VIA}`;

function viaDe(m: RegExpExecArray, desde: number): ViaLeida {
  const letra = m[desde + 2] ?? m[desde + 4];
  return {
    tipo: m[desde] as TipoDeVia,
    numero: Number(m[desde + 1]),
    ...(letra ? { letra } : {}),
    ...(m[desde + 3] ? { bis: true } : {}),
    ...(m[desde + 5] ? { cardinal: m[desde + 5] as ViaLeida['cardinal'] } : {}),
  };
}

export function textoDeVia(v: ViaLeida): string {
  return `${v.tipo} ${v.numero}${v.letra ?? ''}${v.bis ? ' bis' : ''}${v.cardinal ? ` ${v.cardinal}` : ''}`;
}

/** En una cuadrícula la calle cruza carreras y la carrera cruza calles: «calle 12 con 10» es con la carrera 10. */
const QUE_CRUZA: Partial<Record<TipoDeVia, TipoDeVia>> = {
  calle: 'carrera',
  carrera: 'calle',
  'avenida calle': 'carrera',
  'avenida carrera': 'calle',
};

const esquinaDe = (via: ViaLeida, otra: ViaLeida): DireccionLeida => ({
  via,
  esquina: otra,
  nucleo: `${textoDeVia(via)} con ${textoDeVia(otra)}`,
});

/**
 * Lee la dirección de un texto: «Kra 11A No. 14-20, barrio Centro» →
 * carrera 11 A, cruce 14, puerta 20. Null si no trae nomenclatura completa.
 * Acepta el texto ya normalizado o sin normalizar.
 */
export function leerDireccion(texto: string): DireccionLeida | null {
  const t = normalizarDireccion(texto);

  /*
   * Primero la dirección con número de puerta, que es la más precisa:
   * «carrera 11a # 14b-20». El «#» puede faltar o ser un guion: «cra 11
   * 14-20», «cra 11-14-20». Si el texto trae además una esquina, manda esta.
   */
  /*
   * El «bis» de la vía que cruza se captura (02/12/2026). Antes se reconocía
   * pero se botaba: «Calle 19 # 17 bis-15» se le preguntaba a Google como
   * «calle 19 # 17-15» y se aceptaba una respuesta en la 17, a media cuadra.
   */
  const placa = new RegExp(
    `\\b${VIA}\\s*(?:#|-)?\\s*(\\d{1,3})(?!\\d)(?:\\s*([a-h])(?![a-z]))?(?:\\s*(bis)\\b)?\\s*(?:-|\\s)\\s*(\\d{1,4})(?!\\d)(?:\\s+(sur|este)(?=\\s*(?:$|[,.;])))?`,
  ).exec(t);
  if (placa) {
    const via = viaDe(placa, 1);
    if (!via.cardinal && placa[11]) via.cardinal = placa[11] as ViaLeida['cardinal'];
    const cruce = { numero: Number(placa[7]), ...(placa[8] ? { letra: placa[8] } : {}), ...(placa[9] ? { bis: true } : {}) };
    const puerta = Number(placa[10]);
    return {
      via,
      cruce,
      puerta,
      nucleo: `${textoDeVia({ ...via, cardinal: undefined })} # ${cruce.numero}${cruce.letra ?? ''}${cruce.bis ? ' bis' : ''}-${puerta}${via.cardinal ? ` ${via.cardinal}` : ''}`,
    };
  }

  /*
   * «Carrera 11 entre calles 14 y 15»: la cuadra va de una esquina a la otra;
   * se ubica en la primera y el conductor lee el resto en la dirección.
   */
  const entre = new RegExp(`\\b${VIA}\\s+entre\\s+(?:(${TIPOS})\\s+)?(\\d{1,3})(?!\\d)(?:\\s*([a-h])(?![a-z]))?\\s+(?:y|con)\\s+`).exec(t);
  if (entre) {
    const via = viaDe(entre, 1);
    const tipo = (entre[7] as TipoDeVia | undefined) ?? QUE_CRUZA[via.tipo];
    if (tipo) return esquinaDe(via, { tipo, numero: Number(entre[8]), ...(entre[9] ? { letra: entre[9] } : {}) });
  }

  // Esquina: «calle 12 con carrera 10».
  const esquina = new RegExp(`\\b${VIA}\\s+con\\s+${VIA}`).exec(t);
  if (esquina) return esquinaDe(viaDe(esquina, 1), viaDe(esquina, 7));

  // «Calle 12 con 10»: la otra vía sin nombre es la que cruza.
  const conNumero = new RegExp(`\\b${VIA}\\s+con\\s+(?:la\\s+)?(\\d{1,3})(?!\\d)(?:\\s*([a-h])(?![a-z]))?(?!\\s*-)`).exec(t);
  if (conNumero) {
    const via = viaDe(conNumero, 1);
    const tipo = QUE_CRUZA[via.tipo];
    if (tipo) return esquinaDe(via, { tipo, numero: Number(conNumero[7]), ...(conNumero[8] ? { letra: conNumero[8] } : {}) });
  }
  return null;
}

/**
 * ¿La vía que cruza de una placa («# 17b bis-15») es esta vía? Mismo número,
 * misma letra y mismo «bis» (02/12/2026: el «bis» no se comparaba).
 */
export function mismoCruce(cruce: NonNullable<DireccionLeida['cruce']>, via: ViaLeida): boolean {
  return cruce.numero === via.numero && (cruce.letra ?? '') === (via.letra ?? '') && Boolean(cruce.bis) === Boolean(via.bis);
}

/**
 * Las dos esquinas de la cuadra de una dirección con puerta (02/12/2026):
 * «calle 19a # 17b-15» queda sobre la calle 19A, entre la carrera 17B y la
 * carrera 18. Sirve para ubicar la casa cuando el mapa no conoce la puerta.
 *
 * Null cuando la cuadra no se puede saber, y entonces NO se inventa:
 *
 *  - la vía es diagonal, transversal, circular o avenida con nombre: no se
 *    sabe qué tipo de vía la cruza (`QUE_CRUZA` solo tiene la cuadrícula);
 *  - la vía trae sur, este…: el cruce no guarda cardinal, y la esquina caería
 *    en la calle del norte;
 *  - el cruce trae «bis»: la «17 bis» no tiene una siguiente que se pueda
 *    deducir.
 *
 * Si el cruce trae letra, la esquina siguiente es el número siguiente sin
 * letra: de la 17B se pasa a la 18 (la 17C puede no existir).
 */
export function cuadraDe(direccion: DireccionLeida): { primera: ViaLeida; segunda: ViaLeida } | null {
  const { via, cruce, puerta } = direccion;
  if (!cruce || puerta === undefined) return null;
  const tipo = QUE_CRUZA[via.tipo];
  if (!tipo || via.cardinal || cruce.bis) return null;
  return {
    primera: { tipo, numero: cruce.numero, ...(cruce.letra ? { letra: cruce.letra } : {}) },
    segunda: { tipo, numero: cruce.numero + 1 },
  };
}

/** La primera vía que nombra un texto, aunque no traiga número de puerta: «Cra. 11A» → carrera 11 A. */
export function leerVia(texto: string): ViaLeida | null {
  const m = new RegExp(`\\b${VIA}`).exec(normalizarDireccion(texto));
  return m ? viaDe(m, 1) : null;
}

/**
 * Misma vía: mismo tipo, número, letra y «bis». Sin letra no es lo mismo que
 * con letra. `a` es la pedida y `b` la hallada: si la hallada dice sur o este
 * y la pedida no (o dice otro), son vías distintas —la Calle 12 Sur no es la
 * Calle 12—; si la hallada no dice nada, no se sabe y no se rechaza por eso.
 */
export function mismaVia(a: ViaLeida, b: ViaLeida): boolean {
  const tipo = (t: TipoDeVia) => t.replace('avenida ', '');
  if (b.cardinal && a.cardinal !== b.cardinal) return false;
  return tipo(a.tipo) === tipo(b.tipo) && a.numero === b.numero && (a.letra ?? '') === (b.letra ?? '') && Boolean(a.bis) === Boolean(b.bis);
}

/**
 * Si el texto trae una dirección en nomenclatura: «Calle 25 #18-40»,
 * «Cra 10 No. 5-20», «K11 14-20», «Diagonal 3». Con nomenclatura manda el
 * geocodificador, que llega a la puerta; sin ella, el catálogo de lugares.
 */
export function tieneNomenclatura(texto: string): boolean {
  const t = normalizarDireccion(texto);
  return new RegExp(`\\b(?:${TIPOS})\\s+\\d`).test(t) || /\d\s*#\s*\d/.test(t);
}
