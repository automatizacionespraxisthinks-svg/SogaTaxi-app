import { Controller, Get, Header, Headers } from '@nestjs/common';
import { loadEnv } from './config/env';

/** Lo que la app del conductor necesita para saber si hay una versión más nueva. */
export interface VersionDeLaApp {
  /** Nulo: la oficina no ha publicado ninguna, la app no avisa de nada. */
  versionCode: number | null;
  versionName: string | null;
  /** La ficha en la tienda. */
  url: string | null;
  /** Por debajo de esta, la app no deja abrir turno hasta actualizar. */
  minVersionCode: number | null;
}

/** La única forma de instalar la app del conductor en Android (24/12/2026). */
export const FICHA_DE_PLAY = 'https://play.google.com/store/apps/details?id=co.sogataxi.conductor';

const NINGUNA: VersionDeLaApp = { versionCode: null, versionName: null, url: null, minVersionCode: null };

/**
 * La versión publicada en Play Store. Sale del entorno y se pone cuando Google
 * ya la publicó, no antes: revisa cada paquete durante horas o días, y exigir
 * una versión que la tienda todavía no tiene dejaría a todos sin abrir turno.
 */
export function versionEnPlay(env: { APP_ANDROID_PLAY_VERSION_CODE?: number; APP_ANDROID_PLAY_VERSION_NAME?: string }): VersionDeLaApp {
  const version = env.APP_ANDROID_PLAY_VERSION_CODE;
  if (!version) return NINGUNA;
  return {
    versionCode: version,
    versionName: env.APP_ANDROID_PLAY_VERSION_NAME ?? null,
    url: FICHA_DE_PLAY,
    // Decisión de la empresa (03/12/2026): cada versión publicada es
    // obligatoria, para que todos usen las mejoras. La mínima es la publicada.
    minVersionCode: version,
  };
}

/**
 * Para las copias que se instalaron con el archivo suelto, antes de Play Store
 * (24/12/2026). Su botón «Actualizar» intenta descargar un archivo que ya no
 * existe y no se puede cambiar, pero sí pintan el nombre de la versión que les
 * da el servidor: ahí va qué hacer. Y no se les exige: bloquearles el turno
 * con un botón que no sirve los dejaría sin trabajar.
 */
export const INDICACION_PARA_APPS_VIEJAS = 'Abre Play Store, busca «SOGATAXI Conductor» y toca «Instalar» o «Actualizar»';

export function versionParaAppsViejas(enPlay: VersionDeLaApp): VersionDeLaApp {
  if (!enPlay.versionCode) return enPlay;
  return {
    ...enPlay,
    versionName: enPlay.versionName ? `${enPlay.versionName}. ${INDICACION_PARA_APPS_VIEJAS}` : INDICACION_PARA_APPS_VIEJAS,
    minVersionCode: null,
  };
}

/**
 * Pública a propósito: la app la consulta también antes de entrar, y no dice
 * nada que no se vea en la tienda.
 */
@Controller('v1/app')
export class AppConductorController {
  private readonly enPlay = versionEnPlay(loadEnv());

  @Get('conductor-android')
  @Header('cache-control', 'public, max-age=300')
  // La respuesta cambia según la tienda que diga la app.
  @Header('vary', 'x-app-tienda')
  conductorAndroid(@Headers('x-app-tienda') tienda?: string): VersionDeLaApp {
    return tienda === 'play' ? this.enPlay : versionParaAppsViejas(this.enPlay);
  }
}
