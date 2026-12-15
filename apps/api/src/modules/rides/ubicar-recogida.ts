import { haversineKm, tieneNomenclatura, type NivelDeRecogida, type Point } from '@tax/shared';
import type { DireccionResuelta, MotivoGeocodificacion } from '../pricing/geocoding.service';

/**
 * Dónde queda una recogida escrita, sin ubicación compartida (02/12/2026).
 *
 * Es UNA sola función para las dos rutas —crear la carrera y corregirle la
 * dirección—, a propósito: antes cada una tenía su copia del orden entre
 * Google y el catálogo, y bastaba arreglar una para que la otra quedara
 * distinta.
 *
 * Hay dos ayudas, y quién manda depende de cómo lo dijo el cliente:
 *
 *  - SIN nomenclatura («frente a la terminal»): primero el catálogo de
 *    lugares, que sabe cómo nombra la gente los sitios; si no reconoce
 *    ninguno, Google.
 *  - CON nomenclatura («Calle 25 #18-40, frente al hospital»): primero
 *    Google. Si da la puerta exacta, esa es. Si da un punto APROXIMADO (una
 *    puerta calculada entre dos números, o la casa puesta entre dos
 *    esquinas), se mira el catálogo: el sitio que la oficina marcó a mano es
 *    más preciso que un cálculo, y gana —pero solo si queda cerca de ese
 *    punto—. Antes Google ganaba siempre, aunque su punto fuera aproximado.
 *    Si Google no la ubica, queda el catálogo, como antes.
 *
 * El uso del lugar se cuenta una sola vez y solo si el lugar es el que ubica
 * la carrera. La vista previa del panel no pasa por aquí: no mira el
 * catálogo, a propósito.
 */

/**
 * Hasta qué distancia del punto aproximado de Google un lugar del catálogo
 * le gana. Cuatro cuadras: lo que puede errar una puerta calculada, y poco
 * para que una palabra genérica del catálogo («centro», «el parque») le
 * quite la carrera a una dirección bien ubicada al otro lado del municipio.
 */
export const CERCA_DEL_PUNTO_DE_GOOGLE_M = 400;

/** La coma y la vía que Google pone detrás del nombre de un sitio. */
const LA_VIA_DETRAS = /,\s*(?:carrera|calle|cra|cl|cll|kra|kr|diagonal|dg|transversal|tv|avenida|av)\b/i;

export interface RecogidaUbicada {
  point: Point;
  source: 'catalogo' | 'geocodificada';
  /** Lo que se entendió: el nombre del lugar o la dirección de Google. */
  direccion: string;
  /**
   * Qué tanto se le cree al punto (11/12/2026). Un lugar del catálogo lo
   * marcó la oficina a mano: verificada. Una dirección trae el nivel que le
   * dieron el DANE y el mapa de calles; lo de Google, confiable si dio el
   * sitio exacto y aproximada si no.
   */
  nivel: NivelDeRecogida;
  /**
   * El punto vale solo para este cliente («mi casa», aprendida de sus
   * recogidas): que él quede bien ubicado no dice nada de esas mismas
   * palabras escritas por otra persona.
   */
  delCliente?: boolean;
}

export interface AyudasParaUbicar {
  /** La dirección según Google (`GeocodingService.resolverConMotivo`). */
  google: (texto: string) => Promise<{ resuelta: DireccionResuelta | null; motivo: MotivoGeocodificacion }>;
  /** El lugar del catálogo que nombra el texto, SIN contarle el uso. */
  lugar: (texto: string) => Promise<{ id: string; name: string; point: Point } | null>;
  /** Cuenta el uso del lugar que ubicó la carrera. */
  contarUso: (placeId: string) => Promise<void>;
}

export async function ubicarRecogida(
  texto: string,
  referencia: string | undefined | null,
  ayudas: AyudasParaUbicar,
): Promise<{ hallazgo: RecogidaUbicada | null; motivoDeGoogle?: MotivoGeocodificacion }> {
  // La referencia también cuenta: es donde el cliente suele nombrar el lugar.
  const elLugar = () => ayudas.lugar([texto, referencia].filter(Boolean).join('. '));
  const conElLugar = async (lugar: { id: string; name: string; point: Point }): Promise<RecogidaUbicada> => {
    await ayudas.contarUso(lugar.id);
    return { point: lugar.point, source: 'catalogo', direccion: lugar.name, nivel: 'verificada' };
  };
  const conGoogle = (hallada: DireccionResuelta): RecogidaUbicada => ({
    point: hallada.point,
    source: 'geocodificada',
    direccion: hallada.formatted,
    nivel: hallada.nivel ?? (hallada.exacta ? 'confiable' : 'aproximada'),
  });

  if (!tieneNomenclatura(texto)) {
    const lugar = await elLugar();
    if (lugar) return { hallazgo: await conElLugar(lugar) };
    const { resuelta, motivo } = await ayudas.google(texto);
    return { hallazgo: resuelta ? conGoogle(resuelta) : null, motivoDeGoogle: motivo };
  }

  const { resuelta, motivo } = await ayudas.google(texto);
  if (resuelta?.exacta) return { hallazgo: conGoogle(resuelta), motivoDeGoogle: motivo };

  const lugar = await elLugar();
  /*
   * La dirección no se ubicó y solo queda el lugar que nombra: es una ayuda,
   * no la puerta. «Aproximada» desde el 15/12/2026: antes decía «verificada»
   * y la dirección nunca llegaba a la lista de la oficina.
   */
  /*
   * «Terminal de Transportes, Carrera 17, Sogamoso»: lo que nombra es el
   * sitio, y la vía sin número solo lo acompaña. Ahí sí es el lugar marcado.
   */
  const elSitio = !resuelta && texto.split(LA_VIA_DETRAS)[0]!;
  if (elSitio && elSitio !== texto && !tieneNomenclatura(elSitio)) {
    const nombrado = await ayudas.lugar(elSitio);
    if (nombrado) return { hallazgo: await conElLugar(nombrado), motivoDeGoogle: motivo };
  }
  if (!resuelta) return { hallazgo: lugar ? { ...(await conElLugar(lugar)), nivel: 'aproximada' } : null, motivoDeGoogle: motivo };

  const cerca = lugar !== null && haversineKm(lugar.point, resuelta.point) * 1000 <= CERCA_DEL_PUNTO_DE_GOOGLE_M;
  return { hallazgo: cerca ? await conElLugar(lugar) : conGoogle(resuelta), motivoDeGoogle: motivo };
}
