package co.sogataxi.cliente

import com.google.androidbrowserhelper.locationdelegation.LocationDelegationExtraCommandHandler
import com.google.androidbrowserhelper.trusted.DelegationService

/**
 * Por aquí Chrome le pide a la aplicación lo que la página necesita: mostrar
 * los avisos del taxi con el ícono de SOGATAXI y leer la ubicación, solo
 * mientras está abierta. Los permisos los da la persona a esta aplicación.
 */
class ServicioDeLaPagina : DelegationService() {
    override fun onCreate() {
        super.onCreate()
        registerExtraCommandHandler(LocationDelegationExtraCommandHandler())
    }
}
