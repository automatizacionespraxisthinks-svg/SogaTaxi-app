import type { Point } from './geo';

/**
 * El enlace de ubicación que manda el cliente por WhatsApp.
 *
 * Al compartir la ubicación, a n8n le llega un enlace de mapa
 * (`https://www.google.com/maps?q=5.7788146,-73.1092632`, o el que arme la
 * integración). La carrera lo guarda tal cual: el botón «Ir con Maps» del
 * conductor abre ese mismo enlace, y «Ir con Waze» el mismo punto, leído de
 * él (Waze no abre enlaces de Google).
 *
 * Solo se aceptan enlaces de servicios de mapas conocidos. El enlace lo abre
 * el teléfono del conductor, así que uno cualquiera —que llega desde un chat
 * con un desconocido— no puede pasar.
 */

/*
 * Los dominios de Google, uno por uno (24/12/2026): `google.` seguido de
 * cualquier cosa dejaba pasar `google.pagina-ajena.com`, que es de otro.
 */
const HOSTS_DE_MAPA = [
  /^(www\.|maps\.)?google\.(com|es|cl|co\.ve)$/,
  /^(www\.|maps\.)?google\.com\.(co|ec|pe|mx|ar|br)$/,
  /^maps\.app\.goo\.gl$/,
  /^goo\.gl$/,
  /^(www\.)?waze\.com$/,
  /^maps\.apple\.com$/,
  /^(www\.)?openstreetmap\.org$/,
];

/** El enlace, si es de un servicio de mapas; si no, nada. */
export function enlaceDeMapaValido(enlace: string | null | undefined): string | null {
  if (!enlace) return null;
  let url: URL;
  try {
    url = new URL(enlace.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  // Sin puerto raro ni usuario delante: ningún servicio de mapas los usa.
  if (url.port || url.username || url.password) return null;
  // Siempre cifrado, aunque el cliente lo haya mandado sin la «s».
  url.protocol = 'https:';
  const host = url.hostname.toLowerCase();
  if (!HOSTS_DE_MAPA.some((re) => re.test(host))) return null;
  // `google.com/algo` no es un mapa: tiene que ir por /maps, salvo en los
  // hosts que solo sirven mapas.
  if (/^(www\.)?google\./.test(host) && !url.pathname.startsWith('/maps')) return null;
  if (host === 'goo.gl' && !url.pathname.startsWith('/maps')) return null;
  return url.toString();
}

const LAT = '(-?\\d{1,2}\\.\\d{3,})';
const LNG = '(-?\\d{1,3}\\.\\d{3,})';
// Entre las dos: coma (o %2C) y, a veces, un espacio escrito como «+» o %20.
// Google comparte así las coordenadas buscadas: `5.7791,+-73.1133`.
const SEP = '\\s*(?:,|%2C)(?:\\s|\\+|%20)*';
const PATRONES = [
  // ?q=5.77,-73.10  ?query=  ?ll=  ?destination=  ?daddr=
  new RegExp(`[?&](?:q|query|ll|sll|destination|daddr|center)=(?:loc:)?(?:\\s|\\+|%20)*${LAT}${SEP}${LNG}`, 'i'),
  // /@5.77,-73.10,17z
  new RegExp(`@${LAT},${LNG}`),
  // !3d5.77!4d-73.10 (el punto marcado de un lugar de Google)
  new RegExp(`!3d${LAT}!4d${LNG}`),
  // geo:5.77,-73.10
  new RegExp(`geo:${LAT},${LNG}`, 'i'),
  // /maps/search/5.77,+-73.10 y /maps/place/5.77,-73.10: un pin soltado a mano
  new RegExp(`/maps/(?:search|place)/${LAT}${SEP}${LNG}`, 'i'),
];

/**
 * Las coordenadas que trae el enlace, o nada si no las trae (un enlace corto
 * de `maps.app.goo.gl` no las trae hasta que se abre).
 */
export function puntoDeEnlace(enlace: string | null | undefined): Point | null {
  if (!enlace) return null;
  // `!3d…!4d…` es el punto exacto; `@` es el centro de la vista, y va el
  // último porque solo dice qué se estaba mirando. Si vienen varios, manda
  // el primero de esta lista.
  const ordenados = [PATRONES[2]!, PATRONES[0]!, PATRONES[4]!, PATRONES[3]!, PATRONES[1]!];
  for (const re of ordenados) {
    const m = enlace.match(re);
    if (!m) continue;
    const lat = Number(m[1]);
    const lng = Number(m[2]);
    if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0)) {
      return { lat, lng };
    }
  }
  return null;
}
