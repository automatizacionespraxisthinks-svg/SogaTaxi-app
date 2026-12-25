import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

/**
 * La firma de la versión final sale de `keystore.properties`, que NO va en
 * git (ver README, «Firmar la versión final»). Sin ese archivo el proyecto
 * compila igual y la versión final queda sin firmar.
 */
val firma = Properties().apply {
    val archivo = rootProject.file("keystore.properties")
    if (archivo.exists()) archivo.inputStream().use { load(it) }
}
val hayFirma = listOf("storeFile", "storePassword", "keyAlias", "keyPassword")
    .all { !firma.getProperty(it).isNullOrBlank() }

android {
    namespace = "co.sogataxi.conductor"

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
        applicationId = "co.sogataxi.conductor"
        // Android 8.0: cubre prácticamente todos los celulares de la flota y
        // es el mínimo de los canales de notificación.
        minSdk = 26
        targetSdk = 36
        // Sube en cada paquete que se manda a Play Store: es el número que la
        // app compara con el de la API (APP_ANDROID_PLAY_VERSION_CODE) para
        // avisar que hay una versión nueva.
        versionCode = 26
        versionName = "0.9.5"
    }

    buildTypes {
        debug {
            // Se conserva el de la fase 0 para que la app de prueba ya
            // instalado se actualice en su lugar y no quede una segunda app.
            applicationIdSuffix = ".fase0"
            // La API de desarrollo en la red local; se puede cambiar en el acceso.
            buildConfigField("String", "API_BASE", "\"http://192.168.1.3:3000\"")
            buildConfigField("boolean", "API_EDITABLE", "true")
        }
        release {
            if (hayFirma) signingConfig = signingConfigs.getByName("release")
            // Código reducido y ofuscado (24/12/2026): quita lo que no se usa de
            // las librerías y hace más difícil modificar la app. Las reglas que
            // hacen falta están en `proguard-rules.pro`.
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            // El dominio de producción de la API de SogaTaxi (25/11/2026). Solo
            // HTTPS: la versión final no permite tráfico en texto plano.
            buildConfigField("String", "API_BASE", "\"https://api.sogataxi.praxisia.org\"")
            buildConfigField("boolean", "API_EDITABLE", "false")
        }
        /*
         * La final, pero contra la API de desarrollo (24/12/2026): el mismo
         * código reducido, para probar en el emulador que R8 no quitó nada que
         * haga falta. No se publica: lleva la firma y el nombre de la de prueba.
         */
        create("ensayo") {
            initWith(getByName("release"))
            applicationIdSuffix = ".fase0"
            signingConfig = signingConfigs.getByName("debug")
            matchingFallbacks += "release"
            buildConfigField("String", "API_BASE", "\"http://localhost:3000\"")
            buildConfigField("boolean", "API_EDITABLE", "true")
        }
    }
    // Deja hablar por HTTP con la API de desarrollo, como la de depuración.
    sourceSets.getByName("ensayo").res.srcDir("src/debug/res")

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
    buildFeatures {
        compose = true
        buildConfig = true
    }
}

dependencies {
    // El código común: sesión, cola, API, motor del turno y las pantallas.
    implementation(project(":shared"))

    implementation("androidx.core:core-ktx:1.15.0")

    // Ubicación de Google Play Services: la que mejor sostiene el GPS con la
    // pantalla apagada y combina GPS, wifi y celdas.
    implementation("com.google.android.gms:play-services-location:21.3.0")

    // El mismo socket que usa la PWA (namespace /rt de socket.io 4).
    implementation("io.socket:socket.io-client:2.1.1")
    // El socket trae okhttp 3.12.12 y okio 1.15.0, con fallas conocidas
    // (CVE-2021-0341, CVE-2023-3635). Se fuerzan las corregidas (24/12/2026).
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("com.squareup.okio:okio:3.9.1")
}
