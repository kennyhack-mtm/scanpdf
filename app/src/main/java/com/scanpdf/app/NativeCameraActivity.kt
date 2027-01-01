package com.scanpdf.app

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.DashPathEffect
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.hardware.camera2.CaptureRequest
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.Size
import android.util.TypedValue
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.Surface
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.OptIn
import androidx.appcompat.app.AppCompatActivity
import androidx.camera.camera2.interop.Camera2Interop
import androidx.camera.camera2.interop.ExperimentalCamera2Interop
import androidx.camera.core.Camera
import androidx.camera.core.CameraSelector
import androidx.camera.core.FocusMeteringAction
import androidx.camera.core.ImageCapture
import androidx.camera.core.ImageCaptureException
import androidx.camera.core.Preview
import androidx.camera.core.resolutionselector.AspectRatioStrategy
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.exifinterface.media.ExifInterface
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.math.max
import kotlin.math.min

/**
 * Native Android CameraX document scanner activity:
 * - Uses hardware Camera2 / CameraX pipeline directly (no WebView video lag)
 * - Continuous picture autofocus + Hardware OIS + high-quality edge sharpening
 * - Instant low-latency still capture (CAPTURE_MODE_MINIMIZE_LATENCY)
 * - Tap-to-focus with visual reticle + pinch-to-zoom + flash/torch
 * - Vertical DIN A4 framing guide + 1-tap fallback to Android System Camera app
 */
class NativeCameraActivity : AppCompatActivity() {

    companion object {
        const val EXTRA_INITIAL_MODE = "initial_mode"
        const val EXTRA_CAPTURED_FILES = "captured_files"
        const val EXTRA_FINAL_MODE = "final_mode"
        const val EXTRA_OPEN_GALLERY = "open_gallery"
        const val CAPTURES_DIR_NAME = "camera_captures"

        /**
         * Normalizes EXIF rotation and caps long side to 3600px (~10 MP) for crisp Medium/High PDF export
         * while keeping capture processing under ~80ms on Android.
         */
        fun normalizeCapturedPhoto(rawFile: File, outputFile: File, maxLongSide: Int = 3600): Boolean {
            return try {
                val exif = ExifInterface(rawFile.absolutePath)
                val orientation = exif.getAttributeInt(
                    ExifInterface.TAG_ORIENTATION,
                    ExifInterface.ORIENTATION_NORMAL
                )
                val rotationDegrees = when (orientation) {
                    ExifInterface.ORIENTATION_ROTATE_90 -> 90f
                    ExifInterface.ORIENTATION_ROTATE_180 -> 180f
                    ExifInterface.ORIENTATION_ROTATE_270 -> 270f
                    else -> 0f
                }

                val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                BitmapFactory.decodeFile(rawFile.absolutePath, bounds)
                val srcW = bounds.outWidth
                val srcH = bounds.outHeight
                if (srcW <= 0 || srcH <= 0) return false

                // Fast path: already upright and within target resolution -> copy directly
                if (rotationDegrees == 0f && max(srcW, srcH) <= maxLongSide) {
                    if (rawFile.absolutePath != outputFile.absolutePath) {
                        rawFile.copyTo(outputFile, overwrite = true)
                    }
                    return true
                }

                var sampleSize = 1
                while (max(srcW / sampleSize, srcH / sampleSize) > maxLongSide * 2) {
                    sampleSize *= 2
                }
                val decodeOpts = BitmapFactory.Options().apply {
                    inSampleSize = sampleSize
                    inPreferredConfig = Bitmap.Config.ARGB_8888
                }
                val decoded = BitmapFactory.decodeFile(rawFile.absolutePath, decodeOpts) ?: return false

                val longSide = max(decoded.width, decoded.height)
                val scale = if (longSide > maxLongSide) maxLongSide.toFloat() / longSide.toFloat() else 1f
                val matrix = Matrix().apply {
                    if (scale < 1f) postScale(scale, scale)
                    if (rotationDegrees != 0f) postRotate(rotationDegrees)
                }

                val transformed = if (!matrix.isIdentity) {
                    Bitmap.createBitmap(decoded, 0, 0, decoded.width, decoded.height, matrix, true)
                } else {
                    decoded
                }
                if (transformed !== decoded) {
                    decoded.recycle()
                }

                FileOutputStream(outputFile).use { fos ->
                    transformed.compress(Bitmap.CompressFormat.JPEG, 94, fos)
                }
                transformed.recycle()
                true
            } catch (_: Exception) {
                false
            }
        }
    }

    private lateinit var rootContainer: FrameLayout
    private lateinit var previewView: PreviewView
    private lateinit var a4GuideOverlay: A4GuideOverlayView
    private lateinit var focusRingView: View
    private lateinit var flashOverlayView: View
    private lateinit var statusCaption: TextView
    private lateinit var flashButton: TextView
    private lateinit var singleModeBtn: TextView
    private lateinit var multiModeBtn: TextView
    private lateinit var shutterOuter: FrameLayout
    private lateinit var shutterSpinner: ProgressBar
    private lateinit var doneButton: TextView

    private lateinit var cameraExecutor: ExecutorService
    private lateinit var capturesDir: File

    private var cameraProvider: ProcessCameraProvider? = null
    private var camera: Camera? = null
    private var imageCapture: ImageCapture? = null

    private var isMultiMode = false
    private var torchEnabled = false
    private var isCapturing = false
    private val capturedFileNames = ArrayList<String>()
    private var pendingSystemRawFile: File? = null

    private val systemCameraLauncher = registerForActivityResult(
        ActivityResultContracts.TakePicture()
    ) { saved ->
        val raw = pendingSystemRawFile
        pendingSystemRawFile = null
        if (!saved || raw == null || !raw.exists() || raw.length() < 4096L) {
            raw?.delete()
            startNativeCamera()
            return@registerForActivityResult
        }
        statusCaption.text = "Procesando foto..."
        cameraExecutor.execute {
            val finalName = "cap_${System.currentTimeMillis()}.jpg"
            val finalFile = File(capturesDir, finalName)
            val ok = normalizeCapturedPhoto(raw, finalFile)
            raw.delete()
            runOnUiThread {
                if (!ok) {
                    Toast.makeText(this, "No se pudo leer la foto capturada.", Toast.LENGTH_SHORT).show()
                    statusCaption.text = "Toca la pantalla para enfocar el texto"
                    return@runOnUiThread
                }
                capturedFileNames.add(finalName)
                if (!isMultiMode) {
                    finishWithCaptures()
                } else {
                    updateMultiUi()
                    statusCaption.text = "Página ${capturedFileNames.size} añadida · Lista siguiente"
                    startNativeCamera()
                }
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        WindowCompat.setDecorFitsSystemWindows(window, false)
        @Suppress("DEPRECATION")
        window.statusBarColor = Color.TRANSPARENT
        @Suppress("DEPRECATION")
        window.navigationBarColor = Color.TRANSPARENT
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isNavigationBarContrastEnforced = false
        }
        val insetsController = WindowInsetsControllerCompat(window, window.decorView)
        insetsController.isAppearanceLightStatusBars = false
        insetsController.isAppearanceLightNavigationBars = false

        isMultiMode = intent.getStringExtra(EXTRA_INITIAL_MODE) == "multi"
        capturesDir = File(filesDir, CAPTURES_DIR_NAME).apply {
            if (!exists()) mkdirs()
        }
        cameraExecutor = Executors.newSingleThreadExecutor()

        buildLayout()
        startNativeCamera()
    }

    private fun dp(value: Int): Int {
        return TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP,
            value.toFloat(),
            resources.displayMetrics
        ).toInt()
    }

    private fun pillBg(fillColor: Int, radiusDp: Int = 22, strokeColor: Int = 0, strokeDp: Int = 0): GradientDrawable {
        return GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dp(radiusDp).toFloat()
            setColor(fillColor)
            if (strokeColor != 0 && strokeDp > 0) {
                setStroke(dp(strokeDp), strokeColor)
            }
        }
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun buildLayout() {
        rootContainer = FrameLayout(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.parseColor("#0A0E12"))
        }

        val mainColumn = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        }

        // Top Bar
        val topBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.parseColor("#CC0A0E12"))
            setPadding(dp(14), dp(10), dp(14), dp(10))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            )
        }

        val closeBtn = TextView(this).apply {
            text = "✕"
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
            gravity = Gravity.CENTER
            background = pillBg(Color.parseColor("#26FFFFFF"), 22)
            layoutParams = LinearLayout.LayoutParams(dp(44), dp(44))
            setOnClickListener {
                setResult(RESULT_CANCELED)
                finish()
            }
        }

        val topSpacer = View(this).apply {
            layoutParams = LinearLayout.LayoutParams(0, 1, 1f)
        }

        flashButton = TextView(this).apply {
            text = "Flash"
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            setPadding(dp(14), 0, dp(14), 0)
            background = pillBg(Color.parseColor("#26FFFFFF"), 20)
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                dp(40)
            ).apply { marginEnd = dp(8) }
            setOnClickListener { toggleTorch() }
        }

        val systemCamBtn = TextView(this).apply {
            text = "Cámara Android"
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            setPadding(dp(14), 0, dp(14), 0)
            background = pillBg(Color.parseColor("#26FFFFFF"), 20)
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                dp(40)
            )
            setOnClickListener { launchSystemCameraFallback() }
        }

        topBar.addView(closeBtn)
        topBar.addView(topSpacer)
        topBar.addView(flashButton)
        topBar.addView(systemCamBtn)

        // Viewfinder Stage
        val stageFrame = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#06090C"))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                0,
                1f
            )
        }

        previewView = PreviewView(this).apply {
            implementationMode = PreviewView.ImplementationMode.PERFORMANCE
            scaleType = PreviewView.ScaleType.FIT_CENTER
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        }

        a4GuideOverlay = A4GuideOverlayView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        }

        focusRingView = View(this).apply {
            visibility = View.GONE
            background = pillBg(Color.TRANSPARENT, 12, Color.parseColor("#34D399"), 2)
            layoutParams = FrameLayout.LayoutParams(dp(64), dp(64))
        }

        flashOverlayView = View(this).apply {
            visibility = View.GONE
            setBackgroundColor(Color.parseColor("#B8FFFFFF"))
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        }

        statusCaption = TextView(this).apply {
            text = "Toca la pantalla para enfocar el texto"
            setTextColor(Color.parseColor("#F1F5F9"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            typeface = Typeface.create(Typeface.DEFAULT, Typeface.NORMAL)
            setPadding(dp(14), dp(7), dp(14), dp(7))
            background = pillBg(Color.parseColor("#A8000000"), 10)
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.TOP or Gravity.CENTER_HORIZONTAL
            ).apply { topMargin = dp(12) }
        }

        val scaleDetector = ScaleGestureDetector(
            this,
            object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
                override fun onScale(detector: ScaleGestureDetector): Boolean {
                    val cam = camera ?: return false
                    val currentRatio = cam.cameraInfo.zoomState.value?.zoomRatio ?: 1f
                    val minRatio = cam.cameraInfo.zoomState.value?.minZoomRatio ?: 1f
                    val maxRatio = min(4f, cam.cameraInfo.zoomState.value?.maxZoomRatio ?: 4f)
                    val target = (currentRatio * detector.scaleFactor).coerceIn(minRatio, maxRatio)
                    cam.cameraControl.setZoomRatio(target)
                    return true
                }
            }
        )

        previewView.setOnTouchListener { _, event ->
            scaleDetector.onTouchEvent(event)
            if (!scaleDetector.isInProgress && event.action == MotionEvent.ACTION_UP) {
                triggerTapToFocus(event.x, event.y)
            }
            true
        }

        stageFrame.addView(previewView)
        stageFrame.addView(a4GuideOverlay)
        stageFrame.addView(focusRingView)
        stageFrame.addView(statusCaption)
        stageFrame.addView(flashOverlayView)

        // Bottom Control Deck
        val bottomDeck = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setBackgroundColor(Color.parseColor("#0D1218"))
            setPadding(dp(16), dp(12), dp(16), dp(18))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            )
        }

        // Single vs Multi toggle
        val modeRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            background = pillBg(Color.parseColor("#18FFFFFF"), 12, Color.parseColor("#20FFFFFF"), 1)
            setPadding(dp(4), dp(4), dp(4), dp(4))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dp(14) }
        }

        singleModeBtn = TextView(this).apply {
            text = "1 página"
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            setPadding(dp(16), dp(8), dp(16), dp(8))
            setOnClickListener {
                isMultiMode = false
                updateMultiUi()
            }
        }

        multiModeBtn = TextView(this).apply {
            text = "Multi-página"
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            setPadding(dp(16), dp(8), dp(16), dp(8))
            setOnClickListener {
                isMultiMode = true
                updateMultiUi()
            }
        }

        modeRow.addView(singleModeBtn)
        modeRow.addView(multiModeBtn)

        // Action Row: Gallery | Shutter | Done (multi)
        val actionRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            )
        }

        val leftWrap = FrameLayout(this).apply {
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        val galleryBtn = TextView(this).apply {
            text = "Galería"
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            setPadding(dp(16), dp(12), dp(16), dp(12))
            background = pillBg(Color.parseColor("#1FFFFFFF"), 12)
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.START or Gravity.CENTER_VERTICAL
            )
            setOnClickListener {
                val res = Intent().apply {
                    putExtra(EXTRA_OPEN_GALLERY, true)
                    putExtra(EXTRA_FINAL_MODE, if (isMultiMode) "multi" else "single")
                }
                setResult(RESULT_OK, res)
                finish()
            }
        }
        leftWrap.addView(galleryBtn)

        val centerWrap = FrameLayout(this).apply {
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        shutterOuter = FrameLayout(this).apply {
            background = pillBg(Color.TRANSPARENT, 38, Color.parseColor("#66FFFFFF"), 3)
            layoutParams = FrameLayout.LayoutParams(dp(74), dp(74), Gravity.CENTER)
            setOnClickListener { capturePhotoFast() }
        }
        val shutterWhiteRing = View(this).apply {
            background = pillBg(Color.WHITE, 30)
            layoutParams = FrameLayout.LayoutParams(dp(58), dp(58), Gravity.CENTER)
        }
        val shutterInner = View(this).apply {
            background = pillBg(Color.parseColor("#0F9D7E"), 24)
            layoutParams = FrameLayout.LayoutParams(dp(46), dp(46), Gravity.CENTER)
        }
        shutterSpinner = ProgressBar(this).apply {
            visibility = View.GONE
            isIndeterminate = true
            layoutParams = FrameLayout.LayoutParams(dp(26), dp(26), Gravity.CENTER)
        }
        shutterOuter.addView(shutterWhiteRing)
        shutterOuter.addView(shutterInner)
        shutterOuter.addView(shutterSpinner)
        centerWrap.addView(shutterOuter)

        val rightWrap = FrameLayout(this).apply {
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        doneButton = TextView(this).apply {
            text = "0 págs"
            setTextColor(Color.parseColor("#94A3B8"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            setPadding(dp(16), dp(12), dp(16), dp(12))
            background = pillBg(Color.parseColor("#18FFFFFF"), 12)
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.END or Gravity.CENTER_VERTICAL
            )
            setOnClickListener {
                if (capturedFileNames.isNotEmpty()) {
                    finishWithCaptures()
                }
            }
        }
        rightWrap.addView(doneButton)

        actionRow.addView(leftWrap)
        actionRow.addView(centerWrap)
        actionRow.addView(rightWrap)

        bottomDeck.addView(modeRow)
        bottomDeck.addView(actionRow)

        mainColumn.addView(topBar)
        mainColumn.addView(stageFrame)
        mainColumn.addView(bottomDeck)

        rootContainer.addView(mainColumn)
        setContentView(rootContainer)

        ViewCompat.setOnApplyWindowInsetsListener(rootContainer) { view, windowInsets ->
            val insets = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            view.setPadding(insets.left, insets.top, insets.right, insets.bottom)
            WindowInsetsCompat.CONSUMED
        }
        ViewCompat.requestApplyInsets(rootContainer)

        updateMultiUi()
    }

    private fun updateMultiUi() {
        if (isMultiMode) {
            singleModeBtn.background = null
            singleModeBtn.setTextColor(Color.parseColor("#CBD5E1"))
            multiModeBtn.background = pillBg(Color.parseColor("#0F9D7E"), 9)
            multiModeBtn.setTextColor(Color.WHITE)
            doneButton.visibility = View.VISIBLE
            if (capturedFileNames.isNotEmpty()) {
                doneButton.text = "Listo (${capturedFileNames.size}) →"
                doneButton.background = pillBg(Color.parseColor("#0F9D7E"), 12)
                doneButton.setTextColor(Color.WHITE)
            } else {
                doneButton.text = "0 págs"
                doneButton.background = pillBg(Color.parseColor("#18FFFFFF"), 12)
                doneButton.setTextColor(Color.parseColor("#94A3B8"))
            }
        } else {
            singleModeBtn.background = pillBg(Color.parseColor("#0F9D7E"), 9)
            singleModeBtn.setTextColor(Color.WHITE)
            multiModeBtn.background = null
            multiModeBtn.setTextColor(Color.parseColor("#CBD5E1"))
            doneButton.visibility = if (capturedFileNames.isNotEmpty()) View.VISIBLE else View.INVISIBLE
        }
    }

    @OptIn(ExperimentalCamera2Interop::class)
    private fun startNativeCamera() {
        val future = ProcessCameraProvider.getInstance(this)
        future.addListener(
            {
                try {
                    val provider = future.get()
                    cameraProvider = provider

                    val resSelector = ResolutionSelector.Builder()
                        .setAspectRatioStrategy(AspectRatioStrategy.RATIO_4_3_FALLBACK_AUTO_STRATEGY)
                        .setResolutionStrategy(
                            ResolutionStrategy(
                                Size(3000, 4000),
                                ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER
                            )
                        )
                        .build()

                    val previewBuilder = Preview.Builder()
                        .setResolutionSelector(resSelector)
                    Camera2Interop.Extender(previewBuilder)
                        .setCaptureRequestOption(
                            CaptureRequest.CONTROL_AF_MODE,
                            CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE
                        )
                        .setCaptureRequestOption(
                            CaptureRequest.LENS_OPTICAL_STABILIZATION_MODE,
                            CaptureRequest.LENS_OPTICAL_STABILIZATION_MODE_ON
                        )
                    val preview = previewBuilder.build().also {
                        it.surfaceProvider = previewView.surfaceProvider
                    }

                    val captureBuilder = ImageCapture.Builder()
                        .setCaptureMode(ImageCapture.CAPTURE_MODE_MINIMIZE_LATENCY)
                        .setFlashMode(ImageCapture.FLASH_MODE_OFF)
                        .setTargetRotation(previewView.display?.rotation ?: Surface.ROTATION_0)
                        .setJpegQuality(94)
                        .setResolutionSelector(resSelector)
                    Camera2Interop.Extender(captureBuilder)
                        .setCaptureRequestOption(
                            CaptureRequest.CONTROL_AF_MODE,
                            CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE
                        )
                        .setCaptureRequestOption(
                            CaptureRequest.CONTROL_AE_MODE,
                            CaptureRequest.CONTROL_AE_MODE_ON
                        )
                        .setCaptureRequestOption(
                            CaptureRequest.LENS_OPTICAL_STABILIZATION_MODE,
                            CaptureRequest.LENS_OPTICAL_STABILIZATION_MODE_ON
                        )
                        .setCaptureRequestOption(
                            CaptureRequest.EDGE_MODE,
                            CaptureRequest.EDGE_MODE_HIGH_QUALITY
                        )
                    val capture = captureBuilder.build()
                    imageCapture = capture

                    val selector = CameraSelector.DEFAULT_BACK_CAMERA
                    provider.unbindAll()
                    val boundCamera = provider.bindToLifecycle(this, selector, preview, capture)
                    camera = boundCamera

                    flashButton.visibility =
                        if (boundCamera.cameraInfo.hasFlashUnit()) View.VISIBLE else View.GONE

                    // Trigger crisp initial center autofocus once preview layout is ready
                    previewView.post {
                        if (previewView.width > 0 && previewView.height > 0) {
                            val centerPt = previewView.meteringPointFactory.createPoint(
                                previewView.width * 0.5f,
                                previewView.height * 0.5f
                            )
                            val action = FocusMeteringAction.Builder(
                                centerPt,
                                FocusMeteringAction.FLAG_AF or FocusMeteringAction.FLAG_AE
                            ).setAutoCancelDuration(4, TimeUnit.SECONDS).build()
                            boundCamera.cameraControl.startFocusAndMetering(action)
                        }
                    }
                } catch (_: Exception) {
                    // Seamless automatic fallback to Android's OEM System Camera if CameraX fails
                    launchSystemCameraFallback()
                }
            },
            ContextCompat.getMainExecutor(this)
        )
    }

    private fun triggerTapToFocus(x: Float, y: Float) {
        val cam = camera ?: return
        val point = previewView.meteringPointFactory.createPoint(x, y)
        val action = FocusMeteringAction.Builder(
            point,
            FocusMeteringAction.FLAG_AF or FocusMeteringAction.FLAG_AE
        ).setAutoCancelDuration(4, TimeUnit.SECONDS).build()
        cam.cameraControl.startFocusAndMetering(action)

        val size = dp(64)
        val lp = focusRingView.layoutParams as FrameLayout.LayoutParams
        lp.leftMargin = (x - size / 2f).toInt().coerceIn(0, max(0, previewView.width - size))
        lp.topMargin = (y - size / 2f).toInt().coerceIn(0, max(0, previewView.height - size))
        focusRingView.layoutParams = lp
        focusRingView.scaleX = 1.25f
        focusRingView.scaleY = 1.25f
        focusRingView.alpha = 1f
        focusRingView.visibility = View.VISIBLE
        focusRingView.animate()
            .scaleX(1f)
            .scaleY(1f)
            .setDuration(140)
            .withEndAction {
                focusRingView.animate()
                    .alpha(0f)
                    .setStartDelay(550)
                    .setDuration(220)
                    .withEndAction { focusRingView.visibility = View.GONE }
                    .start()
            }
            .start()
    }

    private fun toggleTorch() {
        val cam = camera ?: return
        if (!cam.cameraInfo.hasFlashUnit()) return
        torchEnabled = !torchEnabled
        cam.cameraControl.enableTorch(torchEnabled)
        flashButton.background = pillBg(
            if (torchEnabled) Color.parseColor("#0F9D7E") else Color.parseColor("#26FFFFFF"),
            20
        )
        flashButton.text = if (torchEnabled) "Flash ON" else "Flash"
    }

    private fun capturePhotoFast() {
        val capture = imageCapture ?: return
        if (isCapturing) return

        isCapturing = true
        shutterOuter.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY)
        shutterSpinner.visibility = View.VISIBLE
        shutterOuter.alpha = 0.78f

        val rawFile = File(capturesDir, "raw_${System.currentTimeMillis()}.jpg")
        val outputOptions = ImageCapture.OutputFileOptions.Builder(rawFile).build()

        capture.takePicture(
            outputOptions,
            cameraExecutor,
            object : ImageCapture.OnImageSavedCallback {
                override fun onImageSaved(outputFileResults: ImageCapture.OutputFileResults) {
                    // Flash visual cue triggers ONLY after the shutter actually exposed the frame
                    runOnUiThread { triggerShutterFlash() }

                    val finalName = "cap_${System.currentTimeMillis()}.jpg"
                    val finalFile = File(capturesDir, finalName)
                    val ok = normalizeCapturedPhoto(rawFile, finalFile)
                    rawFile.delete()

                    runOnUiThread {
                        isCapturing = false
                        shutterSpinner.visibility = View.GONE
                        shutterOuter.alpha = 1f

                        if (!ok) {
                            Toast.makeText(
                                this@NativeCameraActivity,
                                "Error al guardar la captura.",
                                Toast.LENGTH_SHORT
                            ).show()
                            return@runOnUiThread
                        }

                        capturedFileNames.add(finalName)
                        if (!isMultiMode) {
                            finishWithCaptures()
                        } else {
                            updateMultiUi()
                            statusCaption.text = "Página ${capturedFileNames.size} guardada · Siguiente lista"
                        }
                    }
                }

                override fun onError(exception: ImageCaptureException) {
                    rawFile.delete()
                    runOnUiThread {
                        isCapturing = false
                        shutterSpinner.visibility = View.GONE
                        shutterOuter.alpha = 1f
                        Toast.makeText(
                            this@NativeCameraActivity,
                            "Error de cámara: probando cámara del sistema...",
                            Toast.LENGTH_SHORT
                        ).show()
                        launchSystemCameraFallback()
                    }
                }
            }
        )
    }

    private fun triggerShutterFlash() {
        flashOverlayView.alpha = 0.75f
        flashOverlayView.visibility = View.VISIBLE
        flashOverlayView.animate()
            .alpha(0f)
            .setDuration(150)
            .withEndAction { flashOverlayView.visibility = View.GONE }
            .start()
    }

    private fun launchSystemCameraFallback() {
        try {
            cameraProvider?.unbindAll()
            val raw = File(capturesDir, "sys_${System.currentTimeMillis()}.jpg")
            pendingSystemRawFile = raw
            val uri: Uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", raw)
            systemCameraLauncher.launch(uri)
        } catch (_: Exception) {
            Toast.makeText(this, "No se pudo abrir la cámara de Android.", Toast.LENGTH_LONG).show()
        }
    }

    private fun finishWithCaptures() {
        val result = Intent().apply {
            putStringArrayListExtra(EXTRA_CAPTURED_FILES, capturedFileNames)
            putExtra(EXTRA_FINAL_MODE, if (isMultiMode) "multi" else "single")
        }
        setResult(RESULT_OK, result)
        finish()
    }

    override fun onDestroy() {
        super.onDestroy()
        cameraProvider?.unbindAll()
        cameraExecutor.shutdown()
    }

    /**
     * Crisp centered vertical DIN A4 framing overlay (210:297) matching ScanPDF's default guide.
     */
    private class A4GuideOverlayView(context: Context) : View(context) {
        private val dimPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.parseColor("#4D000000")
            style = Paint.Style.FILL
        }
        private val clearPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            xfermode = PorterDuffXfermode(PorterDuff.Mode.CLEAR)
        }
        private val dashPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.parseColor("#8CFFFFFF")
            style = Paint.Style.STROKE
            strokeWidth = dpF(1.4f)
            pathEffect = DashPathEffect(floatArrayOf(dpF(8f), dpF(6f)), 0f)
        }
        private val cornerPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.parseColor("#34D399")
            style = Paint.Style.STROKE
            strokeWidth = dpF(3.5f)
            strokeCap = Paint.Cap.ROUND
            strokeJoin = Paint.Join.ROUND
        }
        private val labelPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.parseColor("#B8FFFFFF")
            textSize = dpF(10.5f)
            typeface = Typeface.MONOSPACE
            textAlign = Paint.Align.RIGHT
        }
        private val guideRect = RectF()

        init {
            setLayerType(LAYER_TYPE_SOFTWARE, null)
        }

        private fun dpF(v: Float): Float =
            TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, resources.displayMetrics)

        override fun onDraw(canvas: Canvas) {
            super.onDraw(canvas)
            val w = width.toFloat()
            val h = height.toFloat()
            if (w <= 0f || h <= 0f) return

            val a4Ratio = 210f / 297f
            val maxW = w * 0.90f
            val maxH = h * 0.86f
            var gw = maxH * a4Ratio
            var gh = maxH
            if (gw > maxW) {
                gw = maxW
                gh = gw / a4Ratio
            }
            val left = (w - gw) * 0.5f
            val top = (h - gh) * 0.5f
            val right = left + gw
            val bottom = top + gh
            guideRect.set(left, top, right, bottom)

            canvas.drawRect(0f, 0f, w, h, dimPaint)
            val rx = dpF(6f)
            canvas.drawRoundRect(guideRect, rx, rx, clearPaint)
            canvas.drawRoundRect(guideRect, dpF(4f), dpF(4f), dashPaint)

            val arm = min(dpF(26f), gw * 0.12f)
            // Top-Left
            canvas.drawLine(left, top + arm, left, top, cornerPaint)
            canvas.drawLine(left, top, left + arm, top, cornerPaint)
            // Top-Right
            canvas.drawLine(right - arm, top, right, top, cornerPaint)
            canvas.drawLine(right, top, right, top + arm, cornerPaint)
            // Bottom-Right
            canvas.drawLine(right, bottom - arm, right, bottom, cornerPaint)
            canvas.drawLine(right, bottom, right - arm, bottom, cornerPaint)
            // Bottom-Left
            canvas.drawLine(left + arm, bottom, left, bottom, cornerPaint)
            canvas.drawLine(left, bottom, left, bottom - arm, cornerPaint)

            canvas.drawText("DIN A4", right - dpF(10f), top + dpF(18f), labelPaint)
        }
    }
}
