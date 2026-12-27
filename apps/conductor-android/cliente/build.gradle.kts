import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

/*
 * La aplicación del cliente en Android (27/12/2026): abre a pantalla completa
 * la página publicada (`apps/cliente`), con el Chrome del teléfono. Aquí solo
 * va lo que la página no puede tener sola: el ícono, la entrada y los permisos
 * de ubicación y avisos a nombre de SOGATAXI. Vive en este proyecto para usar
 * el mismo Gradle y la misma clave de subida que la del conductor.
 */
val firma = Properties().apply {
    val archivo = rootProject.file("keystore.properties")
    if (archivo.exists()) archivo.inputStream().use { load(it) }
}
val hayFirma = listOf("storeFile", "storePassword", "keyAlias", "keyPassword")
    .all { !firma.getProperty(it).isNullOrBlank() }

android {
    namespace = "co.sogataxi.cliente"

    signingConfigs {
        if (hayFirma) {
            create("release") {
                storeFile = rootProject.file(firma.getProperty("storeFile"))
                storePassword = firma.getProperty("storePassword")
                keyAlias = firma.getProperty("keyAlias")
                keyPassword = firma.getProperty("keyPassword")
            }
        }
    }
    compileSdk = 36

    defaultConfig {
        applicationId = "co.sogataxi.cliente"
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "1.0.0"
    }

    /** La página que abre. Chrome solo quita su barra si esa página reconoce a esta app en `/.well-known/assetlinks.json`. */
    fun com.android.build.api.dsl.ApplicationBuildType.pagina(origen: String) {
        resValue("string", "pagina", "$origen/")
        val direccion = uri(origen)
        manifestPlaceholders["paginaEsquema"] = direccion.scheme
        manifestPlaceholders["paginaDominio"] = direccion.host
        resValue(
            "string",
            "asset_statements",
            "[{\\\"relation\\\":[\\\"delegate_permission/common.handle_all_urls\\\"],\\\"target\\\":{\\\"namespace\\\":\\\"web\\\",\\\"site\\\":\\\"$origen\\\"}}]",
        )
    }

    buildTypes {
        debug {
            applicationIdSuffix = ".prueba"
            // Por el cable: `adb reverse tcp:5175 tcp:5175`.
            pagina("http://localhost:5175")
        }
        release {
            if (hayFirma) signingConfig = signingConfigs.getByName("release")
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
            pagina("https://cliente.sogataxi.praxisia.org")
        }
        /* La final, con el código reducido, pero contra la página local: para el emulador. No se publica. */
        create("ensayo") {
            initWith(getByName("release"))
            applicationIdSuffix = ".prueba"
            signingConfig = signingConfigs.getByName("debug")
            matchingFallbacks += "release"
            pagina("http://localhost:5175")
        }
    }
    sourceSets.getByName("ensayo").res.srcDir("src/debug/res")

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    // Las piezas de Google para abrir una página propia como aplicación.
    implementation("com.google.androidbrowserhelper:androidbrowserhelper:2.8.0")
    // La ubicación con el permiso de la app, no el de Chrome.
    implementation("com.google.androidbrowserhelper:locationdelegation:1.1.2")
}
