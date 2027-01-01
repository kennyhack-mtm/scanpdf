package com.scanpdf.app

import android.Manifest
import android.annotation.SuppressLint
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebViewAssetLoader
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream

class MainActivity : AppCompatActivity() {

    private lateinit var rootContainer: FrameLayout
    private lateinit var webView: WebView
    private lateinit var capturesDir: File

    private var fileUploadCallback: ValueCallback<Array<Uri>>? = null
    private var pendingWebPermissionRequest: PermissionRequest? = null
    private var pendingNativeCameraMode: String? = null
    private var pendingSystemCameraRawFile: File? = null

    private val cameraPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        val nativeMode = pendingNativeCameraMode
        pendingNativeCameraMode = null
        if (nativeMode != null) {
            if (granted) {
                launchNativeCameraActivity(nativeMode)
            } else {
                deliverNativeCameraPayload(JSONObject().apply {
                    put("cancelled", true)
                    put("error", "permission_denied")
                })
                Toast.makeText(
                    this,
                    "Permiso de cámara denegado. Actívalo en Ajustes para escanear.",
                    Toast.LENGTH_LONG
                ).show()
            }
            return@registerForActivityResult
        }

        val req = pendingWebPermissionRequest
        pendingWebPermissionRequest = null
        if (req != null) {
            if (granted) {
                req.grant(req.resources)
            } else {
                req.deny()
                Toast.makeText(
                    this,
                    "Permiso de cámara denegado. Actívalo en Ajustes para escanear.",
                    Toast.LENGTH_LONG
                ).show()
            }
        }
    }

    private val nativeCameraLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        if (result.resultCode != RESULT_OK || result.data == null) {
            deliverNativeCameraPayload(JSONObject().apply { put("cancelled", true) })
            return@registerForActivityResult
        }

        val data = result.data!!
        val mode = data.getStringExtra(NativeCameraActivity.EXTRA_FINAL_MODE) ?: "single"
        val openGallery = data.getBooleanExtra(NativeCameraActivity.EXTRA_OPEN_GALLERY, false)
        if (openGallery) {
            deliverNativeCameraPayload(JSONObject().apply {
                put("openGallery", true)
                put("mode", mode)
            })
            return@registerForActivityResult
        }

        val fileNames = data.getStringArrayListExtra(NativeCameraActivity.EXTRA_CAPTURED_FILES) ?: arrayListOf()
        val urls = JSONArray()
        for (fn in fileNames) {
            urls.put("https://appassets.androidplatform.net/captures/$fn")
        }
        deliverNativeCameraPayload(JSONObject().apply {
            put("urls", urls)
            put("mode", mode)
        })
    }

    private val systemCameraLauncher = registerForActivityResult(
        ActivityResultContracts.TakePicture()
    ) { saved ->
        val raw = pendingSystemCameraRawFile
        pendingSystemCameraRawFile = null
        if (!saved || raw == null || !raw.exists() || raw.length() < 4096L) {
            raw?.delete()
            deliverNativeCameraPayload(JSONObject().apply { put("cancelled", true) })
            return@registerForActivityResult
        }
        Thread {
            val finalName = "cap_${System.currentTimeMillis()}.jpg"
            val finalFile = File(capturesDir, finalName)
            val ok = NativeCameraActivity.normalizeCapturedPhoto(raw, finalFile)
            raw.delete()
            runOnUiThread {
                if (!ok) {
                    deliverNativeCameraPayload(JSONObject().apply { put("cancelled", true) })
                } else {
                    val urls = JSONArray().apply {
                        put("https://appassets.androidplatform.net/captures/$finalName")
                    }
                    deliverNativeCameraPayload(JSONObject().apply {
                        put("urls", urls)
                        put("mode", "single")
                    })
                }
            }
        }.start()
    }

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val callback = fileUploadCallback
        fileUploadCallback = null
        if (callback == null) return@registerForActivityResult

        if (result.resultCode != RESULT_OK || result.data == null) {
            callback.onReceiveValue(null)
            return@registerForActivityResult
        }

        val data = result.data!!
        val uris = mutableListOf<Uri>()
        val clipData = data.clipData
        if (clipData != null) {
            for (i in 0 until clipData.itemCount) {
                clipData.getItemAt(i).uri?.let { uris.add(it) }
            }
        } else {
            data.data?.let { uris.add(it) }
        }
        callback.onReceiveValue(if (uris.isNotEmpty()) uris.toTypedArray() else null)
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        capturesDir = File(filesDir, NativeCameraActivity.CAPTURES_DIR_NAME).apply {
            if (!exists()) mkdirs()
            val cutoff = System.currentTimeMillis() - 2L * 60L * 60L * 1000L
            listFiles()?.forEach { f ->
                if (f.lastModified() < cutoff) f.delete()
            }
        }

        WindowCompat.setDecorFitsSystemWindows(window, false)
        @Suppress("DEPRECATION")
        window.statusBarColor = Color.TRANSPARENT
        @Suppress("DEPRECATION")
        window.navigationBarColor = Color.TRANSPARENT
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isNavigationBarContrastEnforced = false
        }

        rootContainer = FrameLayout(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.parseColor("#0D1117"))
        }

        webView = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.parseColor("#0D1117"))
        }

        rootContainer.addView(webView)
        setContentView(rootContainer)
        applySystemBarTheme(isDark = true)

        ViewCompat.setOnApplyWindowInsetsListener(rootContainer) { view, windowInsets ->
            val insets = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars()
                    or WindowInsetsCompat.Type.displayCutout()
                    or WindowInsetsCompat.Type.ime()
            )
            view.setPadding(insets.left, insets.top, insets.right, insets.bottom)
            WindowInsetsCompat.CONSUMED
        }
        ViewCompat.requestApplyInsets(rootContainer)

        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .addPathHandler("/captures/", WebViewAssetLoader.InternalStoragePathHandler(this, capturesDir))
            .build()

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = true
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            useWideViewPort = true
            loadWithOverviewMode = true
            builtInZoomControls = false
            displayZoomControls = false
        }

        webView.addJavascriptInterface(AndroidBridge(), "ScanPDFAndroid")

        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest
            ): WebResourceResponse? {
                return assetLoader.shouldInterceptRequest(request.url)
            }

            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest
            ): Boolean {
                val url = request.url.toString()
                if (url.startsWith("https://appassets.androidplatform.net/")) {
                    return false
                }
                return try {
                    startActivity(Intent(Intent.ACTION_VIEW, request.url))
                    true
                } catch (_: Exception) {
                    false
                }
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest) {
                runOnUiThread {
                    val needsCamera = request.resources.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)
                    if (!needsCamera) {
                        request.grant(request.resources)
                        return@runOnUiThread
                    }
                    val hasCamera = ContextCompat.checkSelfPermission(
                        this@MainActivity,
                        Manifest.permission.CAMERA
                    ) == PackageManager.PERMISSION_GRANTED
                    if (hasCamera) {
                        request.grant(request.resources)
                    } else {
                        pendingWebPermissionRequest?.deny()
                        pendingWebPermissionRequest = request
                        cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
                    }
                }
            }

            override fun onShowFileChooser(
                webView: WebView,
                filePathCallback: ValueCallback<Array<Uri>>,
                fileChooserParams: FileChooserParams
            ): Boolean {
                fileUploadCallback?.onReceiveValue(null)
                fileUploadCallback = filePathCallback
                val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "image/*"
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                }
                return try {
                    fileChooserLauncher.launch(Intent.createChooser(intent, "Seleccionar imágenes"))
                    true
                } catch (_: Exception) {
                    fileUploadCallback = null
                    false
                }
            }
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) {
                    webView.goBack()
                } else {
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                }
            }
        })

        webView.loadUrl("https://appassets.androidplatform.net/assets/index.html")
    }

    private fun launchNativeCameraActivity(mode: String) {
        val intent = Intent(this, NativeCameraActivity::class.java).apply {
            putExtra(NativeCameraActivity.EXTRA_INITIAL_MODE, mode)
        }
        nativeCameraLauncher.launch(intent)
    }

    private fun deliverNativeCameraPayload(payload: JSONObject) {
        val json = payload.toString()
        runOnUiThread {
            if (::webView.isInitialized) {
                webView.evaluateJavascript(
                    "window.__onScanPdfNativeCameraResult && window.__onScanPdfNativeCameraResult($json);",
                    null
                )
            }
        }
    }

    private fun applySystemBarTheme(isDark: Boolean) {
        val bgColor = Color.parseColor(if (isDark) "#0D1117" else "#F5F7FA")
        if (::rootContainer.isInitialized) {
            rootContainer.setBackgroundColor(bgColor)
        }
        if (::webView.isInitialized) {
            webView.setBackgroundColor(bgColor)
        }
        val insetsController = WindowInsetsControllerCompat(window, window.decorView)
        insetsController.isAppearanceLightStatusBars = !isDark
        insetsController.isAppearanceLightNavigationBars = !isDark
    }

    override fun onDestroy() {
        webView.destroy()
        super.onDestroy()
    }

    private fun sanitizeFileName(raw: String): String {
        val cleaned = raw.trim().replace(Regex("""[<>:"/\\|?*]+"""), "-")
        val base = if (cleaned.isNotEmpty()) cleaned else "ScanPDF"
        return if (base.endsWith(".pdf", ignoreCase = true)) base else "$base.pdf"
    }

    inner class AndroidBridge {
        @JavascriptInterface
        fun setDarkMode(isDark: Boolean) {
            runOnUiThread {
                applySystemBarTheme(isDark)
            }
        }

        @JavascriptInterface
        fun openNativeCamera(mode: String): Boolean {
            val safeMode = if (mode == "multi") "multi" else "single"
            runOnUiThread {
                val hasCamera = ContextCompat.checkSelfPermission(
                    this@MainActivity,
                    Manifest.permission.CAMERA
                ) == PackageManager.PERMISSION_GRANTED
                if (hasCamera) {
                    launchNativeCameraActivity(safeMode)
                } else {
                    pendingNativeCameraMode = safeMode
                    cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
                }
            }
            return true
        }

        @JavascriptInterface
        fun openSystemCamera(): Boolean {
            runOnUiThread {
                try {
                    val raw = File(capturesDir, "sys_${System.currentTimeMillis()}.jpg")
                    pendingSystemCameraRawFile = raw
                    val uri = FileProvider.getUriForFile(
                        this@MainActivity,
                        "$packageName.fileprovider",
                        raw
                    )
                    systemCameraLauncher.launch(uri)
                } catch (_: Exception) {
                    deliverNativeCameraPayload(JSONObject().apply { put("cancelled", true) })
                }
            }
            return true
        }

        @JavascriptInterface
        fun savePdf(base64Data: String, fileName: String): String {
            val safeName = sanitizeFileName(fileName)
            return try {
                val bytes = Base64.decode(base64Data, Base64.DEFAULT)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    val values = ContentValues().apply {
                        put(MediaStore.Downloads.DISPLAY_NAME, safeName)
                        put(MediaStore.Downloads.MIME_TYPE, "application/pdf")
                        put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/ScanPDF")
                        put(MediaStore.Downloads.IS_PENDING, 1)
                    }
                    val resolver = contentResolver
                    val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                        ?: return ""
                    resolver.openOutputStream(uri)?.use { it.write(bytes) }
                    values.clear()
                    values.put(MediaStore.Downloads.IS_PENDING, 0)
                    resolver.update(uri, values, null, null)
                } else {
                    @Suppress("DEPRECATION")
                    val dir = File(
                        Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS),
                        "ScanPDF"
                    )
                    if (!dir.exists()) dir.mkdirs()
                    val outFile = File(dir, safeName)
                    FileOutputStream(outFile).use { it.write(bytes) }
                }
                runOnUiThread {
                    Toast.makeText(
                        this@MainActivity,
                        "Guardado en Descargas/ScanPDF/$safeName",
                        Toast.LENGTH_LONG
                    ).show()
                }
                safeName
            } catch (e: Exception) {
                runOnUiThread {
                    Toast.makeText(
                        this@MainActivity,
                        "Error al guardar PDF: ${e.localizedMessage ?: "desconocido"}",
                        Toast.LENGTH_LONG
                    ).show()
                }
                ""
            }
        }

        @JavascriptInterface
        fun sharePdf(base64Data: String, fileName: String): Boolean {
            val safeName = sanitizeFileName(fileName)
            return try {
                val bytes = Base64.decode(base64Data, Base64.DEFAULT)
                val shareDir = File(cacheDir, "shared_pdfs")
                if (!shareDir.exists()) shareDir.mkdirs()
                val outFile = File(shareDir, safeName)
                FileOutputStream(outFile).use { it.write(bytes) }

                val contentUri = FileProvider.getUriForFile(
                    this@MainActivity,
                    "$packageName.fileprovider",
                    outFile
                )
                val shareIntent = Intent(Intent.ACTION_SEND).apply {
                    type = "application/pdf"
                    putExtra(Intent.EXTRA_STREAM, contentUri)
                    putExtra(Intent.EXTRA_SUBJECT, safeName)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                runOnUiThread {
                    startActivity(Intent.createChooser(shareIntent, "Compartir PDF"))
                }
                true
            } catch (e: Exception) {
                runOnUiThread {
                    Toast.makeText(
                        this@MainActivity,
                        "No se pudo compartir: ${e.localizedMessage ?: "error"}",
                        Toast.LENGTH_LONG
                    ).show()
                }
                false
            }
        }
    }
}
