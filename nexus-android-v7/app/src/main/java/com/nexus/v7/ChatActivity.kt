package com.nexus.v7

import android.Manifest
import android.app.Activity
import android.app.ActivityManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageDecoder
import android.graphics.LinearGradient
import android.graphics.Shader
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.os.BatteryManager
import android.provider.MediaStore
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.BackgroundColorSpan
import android.text.style.ForegroundColorSpan
import android.text.style.StyleSpan
import android.text.style.TypefaceSpan
import android.util.Base64
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.animation.AnimationUtils
import android.view.inputmethod.InputMethodManager
import android.widget.*
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageCapture
import androidx.camera.core.ImageCaptureException
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.core.content.ContextCompat
import com.google.gson.Gson
import com.google.gson.JsonObject
import com.nexus.v7.agent.*
import com.nexus.v7.agent.tools.*
import com.nexus.v7.api.NexusApiClient
import com.nexus.v7.engine.LlamaEngine
import com.nexus.v7.core.ChatPrefs
import com.nexus.v7.core.Doc
import com.nexus.v7.core.DocError
import com.nexus.v7.core.DocReader
import com.nexus.v7.core.Ui
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.collect
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.BufferedReader
import java.io.ByteArrayOutputStream
import java.io.InputStreamReader
import java.util.concurrent.TimeUnit

class ChatActivity : AppCompatActivity() {
    companion object {
        const val EXTRA_MODEL_PATH = "model_path"
        const val EXTRA_MODEL_NAME = "model_name"
        const val EXTRA_INFERENCE_MODE = "inference_mode"
        const val EXTRA_SERVER_URL = "server_url"
        const val EXTRA_MODEL_FILE = "model_file"
        const val EXTRA_MODEL_METHOD = "model_method"
        const val EXTRA_AUTH_TOKEN = "auth_token"
        const val EXTRA_IS_VLM = "is_vlm"
        const val EXTRA_PENDING_PICTURE = "pending_picture"
        const val MODE_ON_DEVICE = "on_device"
        const val MODE_SERVER = "server"
    }

    private val scope = CoroutineScope(Dispatchers.Main + SupervisorJob())
    private val gson = Gson()
    private var chatAuthToken: String? = null

    private val client by lazy {
        OkHttpClient.Builder()
            .connectTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .readTimeout(5, TimeUnit.MINUTES)
            .addInterceptor { chain ->
                val original = chain.request()
                val token = chatAuthToken
                val request = if (token != null) {
                    original.newBuilder().header("Authorization", "Bearer $token").build()
                } else { original }
                chain.proceed(request)
            }
            .build()
    }

    private var inferenceMode = MODE_ON_DEVICE
    private var serverUrl = ""
    private var modelFile = ""
    private var modelMethod = "GGUF"
    private var isVLM = false

    private lateinit var messagesContainer: LinearLayout
    private lateinit var messagesScroll: ScrollView
    private lateinit var inputField: EditText
    private lateinit var sendButton: Button
    private lateinit var stopButton: Button
    private lateinit var statusText: TextView
    private lateinit var metricsText: TextView

    // VLM image attachment
    private var attachButton: Button? = null
    private var micButton: Button? = null
    private var micView: View? = null
    private var imagePreviewBar: LinearLayout? = null
    private var imagePreviewThumb: ImageView? = null
    private var imagePreviewName: TextView? = null
    private var pendingImageBase64: String? = null
    private var pendingImageBitmap: Bitmap? = null
    private var pendingImageName: String = ""

    data class ChatMessage(val role: String, var content: String, var imageBitmap: Bitmap? = null, var shown: String? = null)

    private val messages = mutableListOf<ChatMessage>()
    private val historyStore by lazy { ChatHistoryStore(this) }

    private fun historyKey(): String = modelFile.ifEmpty { intent.getStringExtra(EXTRA_MODEL_PATH) ?: "" }

    private fun persistChat() {
        if (historyKey().isEmpty()) return
        historyStore.save(historyKey(), messages.map { ChatHistoryStore.Turn(it.role, it.content, it.shown) })
    }

    /** Puts the previous conversation with this model back on screen. */
    private fun restoreChat() {
        val turns = historyStore.load(historyKey())
        if (turns.isEmpty()) { showSuggestions(); return }
        for (t in turns) { messages.add(ChatMessage(t.role, t.content, null, t.shown)); addMessageBubble(t.role, t.shown ?: t.content) }
        addSystemMessage("Restored your previous conversation.")
        scrollToBottom()
    }

    /** Ask first (the saved conversation is deleted), then start fresh. */
    private fun confirmClear() {
        if (isGenerating) return
        if (messages.isEmpty()) { showSuggestions(); return }
        AlertDialog.Builder(this, R.style.Theme_NexusV7).setTitle("Start a new chat?")
            .setMessage("This chat is cleared from your phone.")
            .setPositiveButton("New chat") { _, _ -> newConversation() }.setNegativeButton("Keep", null).show()
    }

    private fun newConversation() {
        if (isGenerating) return
        messages.clear(); historyStore.clear(historyKey()); messagesContainer.removeAllViews(); removeAttachments()
        val engine = llamaEngine
        if (engine != null && modelLoaded) scope.launch { try { engine.setSystemPrompt(systemPrompt) } catch (_: Exception) {} }
        showSuggestions()
    }
    private var currentCall: Call? = null
    private var isGenerating = false

    private var llamaEngine: LlamaEngine? = null
    private var modelLoaded = false
    /** On-device: the vision add-on (mmproj) is loaded, so pictures can be attached. */
    private var deviceVision = false
    /** Exact numbers for the last answer (from llama.cpp on the phone, or the server's metrics event). */
    private var exactTokens: Long = -1
    private var exactTps: Double = -1.0
    private var exactPromptTokens: Long = -1
    private val chatPrefs by lazy { ChatPrefs(this) }
    private val systemPrompt: String get() = chatPrefs.systemPrompt()
    private var pendingDoc: Doc? = null
    private var suggestionsView: View? = null

    // Agent mode
    private var agentMode = false
    private var agentLoop: AgentLoop? = null
    private var toolRegistry: ToolRegistry? = null
    private var agentBadge: TextView? = null
    private var agentStepText: TextView? = null

    // Resource monitoring
    private lateinit var resourcePanel: LinearLayout
    private lateinit var ramMetricText: TextView
    private lateinit var cpuMetricText: TextView
    private lateinit var tpsMetricText: TextView
    private lateinit var warningBanner: LinearLayout
    private lateinit var warningText: TextView
    private var currentTokPerSec: Double = 0.0
    private var monitorJob: Job? = null

    private val THRESHOLDS = mapOf("memory" to Pair(80, 95), "cpu" to Pair(75, 90))

    // Camera/Gallery launchers for VLM
    private val galleryLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        if (result.resultCode == Activity.RESULT_OK) {
            result.data?.data?.let { uri -> handleImageUri(uri, "gallery_image.jpg") }
        }
    }

    private val cameraPermissionLauncher = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) launchCamera()
    }

    private val docLauncher = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri -> if (uri != null) attachDocument(uri) }
    private val speechLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        if (r.resultCode == Activity.RESULT_OK) {
            val t = r.data?.getStringArrayListExtra(android.speech.RecognizerIntent.EXTRA_RESULTS)?.firstOrNull()
            if (!t.isNullOrBlank()) { inputField.setText((inputField.text.toString() + " " + t).trim()); inputField.setSelection(inputField.text.length) }
        }
    }

    private var cameraImageCapture: ImageCapture? = null

    private val cameraCaptureLauncher = registerForActivityResult(ActivityResultContracts.TakePicturePreview()) { bitmap ->
        if (bitmap != null) handleImageResult(bitmap, "camera_photo.jpg")
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // Install a safety net for uncaught native crashes (SIGSEGV from JNI)
        // so the app shows an error instead of silently force-closing
        val defaultHandler = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, throwable ->
            android.util.Log.e("ChatActivity", "Uncaught exception in thread ${thread.name}", throwable)
            if (throwable is UnsatisfiedLinkError || throwable.cause is UnsatisfiedLinkError) {
                runOnUiThread {
                    try {
                        statusText.text = "Native engine crashed. Please restart the app."
                        statusText.setTextColor(0xFFF87171.toInt())
                        statusText.visibility = View.VISIBLE
                    } catch (_: Exception) {}
                }
            } else {
                // Delegate to default handler for non-JNI crashes
                defaultHandler?.uncaughtException(thread, throwable)
            }
        }

        inferenceMode = intent.getStringExtra(EXTRA_INFERENCE_MODE) ?: MODE_ON_DEVICE
        serverUrl = intent.getStringExtra(EXTRA_SERVER_URL) ?: ""
        modelFile = intent.getStringExtra(EXTRA_MODEL_FILE) ?: ""
        modelMethod = intent.getStringExtra(EXTRA_MODEL_METHOD) ?: "GGUF"
        chatAuthToken = intent.getStringExtra(EXTRA_AUTH_TOKEN)
        isVLM = intent.getBooleanExtra(EXTRA_IS_VLM, false)
        val modelName = intent.getStringExtra(EXTRA_MODEL_NAME) ?: "Model"

        if (inferenceMode == MODE_SERVER) {
            if (serverUrl.isEmpty()) { finish(); return }
            buildUI(modelName)
            restoreChat()
            statusText.text = "Connected to server"
            statusText.setTextColor(0xFF34D399.toInt())
            sendButton.isEnabled = true
            statusText.postDelayed({ statusText.visibility = View.GONE }, 2000)
            addSystemMessage("Ready to chat with $modelName via server." +
                if (isVLM) "\nVLM mode: attach images with the clip button." else "")
        } else {
            val modelPath = intent.getStringExtra(EXTRA_MODEL_PATH) ?: run { finish(); return }
            buildUI(modelName)
            restoreChat()
            loadModelViaJNI(modelPath)
        }
    }

    private fun buildUI(modelName: String) {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(0xFF080A12.toInt())
        }

        // ── HEADER BAR ── back · model (tap to switch) · new chat · menu
        val header = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(0xFF0A0D18.toInt())
            setPadding(dp(4), dp(6), dp(8), dp(6))
        }
        header.addView(Ui.iconButton(this, "\u2190", "Back", 44) { finish() })

        val titleCol = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            setOnClickListener { showModelPicker() }
        }
        titleCol.addView(TextView(this).apply {
            text = modelName + (if (inferenceMode == MODE_ON_DEVICE) "  \u25BE" else ""); textSize = 16f; setTextColor(0xFFF0F0F5.toInt())
            setTypeface(null, Typeface.BOLD); isSingleLine = true; ellipsize = android.text.TextUtils.TruncateAt.END
        })
        titleCol.addView(TextView(this).apply {
            text = (if (inferenceMode == MODE_ON_DEVICE) "On your phone" else "From your server") + (if (isVLM) " \u00B7 sees pictures" else "")
            textSize = 11f; setTextColor(if (inferenceMode == MODE_ON_DEVICE) 0xFF34D399.toInt() else 0xFF7B9FC7.toInt())
        })
        header.addView(titleCol)

        if (inferenceMode == MODE_ON_DEVICE) {
            agentBadge = TextView(this).apply {
                text = "Chat"; textSize = 11f; setTextColor(0xFF8B8B9E.toInt())
                background = ContextCompat.getDrawable(this@ChatActivity, R.drawable.mode_toggle_inactive)
                setPadding(dp(10), dp(4), dp(10), dp(4))
                setTypeface(null, Typeface.BOLD)
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { marginEnd = dp(4) }
                setOnClickListener { toggleAgentMode() }
            }
            header.addView(agentBadge)
        }
        metricsText = TextView(this).apply {
            text = ""; textSize = 10f; setTextColor(0xFF7B9FC7.toInt()); setTypeface(null, Typeface.BOLD)
        }
        header.addView(metricsText)
        header.addView(Ui.iconButton(this, "\uFF0B", "New chat", 40) { confirmClear() })
        header.addView(Ui.iconButton(this, "\u22EF", "Chat menu", 40) { showChatMenu() })
        root.addView(header)

        warningBanner = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(12), dp(6), dp(12), dp(6)); visibility = View.GONE
        }
        warningText = TextView(this).apply {
            textSize = 12f; setTextColor(0xFFF0F0F5.toInt())
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
        }
        warningBanner.addView(warningText)
        root.addView(warningBanner)

        // Offline banner
        if (!NexusApiClient.isNetworkAvailable(this)) {
            root.addView(LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER
                setBackgroundColor(0x33F87171.toInt())
                setPadding(dp(12), dp(6), dp(12), dp(6))
                addView(TextView(this@ChatActivity).apply {
                    text = "\u26A0 Offline. Using your phone."
                    textSize = 11f; setTextColor(0xFFF87171.toInt())
                    setTypeface(null, Typeface.BOLD); gravity = Gravity.CENTER
                })
            })
        }

        resourcePanel = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER
            setBackgroundColor(0xFF0A0D18.toInt()); setPadding(dp(8), dp(6), dp(8), dp(6))
            visibility = View.GONE
        }
        ramMetricText = createMetricBox("RAM", "-- %")
        cpuMetricText = createMetricBox("CPU", "-- %")
        tpsMetricText = createMetricBox("Speed", "-- t/s")
        resourcePanel.addView(ramMetricText)
        resourcePanel.addView(cpuMetricText)
        resourcePanel.addView(tpsMetricText)
        root.addView(resourcePanel)

        agentStepText = TextView(this).apply {
            text = ""; textSize = 11f; setTextColor(0xFFFBBF24.toInt())
            gravity = Gravity.CENTER; setPadding(dp(12), dp(4), dp(12), dp(4))
            setBackgroundColor(0x1AFBBF24.toInt()); visibility = View.GONE
            setTypeface(null, Typeface.BOLD)
        }
        root.addView(agentStepText)

        statusText = TextView(this).apply {
            text = "Loading model..."; textSize = 12f; setTextColor(0xFFFBBF24.toInt())
            gravity = Gravity.CENTER; setPadding(dp(16), dp(10), dp(16), dp(10))
            setBackgroundColor(0xFF0A0D18.toInt())
        }
        root.addView(statusText)

        messagesScroll = ScrollView(this).apply {
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f)
            setPadding(dp(12), dp(10), dp(12), dp(10))
            isVerticalScrollBarEnabled = false
        }
        messagesContainer = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        messagesScroll.addView(messagesContainer)
        root.addView(messagesScroll)

        // ── IMAGE PREVIEW BAR (VLM only) ──
        imagePreviewBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(0xFF121522.toInt())
            setPadding(dp(12), dp(6), dp(12), dp(6))
            visibility = View.GONE
        }

        imagePreviewThumb = ImageView(this).apply {
            val sz = dp(48)
            layoutParams = LinearLayout.LayoutParams(sz, sz).apply { marginEnd = dp(8) }
            scaleType = ImageView.ScaleType.CENTER_CROP
        }
        imagePreviewBar!!.addView(imagePreviewThumb)

        imagePreviewName = TextView(this).apply {
            text = ""; textSize = 12f; setTextColor(0xFF8B8B9E.toInt())
            isSingleLine = true
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        imagePreviewBar!!.addView(imagePreviewName)

        val removeImageBtn = Button(this).apply {
            text = "\u2715"; textSize = 16f; setTextColor(0xFFF87171.toInt())
            setBackgroundColor(0x00000000)
            setPadding(dp(8), dp(4), dp(8), dp(4))
            setOnClickListener { removeAttachments() }
        }
        imagePreviewBar!!.addView(removeImageBtn)
        root.addView(imagePreviewBar)

        // ── INPUT BAR ──
        val inputBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(0xFF0A0D18.toInt())
            setPadding(dp(12), dp(10), dp(12), dp(10))
        }

        // Compact icon buttons: no minimum width, so the text box keeps all the room.
        attachButton = null
        val attach = Ui.iconButton(this, "\uFF0B", "Attach a picture or document", 40) { showAttachMenu() }
        inputBar.addView(attach)

        inputField = EditText(this).apply {
            hint = "Message"
            textSize = 14f; setTextColor(0xFFF0F0F5.toInt()); setHintTextColor(0xFF4B4B5E.toInt())
            background = ContextCompat.getDrawable(this@ChatActivity, R.drawable.input_bg_dark)
            setPadding(dp(16), dp(12), dp(16), dp(12)); maxLines = 3
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }

        sendButton = Button(this).apply {
            text = ""; textSize = 13f; setTextColor(0xFFFFFFFF.toInt())
            background = ContextCompat.getDrawable(this@ChatActivity, R.drawable.send_button_bg)
            setCompoundDrawablesWithIntrinsicBounds(R.drawable.ic_send, 0, 0, 0)
            val size = dp(46)
            layoutParams = LinearLayout.LayoutParams(size, size).apply { marginStart = dp(8) }
            isEnabled = false; setOnClickListener { sendMessage() }
        }

        stopButton = Button(this).apply {
            text = ""; textSize = 13f; setTextColor(0xFFFFFFFF.toInt())
            background = ContextCompat.getDrawable(this@ChatActivity, R.drawable.stop_button_bg)
            setCompoundDrawablesWithIntrinsicBounds(R.drawable.ic_stop, 0, 0, 0)
            val size = dp(46)
            layoutParams = LinearLayout.LayoutParams(size, size).apply { marginStart = dp(8) }
            visibility = View.GONE; setOnClickListener { stopGeneration() }
        }

        val mic = Ui.iconButton(this, "\uD83C\uDF99", "Speak your question", 40) {
            try {
                speechLauncher.launch(Intent(android.speech.RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
                    .putExtra(android.speech.RecognizerIntent.EXTRA_LANGUAGE_MODEL, android.speech.RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                    .putExtra(android.speech.RecognizerIntent.EXTRA_PROMPT, "Say it"))
            } catch (_: Exception) { Toast.makeText(this@ChatActivity, "Voice input is not on this phone", Toast.LENGTH_LONG).show() }
        }
        micView = mic
        inputBar.addView(inputField)
        inputBar.addView(mic)
        inputBar.addView(sendButton)
        inputBar.addView(stopButton)
        root.addView(inputBar)
        // The mic shows only while the box is empty; once you type, Send takes its place.
        sendButton.visibility = View.GONE
        inputField.addTextChangedListener(object : android.text.TextWatcher {
            override fun afterTextChanged(e: android.text.Editable?) { updateSendMic() }
            override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
            override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
        })

        setContentView(root)
        Ui.insets(this, root, ime = true)
    }

    // ── VLM Image Attachment ──

    /** Can the current model look at pictures (server model with vision, or on-device vision add-on loaded)? */
    private fun canSeePictures() = if (inferenceMode == MODE_SERVER) isVLM else deviceVision

    private fun showAttachMenu() {
        if (isGenerating) return
        val see = canSeePictures()
        val items = arrayOf(
            if (see) "\uD83D\uDCF7  Take a photo" else "\uD83D\uDCF7  Take a photo and read its text",
            if (see) "\uD83D\uDDBC  Choose a picture" else "\uD83D\uDDBC  Choose a picture and read its text",
            "\uD83D\uDCC4  Document or file (PDF, Word, text, CSV…)",
        )
        AlertDialog.Builder(this, R.style.Theme_NexusV7)
            .setTitle(if (see) "Attach" else "Attach (this model reads text, it can't see pictures)")
            .setItems(items) { _, which ->
                when (which) {
                    0 -> if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) launchCamera() else cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
                    1 -> galleryLauncher.launch(Intent(Intent.ACTION_PICK, MediaStore.Images.Media.EXTERNAL_CONTENT_URI))
                    else -> docLauncher.launch(arrayOf("*/*"))
                }
            }.show()
    }

    private fun attachDocument(uri: Uri) {
        Toast.makeText(this, "Reading the file…", Toast.LENGTH_SHORT).show()
        scope.launch {
            try {
                val d = DocReader.read(this@ChatActivity, uri)
                setPendingDoc(d)
            } catch (e: DocError) {
                AlertDialog.Builder(this@ChatActivity, R.style.Theme_NexusV7).setTitle("Can't use this file").setMessage(e.message).setPositiveButton("OK", null).show()
            } catch (e: Exception) {
                Toast.makeText(this@ChatActivity, "Could not read the file: ${e.message}", Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun setPendingDoc(d: Doc) {
        pendingDoc = d
        imagePreviewBar?.visibility = View.VISIBLE
        imagePreviewThumb?.setImageDrawable(null)
        imagePreviewName?.text = "\uD83D\uDCCE ${d.name} \u2022 ${d.kind} \u2022 ${"%,d".format(d.chars)} characters" + (if (d.truncated) " (first part used)" else "")
        inputField.hint = "Ask about this ${if (d.kind == "Photo text") "picture" else "document"}…"
    }

    private fun removeAttachments() {
        pendingDoc = null
        removeAttachedImage()
        inputField.hint = "Ask anything..."
    }

    private fun launchCamera() {
        cameraCaptureLauncher.launch(null)
    }

    private fun handleImageUri(uri: Uri, name: String) {
        try {
            val bitmap = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                val source = ImageDecoder.createSource(contentResolver, uri)
                ImageDecoder.decodeBitmap(source).copy(Bitmap.Config.ARGB_8888, true)
            } else {
                @Suppress("DEPRECATION")
                MediaStore.Images.Media.getBitmap(contentResolver, uri)
            }
            handleImageResult(bitmap, name)
        } catch (e: Exception) {
            Toast.makeText(this, "Failed to load image", Toast.LENGTH_SHORT).show()
        }
    }

    private fun readPictureText(bitmap: Bitmap) {
        Toast.makeText(this, "Reading the text in your picture\u2026", Toast.LENGTH_SHORT).show()
        scope.launch {
            try { setPendingDoc(DocReader.readPhotoText(bitmap)) }
            catch (e: DocError) { AlertDialog.Builder(this@ChatActivity, R.style.Theme_NexusV7).setTitle("No text found").setMessage("${e.message}\n\nThis model can't see pictures yet. Get its vision add-on, or use a model marked \"Sees pictures\".").setPositiveButton("OK", null).show() }
            catch (e: Exception) { Toast.makeText(this@ChatActivity, "Could not read the picture: ${e.message}", Toast.LENGTH_LONG).show() }
        }
    }

    /**
     * The model in use cannot see pictures. Offer, in order: switch to a vision model (the picture then goes to the model
     * itself, like any chat assistant), get this model's own vision add-on, or only read the text in the picture.
     */
    private fun offerVisionAddon(bitmap: Bitmap, name: String, modelPath: String) {
        AlertDialog.Builder(this, R.style.Theme_NexusV7)
            .setTitle("This model can\u2019t see pictures")
            .setMessage("Switch to a vision model and it will look at the picture itself and answer questions about it. Or read only the text in the picture.")
            .setPositiveButton("Use a vision model") { _, _ -> chooseVisionModel(bitmap) }
            .setNeutralButton("Get add-on for this model") { _, _ -> fetchVisionAddon(bitmap, name, modelPath) }
            .setNegativeButton("Read text only") { _, _ -> readPictureText(bitmap) }.show()
    }

    private fun serverBase(): String {
        val prefs = getSharedPreferences("nexus_v7", Context.MODE_PRIVATE)
        return (if (serverUrl.isNotEmpty()) serverUrl else prefs.getString("server_url", "") ?: "").trimEnd('/')
    }

    private fun freeRamMB(): Long {
        val mi = android.app.ActivityManager.MemoryInfo()
        (getSystemService(Context.ACTIVITY_SERVICE) as android.app.ActivityManager).getMemoryInfo(mi)
        return mi.availMem / (1024 * 1024)
    }

    /** List the vision models that fit this phone's free memory and let the user pick one. */
    private fun chooseVisionModel(bitmap: Bitmap) {
        val base = serverBase()
        if (base.isEmpty()) { readPictureText(bitmap); return }
        val token = chatAuthToken ?: NexusApiClient(base).getAuthToken()
        scope.launch {
            val options = try { withContext(Dispatchers.IO) { com.nexus.v7.models.VisionModels.list(base, token, freeRamMB()) } } catch (e: Exception) { emptyList() }
            if (options.isEmpty()) {
                AlertDialog.Builder(this@ChatActivity, R.style.Theme_NexusV7).setTitle("No vision model available")
                    .setMessage("The server did not offer one. You can read the text in the picture instead.")
                    .setPositiveButton("Read text") { _, _ -> readPictureText(bitmap) }.setNegativeButton("Cancel", null).show()
                return@launch
            }
            val labels = options.map { o ->
                val onPhone = java.io.File(java.io.File(filesDir, "models"), o.file).exists()
                "${o.label}  \u00B7  ${o.sizeMB} MB${if (onPhone) "  \u00B7  on this phone" else ""}\n${o.note}"
            }.toTypedArray()
            AlertDialog.Builder(this@ChatActivity, R.style.Theme_NexusV7).setTitle("Pick a vision model")
                .setItems(labels) { _, i -> startVisionModel(options[i], bitmap) }.setNegativeButton("Cancel", null).show()
        }
    }

    /** Get the chosen model and its projector onto the phone (server first, then phone), then open it with the picture. */
    private fun startVisionModel(o: com.nexus.v7.models.VisionModelOption, bitmap: Bitmap) {
        val base = serverBase()
        val token = chatAuthToken ?: NexusApiClient(base).getAuthToken()
        val dir = java.io.File(filesDir, "models")
        val model = java.io.File(dir, o.file)
        val proj = java.io.File(dir, com.nexus.v7.models.ModelDownloadService.visionName(o.file))
        val dialog = AlertDialog.Builder(this, R.style.Theme_NexusV7).setTitle(o.label).setMessage("Getting ready\u2026").setCancelable(false)
            .setNegativeButton("Cancel", null).create()
        dialog.show()
        var cancelled = false
        dialog.getButton(AlertDialog.BUTTON_NEGATIVE).setOnClickListener { cancelled = true; dialog.dismiss() }
        scope.launch {
            try {
                if (!(model.exists() && proj.exists())) {
                    // 1. The server fetches the model and its projector from Hugging Face if it does not have them yet.
                    val prep = withContext(Dispatchers.IO) { com.nexus.v7.models.VisionModels.prepare(base, token, o.id) }
                    if (prep.error != null) throw IllegalStateException(prep.error)
                    var jobId = prep.jobId
                    while (!cancelled && !prep.ready && jobId != null) {
                        val j = withContext(Dispatchers.IO) { com.nexus.v7.models.VisionModels.job(base, token, jobId!!) }
                        dialog.setMessage("The server is fetching the model\u2026 ${if (j.bytesTotal > 0) j.bytesDone * 100 / j.bytesTotal else 0}%")
                        if (j.status == "failed" || j.status == "cancelled") throw IllegalStateException(j.error ?: "server download failed")
                        if (j.status == "done") break
                        delay(2000)
                    }
                    if (cancelled) return@launch
                    // 2. The phone downloads the model, then the projector.
                    com.nexus.v7.models.ModelDownloadService.start(this@ChatActivity, base, token, o.file, true)
                    var waited = 0
                    while (!cancelled && !(model.exists() && proj.exists() && !java.io.File(proj.path + ".part").exists()) && waited < 1800) {
                        delay(1500); waited += 2
                        val st = com.nexus.v7.models.DownloadCenter.get(o.file)
                        if (st?.status == com.nexus.v7.models.DownloadState.Status.FAILED) throw IllegalStateException(st.error ?: "download failed")
                        if (st != null) dialog.setMessage("Downloading the ${st.part}\u2026 ${(st.fraction * 100).toInt()}%")
                    }
                    if (cancelled) return@launch
                }
                dialog.dismiss()
                openWithPicture(model, proj, bitmap)
            } catch (e: Exception) {
                dialog.dismiss()
                AlertDialog.Builder(this@ChatActivity, R.style.Theme_NexusV7).setTitle("Could not get the vision model")
                    .setMessage("${e.message}\n\nYou can read the text in the picture instead.")
                    .setPositiveButton("Read text") { _, _ -> readPictureText(bitmap) }.setNegativeButton("Cancel", null).show()
            }
        }
    }

    /** Switch to a vision model and carry the picture across, so the user does not have to attach it again. */
    private fun openWithPicture(model: java.io.File, proj: java.io.File, bitmap: Bitmap) {
        persistChat()
        val tmp = java.io.File(cacheDir, "pending_picture.jpg")
        java.io.FileOutputStream(tmp).use { bitmap.compress(Bitmap.CompressFormat.JPEG, 90, it) }
        startActivity(Intent(this, ChatActivity::class.java).apply {
            putExtra(EXTRA_MODEL_PATH, model.absolutePath); putExtra(EXTRA_MODEL_NAME, model.name.removeSuffix(".gguf"))
            putExtra(EXTRA_INFERENCE_MODE, MODE_ON_DEVICE); putExtra(EXTRA_AUTH_TOKEN, chatAuthToken); putExtra(EXTRA_IS_VLM, proj.exists())
            putExtra(EXTRA_PENDING_PICTURE, tmp.absolutePath)
        })
        finish()
    }

    private fun fetchVisionAddon(bitmap: Bitmap, name: String, modelPath: String) {
        val prefs = getSharedPreferences("nexus_v7", Context.MODE_PRIVATE)
        val url = (if (serverUrl.isNotEmpty()) serverUrl else prefs.getString("server_url", "") ?: "").trimEnd('/')
        val proj = java.io.File(modelPath.removeSuffix(".gguf") + ".mmproj.gguf")
        val part = java.io.File(proj.path + ".part")
        if (url.isEmpty()) { readPictureText(bitmap); return }
        if (!proj.exists()) com.nexus.v7.models.ModelDownloadService.start(this, url, NexusApiClient(url).getAuthToken(), java.io.File(modelPath).name, true)
        Toast.makeText(this, "Downloading the vision add-on\u2026", Toast.LENGTH_LONG).show()
        scope.launch {
            var waited = 0
            while (!(proj.exists() && !part.exists()) && waited < 900) {
                kotlinx.coroutines.delay(2000); waited += 2
                val st = com.nexus.v7.models.DownloadCenter.get(java.io.File(modelPath).name)
                if (st?.status == com.nexus.v7.models.DownloadState.Status.FAILED || (waited > 20 && !part.exists() && !proj.exists())) break
            }
            if (proj.exists() && !part.exists() && llamaEngine?.loadProjector(proj.absolutePath) == true) {
                deviceVision = true
                attachButton?.visibility = View.VISIBLE
                handleImageResult(bitmap, name)   // now the picture goes to the model as a picture
            } else {
                AlertDialog.Builder(this@ChatActivity, R.style.Theme_NexusV7).setTitle("No vision add-on for this model")
                    .setMessage("No vision add-on exists for this model. Switch to a vision model, or read the text in the picture.")
                    .setPositiveButton("Use a vision model") { _, _ -> chooseVisionModel(bitmap) }.setNeutralButton("Read text") { _, _ -> readPictureText(bitmap) }.setNegativeButton("Cancel", null).show()
            }
        }
    }

    private fun handleImageResult(bitmap: Bitmap, name: String) {
        if (!canSeePictures()) {
            // On the phone the model can see pictures natively once its vision add-on is downloaded: offer that first,
            // and only read the text in the picture (OCR) when the user chooses it or the add-on is not available.
            val loaded = llamaEngine?.loadedModelPath
            if (inferenceMode == MODE_ON_DEVICE && loaded != null && loaded.endsWith(".gguf")) { offerVisionAddon(bitmap, name, loaded); return }
            readPictureText(bitmap)
            return
        }
        // Resize to max 1024px for base64 efficiency
        val maxDim = 1024
        val scale = minOf(maxDim.toFloat() / bitmap.width, maxDim.toFloat() / bitmap.height, 1f)
        val scaled = if (scale < 1f) {
            Bitmap.createScaledBitmap(bitmap, (bitmap.width * scale).toInt(), (bitmap.height * scale).toInt(), true)
        } else bitmap

        // Compress to JPEG and encode base64
        val baos = ByteArrayOutputStream()
        scaled.compress(Bitmap.CompressFormat.JPEG, 85, baos)
        pendingImageBase64 = Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP)
        pendingImageBitmap = scaled
        pendingImageName = name

        // Show preview
        imagePreviewBar?.visibility = View.VISIBLE
        imagePreviewThumb?.setImageBitmap(scaled)
        imagePreviewName?.text = "$name (${baos.size() / 1024}KB)"
    }

    private fun removeAttachedImage() {
        pendingImageBase64 = null
        pendingImageBitmap = null
        pendingImageName = ""
        imagePreviewBar?.visibility = View.GONE
    }

    // ── JNI Model Loading ──

    private fun loadModelViaJNI(modelPath: String) {
        statusText.text = "Initializing JNI engine..."
        statusText.setTextColor(0xFFFBBF24.toInt())
        statusText.visibility = View.VISIBLE

        scope.launch {
            try {
                // Reset engine singleton if it was left in error state from a previous attempt
                LlamaEngine.resetIfError()
                val engine = LlamaEngine.getInstance(this@ChatActivity)
                llamaEngine = engine
                engine.state.collect { state ->
                    when (state) {
                        is LlamaEngine.State.Initialized -> {
                            val fit = com.nexus.v7.core.MemoryGuard.check(this@ChatActivity, java.io.File(modelPath), loadedPath = engine.loadedModelPath)
                            if (!fit.ok) { runOnUiThread { statusText.text = fit.message; statusText.setTextColor(0xFFF87171.toInt()) }; return@collect }
                            runOnUiThread { statusText.text = "Loading model... (this may take a moment)" }
                            engine.loadModel(modelPath)
                            return@collect
                        }
                        is LlamaEngine.State.ModelReady -> {
                            if (engine.loadedModelPath != null && engine.loadedModelPath != modelPath) {
                                // Another model is in memory: unload it first, then this one loads (one model at a time).
                                runOnUiThread { statusText.text = "Switching models…" }
                                kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) { engine.unload() }
                                return@collect
                            }
                            // Put the restored conversation back into the model's memory (so it remembers it);
                            // a fresh chat just gets the system prompt.
                            val earlier = messages.filter { it.content.isNotBlank() && (it.role == "user" || it.role == "assistant") }
                                .map { it.role to it.content }
                            val restored = earlier.isNotEmpty() && engine.loadHistory(listOf("system" to systemPrompt) + earlier)
                            if (!restored) engine.setSystemPrompt(systemPrompt)
                            // Vision add-on saved next to the model: <model>.mmproj.gguf
                            val proj = java.io.File(modelPath.removeSuffix(".gguf") + ".mmproj.gguf")
                            deviceVision = proj.exists() && engine.loadProjector(proj.absolutePath)
                            if (deviceVision) runOnUiThread {
                                attachButton?.visibility = View.VISIBLE
                                inputField.hint = "Message or add a picture"
                                addSystemMessage("This model can see pictures: tap \uFF0B to attach one.")
                            }
                            // A picture carried over from the chat that sent the user here: attach it now.
                            intent.getStringExtra(EXTRA_PENDING_PICTURE)?.let { path ->
                                intent.removeExtra(EXTRA_PENDING_PICTURE)
                                if (deviceVision) runOnUiThread {
                                    android.graphics.BitmapFactory.decodeFile(path)?.let { handleImageResult(it, "picture.jpg") }
                                    java.io.File(path).delete()
                                }
                            }
                            modelLoaded = true
                            initAgent(engine)
                            runOnUiThread {
                                statusText.text = "Model loaded \u2022 Ready"
                                statusText.setTextColor(0xFF34D399.toInt())
                                sendButton.isEnabled = true
                                statusText.postDelayed({ statusText.visibility = View.GONE }, 2000)
                            }
                            return@collect
                        }
                        is LlamaEngine.State.Error -> {
                            val err = state.exception
                            val msg = when (err) {
                                is UnsatisfiedLinkError -> "Native library failed to load. The model may be incompatible with this device."
                                is ExceptionInInitializerError -> "Engine initialization failed: ${err.cause?.message ?: err.message}"
                                else -> "Error: ${err.message}"
                            }
                            runOnUiThread {
                                statusText.text = msg
                                statusText.setTextColor(0xFFF87171.toInt())
                            }
                            return@collect
                        }
                        else -> {}
                    }
                }
            } catch (e: Throwable) {
                // Catch Throwable to handle UnsatisfiedLinkError and other native errors
                // that extend Error rather than Exception
                val msg = when (e) {
                    is UnsatisfiedLinkError -> "Native library not available. On-device chat requires a compatible build."
                    is ExceptionInInitializerError -> "Engine failed to start: ${e.cause?.message ?: e.message}"
                    else -> "Error: ${e.message}"
                }
                android.util.Log.e("ChatActivity", "JNI load failed", e)
                runOnUiThread {
                    statusText.text = msg
                    statusText.setTextColor(0xFFF87171.toInt())
                    statusText.visibility = View.VISIBLE
                }
            }
        }
    }

    // ── Agent Setup ──

    private fun initAgent(engine: LlamaEngine) {
        val registry = ToolRegistry(this)
        registry.register(WebFetchTool())
        registry.register(WebSearchTool())
        registry.register(DeviceInfoTool(this))
        registry.register(FileReadTool(this))
        registry.register(FileWriteTool(this))
        registry.register(NotifyTool(this))
        registry.register(DateTimeTool())
        registry.register(CalculatorTool())
        // VisionDetectTool — only if detector is available
        registry.register(VisionDetectTool(this) { null }) // TODO: wire TFLiteDetector when loaded
        toolRegistry = registry
        agentLoop = AgentLoop(engine, registry)
        Log.i("ChatActivity", "Agent initialized with ${registry.toolNames().size} tools: ${registry.toolNames()}")
    }

    private fun toggleAgentMode() {
        agentMode = !agentMode
        agentBadge?.let { badge ->
            if (agentMode) {
                badge.text = "Agent"
                badge.setTextColor(0xFFFBBF24.toInt())
                badge.background = ContextCompat.getDrawable(this, R.drawable.badge_agent_bg)
                addSystemMessage("Agent mode enabled — tools available: web_search, web_fetch, device_info, calculate, datetime, file_read, file_write, send_notification, vision_detect")
            } else {
                badge.text = "Chat"
                badge.setTextColor(0xFF8B8B9E.toInt())
                badge.background = ContextCompat.getDrawable(this, R.drawable.mode_toggle_inactive)
                addSystemMessage("Chat mode — direct model responses")
            }
        }
        performHapticFeedback()
    }

    private fun addToolCallBubble(toolName: String, args: String): LinearLayout {
        val wrapper = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.START
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(4) }
        }

        val bubble = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            background = ContextCompat.getDrawable(this@ChatActivity, R.drawable.bubble_tool_call)
            setPadding(dp(12), dp(8), dp(12), dp(8))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { marginEnd = dp(52) }
        }

        bubble.addView(ImageView(this).apply {
            setImageResource(R.drawable.ic_tool)
            layoutParams = LinearLayout.LayoutParams(dp(16), dp(16)).apply { marginEnd = dp(6) }
        })

        bubble.addView(TextView(this).apply {
            text = "$toolName($args)"
            textSize = 12f; setTextColor(0xFFFBBF24.toInt())
            setTypeface(Typeface.MONOSPACE, Typeface.NORMAL)
            isSingleLine = true
        })

        wrapper.addView(bubble)
        messagesContainer.addView(wrapper)
        scrollToBottom()
        return wrapper
    }

    private fun addToolResultBubble(toolName: String, result: String) {
        val wrapper = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.START
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(2) }
        }

        val displayResult = if (result.length > 300) result.take(300) + "..." else result

        val bubble = TextView(this).apply {
            text = displayResult
            textSize = 11f; setTextColor(0xFF7B9FC7.toInt())
            background = ContextCompat.getDrawable(this@ChatActivity, R.drawable.bubble_tool_result)
            setPadding(dp(12), dp(8), dp(12), dp(8))
            setTypeface(Typeface.MONOSPACE, Typeface.NORMAL)
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { marginEnd = dp(52) }
            maxLines = 6

            // Expand/collapse on tap
            var expanded = false
            setOnClickListener {
                expanded = !expanded
                if (expanded) {
                    this.text = result
                    this.maxLines = Int.MAX_VALUE
                } else {
                    this.text = displayResult
                    this.maxLines = 6
                }
            }
        }

        wrapper.addView(bubble)
        messagesContainer.addView(wrapper)
        scrollToBottom()
    }

    // ── Message Handling ──

    private fun sendMessage() {
        if (isGenerating) return
        var text = inputField.text.toString().trim()
        val doc = pendingDoc
        val msgBitmap = pendingImageBitmap
        if (text.isEmpty()) {
            text = when { doc != null -> "Summarize this document."; msgBitmap != null -> "Describe this picture."; else -> return }
        }

        performHapticFeedback()
        val imm = getSystemService(INPUT_METHOD_SERVICE) as InputMethodManager
        imm.hideSoftInputFromWindow(inputField.windowToken, 0)
        inputField.setText("")
        removeSuggestions()

        // A document goes to the model with the question; the chat shows only a short "📎 name" line.
        val modelText = if (doc != null) DocReader.promptFor(doc, text) else text
        val shown = if (doc != null) "\uD83D\uDCCE ${doc.name}${if (doc.truncated) " (first part)" else ""}\n$text" else null
        pendingDoc = null
        if (msgBitmap == null) imagePreviewBar?.visibility = View.GONE

        messages.add(ChatMessage("user", modelText, msgBitmap, shown))
        addMessageBubble("user", shown ?: text, msgBitmap)

        messages.add(ChatMessage("assistant", ""))
        val assistantBubble = addMessageBubble("assistant", "\u2022 \u2022 \u2022")

        setGeneratingState(true)
        scope.launch { streamCompletion(modelText, assistantBubble) }
    }

    private fun addSystemMessage(text: String) {
        val container = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER
            setPadding(dp(24), dp(12), dp(24), dp(12))
        }
        val tv = TextView(this).apply {
            this.text = text; textSize = 12f; setTextColor(0xFF6B6B7E.toInt())
            gravity = Gravity.CENTER
            background = ContextCompat.getDrawable(this@ChatActivity, R.drawable.stat_chip_bg)
            setPadding(dp(14), dp(8), dp(14), dp(8))
        }
        container.addView(tv)
        messagesContainer.addView(container)
    }

    private fun addMessageBubble(role: String, text: String, imageBitmap: Bitmap? = null): TextView {
        val isUser = role == "user"
        val wrapper = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = if (isUser) Gravity.END else Gravity.START
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(8) }
        }

        wrapper.addView(TextView(this).apply {
            this.text = if (isUser) "You" else "Assistant"
            textSize = 10f
            setTextColor(if (isUser) 0xFF7B9FC7.toInt() else 0xFF34D399.toInt())
            setTypeface(null, Typeface.BOLD)
            gravity = if (isUser) Gravity.END else Gravity.START
            setPadding(dp(4), 0, dp(4), dp(2))
        })

        // Show attached image in user bubble
        if (isUser && imageBitmap != null) {
            val imgView = ImageView(this).apply {
                setImageBitmap(imageBitmap)
                adjustViewBounds = true
                scaleType = ImageView.ScaleType.FIT_CENTER
                layoutParams = LinearLayout.LayoutParams(dp(180), LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                    bottomMargin = dp(4)
                    if (isUser) gravity = Gravity.END
                }
            }
            wrapper.addView(imgView)
        }

        val displayText: CharSequence = if (!isUser && text != "\u2022 \u2022 \u2022") {
            renderMarkdown(text)
        } else { text }

        val bubble = TextView(this).apply {
            this.text = displayText; textSize = 14f; setTextColor(0xFFF0F0F5.toInt())
            background = ContextCompat.getDrawable(this@ChatActivity,
                if (isUser) R.drawable.bubble_user else R.drawable.bubble_assistant)
            setPadding(dp(16), dp(12), dp(16), dp(12))
            setLineSpacing(dp(3).toFloat(), 1f)
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                marginStart = if (isUser) dp(52) else 0
                marginEnd = if (isUser) 0 else dp(52)
            }
            tag = messages.lastIndex
            setOnLongClickListener { performHapticFeedback(); showMessageMenu(this); true }
        }

        wrapper.addView(bubble)
        wrapper.addView(TextView(this).apply {
            this.text = String.format("%tR", java.util.Date())
            textSize = 9f; setTextColor(0xFF4B4B5E.toInt())
            gravity = if (isUser) Gravity.END else Gravity.START
            setPadding(dp(4), dp(3), dp(4), 0)
        })

        messagesContainer.addView(wrapper)
        try {
            val anim = AnimationUtils.loadAnimation(this, R.anim.slide_in_bottom)
            wrapper.startAnimation(anim)
        } catch (_: Exception) {}
        scrollToBottom()
        return bubble
    }

    // ── Chat menu, message actions, settings ──

    private fun transcript(): String = messages.filter { it.content.isNotBlank() }
        .joinToString("\n\n") { (if (it.role == "user") "You: " else "AI: ") + (it.shown ?: it.content) }

    private fun copyText(label: String, text: String) {
        (getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(ClipData.newPlainText(label, text))
        Toast.makeText(this, R.string.copied_to_clipboard, Toast.LENGTH_SHORT).show()
    }

    private fun shareText(text: String) {
        startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text), "Share"))
    }

    private fun updateSendMic() {
        val typing = inputField.text.isNotBlank()
        if (isGenerating) { micView?.visibility = View.GONE; sendButton.visibility = View.GONE; return }
        sendButton.visibility = if (typing) View.VISIBLE else View.GONE
        micView?.visibility = if (typing) View.GONE else View.VISIBLE
    }

    /** Switch to any model already on this phone. Each model keeps its own chat, so switching never loses one. */
    private fun showModelPicker() {
        if (inferenceMode != MODE_ON_DEVICE) { Toast.makeText(this, "Pick another model from the home screen", Toast.LENGTH_SHORT).show(); return }
        if (isGenerating) { Toast.makeText(this, "Wait for the answer to finish", Toast.LENGTH_SHORT).show(); return }
        val files = com.nexus.v7.models.ModelDownloadManager(this).getDownloadedModelFiles().sortedBy { it.first }
        if (files.isEmpty()) return
        val current = intent.getStringExtra(EXTRA_MODEL_PATH)
        val names = files.map { (n, f) -> (if (f.absolutePath == current) "\u25CF " else "    ") + n.removeSuffix(".gguf") + "  \u00B7  ${f.length() / (1024 * 1024)} MB" }.toTypedArray()
        AlertDialog.Builder(this, R.style.Theme_NexusV7).setTitle("Switch model").setItems(names) { _, i ->
            val (name, f) = files[i]
            if (f.absolutePath == current) return@setItems
            persistChat()
            val vlm = java.io.File(f.path.removeSuffix(".gguf") + ".mmproj.gguf").exists()
            startActivity(Intent(this, ChatActivity::class.java).apply {
                putExtra(EXTRA_MODEL_PATH, f.absolutePath); putExtra(EXTRA_MODEL_NAME, name.removeSuffix(".gguf"))
                putExtra(EXTRA_INFERENCE_MODE, MODE_ON_DEVICE); putExtra(EXTRA_AUTH_TOKEN, chatAuthToken); putExtra(EXTRA_IS_VLM, vlm)
            })
            finish()
        }.show()
    }

    private fun showChatMenu() {
        val opts = listOf<Pair<String, () -> Unit>>(
            "New chat" to { confirmClear() },
            "Style and instructions" to { showChatSettings() },
            "Copy whole chat" to { if (messages.isEmpty()) Toast.makeText(this, "Nothing to copy yet", Toast.LENGTH_SHORT).show() else copyText("chat", transcript()) },
            "Share chat" to { if (messages.isEmpty()) Toast.makeText(this, "Nothing to share yet", Toast.LENGTH_SHORT).show() else shareText(transcript()) },
            "All chats" to { ActivityActivity.launch(this, "chats") },
        )
        AlertDialog.Builder(this, R.style.Theme_NexusV7).setItems(opts.map { it.first }.toTypedArray()) { _, i -> opts[i].second() }.show()
    }

    private fun showMessageMenu(view: View) {
        val idx = view.tag as? Int ?: return
        val msg = messages.getOrNull(idx) ?: return
        val shownText = msg.shown ?: msg.content
        val opts = mutableListOf<Pair<String, () -> Unit>>()
        opts += "Copy" to { copyText("message", if (msg.role == "user") (msg.shown?.substringAfter('\n') ?: msg.content) else msg.content) }
        opts += "Share" to { shareText(shownText) }
        if (!isGenerating && !agentMode) {
            if (msg.role == "assistant" && idx == messages.lastIndex && idx >= 1 && messages[idx - 1].imageBitmap == null) opts += "Regenerate answer" to { regenerate() }
            if (msg.role == "user" && idx == messages.lastIndex - 1 && msg.shown == null && msg.imageBitmap == null) opts += "Edit and resend" to { editLast() }
        }
        AlertDialog.Builder(this, R.style.Theme_NexusV7).setItems(opts.map { it.first }.toTypedArray()) { _, i -> opts[i].second() }.show()
    }

    /** Removes the last question and answer (messages and bubbles). Returns the question. */
    private fun dropLastExchange(): ChatMessage? {
        if (messages.size < 2 || messages.last().role != "assistant" || messages[messages.lastIndex - 1].role != "user") return null
        messages.removeAt(messages.lastIndex)
        val u = messages.removeAt(messages.lastIndex)
        repeat(2) { if (messagesContainer.childCount > 0) messagesContainer.removeViewAt(messagesContainer.childCount - 1) }
        return u
    }

    /** Make the on-device model remember exactly the messages still on screen. */
    private suspend fun rewindEngine() {
        val engine = llamaEngine ?: return
        if (!modelLoaded) return
        val earlier = messages.filter { it.content.isNotBlank() && (it.role == "user" || it.role == "assistant") }.map { it.role to it.content }
        val ok = earlier.isNotEmpty() && engine.loadHistory(listOf("system" to systemPrompt) + earlier)
        if (!ok) try { engine.setSystemPrompt(systemPrompt) } catch (_: Exception) {}
    }

    private fun regenerate() {
        if (isGenerating) return
        val u = dropLastExchange() ?: return
        setGeneratingState(true)
        scope.launch {
            rewindEngine()   // the model forgets the answer being replaced
            messages.add(u); addMessageBubble("user", u.shown ?: u.content)
            messages.add(ChatMessage("assistant", ""))
            val bubble = addMessageBubble("assistant", "\u2022 \u2022 \u2022")
            streamCompletion(u.content, bubble)
        }
    }

    private fun editLast() {
        if (isGenerating) return
        val u = dropLastExchange() ?: return
        scope.launch { rewindEngine() }
        inputField.setText(u.content); inputField.setSelection(inputField.text.length); inputField.requestFocus()
        (getSystemService(INPUT_METHOD_SERVICE) as InputMethodManager).showSoftInput(inputField, 0)
    }

    private fun showChatSettings() {
        var style = chatPrefs.style; var length = chatPrefs.length
        val box = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(20), dp(8), dp(20), dp(4)) }
        fun seg(title: String, hint: String, labels: List<String>, get: () -> Int, set: (Int) -> Unit) {
            box.addView(TextView(this).apply { text = title; textSize = 14f; setTextColor(0xFFF0F0F5.toInt()); setTypeface(null, Typeface.BOLD); setPadding(0, dp(10), 0, 0) })
            box.addView(TextView(this).apply { text = hint; textSize = 11f; setTextColor(0xFF6B6B7E.toInt()) })
            val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; setPadding(0, dp(6), 0, 0) }
            fun draw() {
                row.removeAllViews()
                labels.forEachIndexed { i, l -> row.addView(Ui.button(this, l, if (get() == i) Ui.Kind.PRIMARY else Ui.Kind.GHOST) { set(i); draw() }.apply {
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dp(6) }; setPadding(dp(4), dp(6), dp(4), dp(6)) }) }
            }
            draw(); box.addView(row)
        }
        seg("Answer style", "Precise gives the same answer each time; Creative varies more.", listOf("Precise", "Balanced", "Creative"), { style }, { style = it })
        seg("Answer length", "Longer answers take more time on a phone.", listOf("Short", "Normal", "Long"), { length }, { length = it })
        box.addView(TextView(this).apply { text = "Your instructions"; textSize = 14f; setTextColor(0xFFF0F0F5.toInt()); setTypeface(null, Typeface.BOLD); setPadding(0, dp(12), 0, 0) })
        box.addView(TextView(this).apply { text = "The assistant follows these in every answer. For example: \"Answer in simple English\" or \"Reply in Hindi\"."; textSize = 11f; setTextColor(0xFF6B6B7E.toInt()) })
        val field = EditText(this).apply {
            setText(chatPrefs.instructions); hint = "Optional"; textSize = 13f; setTextColor(0xFFF0F0F5.toInt()); setHintTextColor(0xFF4B4B5E.toInt())
            background = ContextCompat.getDrawable(this@ChatActivity, R.drawable.input_bg_dark); minLines = 2; maxLines = 5
            setPadding(dp(12), dp(10), dp(12), dp(10))
        }
        box.addView(field)
        AlertDialog.Builder(this, R.style.Theme_NexusV7).setTitle("Chat settings").setView(ScrollView(this).apply { addView(box) })
            .setPositiveButton("Save") { _, _ ->
                val changedInstructions = field.text.toString().trim() != chatPrefs.instructions
                chatPrefs.style = style; chatPrefs.length = length; chatPrefs.instructions = field.text.toString().trim()
                val engine = llamaEngine
                if (engine != null && modelLoaded) scope.launch { engine.setTemperature(chatPrefs.temperature); if (changedInstructions) rewindEngine() }
                Toast.makeText(this, "Saved", Toast.LENGTH_SHORT).show()
            }.setNegativeButton("Cancel", null).show()
    }

    // ── Starter suggestions on an empty chat ──

    private fun showSuggestions() {
        removeSuggestions()
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; setPadding(dp(4), dp(16), dp(4), dp(8))
        }
        box.addView(TextView(this).apply { text = "What can I help with?"; textSize = 16f; setTextColor(0xFFF0F0F5.toInt()); setTypeface(null, Typeface.BOLD); setPadding(dp(4), 0, 0, dp(4)) })
        box.addView(TextView(this).apply { text = "Ask a question, attach a document or a picture (\uD83D\uDCCE), or tap an idea:"; textSize = 12f; setTextColor(0xFF8B8B9E.toInt()); setPadding(dp(4), 0, 0, dp(8)) })
        val ideas = listOf(
            "\uD83D\uDCC4  Summarize a document" to { showAttachMenu() },
            "\uD83D\uDDBC  Ask about a picture" to { showAttachMenu() },
            "\u2709\uFE0F  Write a polite email asking for a day off" to { inputField.setText("Write a short, polite email asking my manager for a day off next Friday.") },
            "\uD83D\uDCA1  Explain something simply" to { inputField.setText("Explain how the internet works in simple words.") },
        )
        ideas.forEach { (label, act) ->
            box.addView(TextView(this).apply {
                text = label; textSize = 13f; setTextColor(0xFFF0F0F5.toInt())
                background = ContextCompat.getDrawable(this@ChatActivity, R.drawable.stat_chip_bg)
                setPadding(dp(14), dp(10), dp(14), dp(10))
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { bottomMargin = dp(8) }
                setOnClickListener { act(); inputField.setSelection(inputField.text.length) }
            })
        }
        suggestionsView = box
        messagesContainer.addView(box)
    }

    private fun removeSuggestions() { suggestionsView?.let { messagesContainer.removeView(it) }; suggestionsView = null }

    private fun performHapticFeedback() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val vibratorManager = getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as VibratorManager
                vibratorManager.defaultVibrator.vibrate(VibrationEffect.createOneShot(30, VibrationEffect.DEFAULT_AMPLITUDE))
            } else {
                @Suppress("DEPRECATION")
                val vibrator = getSystemService(Context.VIBRATOR_SERVICE) as Vibrator
                vibrator.vibrate(VibrationEffect.createOneShot(30, VibrationEffect.DEFAULT_AMPLITUDE))
            }
        } catch (_: Exception) {}
    }

    // ── Markdown Rendering ──

    private fun renderMarkdown(text: String): CharSequence {
        val sb = SpannableStringBuilder()
        val lines = text.split("\n")
        var inCodeBlock = false
        val codeBlockBuffer = StringBuilder()
        for ((idx, line) in lines.withIndex()) {
            if (line.trimStart().startsWith("```")) {
                if (inCodeBlock) {
                    val codeText = codeBlockBuffer.toString().trimEnd('\n')
                    val start = sb.length; sb.append(codeText); val end = sb.length
                    sb.setSpan(TypefaceSpan("monospace"), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                    sb.setSpan(ForegroundColorSpan(0xFF34D399.toInt()), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                    sb.setSpan(BackgroundColorSpan(0xFF121522.toInt()), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                    sb.append("\n"); codeBlockBuffer.clear(); inCodeBlock = false
                } else { inCodeBlock = true }
                continue
            }
            if (inCodeBlock) { codeBlockBuffer.append(line).append("\n"); continue }
            val trimmed = line.trimStart()
            if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
                sb.append("  \u2022 "); appendInlineMarkdown(sb, trimmed.substring(2))
            } else { appendInlineMarkdown(sb, line) }
            if (idx < lines.size - 1) sb.append("\n")
        }
        if (inCodeBlock && codeBlockBuffer.isNotEmpty()) {
            val codeText = codeBlockBuffer.toString().trimEnd('\n')
            val start = sb.length; sb.append(codeText); val end = sb.length
            sb.setSpan(TypefaceSpan("monospace"), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            sb.setSpan(ForegroundColorSpan(0xFF34D399.toInt()), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            sb.setSpan(BackgroundColorSpan(0xFF121522.toInt()), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        }
        return sb
    }

    private fun appendInlineMarkdown(sb: SpannableStringBuilder, text: String) {
        var i = 0
        while (i < text.length) {
            when {
                text[i] == '`' -> {
                    val end = text.indexOf('`', i + 1)
                    if (end > i) {
                        val code = text.substring(i + 1, end)
                        val start = sb.length; sb.append(code); val spanEnd = sb.length
                        sb.setSpan(TypefaceSpan("monospace"), start, spanEnd, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                        sb.setSpan(ForegroundColorSpan(0xFF7B9FC7.toInt()), start, spanEnd, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                        sb.setSpan(BackgroundColorSpan(0xFF1A1D2E.toInt()), start, spanEnd, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                        i = end + 1
                    } else { sb.append(text[i]); i++ }
                }
                i + 1 < text.length && text[i] == '*' && text[i + 1] == '*' -> {
                    val end = text.indexOf("**", i + 2)
                    if (end > i) {
                        val bold = text.substring(i + 2, end)
                        val start = sb.length; sb.append(bold); val spanEnd = sb.length
                        sb.setSpan(StyleSpan(Typeface.BOLD), start, spanEnd, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                        i = end + 2
                    } else { sb.append(text[i]); i++ }
                }
                text[i] == '*' -> {
                    val end = text.indexOf('*', i + 1)
                    if (end > i) {
                        val italic = text.substring(i + 1, end)
                        val start = sb.length; sb.append(italic); val spanEnd = sb.length
                        sb.setSpan(StyleSpan(Typeface.ITALIC), start, spanEnd, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                        i = end + 1
                    } else { sb.append(text[i]); i++ }
                }
                else -> { sb.append(text[i]); i++ }
            }
        }
    }

    // ── Chat History ──

    // ── Completion Streaming ──

    private suspend fun streamCompletion(userText: String, bubbleView: TextView) {
        exactTokens = -1; exactTps = -1.0; exactPromptTokens = -1
        // Agent mode: route through AgentLoop
        if (agentMode && inferenceMode == MODE_ON_DEVICE && agentLoop != null) {
            streamFromAgent(userText, bubbleView)
            return
        }

        if (inferenceMode == MODE_SERVER) {
            // Check network before attempting server inference
            if (!NexusApiClient.isNetworkAvailable(this@ChatActivity)) {
                val modelPath = intent.getStringExtra(EXTRA_MODEL_PATH)
                if (modelPath != null && java.io.File(modelPath).exists()) {
                    withContext(Dispatchers.Main) {
                        Toast.makeText(this@ChatActivity, "Offline — using on-device model", Toast.LENGTH_SHORT).show()
                    }
                    if (!modelLoaded) {
                        withContext(Dispatchers.Main) { bubbleView.text = "Loading local model..." }
                        loadModelViaJNI(modelPath)
                    }
                    streamFromJNI(userText, bubbleView)
                    return
                }
                withContext(Dispatchers.Main) {
                    bubbleView.text = "No network connection. Download a model for offline use."
                    messages.lastOrNull()?.content = bubbleView.text.toString()
                    setGeneratingState(false)
                }
                return
            }
            streamFromServer(userText, bubbleView)
        } else {
            streamFromJNI(userText, bubbleView)
        }
    }

    private suspend fun streamFromJNI(userText: String, bubbleView: TextView) {
        val startTime = System.currentTimeMillis()
        var tokenCount = 0
        val responseBuilder = StringBuilder()
        val engine = llamaEngine
        if (engine == null || !modelLoaded) {
            withContext(Dispatchers.Main) {
                bubbleView.text = "Error: Model not loaded"
                messages.lastOrNull()?.content = "Error: Model not loaded"
                setGeneratingState(false)
            }
            return
        }
        // The engine keeps the conversation itself (in llama.cpp's memory); send only the new message.
        // (Re-sending the whole history inside each message made the model repeat old answers and print
        // "[end of text]", and let answers run past the length limit.)
        engine.setThinking(false)
        val imageBytes = pendingImageBase64?.takeIf { deviceVision }?.let { Base64.decode(it, Base64.NO_WRAP) }
        withContext(Dispatchers.Main) { removeAttachedImage() }
        exactTokens = -1; exactTps = -1.0; exactPromptTokens = -1
        var strippedPrefix = false
        try {
            engine.setTemperature(chatPrefs.temperature)
            engine.chat(userText, chatPrefs.maxTokens, imageBytes).collect { token ->
                responseBuilder.append(token)
                if (!strippedPrefix) {
                    val currentText = responseBuilder.toString().trimStart()
                    if (currentText.startsWith("Assistant:")) {
                        responseBuilder.clear()
                        responseBuilder.append(currentText.removePrefix("Assistant:").trimStart())
                        strippedPrefix = true
                    } else if (currentText.length > 12) { strippedPrefix = true }
                }
                tokenCount++
                withContext(Dispatchers.Main) {
                    bubbleView.text = renderMarkdown(responseBuilder.toString())
                    scrollToBottom()
                    if (tokenCount % 10 == 0) {
                        val live = engine.lastStats()
                        if (live.genMs > 0) { currentTokPerSec = live.tokensPerSec; metricsText.text = String.format("%.1f t/s", currentTokPerSec) }
                    }
                }
            }
            val st = engine.lastStats()
            exactTokens = st.genTokens; exactTps = st.tokensPerSec; exactPromptTokens = st.promptTokens
        } catch (e: CancellationException) {
            val st = engine.lastStats()
            exactTokens = st.genTokens; exactTps = st.tokensPerSec; exactPromptTokens = st.promptTokens
        } catch (e: Exception) {
            android.util.Log.e("ChatActivity", "JNI inference error", e)
            withContext(Dispatchers.Main) {
                if (responseBuilder.isEmpty()) {
                    val msg = when {
                        e.javaClass.name.contains("UnsatisfiedLinkError") -> "Native library not loaded. Please restart the app."
                        e.message?.contains("not loaded") == true || e.message?.contains("state") == true ->
                            "Model not ready. Go back and re-select the model."
                        else -> "Error: ${e.message}"
                    }
                    bubbleView.text = msg
                    messages.lastOrNull()?.content = msg
                }
            }
        } finally { finalizeCompletion(tokenCount, startTime, responseBuilder, bubbleView) }
    }

    private suspend fun streamFromAgent(userText: String, bubbleView: TextView) {
        val startTime = System.currentTimeMillis()
        var tokenCount = 0
        val responseBuilder = StringBuilder()
        val agent = agentLoop ?: return
        var stepCount = 0

        // Build chat history for agent context
        val history = messages.dropLast(2).filter { it.content.isNotEmpty() }.takeLast(4).map { msg ->
            com.nexus.v7.agent.ChatMessage(msg.role, msg.content)
        }

        try {
            withContext(Dispatchers.Main) {
                agentStepText?.visibility = View.VISIBLE
                agentStepText?.text = "Agent thinking..."
            }

            agent.run(userText, history).collect { event ->
                when (event) {
                    is AgentEvent.Token -> {
                        responseBuilder.append(event.text)
                        tokenCount++
                        withContext(Dispatchers.Main) {
                            // Don't show tool call markup to user
                            val cleanText = responseBuilder.toString()
                                .replace(Regex("""<tool>.*?</tool>"""), "")
                                .trim()
                            if (cleanText.isNotEmpty()) {
                                bubbleView.text = renderMarkdown(cleanText)
                            }
                            scrollToBottom()
                            if (tokenCount % 10 == 0) {
                                val elapsed = (System.currentTimeMillis() - startTime) / 1000.0
                                if (elapsed > 0) {
                                    currentTokPerSec = tokenCount / elapsed
                                    metricsText.text = String.format("%.1f t/s", currentTokPerSec)
                                }
                            }
                        }
                    }
                    is AgentEvent.ToolExecution -> {
                        stepCount++
                        // Clear the token buffer for next iteration
                        responseBuilder.clear()
                        withContext(Dispatchers.Main) {
                            agentStepText?.text = "Step $stepCount/${AgentLoop.MAX_STEPS} \u2022 ${event.name}"
                            addToolCallBubble(event.name, event.args)
                        }
                    }
                    is AgentEvent.ToolResult -> {
                        withContext(Dispatchers.Main) {
                            addToolResultBubble(event.name, event.result)
                            agentStepText?.text = "Agent processing results..."
                        }
                    }
                    is AgentEvent.FinalAnswer -> {
                        withContext(Dispatchers.Main) {
                            val cleanAnswer = event.text
                                .replace(Regex("""<tool>.*?</tool>"""), "")
                                .trim()
                            bubbleView.text = renderMarkdown(cleanAnswer)
                            responseBuilder.clear()
                            responseBuilder.append(cleanAnswer)
                            agentStepText?.visibility = View.GONE
                        }
                    }
                    is AgentEvent.Error -> {
                        withContext(Dispatchers.Main) {
                            bubbleView.text = "Agent error: ${event.message}"
                            agentStepText?.visibility = View.GONE
                        }
                    }
                }
            }
        } catch (e: CancellationException) {
            // User cancelled
        } catch (e: Exception) {
            Log.e("ChatActivity", "Agent error", e)
            withContext(Dispatchers.Main) {
                if (responseBuilder.isEmpty()) {
                    bubbleView.text = "Agent error: ${e.message}"
                }
                agentStepText?.visibility = View.GONE
            }
        } finally {
            withContext(Dispatchers.Main) { agentStepText?.visibility = View.GONE }
            finalizeCompletion(tokenCount, startTime, responseBuilder, bubbleView)
        }
    }

    private suspend fun streamFromServer(userText: String, bubbleView: TextView) {
        val startTime = System.currentTimeMillis()
        var tokenCount = 0
        val responseBuilder = StringBuilder()

        try {
            // Only the newest document is sent in full; older ones are shown as their short "📎 name" line so the
            // request stays small.
            val window = messages.dropLast(1).takeLast(6)
            val lastDocAt = window.indexOfLast { it.shown != null }
            val messagesJson = mutableListOf<Map<String, Any>>()
            if (chatPrefs.instructions.isNotBlank()) messagesJson.add(mapOf("role" to "system", "content" to systemPrompt))
            window.forEachIndexed { i, msg -> messagesJson.add(mapOf("role" to msg.role, "content" to (if (msg.shown != null && i != lastDocAt) msg.shown!! else msg.content))) }

            val requestMap = mutableMapOf<String, Any>(
                "model" to modelFile,
                "method" to modelMethod,
                "messages" to messagesJson,
                "maxTokens" to chatPrefs.maxTokens,
                "temperature" to chatPrefs.temperature.toDouble()
            )

            // Include image for VLM
            val imageB64 = pendingImageBase64
            if (isVLM && imageB64 != null) {
                requestMap["image"] = imageB64
            }
            // Clear the pending image after including in request
            removeAttachedImage()

            val requestBody = gson.toJson(requestMap)
            val url = "${serverUrl.trimEnd('/')}/api/chat"
            val request = Request.Builder()
                .url(url)
                .post(requestBody.toRequestBody("application/json".toMediaType()))
                .build()

            currentCall = client.newCall(request)
            val response = withContext(Dispatchers.IO) { currentCall!!.execute() }

            if (!response.isSuccessful) {
                val errorBody = response.body?.string() ?: "Unknown error"
                withContext(Dispatchers.Main) {
                    bubbleView.text = "Error: ${response.code} $errorBody"
                    messages.lastOrNull()?.content = bubbleView.text.toString()
                }
                return
            }

            val body = response.body ?: throw java.io.IOException("Empty response body")
            withContext(Dispatchers.IO) {
                BufferedReader(InputStreamReader(body.byteStream())).use { reader ->
                    var line: String?
                    while (reader.readLine().also { line = it } != null) {
                        val l = line ?: continue
                        if (!l.startsWith("data: ")) continue
                        val data = l.removePrefix("data: ").trim()
                        if (data == "[DONE]") break
                        try {
                            val json = gson.fromJson(data, JsonObject::class.java)
                            if (json.has("tokens_generated")) {
                                // Exact numbers measured by the server's llama.cpp (not counted from chunks)
                                exactTokens = json.get("tokens_generated").asLong
                                exactTps = json.get("tokens_per_sec")?.asDouble ?: -1.0
                                exactPromptTokens = json.get("prompt_tokens")?.asLong ?: -1
                                continue
                            }
                            val text = json.get("text")?.asString ?: json.get("content")?.asString
                            val message = json.get("message")?.asString
                            val type = json.get("type")?.asString
                            if (text != null && type != "error") {
                                responseBuilder.append(text); tokenCount++
                                withContext(Dispatchers.Main) {
                                    bubbleView.text = renderMarkdown(responseBuilder.toString())
                                    scrollToBottom()
                                    if (tokenCount % 10 == 0) {
                                        val elapsed = (System.currentTimeMillis() - startTime) / 1000.0
                                        if (elapsed > 0) { currentTokPerSec = tokenCount / elapsed; metricsText.text = String.format("%.1f t/s", currentTokPerSec) }
                                    }
                                }
                            } else if (type == "error" || json.has("error")) {
                                val errorMsg = message ?: json.get("error")?.asString ?: "Server error"
                                withContext(Dispatchers.Main) { if (responseBuilder.isEmpty()) bubbleView.text = "Error: $errorMsg" }
                            }
                        } catch (_: Exception) {}
                    }
                }
            }
            response.close()
        } catch (e: Exception) {
            if (e.message?.contains("Canceled") != true) {
                // Try on-device fallback if server failed and no response yet
                val modelPath = intent.getStringExtra(EXTRA_MODEL_PATH)
                if (modelPath != null && java.io.File(modelPath).exists() && responseBuilder.isEmpty()) {
                    withContext(Dispatchers.Main) {
                        Toast.makeText(this@ChatActivity, "Server error — falling back to on-device", Toast.LENGTH_SHORT).show()
                        bubbleView.text = "Switching to local inference..."
                    }
                    if (!modelLoaded) loadModelViaJNI(modelPath)
                    streamFromJNI(userText, bubbleView)
                    return
                }
                withContext(Dispatchers.Main) { if (responseBuilder.isEmpty()) bubbleView.text = "Error: ${e.message}" }
            }
        } finally { finalizeCompletion(tokenCount, startTime, responseBuilder, bubbleView) }
    }

    private suspend fun finalizeCompletion(
        tokenCount: Int, startTime: Long, responseBuilder: StringBuilder,
        @Suppress("UNUSED_PARAMETER") bubbleView: TextView
    ) {
        currentCall = null
        val elapsed = (System.currentTimeMillis() - startTime) / 1000.0
        // Prefer llama.cpp's own counts; the fallback (chunks / wall time) is only an estimate.
        val tokens = if (exactTokens >= 0) exactTokens.toInt() else tokenCount
        val tokensPerSec = if (exactTps >= 0) exactTps else if (elapsed > 0) tokenCount / elapsed else 0.0
        @Suppress("NAME_SHADOWING") val tokenCount = tokens
        currentTokPerSec = tokensPerSec
        withContext(Dispatchers.Main) {
            messages.lastOrNull()?.content = responseBuilder.toString()
            if (tokenCount > 0) metricsText.text = if (exactPromptTokens >= 0)
                String.format("%d tok \u2022 %.1f t/s \u2022 %.1fs \u2022 read %d", tokenCount, tokensPerSec, elapsed, exactPromptTokens)
            else String.format("%d tok \u2022 %.1f t/s \u2022 %.1fs", tokenCount, tokensPerSec, elapsed)
            setGeneratingState(false)
            val memUsage = withContext(Dispatchers.IO) { getMemoryUsage() }
            updateResourcePanel(memUsage, -1)
            val modelName = intent.getStringExtra(EXTRA_MODEL_NAME) ?: "Model"
            val chatPrefs = getSharedPreferences("nexus_chat_metrics_v7", Context.MODE_PRIVATE)
            chatPrefs.edit()
                .putFloat("lastTokPerSec", tokensPerSec.toFloat())
                .putString("activeModelName", modelName)
                .putInt("lastTokenCount", tokenCount)
                .putFloat("lastElapsed", elapsed.toFloat())
                .putInt("lastMemoryUsage", memUsage)
                .putInt("totalInferences", chatPrefs.getInt("totalInferences", 0) + 1)
                .putInt("totalTokens", chatPrefs.getInt("totalTokens", 0) + tokenCount)
                .apply()
            reportInferenceMetrics(tokenCount, tokensPerSec, elapsed, memUsage, modelName)
        }
    }

    private fun reportInferenceMetrics(tokenCount: Int, tokensPerSec: Double, elapsed: Double, memUsage: Int, modelName: String) {
        val serverUrl = intent.getStringExtra(EXTRA_SERVER_URL) ?: ""
        val prefs = getSharedPreferences("nexus_v7", Context.MODE_PRIVATE)
        val deviceId = prefs.getString("device_id", null) ?: return
        val url = (if (serverUrl.isNotEmpty()) serverUrl else prefs.getString("server_url", "") ?: "").trimEnd('/')
        if (url.isEmpty()) return
        val apiClient = NexusApiClient(url)
        scope.launch {
            try {
                val batteryLevel = getBatteryLevel()
                val cpuUsage = withContext(Dispatchers.IO) { getCpuUsage() }
                apiClient.sendInferenceMetrics(deviceId, mapOf(
                    "tokensPerSec" to tokensPerSec, "tokenCount" to tokenCount, "elapsed" to elapsed,
                    "memoryUsage" to memUsage, "cpuUsage" to cpuUsage, "batteryLevel" to batteryLevel,
                    "activeModel" to modelName, "inferenceMode" to inferenceMode, "engineType" to "JNI",
                    "timestamp" to System.currentTimeMillis()
                ))
            } catch (_: Exception) {}
        }
    }

    private fun getBatteryLevel(): Int {
        val bm = getSystemService(Context.BATTERY_SERVICE) as? BatteryManager
        return bm?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY) ?: -1
    }

    // ── Resource Monitoring ──

    private fun createMetricBox(label: String, defaultValue: String): TextView {
        return TextView(this).apply {
            text = "$label\n$defaultValue"; textSize = 10f; setTextColor(0xFF8B8B9E.toInt())
            gravity = Gravity.CENTER; setPadding(dp(12), dp(4), dp(12), dp(4))
            setTypeface(Typeface.MONOSPACE, Typeface.BOLD)
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
    }

    private fun getMemoryUsage(): Int {
        val actManager = getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        val memInfo = ActivityManager.MemoryInfo()
        actManager.getMemoryInfo(memInfo)
        return ((1.0 - memInfo.availMem.toDouble() / memInfo.totalMem) * 100).toInt()
    }

    private fun getCpuUsage(): Int {
        try {
            val line: String
            java.io.RandomAccessFile("/proc/stat", "r").use { reader -> line = reader.readLine() }
            val parts = line.split("\\s+".toRegex())
            val idle = parts[4].toLong()
            val total = parts.drop(1).take(7).sumOf { it.toLong() }
            Thread.sleep(100)
            val line2: String
            java.io.RandomAccessFile("/proc/stat", "r").use { reader -> line2 = reader.readLine() }
            val parts2 = line2.split("\\s+".toRegex())
            val idle2 = parts2[4].toLong()
            val total2 = parts2.drop(1).take(7).sumOf { it.toLong() }
            val idleDiff = idle2 - idle; val totalDiff = total2 - total
            return if (totalDiff > 0) ((totalDiff - idleDiff) * 100 / totalDiff).toInt() else 0
        } catch (e: Exception) { return -1 }
    }

    private fun updateResourcePanel(memUsage: Int, cpuUsage: Int) {
        val memColor = getThresholdColor("memory", memUsage)
        val cpuColor = getThresholdColor("cpu", cpuUsage)
        ramMetricText.text = "RAM\n$memUsage%"; ramMetricText.setTextColor(memColor)
        cpuMetricText.text = "CPU\n${if (cpuUsage >= 0) "$cpuUsage%" else "N/A"}"
        cpuMetricText.setTextColor(if (cpuUsage >= 0) cpuColor else 0xFF8B8B9E.toInt())
        tpsMetricText.text = "Speed\n${if (currentTokPerSec > 0) String.format("%.1f t/s", currentTokPerSec) else "--"}"
        tpsMetricText.setTextColor(0xFF7B9FC7.toInt())
    }

    private fun getThresholdColor(metric: String, value: Int): Int {
        val thresholds = THRESHOLDS[metric] ?: return 0xFF8B8B9E.toInt()
        return when {
            value >= thresholds.second -> 0xFFF87171.toInt()
            value >= thresholds.first -> 0xFFFBBF24.toInt()
            else -> 0xFF8B8B9E.toInt()
        }
    }

    private fun startResourceMonitor() {
        resourcePanel.visibility = View.VISIBLE
        monitorJob?.cancel()
        monitorJob = scope.launch {
            while (isActive && isGenerating) {
                val memUsage = withContext(Dispatchers.IO) { getMemoryUsage() }
                val cpuUsage = withContext(Dispatchers.IO) { getCpuUsage() }
                withContext(Dispatchers.Main) { updateResourcePanel(memUsage, cpuUsage) }
                delay(2000)
            }
        }
    }

    private fun stopResourceMonitor() {
        monitorJob?.cancel(); monitorJob = null; warningBanner.visibility = View.GONE
    }

    private fun stopGeneration() {
        currentCall?.cancel(); currentCall = null; llamaEngine?.cancelChat(); setGeneratingState(false)
    }

    private fun setGeneratingState(generating: Boolean) {
        isGenerating = generating
        stopButton.visibility = if (generating) View.VISIBLE else View.GONE
        inputField.isEnabled = !generating
        updateSendMic()
        if (generating) startResourceMonitor() else { stopResourceMonitor(); persistChat() }
    }

    private fun scrollToBottom() { messagesScroll.post { messagesScroll.fullScroll(ScrollView.FOCUS_DOWN) } }
    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    override fun onDestroy() {
        super.onDestroy(); monitorJob?.cancel(); currentCall?.cancel(); scope.cancel()
    }
}
