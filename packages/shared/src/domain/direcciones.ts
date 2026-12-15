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
  /**
   * `true` cuando el tipo de la otra vía no se escribió y se supuso
   * (05/12/2026): en «calle 13 con 10» se supone la carrera 10, que es lo que
   * cruza una calle en la cuadrícula. El callejero, si esa esquina no existe,
   * prueba con la vía número 10 que sí la cruce (una transversal, una
   * diagonal).
   */
  esquinaSupuesta?: boolean;
  /** La otra forma de partir un cruce y una puerta que venían pegados: «212» es 2-12 o 21-2. */
  otraLectura?: DireccionLeida;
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
    formas: ['carreras', 'carrera', 'carrerra', 'carrrera', 'carerra', 'carera', 'carrea', 'carreara', 'karrera', 'carr', 'krra', 'kra', 'krr', 'kr', 'crra', 'cra', 'crr', 'cr', 'k'],
    conNumero: true,
  },
  { tipo: 'calle', formas: ['calles', 'callee', 'calle', 'callle', 'calee', 'cale', 'kalle', 'clle', 'cll', 'call', 'cl', 'c'], conNumero: true },
  { tipo: 'diagonal', formas: ['diagonales', 'diagonal', 'diagona', 'diagina', 'diag', 'dgl', 'dg'], conNumero: true },
  {
    tipo: 'transversal',
    formas: ['transversales', 'transversal', 'tranversal', 'transverzal', 'trasversal', 'transv', 'tranv', 'trans', 'trv', 'tv', 'tr'],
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

/*
 * Los números escritos en palabras (05/12/2026): «calle 13 con décima»,
 * «calle trece con carrera 10», «carrera once # 13-25». Se dicen así por
 * teléfono y la operadora los escribe tal cual. Van del 1 al 99, en ordinal
 * y en cardinal, con las variantes que se oyen («setima», «diez y seis»,
 * «veintiun»). Solo se convierten detrás de una vía o de un conector, y
 * nunca si les sigue «de»: «Primero de Mayo», «Once de Noviembre» y
 * «Veinte de Julio» son barrios, no vías.
 */
const UNIDADES = ['', 'uno', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve'];
const DECENAS: Record<number, string> = { 3: 'treinta', 4: 'cuarenta', 5: 'cincuenta', 6: 'sesenta', 7: 'setenta', 8: 'ochenta', 9: 'noventa' };
const ORDINALES_UNIDAD = ['', 'primer', 'segund', 'tercer', 'cuart', 'quint', 'sext', 'septim', 'octav', 'noven'];
const ORDINALES_DECENA: Record<number, string> = { 1: 'decim', 2: 'vigesim', 3: 'trigesim', 4: 'cuadragesim', 5: 'quincuagesim', 6: 'sexagesim', 7: 'septuagesim', 8: 'octogesim', 9: 'nonagesim' };

function numerosEnPalabras(): Map<string, number> {
  const m = new Map<string, number>();
  const pon = (n: number, ...formas: string[]) => formas.forEach((f) => m.set(f, n));
  // Cardinales.
  UNIDADES.forEach((u, i) => i && pon(i, u));
  pon(10, 'diez');
  pon(11, 'once');
  pon(12, 'doce');
  pon(13, 'trece');
  pon(14, 'catorce');
  pon(15, 'quince');
  for (let i = 6; i <= 9; i++) pon(10 + i, `dieci${UNIDADES[i]}`, `diez y ${UNIDADES[i]}`);
  pon(16, 'dieciseis');
  pon(20, 'veinte');
  for (let i = 1; i <= 9; i++) pon(20 + i, `veinti${UNIDADES[i]}`, `veinte y ${UNIDADES[i]}`);
  pon(21, 'veintiun', 'veintiuna');
  for (const [d, nombre] of Object.entries(DECENAS)) {
    const decena = Number(d) * 10;
    pon(decena, nombre);
    for (let i = 1; i <= 9; i++) pon(decena + i, `${nombre} y ${UNIDADES[i]}`);
    pon(decena + 1, `${nombre} y un`, `${nombre} y una`);
  }
  // Ordinales, en femenino y masculino: «décima», «décimo».
  const ord = (n: number, raiz: string) => pon(n, `${raiz}a`, `${raiz}o`);
  ORDINALES_UNIDAD.forEach((r, i) => i && ord(i, r));
  pon(1, 'primer');
  pon(3, 'tercer');
  pon(7, 'setima', 'setimo');
  pon(11, 'undecima', 'undecimo', 'onceava', 'onceavo', 'decima primera', 'decimo primero', 'decimoprimera', 'decimoprimero');
  pon(12, 'duodecima', 'duodecimo', 'doceava', 'doceavo', 'decima segunda', 'decimo segundo', 'decimosegunda', 'decimosegundo');
  for (const [d, raiz] of Object.entries(ORDINALES_DECENA)) {
    const decena = Number(d) * 10;
    ord(decena, raiz);
    for (let i = 1; i <= 9; i++) {
      if (decena === 10 && i <= 2) continue;
      const u = ORDINALES_UNIDAD[i];
      for (const g of ['a', 'o']) {
        pon(decena + i, `${raiz}${g} ${u}${g}`, `${raiz}${g}${u}${g}`);
      }
    }
  }
  return m;
}

const NUMEROS_EN_PALABRAS = numerosEnPalabras();
const PALABRAS_DE_NUMERO = [...NUMEROS_EN_PALABRAS.keys()].sort((a, b) => b.length - a.length).map((p) => p.replace(/ /g, '\\s+')).join('|');

/** Todas las formas de escribir una vía (con más de una letra) y los conectores de una esquina. */
const ANTES_DE_UN_NUMERO = [
  ...new Set(VIAS.flatMap((v) => v.formas).filter((f) => f.length > 1)),
  'con', 'x', 'y', 'por', 'esquina', 'esq', 'entre', 'la',
]
  .sort((a, b) => b.length - a.length)
  .map((f) => f.replace(/ /g, '\\.?\\s+'))
  .join('|');

function palabrasANumeros(t: string): string {
  return t.replace(
    new RegExp(`\\b((?:${ANTES_DE_UN_NUMERO})\\.?\\s+)(${PALABRAS_DE_NUMERO})\\b(?!\\s+de\\b)`, 'g'),
    (_todo, antes: string, palabras: string) => `${antes}${NUMEROS_EN_PALABRAS.get(palabras.replace(/\s+/g, ' ')) ?? palabras}`,
  );
}

/*
 * La vía mal escrita (07/12/2026): «caye 12 # 10-20», «kaye», «carrra»,
 * «diagnal», «trasnversal». Por WhatsApp el asistente copia la dirección tal
 * cual, y con la vía mal escrita no se leía nada: la carrera salía «sin
 * ubicar» aunque la dirección estuviera completa.
 *
 * Se compara por cómo suena («y» = «ll», «k» = «c», «v» = «b», «z» = «s»,
 * letras repetidas = una) y se perdona una letra en «calle» y dos en las
 * demás. Con cuidado, porque una palabra cualquiera no es una vía:
 *
 *  - tiene que seguirle el número y, detrás, algo de una dirección («#»,
 *    «no», otro número, un guion, «con»): «casa 12» o «cada 15 minutos» no
 *    cambian;
 *  - si se parece igual a dos vías («care 12»), no se adivina;
 *  - las palabras de un conjunto (casa, lote, torre, bloque…) nunca.
 */
const SONIDO_DE_VIA: Array<{ tipo: TipoDeVia; clave: string; perdona: number }> = [
  { tipo: 'calle', clave: 'cale', perdona: 1 },
  { tipo: 'carrera', clave: 'carera', perdona: 2 },
  { tipo: 'diagonal', clave: 'diagonal', perdona: 2 },
  { tipo: 'transversal', clave: 'transbersal', perdona: 2 },
];
const NUNCA_ES_VIA = new Set([
  'casa', 'casas', 'cada', 'caja', 'cama', 'carro', 'carros', 'cancha', 'canal', 'clase', 'cable', 'cuadra', 'cuadras', 'cerca', 'celda', 'caseta', 'capilla',
  'lote', 'local', 'torre', 'bloque', 'etapa', 'piso', 'manzana', 'apto', 'interior', 'sector', 'portal', 'zona', 'unidad', 'oficina', 'edificio', 'conjunto',
  'como', 'con', 'entre', 'hasta', 'desde', 'tengo', 'tiene', 'taxi', 'taxis', 'dias', 'dia', 'dos', 'tres', 'cuatro', 'cinco', 'diez', 'doce', 'trece', 'casi',
  'total', 'tarde', 'calma', 'carga', 'carta', 'cita', 'cel', 'celular', 'km', 'kilometro', 'ruta', 'bus', 'tel', 'telefono', 'tienda', 'terminal', 'tramo', 'cruce',
]);
const FORMAS_DE_VIA = new Set(VIAS.flatMap((v) => v.formas));

function sonido(palabra: string): string {
  return palabra.replace(/k/g, 'c').replace(/y/g, 'll').replace(/v/g, 'b').replace(/z/g, 's').replace(/(.)\1+/g, '$1');
}

/** Cuántas letras hay que cambiar, quitar, poner o cruzar para pasar de una palabra a otra. */
function letrasDeDiferencia(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array<number>(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const costo = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + costo);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
    }
  }
  return d[a.length]![b.length]!;
}

function viasMalEscritas(t: string): string {
  return t.replace(
    /(^|[^a-z0-9])([a-z]{3,13})(\.?\s*)(?=\d{1,3}\s*[a-h]?(?:\s*bis)?\s*(?:#|-|\d|(?:n|no|nro|num|numero|con|x|y|esq|esquina|entre)\b))/g,
    (todo: string, antes: string, palabra: string) => {
      if (FORMAS_DE_VIA.has(palabra) || NUNCA_ES_VIA.has(palabra) || NUMEROS_EN_PALABRAS.has(palabra)) return todo;
      const s = sonido(palabra);
      const parecidas = SONIDO_DE_VIA.filter((v) => v.clave[0] === s[0] && letrasDeDiferencia(s, v.clave) <= v.perdona);
      return parecidas.length === 1 ? `${antes}${parecidas[0]!.tipo} ` : todo;
    },
  );
}

/*
 * Las formas en que llegan las direcciones copiadas de Google Maps o del
 * programa de despacho anterior (15/12/2026). De 26.430 carreras reales,
 * 2.180 estaban completas pero escritas así, y no se leían:
 *
 *  - el sur en medio: «Cra. 18 # 4 SUR-14», «carrera 14A 7 sur 45»;
 *  - el cruce y la puerta juntos: «Cra. 14 #1721» es «# 17-21», «Cl. 16
 *    #936» es «# 9-36». Con tres cifras, una es del cruce: la puerta casi
 *    siempre lleva dos;
 *  - la esquina sin el «con»: «carrera 11 2A esquina», «Carrera 13 # 2A»;
 *  - la vía de letra y número sin el «#»: «carrera 10A2 41A 13».
 *
 * Trabaja sobre el texto ya normalizado.
 */
const VIA_ESCRITA = `(${TIPOS})\\s+\\d{1,3}(?!\\d)(?:\\s?[a-h](?:[1-3a-h](?=\\s*(?:#|con\\b|bis\\b|sur\\b)))?(?![a-z0-9]))?(?:\\s*bis\\b)?(?:\\s*[a-h](?![a-z0-9]))?(?:\\s+(?:sur|este|norte|oeste)\\b)?`;
const CRUCE_ESCRITO = '\\d{1,3}(?!\\d)(?:\\s?[a-h](?![a-z0-9]))?(?:\\s*bis\\b)?(?:\\s*[a-h](?![a-z0-9]))?';
/** Detrás de un número, estas palabras dicen que NO es la otra vía: «calle 5 2 pasajeros». */
const CUENTA_OTRA_COSA =
  '(?:con|x|y|entre|por|a|al|o|bis|sur|este|norte|oeste|piso|pisos|casa|casas|cuadra|cuadras|minuto|minutos|min|hora|horas|am|pm|persona|personas|pasajero|pasajeros|taxi|taxis|carro|carros|movil|moviles|maleta|maletas|metro|metros|mts|mt|m|km|apto|apartamento|torre|bloque|interior|local|etapa|manzana|lote|nino|ninos|adulto|adultos|de)';

/**
 * Las formas de partir un cruce y una puerta que vienen pegados (15/12/2026),
 * la más probable primero: «712» es 7-12, pero «212» puede ser 2-12 o 21-2.
 * Cuál existe lo dicen las puertas del DANE: de 22.000 combinaciones, solo 87
 * valen de las dos formas. Con dos cifras, solo si no hay una vía con ese
 * número: «76» es 7-6, «14» es la carrera 14.
 */
function separarPegados(n: string): Array<[number, number]> {
  const en = (cifras: number): Array<[number, number]> => {
    const [cruce, puerta] = [n.slice(0, cifras), n.slice(cifras)];
    if (!puerta || puerta.length > 3 || /^0\d\d/.test(puerta) || Number(cruce) < 1 || Number(cruce) > CRUCE_MAS_ALTO) return [];
    return [[Number(cruce), Number(puerta)]];
  };
  if (n.length === 2) return Number(n) > CRUCE_MAS_ALTO ? en(1) : [];
  return n.length === 3 ? [...en(1), ...en(2)] : [...en(2), ...en(1)];
}

/** Lo que cruza una transversal o una diagonal en las placas de Sogamoso; `QUE_CRUZA` solo tiene la cuadrícula. */
const CRUZA_LA_INCLINADA: Partial<Record<TipoDeVia, TipoDeVia>> = { transversal: 'calle', diagonal: 'carrera' };

function formasDeOtrosProgramas(texto: string, lectura: 0 | 1): string {
  const via = VIA_ESCRITA;
  let t = texto;
  // «Carrera 10A 2 42A 12» trae tres números: el 2 es de la vía, la 10A2.
  t = t.replace(new RegExp(`(\\b(?:${TIPOS})\\s+\\d{1,3})\\s?([a-h])\\s?([1-3])\\s+(?=\\d{1,3}(?:\\s?[a-h])?[\\s-]+\\d{1,3}(?![\\d-]))`, 'g'), '$1$2$3 ');
  t = t.replace(new RegExp(`(\\b(?:${TIPOS})\\s+\\d{1,3}[a-h][1-3])\\s+(?=\\d{1,3}(?:\\s?[a-h])?[\\s-]+\\d{1,3}\\b)`, 'g'), '$1 # ');
  // El sur en medio de la placa pasa al final, que es donde lo lee la placa.
  t = t.replace(new RegExp(`(\\b${via})\\s*#?\\s*(${CRUCE_ESCRITO})\\s+sur\\s*(?:-\\s*)?(\\d{1,3})(?![\\d-])(?:\\s+sur\\b)?`, 'g'), '$1 # $3-$4 sur');
  /*
   * El cruce y la puerta juntos: «# 1721», «carrera 17 1188». Con dos o tres
   * cifras y sin «#», solo si ahí termina la dirección («carrera 14 712,
   * Sogamoso»), para no leer «calle 5 200 metros».
   */
  t = t.replace(new RegExp(`(\\b${via})\\s*(?:#\\s*(\\d{2,5})|\\s(\\d{4,5})|\\s(\\d{2,3})(?=\\s*(?:$|[,;])))(?![\\d-])(?!\\s*-)`, 'g'), (todo: string, v: string, _tipo: string, a?: string, b?: string, c?: string) => {
    const partes = separarPegados((a ?? b ?? c)!)[lectura];
    return partes ? `${v} # ${partes[0]}-${partes[1]}` : todo;
  });
  // «Calle 30 transversal 26 17»: la esquina de la 30 con la transversal 26. Como
  // «# 26-17» saldría a la carrera 26, que es otra y queda a 3 km.
  t = t.replace(new RegExp(`(\\b${via})\\s+(transversal|diagonal)\\s+(${CRUCE_ESCRITO})[\\s-]+\\d{1,3}(?![\\d-])(?!\\s*-)`, 'g'), '$1 con $3 $4,');
  // La puerta detrás de un cruce con letra o con sur: «calle 2 sur 10a15», «carrera 11 5s75».
  t = t.replace(new RegExp(`(\\b${via})\\s+(\\d{1,2})([a-h])(\\d{1,3})(?=\\s*(?:$|[,;]))`, 'g'), '$1 # $3$4-$5');
  t = t.replace(new RegExp(`(\\b${via})\\s+(\\d{1,2})\\s+sur\\s+(\\d{1,3})(?=\\s*(?:$|[,;]))`, 'g'), '$1 # $3-$4 sur');
  // La esquina sin el «con». Si el segundo número lleva «sur», la otra vía se nombra entera para no perderlo.
  t = t.replace(
    new RegExp(`(\\b${via})\\s*(?:#\\s*|\\s)(${CRUCE_ESCRITO})(\\s+sur\\b)?(?=\\s*(?:$|[,.;])|\\s+(?!${CUENTA_OTRA_COSA}\\b)[a-z]{2,})`, 'g'),
    (todo: string, v: string, tipo: string, cruce: string, sur?: string) => {
      const inclinada = CRUZA_LA_INCLINADA[tipo as TipoDeVia];
      const otra = QUE_CRUZA[tipo as TipoDeVia] ?? inclinada;
      if (!otra || Number.parseInt(cruce, 10) === 0) return todo;
      if (inclinada) return `${v} con ${otra} ${cruce}${sur ? ' sur' : ''},`;
      return sur ? `${v} con ${otra} ${cruce} sur,` : `${v} con ${cruce}`;
    },
  );
  return t;
}
/** La calle de número más alto de Sogamoso es la 68: con más, las dos primeras cifras no son el cruce. */
const CRUCE_MAS_ALTO = 68;

/**
 * La dirección con las abreviaturas en palabras completas, en minúsculas y
 * sin tildes: «Kra. 11 N° 14 – 20» → «carrera 11 # 14-20».
 */
export function normalizarDireccion(texto: string, lectura: 0 | 1 = 0): string {
  let t = sinTildes(texto).toLowerCase();

  // Guiones largos.
  t = t.replace(/[‐-―−]/g, '-');

  /*
   * El número ordinal en cifras (05/12/2026): «Carrera 7ª», «10ª A», «10ma»,
   * «1ra», «2da», «3er». Es el mismo número: la marca se quita. «13a» no se
   * toca, porque ahí la «a» es la letra de la vía. «N.º» y «N°» son el signo
   * de número y van aparte, más abajo.
   */
  t = t.replace(/(\d)\s*ª/g, '$1 ');
  t = t.replace(/(\d)[º°](?=\s*[a-h]?\s*(?:$|[^a-z0-9]|bis|sur|este|con|y|x))/g, '$1 ');
  t = t.replace(/\b(\d{1,2})(?:er|ro|ra|do|da|to|ta|mo|ma|vo|va|no|na)\b/g, '$1');

  // Los números escritos en palabras, a cifras. Dos pasadas: en «calle
  // trece con decima» el «con» de la segunda queda libre tras la primera.
  t = palabrasANumeros(t);
  t = palabrasANumeros(t);
  /*
   * «16-17Sur» (05/12/2026): el sur pegado al número se perdía, y la casa
   * caía en la calle 16 del norte, a 4 km.
   */
  t = t.replace(/(\d)(sur|este|norte|oeste)\b/g, '$1 $2');
  /*
   * Lo mismo con la letra o el «bis» de por medio (15/12/2026): «calle 2Bsur»,
   * «calle 22Bbis», «calle 1ABIS SUR», y la «s» sola detrás de la letra:
   * «calle 6Cs # 15-41» es la 6C Sur. «##» es un «#» repetido.
   */
  t = t.replace(/(\d\s?[a-h]?)bis(?=[\s#,.-]|$|sur\b)/g, '$1 bis ');
  t = t.replace(/(\d[a-h]|\bbis)\s?(sur|este)\b/g, '$1 $2');
  t = t.replace(/(\d[a-h]?)s(?=\s*(?:#|-|,|$|\d))/g, '$1 sur');
  // «Carrera 2Bs # 8-32 # 8»: el cruce repetido al final sobra.
  t = t.replace(/(#\s*(\d{1,3}[a-h]?)\s*-\s*\d{1,4})\s*#\s*\2(?![\da-z-])/g, '$1');
  t = t.replace(/#(?:\s*#)+/g, '#');

  // «guion» dicho en palabras y «nmro»: «calle 49 numero 12a guion 79».
  t = t.replace(/(\d\s*[a-h]?)\s+guion\s+(?=\d)/g, '$1-');
  t = t.replace(/\b(?:nmro|nmero|numer|numro)\b\.?/g, 'numero');
  t = viasMalEscritas(t);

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

  /*
   * La letra de la vía con guion o la «S» de sur (05/12/2026): «calle 13-a
   * # 10-25» es la 13A; «Calle 22 S # 4-10» es la 22 Sur.
   */
  t = t.replace(new RegExp(`\\b((?:${TIPOS})\\s+\\d{1,3})\\s*-\\s*([a-h])\\b(?!\\s*-?\\s*\\d)`, 'g'), '$1$2');
  t = t.replace(new RegExp(`\\b((?:${TIPOS})\\s+\\d{1,3}(?:\\s*[a-h](?![a-z]))?(?:\\s*bis)?)\\s+s\\b(?=\\s*(?:$|[#,.;-]|\\d|con\\b|n\\b|no\\b))`, 'g'), '$1 sur');

  // El signo de número, solo detrás del número de la vía: «carrera 11 No 14»,
  // «11a N° 14», «11 nro. 14». «Manzana N 4» no lleva vía delante y no cambia.
  t = t.replace(new RegExp(`((?:${TIPOS})\\s+\\d{1,3}(?:\\s*[a-h](?![a-z]))?(?:\\s*bis)?(?:\\s*[a-h](?![a-z]))?(?:\\s+(?:sur|este|norte|oeste))?)\\s*(?:n\\s*\\.?\\s*[°º]|nro|num|numero|no|n)\\s*\\.?\\s*(?=\\d)`, 'g'), '$1 # ');
  t = t.replace(/[°º]/g, ' ');
  // La letra del cruce pegada a la puerta (07/12/2026): «calle 49 12a79» es «12a-79».
  t = t.replace(new RegExp(`(\\b(?:${TIPOS})\\s+\\d{1,3}(?!\\d)(?:\\s*[a-h](?![a-z0-9]))?(?:\\s*#\\s*|\\s+)\\d{1,3}[a-h])(\\d{1,4})\\b`, 'g'), '$1-$2');

  // Una esquina: «calle 12 x carrera 10», «cl 12 y kr 10», «calle 12 & carrera 10».
  t = t.replace(new RegExp(`\\s*(?:\\bx\\b|\\by\\b|&|\\bcon\\b|\\bpor\\b|\\besquina(?:\\s+con)?\\b|\\besq\\b\\.?(?:\\s+con)?)\\s*(?=(?:${TIPOS})\\s+\\d)`, 'g'), ' con ');

  /*
   * Y con la otra vía solo por su número (05/12/2026): «calle 13 x 10»,
   * «calle 13 y 10», «calle 13 por la 10», «calle 13 esquina con 10». Solo
   * justo detrás de una vía: el «y» de «entre 13 y 14» no cambia.
   */
  t = t.replace(
    new RegExp(`(\\b(?:${TIPOS})\\s+\\d{1,3}(?:\\s*[a-h](?![a-z]))?(?:\\s*bis)?(?:\\s*[a-h](?![a-z]))?(?:\\s+(?:sur|este|norte|oeste))?)\\s*(?:\\bx\\b|\\by\\b|&|\\bpor\\b|\\besquina(?:\\s+con)?\\b|\\besq\\b\\.?(?:\\s+con)?)\\s*(?:la\\s+)?(?=\\d)`, 'g'),
    '$1 con ',
  );
  /*
   * Dos vías seguidas, sin nada entre ellas, son una esquina: «calle 13
   * carrera 10», «cl13 k10». Con número de puerta detrás no: «calle 13
   * carrera 10 # 5-20» no se lee como esquina.
   */
  t = t.replace(
    new RegExp(`(\\b(?:${TIPOS})\\s+\\d{1,3}(?:\\s*[a-h](?![a-z]))?(?:\\s*bis)?(?:\\s*[a-h](?![a-z]))?(?:\\s+(?:sur|este|norte|oeste))?)\\s+(?=(?:${TIPOS})\\s+\\d{1,3}(?:\\s*[a-h](?![a-z]))?(?:\\s*bis)?(?:\\s+(?:sur|este))?\\s*(?:$|[,.;]|\\s+[a-z]))`, 'g'),
    '$1 con ',
  );

  // «14 - 20» → «14-20» y «#14» → «# 14».
  t = t.replace(/(\d[a-z]?)\s*-\s*(?=\d)/g, '$1-');
  t = t.replace(/\s*#\s*/g, ' # ');
  t = formasDeOtrosProgramas(t.replace(/\s+/g, ' ').trim(), lectura);

  return t.replace(/\s+/g, ' ').trim();
}

/*
 * Una vía: tipo, número (sin partirlo: «11» nunca es «1» + «1»), letra, «bis»
 * y sur o este. El punto cardinal solo cuenta si va antes del «#» o al final:
 * en «Cra 11 # 14-20 este es el portón», «este» no es el oriente.
 */
const CARDINAL_DE_VIA = '(?:\\s+(sur|este|norte|oeste)(?=\\s*(?:$|[,.;#\\d-]|con\\b)))?';
/*
 * La letra puede llevar una segunda letra o un número pegado (05/12/2026):
 * en Sogamoso hay «Carrera 11A1», «Carrera 10ª A2» y «Calle 2AD». Solo si
 * detrás viene el «#», «con», «bis», sur/este o el final: en «calle 13a1-25»
 * el 1 es la vía que cruza, no parte de la letra.
 */
const LETRA_DE_VIA = '([a-h](?:[1-3a-h](?=\\s*(?:#|$|[,.;]|con\\b|bis\\b|sur\\b|este\\b)))?)(?![a-z])';
const VIA = `(${TIPOS})\\s+(\\d{1,3})(?!\\d)(?:\\s*${LETRA_DE_VIA})?(?:\\s*(bis)\\b)?(?:\\s*([a-h])(?![a-z]))?${CARDINAL_DE_VIA}`;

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
  const leida = leerNormalizada(normalizarDireccion(texto));
  // Con el cruce y la puerta pegados puede haber otra forma de partirlos.
  const otra = leida?.puerta !== undefined ? leerNormalizada(normalizarDireccion(texto, 1)) : null;
  return leida && otra?.puerta !== undefined && otra.nucleo !== leida.nucleo ? { ...leida, otraLectura: otra } : leida;
}

function leerNormalizada(t: string): DireccionLeida | null {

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
    `\\b${VIA}\\s*(?:#|-)?\\s*(\\d{1,3})(?!\\d)(?:\\s*([a-h])(?![a-z]))?(?:\\s*(bis)\\b)?\\s*(?:-|\\s)\\s*(\\d{1,4})(?!\\d)(?:\\s*,?\\s*(sur\\b|este(?=\\s*(?:$|[,.;]))))?`,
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
  const entre = new RegExp(`\\b${VIA}\\s+entre\\s+(?:la\\s+)?(?:(${TIPOS})\\s+)?(\\d{1,3})(?!\\d)(?:\\s*([a-h])(?![a-z]))?\\s+(?:y|con)\\s+`).exec(t);
  if (entre) {
    const via = viaDe(entre, 1);
    const tipo = (entre[7] as TipoDeVia | undefined) ?? QUE_CRUZA[via.tipo];
    if (tipo) return esquinaDe(via, { tipo, numero: Number(entre[8]), ...(entre[9] ? { letra: entre[9] } : {}) });
  }

  // Esquina: «calle 12 con carrera 10».
  const esquina = new RegExp(`\\b${VIA}\\s+con\\s+${VIA}`).exec(t);
  if (esquina) return esquinaDe(viaDe(esquina, 1), viaDe(esquina, 7));

  // «Calle 12 con 10»: la otra vía sin nombre es la que cruza.
  const conNumero = new RegExp(`\\b${VIA}\\s+con\\s+(?:la\\s+)?(\\d{1,3})(?!\\d)(?:\\s*([a-h])(?![a-z]))?(?:\\s*(bis)\\b)?(?!\\s*-)`).exec(t);
  if (conNumero) {
    const via = viaDe(conNumero, 1);
    const otra = { numero: Number(conNumero[7]), ...(conNumero[8] ? { letra: conNumero[8] } : {}), ...(conNumero[9] ? { bis: true } : {}) };
    const tipo = QUE_CRUZA[via.tipo];
    if (tipo) return { ...esquinaDe(via, { tipo, ...otra }), esquinaSupuesta: true };
    // «Diagonal 3 con 2»: no se sabe qué vía la cruza; ver leerEsquinaAbierta.
  }
  return null;
}

/**
 * Una diagonal, transversal o avenida con la otra vía solo por su número
 * (05/12/2026): «diagonal 3 con 2». `leerDireccion` no la lee, para que
 * Google no adivine el tipo; el callejero busca qué vía número 2 cruza la
 * diagonal 3 y solo la ubica si hay una sola.
 */
export function leerEsquinaAbierta(texto: string): { via: ViaLeida; otra: NumeroDeVia } | null {
  const t = normalizarDireccion(texto);
  if (new RegExp(`\\b${VIA}\\s+con\\s+${VIA}`).test(t)) return null;
  const m = new RegExp(`\\b${VIA}\\s+con\\s+(?:la\\s+)?(\\d{1,3})(?!\\d)(?:\\s*([a-h])(?![a-z]))?(?:\\s*(bis)\\b)?(?!\\s*-)`).exec(t);
  if (!m) return null;
  const via = viaDe(m, 1);
  if (QUE_CRUZA[via.tipo]) return null;
  return { via, otra: { numero: Number(m[7]), ...(m[8] ? { letra: m[8] } : {}), ...(m[9] ? { bis: true } : {}) } };
}

/** Una vía nombrada solo por su número: «13», «10a», «17 bis». */
export interface NumeroDeVia {
  numero: number;
  letra?: string;
  bis?: boolean;
}

/**
 * Una dirección que no dice si es calle o carrera (05/12/2026): «la 13 con
 * 10», «13 x 10», «13 # 10-25». Por teléfono se dice así a menudo. No se
 * adivina: el callejero prueba las dos lecturas («calle 13 con carrera 10» y
 * «carrera 13 con calle 10») y solo si existe una de las dos se ubica; si
 * existen las dos, hay que preguntar cuál es.
 */
export function leerSinTipoDeVia(
  texto: string,
): { forma: 'esquina'; a: NumeroDeVia; b: NumeroDeVia } | { forma: 'placa'; a: NumeroDeVia; cruce: NumeroDeVia; puerta: number } | null {
  const t = normalizarDireccion(texto);
  // Si nombra una vía, no es este caso.
  if (new RegExp(`\\b(?:${TIPOS})\\s+\\d`).test(t)) return null;
  // «Torre 3 con 2», «manzana 4 y 5»: números de otra cosa, no de vías.
  const NUM = `${NO_ES_VIA_DESPUES_DE}(\\d{1,3})(?!\\d)(?:\\s*([a-h])(?![a-z]))?(?:\\s*(bis)\\b)?`;
  const de = (m: RegExpExecArray, i: number): NumeroDeVia => ({
    numero: Number(m[i]),
    ...(m[i + 1] ? { letra: m[i + 1] } : {}),
    ...(m[i + 2] ? { bis: true } : {}),
  });
  const placa = new RegExp(`(?:^|\\s)(?:(?:en|de)\\s+)?(?:la\\s+)?${NUM}\\s*#\\s*${NUM}\\s*-\\s*(\\d{1,4})(?!\\d)`).exec(t);
  if (placa) return { forma: 'placa', a: de(placa, 1), cruce: de(placa, 4), puerta: Number(placa[7]) };
  // «Entre 13 y 14» sin la vía no dice en qué vía queda.
  const esquina = /\bentre\b/.test(t) ? null : new RegExp(
    `(?:^|\\s)(?:(?:en|de)\\s+)?(?:la\\s+)?${NUM}\\s+(?:con|x|y|por|esquina(?:\\s+con)?|&)\\s+(?:la\\s+)?${NUM}(?!\\s*[-#\\d])(?!\\s+de\\b)`,
  ).exec(t);
  if (esquina) return { forma: 'esquina', a: de(esquina, 1), b: de(esquina, 4) };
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
  return new RegExp(`\\b(?:${TIPOS})\\s+\\d`).test(t) || /\d\s*#\s*\d/.test(t) || leerSinTipoDeVia(texto) !== null;
}
