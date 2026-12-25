package co.sogataxi.conductor

import kotlinx.serialization.json.JsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Lo que comparten Android y iPhone y se puede comprobar sin teléfono:
 * enlaces de mapas, lectura del JSON de la API y de lo guardado por la app
 * Android anterior, distancias y formatos.
 */
class ComunTest {
    private fun objeto(texto: String) = analizarJson(texto) as JsonObject

    /* ------------------------------------------------------------- mapas */

    @Test
    fun aceptaSoloEnlacesDeMapasConocidos() {
        assertNotNull(Mapas.enlaceValido("https://maps.app.goo.gl/abc123"))
        assertNotNull(Mapas.enlaceValido("https://www.google.com/maps/place/x"))
        assertNotNull(Mapas.enlaceValido(" https://waze.com/ul?ll=5.7,-72.9 "))
        assertNull(Mapas.enlaceValido("https://www.google.com/search?q=x"))
        assertNull(Mapas.enlaceValido("https://goo.gl/otra-cosa"))
        assertNull(Mapas.enlaceValido("https://malo.example/maps"))
        assertNull(Mapas.enlaceValido("javascript:alert(1)"))
        assertNull(Mapas.enlaceValido(null))
    }

    @Test
    fun unUsuarioDelanteNoDisfrazaElHost() {
        // El host real es malo.example; google.com es solo el «usuario».
        assertNull(Mapas.enlaceValido("https://www.google.com@malo.example/maps"))
        assertNull(Mapas.enlaceValido("https://www.google.com:443@malo.example/maps"))
        // Un enlace de mapas de verdad no trae puerto ni usuario.
        assertNull(Mapas.enlaceValido("https://www.google.com:443/maps/x"))
    }

    @Test
    fun unDominioParecidoNoEsDeGoogle() {
        assertNull(Mapas.enlaceValido("https://google.malo.example/maps"))
        assertNull(Mapas.enlaceValido("https://www.google.sitio.co/maps/x"))
        assertNull(Mapas.enlaceValido("https://maps.google.evil.com/x"))
        assertNull(Mapas.enlaceValido("https://maps.app.goo.gl\\@malo.example/x"))
        assertNull(Mapas.enlaceValido("https://www.google.com/maps\\malo"))
        assertNotNull(Mapas.enlaceValido("https://www.google.com.co/maps/place/x"))
        assertEquals("https://maps.google.com/?q=5.7,-72.9", Mapas.enlaceValido("http://maps.google.com/?q=5.7,-72.9"))
    }

    /* ------------------------------------------------------------- reloj */

    @Test
    fun conElRelojAdelantadoLaOfertaNoLlegaVencida() {
        try {
            // El teléfono va un minuto adelantado: la oficina dice las 12:00:00 y él, las 12:01:00.
            val telefono = ahoraMs()
            Reloj.medir(fecha = telefono - 60_500, antes = telefono - 200, despues = telefono + 200)
            assertEquals(-60_000, Reloj.desfaseMs)
            val venceEnLaOficina = kotlinx.datetime.Instant.fromEpochMilliseconds(telefono - 60_000 + 10_000)
            val oferta = OfertaDeCarrera.deJson(objeto("""{"rideId":"r1","code":"C-1","pickupText":"Plaza","expiresAt":"$venceEnLaOficina"}"""))
            assertEquals(telefono + 10_000, oferta.venceEn)
        } finally {
            Reloj.olvidar()
        }
    }

    @Test
    fun elRelojBienPuestoNoSeToca() {
        try {
            val ahora = ahoraMs()
            Reloj.medir(fecha = ahora - 900, antes = ahora - 100, despues = ahora)
            assertEquals(0, Reloj.desfaseMs)
            assertTrue(Reloj.medido)
            // Una respuesta que tardó demasiado no dice la hora.
            Reloj.medir(fecha = ahora - 90_000, antes = ahora - 20_000, despues = ahora)
            assertEquals(0, Reloj.desfaseMs)
        } finally {
            Reloj.olvidar()
        }
    }

    @Test
    fun unaRespuestaLentaNoDescuadraElReloj() {
        try {
            val ahora = ahoraMs()
            // Tardó 2,8 s y la hora se selló al final: parece 2 s adelantado, y no lo está.
            Reloj.medir(fecha = ahora, antes = ahora - 2_800, despues = ahora)
            assertEquals(0, Reloj.desfaseMs)
            // Con el reloj ya corregido, una lenta tampoco lo mueve; una rápida sí.
            Reloj.medir(fecha = ahora - 60_500, antes = ahora - 200, despues = ahora)
            val corregido = Reloj.desfaseMs
            Reloj.medir(fecha = ahora - 59_900, antes = ahora - 2_800, despues = ahora)
            assertEquals(corregido, Reloj.desfaseMs)
            Reloj.medir(fecha = ahora - 500, antes = ahora - 100, despues = ahora)
            assertEquals(0, Reloj.desfaseMs)
        } finally {
            Reloj.olvidar()
        }
    }

    @Test
    fun sinMedirElRelojValeLoQueLeQueda() {
        val antes = ahoraMs()
        val vence = Reloj.venceEn(hora = 5, restanMs = 9_000, siNoSeSabe = 1)
        assertTrue(vence - antes in 9_000L..9_500L)
        assertEquals(5, Reloj.venceEn(hora = 5, restanMs = null, siNoSeSabe = 1))
    }

    @Test
    fun loQueLeQuedaMandaSalvoUnMensajeAtrasado() {
        try {
            val ahora = ahoraMs()
            Reloj.medir(fecha = ahora - 500, antes = ahora - 100, despues = ahora)
            // Un desfase chico, que no se corrige, no le quita ni le pone segundos.
            assertTrue(Reloj.venceEn(hora = ahora + 8_100, restanMs = 10_000, siNoSeSabe = 1) - ahora in 10_000L..10_500L)
            assertTrue(Reloj.venceEn(hora = ahora + 11_900, restanMs = 10_000, siNoSeSabe = 1) - ahora in 10_000L..10_500L)
            // El mensaje se demoró seis segundos en la red: quedan cuatro.
            assertEquals(ahora + 4_000, Reloj.venceEn(hora = ahora + 4_000, restanMs = 10_000, siNoSeSabe = 1))
        } finally {
            Reloj.olvidar()
        }
    }

    @Test
    fun elResumenConElTurnoCerradoNoRevivelTurno() {
        val resumen = EstadoSesion(fase = Fase.RESUMEN, enLinea = true, turnoDesde = 100L)
        assertEquals(Fase.RESUMEN, resumen.faseDelTurno)
        assertEquals(Fase.FUERA_DE_TURNO, resumen.copy(turnoDesde = null).faseDelTurno)
        // Perder la señal después no lo reabre, ni en pantalla ni en lo guardado.
        val sinSenal = resumen.copy(turnoDesde = null, enLinea = false)
        assertEquals(Fase.FUERA_DE_TURNO, sinSenal.faseDelTurno)
        assertEquals("FUERA_DE_TURNO", sinSenal.aJson().texto("fase"))
    }

    @Test
    fun conPuntoVaAlMetroExacto() {
        val enlaces = Mapas.enlaces(Carrera("r1", "C-1", "Calle 12 # 10-20", lat = 5.7148, lng = -72.9279))!!
        assertEquals("https://www.google.com/maps/dir/?api=1&destination=5.7148,-72.9279&travelmode=driving", enlaces.maps)
        assertEquals("https://waze.com/ul?ll=5.7148,-72.9279&navigate=yes", enlaces.waze)
    }

    @Test
    fun sinPuntoBuscaLaDireccionConElPueblo() {
        val enlaces = Mapas.enlaces(Carrera("r1", "C-1", "Calle 12 # 10-20 "))!!
        assertEquals(
            "https://waze.com/ul?q=Calle+12+%23+10-20%2C+Sogamoso%2C+Boyac%C3%A1%2C+Colombia&navigate=yes",
            enlaces.waze,
        )
        assertNull(Mapas.enlaces(Carrera("r1", "C-1", "  ")))
    }

    /* -------------------------------------------------------------- JSON */

    @Test
    fun leeLaCarreraDeLaApi() {
        val carrera = Carrera.deJson(
            objeto(
                """{"id":"r1","code":"C-7","pickupText":"Plaza","pickupReference":null,
                   "pickupLat":5.71,"pickupLng":-72.92,"passengers":3,"pagoElectronico":true,
                   "startedAt":"2026-11-25T14:03:00.000Z","customerPhone":"3001234567","notes":""}""",
            ),
        )
        assertEquals("r1", carrera.rideId)
        assertNull(carrera.referencia)
        assertNull(carrera.notas)
        assertEquals(3, carrera.pasajeros)
        assertTrue(carrera.pagoElectronico)
        assertTrue(carrera.tienePunto)
        assertEquals(1795615380000, carrera.abordoDesde)
    }

    @Test
    fun unaCarreraSinUbicarNoTienePunto() {
        val carrera = Carrera.deJson(
            objeto("""{"id":"r1","pickupText":"Vereda","pickupSource":"sin_ubicar","pickupLat":5.71,"pickupLng":-72.92}"""),
        )
        assertFalse(carrera.tienePunto)
        assertEquals(1, carrera.pasajeros)
    }

    @Test
    fun elAvisoDePuntoAproximadoSaleSoloCuandoLoEs() {
        fun carrera(extra: String) = Carrera.deJson(objeto("""{"id":"r1","pickupText":"Cra 11 # 14-20","pickupLat":5.71,"pickupLng":-72.92$extra}"""))
        // La API nueva dice el nivel: una dirección escrita bien ubicada ya no es aproximada.
        assertFalse(carrera(""","pickupSource":"geocodificada","pickupNivel":"verificada"""").aproximado)
        assertFalse(carrera(""","pickupSource":"geocodificada","pickupNivel":"confiable"""").aproximado)
        assertTrue(carrera(""","pickupSource":"geocodificada","pickupNivel":"aproximada"""").aproximado)
        // Sin nivel (API anterior, o carrera vieja) vale la regla de antes.
        assertTrue(carrera(""","pickupSource":"geocodificada"""").aproximado)
        assertFalse(carrera(""","pickupSource":"compartida"""").aproximado)
        // Y lo guardado en el teléfono se vuelve a leer igual.
        val guardada = carrera(""","pickupSource":"geocodificada","pickupNivel":"aproximada"""")
        assertTrue(Carrera.deJson(guardada.aJson()).aproximado)
        val bienUbicada = carrera(""","pickupSource":"geocodificada","pickupNivel":"verificada"""")
        assertFalse(Carrera.deJson(bienUbicada.aJson()).aproximado)
    }

    @Test
    fun abreLoQueGuardoLaAppAndroidAnterior() {
        // Tal como lo escribía org.json: lo nulo no aparece.
        val guardado = objeto(
            """{"fase":"CARRERA","estadoCarrera":"DRIVER_ARRIVED","carrera":{"id":"r9","code":"C-9",
               "pickupText":"Cra 11","pagoElectronico":false,"passengers":1,"startedAtMs":1795615380000},
               "turnoDesde":1795610000000,"placa":"ABC123","carrerasHoy":4,"radioLlegada":150}""",
        )
        val estado = EstadoSesion.deJson(guardado)
        assertEquals(Fase.CARRERA, estado.fase)
        assertEquals(EstadoCarrera.DRIVER_ARRIVED, estado.estadoCarrera)
        assertEquals("r9", estado.carrera?.rideId)
        assertEquals(1795615380000, estado.carrera?.abordoDesde)
        assertEquals("ABC123", estado.placa)
        assertEquals(4, estado.carrerasHoy)
        assertNull(estado.minutosMinimos)
    }

    @Test
    fun elEstadoVaYVuelveIgual() {
        val estado = EstadoSesion(
            fase = Fase.CARRERA,
            estadoCarrera = EstadoCarrera.IN_PROGRESS,
            carrera = Carrera("r1", "C-1", "Plaza", referencia = "Casa azul", lat = 5.7, lng = -72.9, abordoDesde = 123L),
            turnoDesde = 100L,
            placa = "XYZ987",
            carrerasHoy = 2,
            minutosMinimos = 3,
        )
        val vuelta = EstadoSesion.deJson(objeto(estado.aJson().toString()))
        assertEquals(estado, vuelta)
        // El resumen no se guarda: al abrir de nuevo está disponible.
        assertEquals(Fase.DISPONIBLE, EstadoSesion.deJson(objeto(estado.copy(fase = Fase.RESUMEN).aJson().toString())).fase)
    }

    @Test
    fun ocupadoSeGuardaConSuHora() {
        val estado = EstadoSesion(fase = Fase.OCUPADO, turnoDesde = 100L, ocupadoDesde = 200L)
        assertEquals(estado, EstadoSesion.deJson(objeto(estado.aJson().toString())))
        assertEquals("12 min", ratoEnPalabras(0L, 12 * 60_000L + 5_000L))
        assertEquals("1 h 5 min", ratoEnPalabras(0L, 65 * 60_000L))
    }

    @Test
    fun buscandoSoloSiLaOficinaLoDice() {
        assertTrue(EstadoDeTurnos.deJson(objeto("{\"activos\":true,\"ubicado\":false}")).buscando)
        assertFalse(EstadoDeTurnos.deJson(objeto("{\"activos\":true,\"ubicado\":true}")).buscando)
        // Una oficina sin actualizar no manda el dato.
        assertFalse(EstadoDeTurnos.deJson(objeto("{\"activos\":true}")).buscando)
    }

    @Test
    fun unaOfertaSinFechaVenceEnUnRato() {
        val oferta = OfertaDeCarrera.deJson(
            objeto("""{"rideId":"r1","code":"C-1","pickupText":"Plaza","pickupReference":null,"distanceKm":1.25,"etaMinutes":4}"""),
        )
        assertNull(oferta.referencia)
        assertEquals(4, oferta.etaMin)
        assertTrue(oferta.venceEn > ahoraMs())
    }

    @Test
    fun loQueNoEsJsonNoTumbaNada() {
        assertNull(analizarJson(""))
        assertNull(analizarJson("<html>502 Bad Gateway</html>"))
    }

    /* -------------------------------------------------------- versión nueva */

    @Test
    fun avisaSoloSiLaPublicadaEsMasNueva() {
        val enlace = "https://conductor.sogataxi.co/app.apk"
        assertNull(Actualizacion.decidir(instalada = 3, publicada = 3, minima = null, nombre = null, enlace = enlace))
        assertNull(Actualizacion.decidir(instalada = 4, publicada = 3, minima = null, nombre = null, enlace = enlace))
        assertNull(Actualizacion.decidir(instalada = 3, publicada = null, minima = null, nombre = null, enlace = null))
        val nueva = Actualizacion.decidir(instalada = 3, publicada = 5, minima = null, nombre = "1.2.0", enlace = enlace)!!
        assertEquals(enlace, nueva.enlace)
        assertFalse(nueva.obligatoria)
    }

    @Test
    fun esObligatoriaPorDebajoDeLaMinima() {
        val enlace = "https://conductor.sogataxi.co/app.apk"
        assertTrue(Actualizacion.decidir(3, publicada = 5, minima = 4, nombre = null, enlace = enlace)!!.obligatoria)
        assertFalse(Actualizacion.decidir(4, publicada = 5, minima = 4, nombre = null, enlace = enlace)!!.obligatoria)
    }

    @Test
    fun soloAbreEnlacesWeb() {
        assertNull(Actualizacion.decidir(3, publicada = 5, minima = null, nombre = null, enlace = "intent://malo"))
        assertNull(Actualizacion.decidir(3, publicada = 5, minima = null, nombre = null, enlace = "file:///sdcard/x.apk"))
    }

    /* ------------------------------------------------- distancia y formato */

    @Test
    fun midePocosMetrosYVariosKilometros() {
        // Un milésimo de grado de latitud son unos 111 m.
        val cerca = metrosEntre(5.7148, -72.9279, 5.7158, -72.9279)
        assertTrue(cerca in 110f..112.5f, "fueron $cerca m")
        // De la plaza de Sogamoso a la de Paipa hay unos 21 km en línea recta.
        val lejos = metrosEntre(5.7148, -72.9279, 5.7797, -73.1175)
        assertTrue(lejos in 20_000f..23_000f, "fueron $lejos m")
        assertEquals(0f, metrosEntre(5.7, -72.9, 5.7, -72.9))
    }

    @Test
    fun formatos() {
        assertEquals("1,2", unDecimal(1.2))
        assertEquals("1,3", unDecimal(1.25))
        assertEquals("0,0", unDecimal(0.04))
        assertEquals("12,0", unDecimal(12.0))
        assertEquals("05", dosDigitos(5))
        assertEquals("59", dosDigitos(59))
    }

    @Test
    fun fechasDeLaApi() {
        assertEquals(1795615380000, instanteMs("2026-11-25T14:03:00.000Z"))
        assertNull(instanteMs("mañana"))
        assertNull(instanteMs(null))
    }

    /* ------------------------------------------------------------ turnos */

    @Test
    fun turnoDelConductorComoLoMandaLaApi() {
        val t = EstadoDeTurnos.deJson(
            objeto(
                """{"activos":true,"aqui":{"id":"b1","nombre":"El Sol"},
                "turno":{"colaId":"b1","cola":"El Sol","puesto":4,"de":6,"desde":"2026-12-11T15:00:00.000Z","conservaHasta":null},
                "colas":[{"id":"b1","nombre":"El Sol","tipo":"barrio","enCola":6,"serviciosHoy":9},
                         {"id":"b2","nombre":"Centro","tipo":"barrio","enCola":0,"serviciosHoy":2}],
                "esperaFueraMin":3,"sancionMin":30}""",
            ),
        )
        assertTrue(t.activos)
        assertEquals("El Sol", t.aqui?.nombre)
        assertEquals(6, t.aqui?.enCola)
        assertEquals(4, t.turno?.puesto)
        assertEquals(6, t.turno?.de)
        assertNull(t.turno?.conservaHasta)
        assertEquals(2, t.colas.size)
        assertEquals(30, t.sancionMin)
    }

    @Test
    fun sinTurnosLaAppQuedaComoSiempre() {
        // La oficina de hoy no manda nada: apagado, sin barrio y sin cola.
        val t = EstadoDeTurnos.deJson(objeto("{}"))
        assertFalse(t.activos)
        assertNull(t.aqui)
        assertNull(t.turno)
        assertTrue(t.colas.isEmpty())
    }

    @Test
    fun ofertaDeTurnoYOfertaCercana() {
        val base = """"rideId":"r1","code":"R-1","pickupText":"Calle 00 # 00-00","distanceKm":0.45,"etaMinutes":2,
            "expiresAt":"2026-12-11T15:00:10.000Z","offerId":"o1","firma":"f","wave":2"""
        val deTurno = OfertaDeCarrera.deJson(
            objeto("""{$base,"porTurnos":true,"barrio":"El Sol","aproximado":true,"turno":{"cola":"El Sol","puesto":1,"sancionMin":30}}"""),
        )
        assertTrue(deTurno.porTurnos)
        assertEquals("El Sol", deTurno.turno?.cola)
        assertEquals(30, deTurno.turno?.sancionMin)
        assertTrue(deTurno.aproximado)
        assertEquals("Tu turno. Carrera en El Sol, a 450 metros", fraseDeLaOferta(deTurno))

        val cercana = OfertaDeCarrera.deJson(objeto("""{$base,"porTurnos":true,"barrio":"La Florida","conservaPuesto":true}"""))
        assertNull(cercana.turno)
        assertTrue(cercana.conservaPuesto)
        assertEquals("Carrera en La Florida, a 450 metros", fraseDeLaOferta(cercana))

        // La oficina de hoy: sin nada de turnos, la oferta se pinta como siempre.
        val deHoy = OfertaDeCarrera.deJson(objeto("{$base}"))
        assertFalse(deHoy.porTurnos)
        assertNull(deHoy.barrio)
    }

    @Test
    fun distanciasParaLeerYParaDecir() {
        assertEquals("450 metros", distanciaEnPalabras(0.45))
        assertEquals("10 metros", distanciaEnPalabras(0.004))
        assertEquals("120 m", distanciaEnPalabras(0.12, corta = true))
        assertEquals("1,2 kilómetros", distanciaEnPalabras(1.2))
        assertEquals("1 kilómetro", distanciaEnPalabras(1.0))
        assertEquals("2,5 km", distanciaEnPalabras(2.5, corta = true))
    }
}
