# Reglas de R8 (24/12/2026).
#
# Los números de línea se conservan: sin ellos, un error que llegue de un
# teléfono no se puede ubicar. El nombre del archivo sí se oculta.
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile

# okhttp y okio los buscan solo si están; en Android no hacen falta.
-dontwarn org.bouncycastle.jsse.**
-dontwarn org.conscrypt.**
-dontwarn org.openjsse.**
-dontwarn org.codehaus.mojo.animal_sniffer.*
