import { describe, expect, it } from 'vitest';
import {
  AppConductorController,
  FICHA_DE_PLAY,
  INDICACION_PARA_APPS_VIEJAS,
  versionEnPlay,
  versionParaAppsViejas,
} from '../app-conductor.controller';

const NADA = { versionCode: null, versionName: null, url: null, minVersionCode: null };
const PUBLICADA = { APP_ANDROID_PLAY_VERSION_CODE: 26, APP_ANDROID_PLAY_VERSION_NAME: '0.9.5' };

describe('versión publicada de la app del conductor', () => {
  it('mientras Google no la publique no se anuncia nada, a nadie', () => {
    expect(versionEnPlay({})).toEqual(NADA);
    expect(versionParaAppsViejas(versionEnPlay({}))).toEqual(NADA);
  });

  it('la de Play va a su ficha y es obligatoria (03/12/2026)', () => {
    expect(versionEnPlay(PUBLICADA)).toEqual({ versionCode: 26, versionName: '0.9.5', url: FICHA_DE_PLAY, minVersionCode: 26 });
  });

  it('a quien instaló el archivo suelto se le dice que vaya a Play, sin bloquearle el turno (24/12/2026)', () => {
    const vieja = versionParaAppsViejas(versionEnPlay(PUBLICADA));
    expect(vieja.versionName).toBe(`0.9.5. ${INDICACION_PARA_APPS_VIEJAS}`);
    expect(vieja.versionCode).toBe(26);
    expect(vieja.minVersionCode).toBeNull();
  });

  it('sin nombre de versión, la indicación va sola', () => {
    expect(versionParaAppsViejas(versionEnPlay({ APP_ANDROID_PLAY_VERSION_CODE: 26 })).versionName).toBe(INDICACION_PARA_APPS_VIEJAS);
  });

  it('distingue una de otra por la tienda que dice la app', () => {
    const c = Object.assign(Object.create(AppConductorController.prototype) as object, { enPlay: versionEnPlay(PUBLICADA) }) as unknown as AppConductorController;
    expect(c.conductorAndroid('play').minVersionCode).toBe(26);
    expect(c.conductorAndroid(undefined).minVersionCode).toBeNull();
  });
});
