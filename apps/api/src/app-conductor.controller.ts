import { Controller, Get, Header, Headers } from '@nestjs/common';
import { loadEnv } from './config/env';

/** Lo que la app del conductor necesita para saber si hay una versión más nueva. */
export interface VersionDeLaApp {
  /** Nulo: la oficina no ha publicado ninguna, la app no avisa de nada. */
  versionCode: number | null;
  versionName: string | null;
  /** De dónde se descarga el APK. Siempre HTTPS. */
  url: string | null;
  /** Por debajo de esta, la app no deja abrir turno hasta actualizar. */
  minVersionCode: number | null;
}

/**
 * La versión publicada sale del entorno: no hay tienda que lo sepa, porque la
 * app se instala desde un APK que entrega la empresa.
 *
 * Sin número de versión o sin enlace no se anuncia nada: un aviso de
 * «actualiza» que no lleva a ningún lado es peor que no avisar.
 */
export function versionPublicada(env: {
  APP_ANDROID_VERSION_CODE?: number;
  APP_ANDROID_VERSION_NAME?: string;
  APP_ANDROID_URL?: string;
}): VersionDeLaApp {
  if (!env.APP_ANDROID_VERSION_CODE || !env.APP_ANDROID_URL) {
    return { versionCode: null, versionName: null, url: null, minVersionCode: null };
  }
  return {
    versionCode: env.APP_ANDROID_VERSION_CODE,
    versionName: env.APP_ANDROID_VERSION_NAME ?? null,
    url: env.APP_ANDROID_URL,
    // Decisión de la empresa (03/12/2026): cada versión publicada es
    // obligatoria, para que todos usen las mejoras. La mínima es la publicada.
    minVersionCode: env.APP_ANDROID_VERSION_CODE,
  };
}

/**
 * La indicación para las apps de antes de la 0.9.3 (13/12/2026).
 *
 * En la 0.9.0, «Actualizar» abre Play Store, donde la app todavía no está, y
 * se queda en «Reintentar». Esa versión no se puede cambiar, pero sí pinta en
 * su aviso el nombre de la versión que le da el servidor: ahí va dónde tocar.
 * Su único enlace a una página nuestra es «Política de privacidad», que ofrece
 * la descarga en Android. Desde la 0.9.3 la app dice su versión
 * (`x-app-version`) y recibe el nombre limpio. Quitar cuando nadie siga en la
 * 0.9.0.
 */
export const INDICACION_PARA_APPS_VIEJAS =
  'Si «Actualizar» abre Play Store y no deja, baja hasta el final de esta pantalla y toca «Política de privacidad»';

export function versionParaLaApp(publicada: VersionDeLaApp, versionDeLaApp: string | undefined): VersionDeLaApp {
  if (versionDeLaApp || !publicada.versionName) return publicada;
  return { ...publicada, versionName: `${publicada.versionName}. ${INDICACION_PARA_APPS_VIEJAS}` };
}

/**
 * Pública a propósito: la app la consulta también antes de entrar, y no dice
 * nada que no se vea instalando el APK.
 */
@Controller('v1/app')
export class AppConductorController {
  private readonly version = versionPublicada(loadEnv());

  @Get('conductor-android')
  @Header('cache-control', 'public, max-age=300')
  // La respuesta cambia según la versión que diga la app.
  @Header('vary', 'x-app-version')
  conductorAndroid(@Headers('x-app-version') versionDeLaApp?: string): VersionDeLaApp {
    return versionParaLaApp(this.version, versionDeLaApp);
  }
}
