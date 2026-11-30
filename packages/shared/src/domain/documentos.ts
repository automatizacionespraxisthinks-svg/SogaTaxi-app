/**
 * Con cuántos días de anticipación se avisa un vencimiento cuando no se pasan
 * los plazos de «Qué se exige». Eran 30; la empresa los pidió a 15
 * (27/11/2026): con un mes el aviso llegaba tan temprano que se dejaba pasar.
 */
export const DIAS_DE_AVISO_DE_VENCIMIENTO = 15;

/**
 * Los documentos que un conductor necesita al día para trabajar (27/11/2026):
 * su licencia y, del carro que maneja, el SOAT y la revisión técnico-mecánica.
 *
 * Dos usos:
 *  - Avisarle al conductor al entrar a la aplicación: «Su SOAT vence en 8
 *    días», «Su licencia está vencida».
 *  - Si la empresa activa el bloqueo, no dejarle abrir turno ni ofrecerle
 *    carreras con alguno vencido.
 *
 * Una fecha vacía no bloquea ni avisa: a la carga inicial le faltan muchas, y
 * dejar por fuera a quien solo tiene el dato sin digitar sería injusto. Esas
 * se ven en «Avisos» y en la ficha, para completarlas.
 */

/** Los plazos de fábrica: con cuántos días de anticipación se recuerda. */
export const DIAS_DE_AVISO_POR_DEFECTO = [30, 15, 7, 1] as const;

/**
 * Un documento con su fecha, venga de donde venga: de su columna (los tres
 * de siempre) o de la lista que administra la oficina en «Qué se exige».
 */
export interface DocumentoConFecha {
  /** `licencia`, `soat`, `tarjeta_operacion`… */
  clave: string;
  nombre: string;
  /** `AAAA-MM-DD`; vacía no avisa ni bloquea. */
  fecha: string | null | undefined;
  /** Si entra a los recordatorios. */
  avisa: boolean;
  /** Si, vencido, impide trabajar. */
  bloquea: boolean;
  /** El carro, cuando el documento es del vehículo. */
  placa?: string;
  vehicleId?: string;
}

export interface AvisoDeDocumento {
  /** La clave del documento. Para los tres de siempre, la de antes. */
  clase: string;
  nombre: string;
  /** La placa del carro, para los documentos del vehículo. */
  placa?: string;
  vehicleId?: string;
  /** Si este documento, vencido, impide trabajar. */
  bloqueaAlVencer: boolean;
  /**
   * El plazo que está corriendo: el más corto de los configurados que ya se
   * alcanzó («faltando 7 días»); 0 si ya venció. Con él se sabe si ya se le
   * mostró este recordatorio o toca uno nuevo.
   */
  plazo: number;
  /** `AAAA-MM-DD`. */
  fecha: string;
  /** Días que faltan; negativo si ya venció. */
  dias: number;
  vencido: boolean;
  /** La frase lista para mostrarle al conductor. */
  texto: string;
}

export interface CarroConDocumentos {
  placa: string;
  soat: string | null;
  tecnomecanica: string | null;
}

const NOMBRE: Record<string, string> = {
  licencia: 'Su licencia de conducción',
  soat: 'El SOAT',
  tecnomecanica: 'La revisión técnico-mecánica',
};

const diasEntre = (hoy: string, fecha: string) =>
  Math.round((Date.parse(`${fecha}T00:00:00Z`) - Date.parse(`${hoy}T00:00:00Z`)) / 86_400_000);

const fechaEnPalabras = (fecha: string) =>
  new Date(`${fecha}T12:00:00Z`).toLocaleDateString('es-CO', { day: 'numeric', month: 'long', timeZone: 'UTC' });

/** Días que faltan para una fecha; negativo si ya pasó. */
export const diasParaVencer = diasEntre;

function aviso(documento: DocumentoConFecha, hoy: string, plazos: readonly number[]): AvisoDeDocumento | null {
  const { clave, fecha, placa } = documento;
  if (!fecha) return null;
  const dias = diasEntre(hoy, fecha);
  const vencido = dias < 0;
  // Vencido se dice siempre que bloquee, aunque no «avise»: es por lo que no
  // puede trabajar. Por vencer, solo si el documento tiene el aviso prendido.
  if (vencido ? !(documento.avisa || documento.bloquea) : !documento.avisa) return null;
  const ventana = Math.max(0, ...plazos);
  if (dias > ventana) return null;
  const plazo = vencido ? 0 : Math.min(...plazos.filter((p) => p >= dias));
  const que = `${NOMBRE[clave] ?? documento.nombre}${placa ? ` del carro ${placa}` : ''}`;
  const texto =
    dias < 0
      ? `${que} venció el ${fechaEnPalabras(fecha)}.`
      : dias === 0
        ? `${que} vence hoy.`
        : `${que} vence en ${dias} ${dias === 1 ? 'día' : 'días'} (${fechaEnPalabras(fecha)}).`;
  return {
    clase: clave,
    nombre: documento.nombre,
    placa,
    vehicleId: documento.vehicleId,
    bloqueaAlVencer: documento.bloquea,
    plazo,
    fecha,
    dias,
    vencido,
    texto,
  };
}

/**
 * Lo que está vencido o por vencer de una lista de documentos, lo vencido
 * primero. `plazos` son los días de anticipación configurados; el mayor es
 * la ventana desde la que se empieza a avisar.
 */
export function avisosDeLosDocumentos(
  hoy: string,
  documentos: DocumentoConFecha[],
  plazos: readonly number[] = DIAS_DE_AVISO_POR_DEFECTO,
): AvisoDeDocumento[] {
  const validos = plazos.filter((p) => Number.isInteger(p) && p >= 0);
  return documentos
    .map((d) => aviso(d, hoy, validos.length ? validos : DIAS_DE_AVISO_POR_DEFECTO))
    .filter((a): a is AvisoDeDocumento => a !== null)
    .sort((a, b) => a.dias - b.dias);
}

/**
 * Lo que está vencido o por vencer, lo vencido primero. `hoy` es la fecha en
 * Sogamoso (`AAAA-MM-DD`), no la del servidor.
 */
export function avisosDeDocumentos(
  hoy: string,
  licenciaVence: string | null | undefined,
  carros: CarroConDocumentos[],
): AvisoDeDocumento[] {
  const documentos: DocumentoConFecha[] = [
    { clave: 'licencia', nombre: 'Licencia de conducción', fecha: licenciaVence, avisa: true, bloquea: true },
  ];
  for (const carro of carros) {
    documentos.push(
      { clave: 'soat', nombre: 'SOAT', fecha: carro.soat, avisa: true, bloquea: true, placa: carro.placa },
      { clave: 'tecnomecanica', nombre: 'Técnico-mecánica', fecha: carro.tecnomecanica, avisa: true, bloquea: true, placa: carro.placa },
    );
  }
  // La forma de antes: los tres de siempre con un solo plazo.
  return avisosDeLosDocumentos(hoy, documentos, [DIAS_DE_AVISO_DE_VENCIMIENTO]);
}

/** Lo que le impide trabajar, en una frase; `null` si nada está vencido. */
export function documentosVencidos(avisos: AvisoDeDocumento[]): string | null {
  const vencidos = avisos.filter((a) => a.vencido && a.bloqueaAlVencer);
  if (vencidos.length === 0) return null;
  return vencidos.map((a) => a.texto).join(' ');
}
