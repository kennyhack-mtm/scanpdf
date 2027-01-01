=========================================================
  ScanPDF - Compilar APK (GitHub Actions o Android Studio)
=========================================================

OPCIÓN 1 (MÁS RÁPIDA - SIN INSTALAR ANDROID STUDIO):
Compilar el .APK automáticamente en la nube con GitHub Actions:

1. Descomprime ScanPDF-AndroidStudio.zip.
2. Crea un repositorio nuevo en GitHub (puede ser Privado o Público).
3. Sube TODO el contenido de dentro de la carpeta "ScanPDF-AndroidStudio"
   a la raíz del repositorio (incluida la carpeta oculta ".github").
   - Consejo: en macOS pulsa Cmd+Shift+. para ver la carpeta ".github",
     o súbelo con git / GitHub Desktop.
4. En tu repositorio de GitHub entra en la pestaña "Actions":
   verás ejecutarse "Compilar ScanPDF APK" automáticamente (~2 minutos).
5. Cuando termine con check verde:
   - Descarga "ScanPDF-Android.apk" directamente desde la sección "Releases"
     (panel derecho del repositorio) para instalarlo al instante en tu móvil,
   - O descárgalo desde "Artifacts -> ScanPDF-Android-APK" dentro de la
     ejecución en la pestaña "Actions".

---------------------------------------------------------

OPCIÓN 2 (LOCAL EN TU PC CON ANDROID STUDIO):

1. Descomprime ScanPDF-AndroidStudio.zip en una carpeta de tu ordenador.
2. Abre Android Studio -> "Open" -> selecciona la carpeta "ScanPDF-AndroidStudio".
3. Espera unos segundos a que Gradle termine de sincronizar automáticamente.
4. En el menú superior pulsa:
   Build -> Build App Bundle(s) / APK(s) -> Build APK(s)
5. Cuando termine, pulsa "locate" en la notificación (o abre:
   app/build/outputs/apk/debug/app-debug.apk) y pásalo a tu móvil Android.

---------------------------------------------------------
Qué incluye ya configurado:
- Permiso de cámara en tiempo real (WebViewAssetLoader en origen HTTPS seguro).
- Importación múltiple de fotos desde la galería del móvil.
- Guardado nativo de PDF directamente en Descargas/ScanPDF/.
- Botón nativo de Compartir PDF (WhatsApp, Gmail, Drive, etc.).
- Tema oscuro por defecto, icono de ScanPDF, recorte automático mejorado y cuadrícula de 3 columnas.
