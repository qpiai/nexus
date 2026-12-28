package com.nexus.v7

import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.graphics.LinearGradient
import android.graphics.Shader
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import android.net.Uri
import android.os.Bundle
import android.os.Environment
import android.os.StatFs
import android.view.Gravity
import android.view.View
import android.widget.*
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.cardview.widget.CardView
import androidx.core.content.ContextCompat
import com.google.gson.Gson
import com.google.gson.JsonObject
import com.nexus.v7.api.DeviceHardware
import com.nexus.v7.api.ModelInfo
import com.nexus.v7.api.NexusApiClient
import com.nexus.v7.api.VisionModelInfo
import com.nexus.v7.models.MobileModel
import com.nexus.v7.models.ModelDownloadManager
import com.nexus.v7.models.ModelDownloadService
import com.nexus.v7.models.DownloadCenter
import com.nexus.v7.models.DownloadState
import com.nexus.v7.engine.LlamaEngine
import com.nexus.v7.core.ConnectionManager
import com.nexus.v7.core.Settings
import com.nexus.v7.core.TraceStore
import com.nexus.v7.core.Ui
import com.nexus.v7.vision.VisionActivity
import kotlinx.coroutines.*
import java.io.RandomAccessFile
import java.util.*

class MainActivity : AppCompatActivity() {
    private val scope = CoroutineScope(Dispatchers.Main + SupervisorJob())
    private lateinit var apiClient: NexusApiClient
    private lateinit var prefs: SharedPreferences
    private lateinit var downloadManager: ModelDownloadManager
    private val gson = Gson()

    // UI elements
    private lateinit var statusBadge: TextView
    private lateinit var statusDot: View
    private lateinit var deviceInfoText: TextView
    private lateinit var logText: TextView
    private lateinit var logScroll: ScrollView
    private lateinit var modelsContainer: LinearLayout
    private lateinit var modelsSection: View
    private lateinit var refreshModelsBtn: Button
    private lateinit var modeOnDeviceBtn: Button
    private lateinit var modeServerBtn: Button
    private lateinit var storageText: TextView
    private lateinit var ramText: TextView
    private lateinit var visionModelsContainer: LinearLayout
    private lateinit var userGreeting: TextView

    private var deviceId: String? = null
    private var isConnected = false
    private var currentModels: List<ModelInfo> = emptyList()
    private var currentMobileModels: List<MobileModel> = emptyList()
    private var currentVisionModels: List<VisionModelInfo> = emptyList()

    private var inferenceMode = "on_device"
    private var lastTokPerSec: Double = 0.0
    private var activeModelName: String? = null
    private val downloadJobs = mutableMapOf<String, Job>()
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private var isNetworkAvailable = true

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = getSharedPreferences("nexus_v7", Context.MODE_PRIVATE)
        val serverUrl = prefs.getString("server_url", "") ?: ""
        apiClient = NexusApiClient(serverUrl)
        apiClient.appVersion = try { packageManager.getPackageInfo(packageName, 0).versionName } catch (e: Exception) { null }
        val authToken = prefs.getString("auth_token", null)
        if (authToken != null) apiClient.setAuthToken(authToken)
        prefs.getString("device_id", null)?.let { apiClient.deviceId = it }
        downloadManager = ModelDownloadManager(this)
        downloadManager.authToken = authToken
        prefs.getString("device_id", null)?.let { downloadManager.deviceId = it }
        buildUI()
        displayDeviceInfo()
        registerNetworkCallback()
        DownloadCenter.restore(this)
        observeDownloads()

        val savedMode = prefs.getString("inference_mode", "on_device") ?: "on_device"
        if (savedMode != "on_device") setInferenceMode(savedMode)
        if (inferenceMode == "on_device") loadLocalModels()
        if (!NexusApiClient.isNetworkAvailable(this)) {
            isNetworkAvailable = false
            log("Starting in offline mode")
            setInferenceMode("on_device")
            loadLocalModels()
        }
        // One connection for the whole app: it retries by itself and keeps going when this screen is closed.
        ConnectionManager.start(this)
        ConnectionService.sync(this)
        observeConnection()
    }

    private fun buildUI() {
        val root = ScrollView(this).apply {
            setBackgroundColor(0xFF080A12.toInt()); isVerticalScrollBarEnabled = false
        }
        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; setPadding(dp(16), dp(12), dp(16), dp(24))
        }

        // ── HERO HEADER ──
        val heroCard = FrameLayout(this).apply {
            background = ContextCompat.getDrawable(this@MainActivity, R.drawable.hero_card_bg)
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { bottomMargin = dp(16) }
        }
        val heroContent = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; setPadding(dp(20), dp(20), dp(20), dp(20))
        }

        val topRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
        }
        val titleLogo = ImageView(this).apply {
            setImageResource(R.drawable.qpiai_logo); scaleType = ImageView.ScaleType.FIT_CENTER
            val size = dp(44)
            layoutParams = LinearLayout.LayoutParams(size, size).apply { marginEnd = dp(12) }
        }
        val titleCol = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        val titleText = TextView(this).apply {
            text = "QpiAI Nexus"; textSize = 22f; setTextColor(0xFFF0F0F5.toInt())
            setTypeface(null, android.graphics.Typeface.BOLD); letterSpacing = -0.02f
        }
        titleText.post {
            val w = titleText.paint.measureText(titleText.text.toString())
            titleText.paint.shader = LinearGradient(0f, 0f, w, 0f,
                intArrayOf(0xFFF0F0F5.toInt(), 0xFF7B9FC7.toInt(), 0xFFD63384.toInt()),
                floatArrayOf(0f, 0.6f, 1f), Shader.TileMode.CLAMP)
            titleText.invalidate()
        }
        val subtitleText = TextView(this).apply {
            text = "Chat, agents and vision. On your phone."
            textSize = 11f; setTextColor(0xFF8B8B9E.toInt()); letterSpacing = 0.02f
        }
        titleCol.addView(titleText); titleCol.addView(subtitleText)

        val statusPill = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
            background = ContextCompat.getDrawable(this@MainActivity, R.drawable.stat_chip_bg)
            setPadding(dp(10), dp(5), dp(10), dp(5))
        }
        statusDot = View(this).apply {
            val size = dp(7); layoutParams = LinearLayout.LayoutParams(size, size).apply { marginEnd = dp(5) }
            background = ContextCompat.getDrawable(this@MainActivity, R.drawable.status_dot)
        }
        statusBadge = TextView(this).apply {
            text = "Offline"; textSize = 11f; setTextColor(0xFF8B8B9E.toInt())
            setTypeface(null, android.graphics.Typeface.BOLD)
        }
        statusPill.addView(statusDot); statusPill.addView(statusBadge)
        statusPill.setOnClickListener { ConnectionManager.reconnectNow(); Toast.makeText(this, "Checking the connection…", Toast.LENGTH_SHORT).show() }
        topRow.addView(titleLogo); topRow.addView(titleCol); topRow.addView(statusPill)
        topRow.addView(Ui.iconButton(this, "\u2699", "Settings") { startActivity(Intent(this, SettingsActivity::class.java)) })
        heroContent.addView(topRow)

        // User greeting + logout
        val userRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(10), 0, 0)
        }
        val userName = prefs.getString("user_name", null)
        userGreeting = TextView(this).apply {
            text = if (userName != null) "Hi, $userName \uD83D\uDC4B" else "Offline. Your downloaded models still work."
            textSize = 13f; setTextColor(0xFF7B9FC7.toInt())
            setTypeface(null, android.graphics.Typeface.BOLD)
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        userRow.addView(userGreeting)
        if (userName != null) {
            userRow.addView(Button(this).apply {
                text = "Log out"; textSize = 11f; setTextColor(0xFFF87171.toInt())
                setBackgroundColor(0x00000000); isAllCaps = false
                setPadding(dp(8), dp(4), dp(8), dp(4))
                setOnClickListener { logout() }
            })
        }
        heroContent.addView(userRow)

        heroCard.addView(heroContent); container.addView(heroCard)

        // ── Connection notice (only when the server cannot be reached) ──
        connectionBanner = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        container.addView(connectionBanner)

        // ── Quick actions ──
        val actionRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { bottomMargin = dp(16) }
        }
        fun quick(label: String, onClick: () -> Unit) = Ui.button(this, label, Ui.Kind.GHOST) { onClick() }.apply {
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dp(6) }
        }
        activityBtn = quick("Activity") { ActivityActivity.launch(this) }
        actionRow.addView(activityBtn)
        actionRow.addView(quick("History") { ActivityActivity.launch(this, "chats") })
        container.addView(actionRow)

        // ── QUICK STATS BAR ──
        val statsRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { bottomMargin = dp(16) }
        }
        storageText = createStatChip("\uD83D\uDCBE", "Storage", "...")
        ramText = createStatChip("\uD83E\uDDE0", "RAM", "...")
        statsRow.addView(storageText, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dp(8) })
        statsRow.addView(ramText, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        container.addView(statsRow)

        // ── INFERENCE MODE TOGGLE ──
        val modeCard = createCard()
        val modeContent = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; setPadding(dp(18), dp(18), dp(18), dp(18))
        }
        modeContent.addView(createSectionHeader("\u26A1", "Run models"))
        val modeToggle = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            background = ContextCompat.getDrawable(this@MainActivity, R.drawable.mode_toggle_bg)
            setPadding(dp(3), dp(3), dp(3), dp(3))
        }
        modeOnDeviceBtn = Button(this).apply {
            text = "On-Device"; textSize = 13f; setTypeface(null, android.graphics.Typeface.BOLD)
            setTextColor(0xFFFFFFFF.toInt())
            background = ContextCompat.getDrawable(this@MainActivity, R.drawable.mode_toggle_active)
            setPadding(dp(16), dp(10), dp(16), dp(10)); isAllCaps = false
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            setOnClickListener { setInferenceMode("on_device") }
        }
        modeServerBtn = Button(this).apply {
            text = "Server"; textSize = 13f; setTextColor(0xFF8B8B9E.toInt())
            background = ContextCompat.getDrawable(this@MainActivity, R.drawable.mode_toggle_inactive)
            setPadding(dp(16), dp(10), dp(16), dp(10)); isAllCaps = false
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            setOnClickListener { setInferenceMode("server") }
        }
        modeToggle.addView(modeOnDeviceBtn); modeToggle.addView(modeServerBtn)
        modeContent.addView(modeToggle)
        modeContent.addView(TextView(this).apply {
            text = "On-Device runs on this phone. Server uses your Nexus server."
            textSize = 11f; setTextColor(0xFF6B6B7E.toInt()); setPadding(0, dp(10), 0, 0)
            setLineSpacing(dp(2).toFloat(), 1f)
        })
        modeCard.addView(modeContent); container.addView(modeCard)

        updateStorageStatus()

        // ── VISION BUTTON ──
        container.addView(Button(this).apply {
            text = "\uD83D\uDC41\uFE0F  Vision"
            textSize = 14f; setTextColor(0xFFFFFFFF.toInt())
            setBackgroundColor(0xFF8b5cf6.toInt())
            setPadding(dp(16), dp(14), dp(16), dp(14)); isAllCaps = false
            setTypeface(null, android.graphics.Typeface.BOLD)
            setOnClickListener { VisionActivity.launch(this@MainActivity) }
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { bottomMargin = dp(16) }
        })

        // ── AVAILABLE MODELS (LLM) ──
        val modelsCard = createCard()
        modelsSection = modelsCard
        val modelsContent = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; setPadding(dp(18), dp(18), dp(18), dp(18))
        }
        val modelsHeader = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
        }
        modelsHeader.addView(createSectionHeader("\uD83E\uDDE0", "Models"), LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        refreshModelsBtn = Button(this).apply {
            text = "\u21BB  Refresh"; textSize = 11f; setTextColor(0xFF7B9FC7.toInt())
            setBackgroundColor(0x00000000); isAllCaps = false; setOnClickListener { loadModels() }
        }
        modelsHeader.addView(refreshModelsBtn)
        modelsContainer = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        modelsContainer.addView(createEmptyState("No models yet", "Connect to your server to get one"))
        modelsContent.addView(modelsHeader); modelsContent.addView(modelsContainer)
        modelsCard.addView(modelsContent); container.addView(modelsCard)

        // ── VISION MODELS SECTION ──
        val visionCard = createCard()
        val visionContent = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; setPadding(dp(18), dp(18), dp(18), dp(18))
        }
        visionContent.addView(createSectionHeader("\uD83D\uDC41\uFE0F", "Vision models"))
        visionModelsContainer = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        visionModelsContainer.addView(TextView(this).apply {
            text = "Connect to see vision models"
            textSize = 11f; setTextColor(0xFF6B6B7E.toInt()); gravity = Gravity.CENTER
            setPadding(0, dp(12), 0, dp(12))
        })
        visionContent.addView(visionModelsContainer)
        visionCard.addView(visionContent); container.addView(visionCard)

        // ── DEVICE INFO ──
        val deviceCard = createCard()
        val deviceContent = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; setPadding(dp(18), dp(18), dp(18), dp(18))
        }
        deviceContent.addView(createSectionHeader("\uD83D\uDCF1", "Device"))
        deviceInfoText = TextView(this).apply {
            textSize = 12f; setTextColor(0xFF8B8B9E.toInt()); setLineSpacing(dp(3).toFloat(), 1f)
        }
        deviceContent.addView(deviceInfoText); deviceCard.addView(deviceContent); deviceCard.visibility = View.GONE; container.addView(deviceCard)

        // ── CONNECTION LOG ──
        val logCard = createCard()
        val logContent = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; setPadding(dp(18), dp(18), dp(18), dp(18))
        }
        logContent.addView(createSectionHeader("\uD83D\uDCCB", "Log"))
        logScroll = ScrollView(this).apply {
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(160))
            background = ContextCompat.getDrawable(this@MainActivity, R.drawable.log_bg)
            setPadding(dp(10), dp(10), dp(10), dp(10))
        }
        logText = TextView(this).apply {
            text = "Ready...\n"; textSize = 10f; setTextColor(0xFF34D399.toInt())
            setTypeface(android.graphics.Typeface.MONOSPACE); setLineSpacing(dp(1).toFloat(), 1f)
        }
        logScroll.addView(logText); logContent.addView(logScroll)
        logCard.addView(logContent); logCard.visibility = View.GONE; container.addView(logCard)

        root.addView(container)
        setContentView(root)
        Ui.insets(this, root)
    }

    // ── UI Helpers ──

    private fun createCard(): CardView = CardView(this).apply {
        radius = dp(16).toFloat(); cardElevation = 0f; setCardBackgroundColor(0xFF0C0E1A.toInt())
        layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { bottomMargin = dp(12) }
    }

    private fun createSectionHeader(emoji: String, title: String): TextView = TextView(this).apply {
        text = "$emoji  $title"; textSize = 15f; setTextColor(0xFFF0F0F5.toInt())
        setTypeface(null, android.graphics.Typeface.BOLD); setPadding(0, 0, 0, dp(10)); letterSpacing = -0.01f
    }

    private fun createStatChip(emoji: String, label: String, value: String): TextView = TextView(this).apply {
        text = "$emoji $label\n$value"; textSize = 11f; setTextColor(0xFF8B8B9E.toInt())
        gravity = Gravity.CENTER
        background = ContextCompat.getDrawable(this@MainActivity, R.drawable.stat_chip_bg)
        setPadding(dp(12), dp(10), dp(12), dp(10))
    }

    private fun createEmptyState(title: String, subtitle: String): LinearLayout = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER
        setPadding(dp(16), dp(24), dp(16), dp(24))
        addView(TextView(this@MainActivity).apply { text = "\uD83E\uDD16"; textSize = 28f; gravity = Gravity.CENTER; setPadding(0, 0, 0, dp(8)) })
        addView(TextView(this@MainActivity).apply { text = title; textSize = 14f; setTextColor(0xFF8B8B9E.toInt()); gravity = Gravity.CENTER; setTypeface(null, android.graphics.Typeface.BOLD) })
        addView(TextView(this@MainActivity).apply { text = subtitle; textSize = 11f; setTextColor(0xFF6B6B7E.toInt()); gravity = Gravity.CENTER; setPadding(0, dp(4), 0, 0) })
    }

    // ── Logout ──

    private fun logout() {
        prefs.edit()
            .remove("auth_token")
            .remove("user_name")
            .remove("user_email")
            .remove("user_role")
            .remove("device_id")
            .remove("device_token")
            .apply()
        apiClient.disconnectSSE()
        ConnectionManager.stop(); stopService(Intent(this, ConnectionService::class.java))
        startActivity(Intent(this, LoginActivity::class.java))
        finish()
    }

    private fun displayDeviceInfo() {
        val hw = getDeviceHardware()
        deviceInfoText.text = buildString {
            appendLine("\u2022  ${hw.name}"); appendLine("\u2022  ${hw.platform}")
            appendLine("\u2022  ${hw.cpuModel} \u2022 ${hw.cpuCores} cores")
            appendLine("\u2022  ${hw.ramGB} GB RAM \u2022 ${hw.storageGB} GB Storage")
            append("\u2022  ${Build.SUPPORTED_ABIS.joinToString(", ")}")
        }
    }

    private fun getDeviceHardware(): DeviceHardware {
        val actManager = getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        val memInfo = ActivityManager.MemoryInfo(); actManager.getMemoryInfo(memInfo)
        val ramGB = (memInfo.totalMem / (1024L * 1024L * 1024L)).toInt()
        val stat = StatFs(Environment.getDataDirectory().path)
        val storageGB = (stat.totalBytes / (1024L * 1024L * 1024L)).toInt()
        val cpuCores = Runtime.getRuntime().availableProcessors()
        val cpuModel = try {
            RandomAccessFile("/proc/cpuinfo", "r").use { reader ->
                var line = reader.readLine()
                while (line != null) {
                    if (line.startsWith("Hardware") || line.startsWith("model name"))
                        return@use line.split(":").lastOrNull()?.trim() ?: Build.HARDWARE
                    line = reader.readLine()
                }
                Build.HARDWARE
            }
        } catch (e: Exception) { Build.HARDWARE }
        val gib = 1024.0 * 1024.0 * 1024.0
        return DeviceHardware(
            "${Build.MANUFACTURER} ${Build.MODEL}", "Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})",
            cpuModel, cpuCores, ramGB, storageGB,
            ramTotalGB = Math.round(memInfo.totalMem / gib * 100) / 100.0,
            ramAvailableGB = Math.round(memInfo.availMem / gib * 100) / 100.0,
            storageFreeGB = Math.round(stat.availableBytes / 1e9 * 100) / 100.0,
            abi = Build.SUPPORTED_ABIS.firstOrNull()
        )
    }

    // ── Connection ──

    private var lastStatus: ConnectionManager.Status? = null
    private var shownUpdateVersion: String? = null
    private lateinit var connectionBanner: LinearLayout
    private var activityBtn: Button? = null

    /** Follows the shared connection: status pill, offline banner, refreshing models when it comes back. */
    private fun observeConnection() {
        val settings = Settings(this)
        scope.launch {
            ConnectionManager.state.collect { st ->
                apiClient.updateServerUrl(settings.serverUrl)
                renderStatusPill(st); renderConnectionBanner(st)
                if (st.status == ConnectionManager.Status.ONLINE) {
                    deviceId = st.deviceId
                    st.deviceId?.let { apiClient.deviceId = it; downloadManager.deviceId = it }
                    val tok = settings.deviceToken ?: settings.authToken
                    apiClient.setAuthToken(tok); downloadManager.authToken = tok
                    isConnected = true
                    if (lastStatus != ConnectionManager.Status.ONLINE) { log("Connected to the server"); loadModels(); loadVisionModels() }
                } else isConnected = false
                lastStatus = st.status
            }
        }
        scope.launch { ConnectionManager.updateOffer.collect { o -> if (o != null && o.version != shownUpdateVersion) { shownUpdateVersion = o.version; offerAppUpdate(o) } } }
        scope.launch { ConnectionManager.events.collect { (type, data) -> if (type == "deploy") handleDeployEvent(data) } }
        scope.launch { TraceStore.live.collect { l -> activityBtn?.text = if (l != null) "\u25CF  Test running" else "Activity" } }
    }

    private fun renderStatusPill(st: ConnectionManager.State) {
        statusBadge.text = Ui.statusWord(st).trimEnd('\u2026')
        statusBadge.setTextColor(Ui.statusColor(st.status))
        statusDot.backgroundTintList = android.content.res.ColorStateList.valueOf(Ui.statusColor(st.status))
    }

    private fun renderConnectionBanner(st: ConnectionManager.State) {
        connectionBanner.removeAllViews()
        if (st.status != ConnectionManager.Status.OFFLINE && st.status != ConnectionManager.Status.SIGNED_OUT) return
        // A single failed try is usually a blip: stay quiet and let the app retry before showing a warning.
        if (st.status == ConnectionManager.Status.OFFLINE && st.attempt < 2) return
        val card = Ui.card(this)
        card.addView(Ui.title(this, if (st.status == ConnectionManager.Status.SIGNED_OUT) "Please sign in again" else "Can't reach your server", 14f, Ui.AMBER))
        card.addView(Ui.body(this, if (st.status == ConnectionManager.Status.SIGNED_OUT) st.detail else st.detail + "\nStill trying. Your downloaded models work meanwhile.").apply { setPadding(0, dp(4), 0, dp(10)) })
        card.addView(Ui.row(this).apply {
            if (st.status == ConnectionManager.Status.SIGNED_OUT) addView(Ui.button(this@MainActivity, "Sign in again") { startActivity(Intent(this@MainActivity, LoginActivity::class.java).putExtra("relogin", true)) })
            else addView(Ui.button(this@MainActivity, "Try now") { ConnectionManager.reconnectNow(); Toast.makeText(this@MainActivity, "Reconnecting…", Toast.LENGTH_SHORT).show() })
            addView(Ui.button(this@MainActivity, "Settings", Ui.Kind.GHOST) { startActivity(Intent(this@MainActivity, SettingsActivity::class.java)) }.apply { (layoutParams as? LinearLayout.LayoutParams)?.marginStart = dp(8) })
        })
        connectionBanner.addView(card)
    }

    private fun handleDeployEvent(data: String) {
        try {
            val json = gson.fromJson(data, JsonObject::class.java)
            val model = json.get("model")?.asString ?: return
            Toast.makeText(this, "Server push: downloading $model", Toast.LENGTH_SHORT).show()
            log(">> Deploy event: downloading $model"); startModelDownload(model)
        } catch (e: Exception) { log("Failed to parse deploy event: ${e.message}") }
    }

    // ── Inference Mode ──

    private fun setInferenceMode(mode: String) {
        inferenceMode = mode; prefs.edit().putString("inference_mode", mode).apply()
        if (mode == "on_device") {
            modeOnDeviceBtn.background = ContextCompat.getDrawable(this, R.drawable.mode_toggle_active)
            modeOnDeviceBtn.setTextColor(0xFFFFFFFF.toInt()); modeOnDeviceBtn.setTypeface(null, android.graphics.Typeface.BOLD)
            modeServerBtn.background = ContextCompat.getDrawable(this, R.drawable.mode_toggle_inactive)
            modeServerBtn.setTextColor(0xFF8B8B9E.toInt()); modeServerBtn.setTypeface(null, android.graphics.Typeface.NORMAL)
        } else {
            modeServerBtn.background = ContextCompat.getDrawable(this, R.drawable.mode_toggle_active)
            modeServerBtn.setTextColor(0xFFFFFFFF.toInt()); modeServerBtn.setTypeface(null, android.graphics.Typeface.BOLD)
            modeOnDeviceBtn.background = ContextCompat.getDrawable(this, R.drawable.mode_toggle_inactive)
            modeOnDeviceBtn.setTextColor(0xFF8B8B9E.toInt()); modeOnDeviceBtn.setTypeface(null, android.graphics.Typeface.NORMAL)
        }
        if (mode == "on_device") {
            if (currentMobileModels.isNotEmpty()) displayMobileModels(currentMobileModels) else loadModels()
        } else {
            if (currentModels.isNotEmpty()) displayModels(currentModels) else loadModels()
        }
    }

    private fun updateStorageStatus() {
        val availStorageMB = downloadManager.getAvailableSpaceMB()
        val storageGB = String.format("%.1f", availStorageMB / 1024.0)
        storageText.text = "\uD83D\uDCBE Storage\n${storageGB} GB free"
        val actManager = getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        val memInfo = ActivityManager.MemoryInfo(); actManager.getMemoryInfo(memInfo)
        val availRamMB = memInfo.availMem / (1024 * 1024)
        val totalRamMB = memInfo.totalMem / (1024 * 1024)
        ramText.text = "\uD83E\uDDE0 RAM\n${String.format("%.1f", availRamMB / 1024.0)} / ${String.format("%.1f", totalRamMB / 1024.0)} GB"
    }

    // ── LLM Models ──

    private fun loadModels() {
        scope.launch {
            try {
                log("Fetching available models...")
                if (inferenceMode == "on_device") {
                    val serverUrl = prefs.getString("server_url", "") ?: ""
                    if (serverUrl.isEmpty()) { log("No server URL — showing local models only"); loadLocalModels(); return@launch }
                    val result = downloadManager.fetchServerModels(serverUrl)
                    result.fold(
                        onSuccess = { serverModels ->
                            log("Found ${serverModels.size} mobile models")
                            val serverFiles = serverModels.map { it.file }.toSet()
                            val localOnly = buildLocalModels().filter { it.file !in serverFiles }
                            val merged = serverModels + localOnly
                            currentMobileModels = merged; displayMobileModels(merged)
                        },
                        onFailure = { e ->
                            log("Failed to fetch mobile models: ${e.message}")
                            try {
                                val models = apiClient.getModels()
                                log("Fallback: found ${models.size} models"); currentModels = models; displayModels(models)
                            } catch (e2: Exception) { log("Fallback also failed: ${e2.message}"); loadLocalModels() }
                        }
                    )
                } else {
                    val models = apiClient.getModels()
                    log("Found ${models.size} server models"); currentModels = models; displayModels(models)
                }
                updateStorageStatus()
            } catch (e: Exception) { log("Failed to load models: ${e.message}") }
        }
    }

    private fun loadLocalModels() {
        val localModels = buildLocalModels()
        if (localModels.isNotEmpty()) { log("Found ${localModels.size} local model(s)"); currentMobileModels = localModels; displayMobileModels(localModels) }
        else { log("No local models found"); displayMobileModels(emptyList()) }
        updateStorageStatus()
    }

    private fun buildLocalModels(): List<MobileModel> {
        return downloadManager.getDownloadedModelFiles().map { (filename, file) ->
            val sizeMB = (file.length() / (1024 * 1024)).toInt()
            val quant = extractQuantization(filename)
            val displayName = filename.removeSuffix(".gguf").replace("-", " ").replace("_", " ")
                .split(" ").joinToString(" ") { word ->
                    if (word.all { it.isUpperCase() || it.isDigit() }) word else word.replaceFirstChar { it.uppercase() }
                }
            MobileModel(id = "local_$filename", name = displayName, file = filename, sizeBytes = file.length(),
                sizeMB = sizeMB, quantization = quant, method = "GGUF", downloadUrl = "",
                recommendedRamGB = (sizeMB / 512).coerceAtLeast(2), mobileCompatible = sizeMB < 4096)
        }
    }

    private fun extractQuantization(filename: String): String {
        val lower = filename.lowercase()
        val patterns = listOf("q2_k","q3_k_s","q3_k_m","q3_k_l","q4_0","q4_1","q4_k_s","q4_k_m","q5_0","q5_1","q5_k_s","q5_k_m","q6_k","q8_0","f16","f32")
        return patterns.firstOrNull { lower.contains(it) }?.uppercase() ?: "GGUF"
    }

    /** The server has a newer build: offer it once per version; the system browser/installer does the download. */
    private fun offerAppUpdate(update: com.nexus.v7.api.UpdateOffer) {
        if (prefs.getString("update_dismissed", "") == update.version) return
        val link = prefs.getString("server_url", "")?.trimEnd('/').orEmpty() + update.url
        runOnUiThread {
            val sheet = com.google.android.material.bottomsheet.BottomSheetDialog(this, R.style.Theme_NexusV7)
            val col = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL; setPadding(dp(24), dp(24), dp(24), dp(28)); setBackgroundColor(0xFF0F1220.toInt())
            }
            col.addView(TextView(this).apply { text = "\u2728"; textSize = 34f })
            col.addView(Ui.title(this, "A new Nexus is ready", 20f).apply { setPadding(0, dp(8), 0, dp(4)) })
            val mb = if (update.size > 0) " \u00B7 ${update.size / (1024 * 1024)} MB" else ""
            col.addView(Ui.body(this, "Version ${update.version}$mb. Your chats and models stay.", Ui.MUTED, 14f).apply { setPadding(0, 0, 0, dp(20)) })
            col.addView(Ui.button(this, "Update now") {
                sheet.dismiss(); com.nexus.v7.core.AppUpdater.start(this, link, update.version)
            }.apply { layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(48)) })
            col.addView(Ui.button(this, "Not now", Ui.Kind.GHOST) {
                prefs.edit().putString("update_dismissed", update.version).apply(); sheet.dismiss()
            }.apply { layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(48)).apply { topMargin = dp(8) } })
            sheet.setContentView(col)
            sheet.show()
        }
    }

    private fun recRank(r: com.nexus.v7.api.Recommendation?) = (r?.pick ?: 9) * 10 + when (r?.verdict) { "best" -> 0; "safe" -> 1; null -> 1; "tight" -> 2; else -> 3 }
    private var showAllModels = false

    /** "Show all models (N more)" / "Show only the top picks" under a list that has picks. */
    private fun addShowAllToggle(hidden: Int, rerender: () -> Unit) {
        modelsContainer.addView(Button(this).apply {
            text = if (showAllModels) "Show only the top picks" else "Show all models ($hidden more)"
            textSize = 12f; isAllCaps = false; setTextColor(0xFF8B8B9E.toInt())
            setBackgroundColor(0x00000000)
            setOnClickListener { showAllModels = !showAllModels; rerender() }
        })
    }

    /** Highlights the server's recommendation: green outline on the pick, a status pill and the reason on every row. */
    private fun decorateRecommendation(row: LinearLayout, info: LinearLayout, rec: com.nexus.v7.api.Recommendation?) {
        if (rec == null) return
        val color = when (rec.verdict) { "best" -> 0xFF34D399.toInt(); "safe" -> 0xFF34D399.toInt(); "tight" -> 0xFFF59E0B.toInt(); else -> 0xFFF87171.toInt() }
        if (rec.verdict == "best") {
            row.background = android.graphics.drawable.GradientDrawable().apply {
                setColor(0x1434D399); setStroke(dp(2), 0xFF34D399.toInt()); cornerRadius = dp(12).toFloat()
            }
        }
        if (rec.verdict == "too_big") row.alpha = 0.6f
        info.addView(TextView(this).apply {
            text = (if (rec.verdict == "best") "\u2605 " else "") + rec.label
            textSize = 10f; setTypeface(null, android.graphics.Typeface.BOLD); setTextColor(color)
            setPadding(0, dp(3), 0, 0)
        })
        info.addView(TextView(this).apply { text = rec.reason; textSize = 10f; setTextColor(0xFF8B8B9E.toInt()) })
    }

    private fun displayModels(models0: List<ModelInfo>) {
        val sorted = models0.sortedBy { recRank(it.recommendation) }
        val hasPicks = sorted.any { it.recommendation?.pick != null }
        val models = if (hasPicks && !showAllModels) sorted.filter { it.recommendation?.pick != null } else sorted
        modelsContainer.removeAllViews()
        if (models.isEmpty()) { modelsContainer.addView(createEmptyState("No models found", "Quantize a model on the server first")); return }
        for ((i, model) in models.withIndex()) {
            val row = createModelRow(model)
            row.alpha = 0f; row.animate().alpha(1f).setStartDelay((i * 60).toLong()).setDuration(300).start()
            modelsContainer.addView(row)
        }
        if (hasPicks) addShowAllToggle(sorted.size - models.size) { displayModels(models0) }
    }

    private fun displayMobileModels(models0: List<MobileModel>) {
        val sorted = models0.sortedBy { recRank(it.recommendation) }
        val hasPicks = sorted.any { it.recommendation?.pick != null }
        val models = if (hasPicks && !showAllModels) sorted.filter { it.recommendation?.pick != null } else sorted
        modelsContainer.removeAllViews()
        if (models.isEmpty()) { modelsContainer.addView(createEmptyState("No GGUF models available", "Quantize a model in GGUF format on the server")); return }
        for ((i, model) in models.withIndex()) {
            val row = createMobileModelRow(model)
            row.alpha = 0f; row.animate().alpha(1f).setStartDelay((i * 60).toLong()).setDuration(300).start()
            modelsContainer.addView(row)
        }
        if (hasPicks) addShowAllToggle(sorted.size - models.size) { displayMobileModels(models0) }
    }

    private fun createMobileModelRow(model: MobileModel): View {
        val outerContainer = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(8) }
        }
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
            background = ContextCompat.getDrawable(this@MainActivity, R.drawable.model_row_bg)
            setPadding(dp(14), dp(12), dp(14), dp(12))
        }
        val info = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        val nameRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
        }
        nameRow.addView(TextView(this).apply {
            text = model.name; textSize = 13f; setTextColor(0xFFF0F0F5.toInt())
            setTypeface(null, android.graphics.Typeface.BOLD); isSingleLine = true
        })
        if (model.isVLM) {
            nameRow.addView(TextView(this).apply {
                text = "VLM"; textSize = 9f; setTextColor(0xFFFFFFFF.toInt())
                background = ContextCompat.getDrawable(this@MainActivity, R.drawable.badge_vlm_bg)
                setPadding(dp(5), dp(1), dp(5), dp(1))
                setTypeface(null, android.graphics.Typeface.BOLD)
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { marginStart = dp(6) }
            })
        }
        info.addView(nameRow)
        val subtitleRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(3), 0, 0)
        }
        subtitleRow.addView(TextView(this).apply {
            text = model.quantization; textSize = 10f; setTextColor(0xFF34D399.toInt())
            background = ContextCompat.getDrawable(this@MainActivity, R.drawable.badge_jni_bg)
            setPadding(dp(6), dp(1), dp(6), dp(1))
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { marginEnd = dp(6) }
        })
        subtitleRow.addView(TextView(this).apply {
            text = "${model.sizeMB} MB  \u2022  RAM ${model.recommendedRamGB} GB"; textSize = 10f
            setTextColor(if (model.mobileCompatible) 0xFF8B8B9E.toInt() else 0xFFFBBF24.toInt())
        })
        info.addView(subtitleRow); decorateRecommendation(row, info, model.recommendation); row.addView(info)

        // Buttons and the download panel are filled by renderModelActions() and refreshed live.
        row.addView(LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; tag = "actions_${model.file}" })
        outerContainer.addView(row)
        outerContainer.addView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; tag = "dlpanel_${model.file}"
            setPadding(dp(14), dp(4), dp(14), 0)
        })
        outerContainer.post { renderModelActions(model) }
        return outerContainer
    }


    // ── Model actions: download / pause / resume / cancel / chat / free memory / add vision / delete ──

    private fun smallButton(label: String, bg: Int, onClick: () -> Unit) = Button(this).apply {
        text = label; textSize = 12f; setTypeface(null, android.graphics.Typeface.BOLD)
        setTextColor(0xFFFFFFFF.toInt()); isAllCaps = false
        background = ContextCompat.getDrawable(this@MainActivity, bg)
        setPadding(dp(12), dp(6), dp(12), dp(6)); minWidth = 0; minimumWidth = 0
        layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { marginStart = dp(6) }
        setOnClickListener { onClick() }
    }

    private fun textButton(label: String, color: Int, onClick: () -> Unit) = TextView(this).apply {
        text = label; textSize = 12f; setTextColor(color); setPadding(dp(10), dp(6), dp(6), dp(6))
        setTypeface(null, android.graphics.Typeface.BOLD); setOnClickListener { onClick() }
    }

    private fun chip(label: String, color: Int) = TextView(this).apply {
        text = label; textSize = 10f; setTextColor(color)
        background = ContextCompat.getDrawable(this@MainActivity, R.drawable.badge_jni_bg)
        setPadding(dp(6), dp(1), dp(6), dp(1))
        layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { marginEnd = dp(6); topMargin = dp(4) }
    }

    private fun mbText(b: Long) = if (b >= 1024L * 1024 * 1024) String.format("%.2f GB", b / 1073741824.0) else "${b / (1024 * 1024)} MB"

    private fun etaText(st: DownloadState): String {
        if (st.bytesPerSec <= 0 || st.bytesTotal <= 0) return ""
        val sec = (st.bytesTotal - st.bytesDone) / st.bytesPerSec
        return when { sec < 60 -> " · ${sec}s left"; sec < 3600 -> " · ${sec / 60} min left"; else -> " · ${sec / 3600} h left" }
    }

    private fun renderModelActions(model: MobileModel) {
        val actions = findViewByTag<LinearLayout>("actions_${model.file}") ?: return
        val panel = findViewByTag<LinearLayout>("dlpanel_${model.file}") ?: return
        actions.removeAllViews(); panel.removeAllViews()
        val st = DownloadCenter.get(model.file)
        val downloaded = downloadManager.isModelDownloaded(model.file)
        val path = downloadManager.getModelFile(model.file).absolutePath
        val inMemory = LlamaEngine.loadedPath() == path
        val hasVision = downloaded && downloadManager.hasVisionAddon(model.file)

        when {
            st != null && st.active -> {
                actions.addView(textButton("Pause", 0xFFFBBF24.toInt()) { ModelDownloadService.pause(this, model.file) })
                actions.addView(textButton("Cancel", 0xFFF87171.toInt()) { ModelDownloadService.cancel(this, model.file) })
                panel.addView(ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
                    max = 1000; progress = (st.fraction * 1000).toInt(); isIndeterminate = st.bytesTotal <= 0
                    layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(4))
                })
                val what = if (st.part == "vision") "Vision add-on: " else ""
                val line = when (st.status) {
                    DownloadState.Status.WAITING_NETWORK -> (st.error ?: "Waiting for the network…") + " It keeps going by itself."
                    DownloadState.Status.QUEUED -> "Starting…"
                    else -> "$what${mbText(st.bytesDone)} of ${mbText(st.bytesTotal)} · ${mbText(st.bytesPerSec)}/s${etaText(st)}"
                }
                panel.addView(TextView(this).apply { text = line; textSize = 10f; setTextColor(0xFF8B8B9E.toInt()); setPadding(0, dp(3), 0, 0) })
                panel.addView(TextView(this).apply { text = "You can lock the phone or leave the app — the download continues."; textSize = 9f; setTextColor(0xFF5B5B6E.toInt()) })
            }
            !downloaded && st != null && (st.status == DownloadState.Status.PAUSED || st.status == DownloadState.Status.FAILED) -> {
                actions.addView(smallButton("Resume", R.drawable.btn_download_bg) { startDownload(model, model.vision) })
                actions.addView(textButton("Cancel", 0xFFF87171.toInt()) { ModelDownloadService.cancel(this, model.file); renderModelActions(model) })
                val pct = (st.fraction * 100).toInt()
                panel.addView(TextView(this).apply {
                    text = if (st.status == DownloadState.Status.FAILED) "Stopped at $pct%: ${st.error ?: "error"}. Resume continues from there."
                           else "Paused at $pct% (${mbText(st.bytesDone)}). Resume continues from there."
                    textSize = 10f; setTextColor(if (st.status == DownloadState.Status.FAILED) 0xFFF87171.toInt() else 0xFFFBBF24.toInt())
                })
            }
            downloaded -> {
                actions.addView(smallButton("Chat \u2192", R.drawable.btn_chat_bg) { launchOnDeviceChat(model) })
                actions.addView(textButton("\u22EF", 0xFFB0B0C0.toInt()) { showModelMenu(model, inMemory, hasVision) })
                val chips = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
                if (inMemory) chips.addView(chip("\u25CF In memory", 0xFF34D399.toInt()))
                if (hasVision) chips.addView(chip("\uD83D\uDC41 Sees pictures", 0xFFC4B5FD.toInt()))
                if (chips.childCount > 0) panel.addView(chips)
            }
            else -> {
                if (!model.mobileCompatible) actions.addView(TextView(this).apply { text = "\u26A0"; textSize = 14f; setPadding(0, 0, dp(4), 0) })
                actions.addView(smallButton("Get", R.drawable.btn_download_bg) { startDownload(model, model.vision) })
                if (model.vision && model.projectorSizeBytes > 0) panel.addView(TextView(this).apply {
                    text = "Includes the vision add-on (${mbText(model.projectorSizeBytes)}) so it can see pictures."
                    textSize = 9f; setTextColor(0xFFC4B5FD.toInt())
                })
            }
        }
    }

    private fun showModelMenu(model: MobileModel, inMemory: Boolean, hasVision: Boolean) {
        val options = mutableListOf<Pair<String, () -> Unit>>()
        options += "Chat" to { launchOnDeviceChat(model) }
        if (inMemory) options += "Free memory (unload model)" to {
            scope.launch(Dispatchers.IO) { try { LlamaEngine.getInstance(this@MainActivity).unload() } catch (_: Exception) {}
                runOnUiThread { log("Unloaded ${model.name}"); renderModelActions(model) } }
        }
        if (model.vision && !hasVision) options += "Add vision (see pictures)" to { startDownload(model, true) }
        options += "Delete from phone" to { confirmDelete(model, inMemory) }
        AlertDialog.Builder(this, R.style.Theme_NexusV7).setTitle(model.name)
            .setItems(options.map { it.first }.toTypedArray()) { _, i -> options[i].second() }.show()
    }

    private fun confirmDelete(model: MobileModel, inMemory: Boolean) {
        AlertDialog.Builder(this, R.style.Theme_NexusV7)
            .setTitle("Delete ${model.name}?")
            .setMessage("This frees ${mbText(downloadManager.getModelFile(model.file).length())} on your phone. You can download it again later.")
            .setPositiveButton("Delete") { _, _ ->
                scope.launch(Dispatchers.IO) {
                    if (inMemory) try { LlamaEngine.getInstance(this@MainActivity).unload() } catch (_: Exception) {}
                    downloadManager.deleteModel(model.file)
                    runOnUiThread { log("Deleted: ${model.file}"); displayMobileModels(currentMobileModels); updateStorageStatus() }
                }
            }
            .setNegativeButton("Keep", null).show()
    }

    private fun startDownload(model: MobileModel, withVision: Boolean) {
        val serverUrl = prefs.getString("server_url", "") ?: ""
        if (serverUrl.isEmpty()) { log("Error: No server URL configured"); return }
        // Android 13+: allow the progress notification (the download works either way).
        if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(this, android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 77)
        }
        log("Downloading ${model.file}${if (withVision) " + vision add-on" else ""}")
        ModelDownloadService.start(this, serverUrl, apiClient.getAuthToken(), model.file, withVision)
        renderModelActions(model)
    }

    /** Live progress for every row; refreshes the list when a download finishes. */
    private fun observeDownloads() {
        scope.launch {
            var last: Map<String, DownloadState> = emptyMap()
            DownloadCenter.states.collect { map ->
                for ((file, st) in map) {
                    if (last[file] == st) continue
                    currentMobileModels.firstOrNull { it.file == file }?.let { renderModelActions(it) }
                    if (st.status == DownloadState.Status.DONE && last[file]?.status != DownloadState.Status.DONE) {
                        log("Download complete: $file"); updateStorageStatus()
                        currentMobileModels.firstOrNull { it.file == file }?.let { renderModelActions(it) }
                    }
                }
                last = map
            }
        }
    }

    private fun launchOnDeviceChat(model: MobileModel) {
        val modelFile = downloadManager.getModelFile(model.file)
        if (!modelFile.exists()) { log("Model file not found: ${model.file}"); return }
        startActivity(Intent(this, ChatActivity::class.java).apply {
            putExtra(ChatActivity.EXTRA_MODEL_PATH, modelFile.absolutePath)
            putExtra(ChatActivity.EXTRA_MODEL_NAME, model.name)
            putExtra(ChatActivity.EXTRA_INFERENCE_MODE, ChatActivity.MODE_ON_DEVICE)
            putExtra(ChatActivity.EXTRA_AUTH_TOKEN, apiClient.getAuthToken())
            putExtra(ChatActivity.EXTRA_IS_VLM, model.isVLM)
        })
    }

    private fun createModelRow(model: ModelInfo): View {
        val outerContainer = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(8) }
        }
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
            background = ContextCompat.getDrawable(this@MainActivity, R.drawable.model_row_bg)
            setPadding(dp(14), dp(12), dp(14), dp(12))
        }
        val info = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        info.addView(TextView(this).apply {
            text = model.name; textSize = 13f; setTextColor(0xFFF0F0F5.toInt())
            setTypeface(null, android.graphics.Typeface.BOLD); isSingleLine = true
        })
        val subtitleRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; setPadding(0, dp(3), 0, 0)
        }
        subtitleRow.addView(TextView(this).apply {
            text = model.method; textSize = 10f; setTextColor(0xFF34D399.toInt())
            background = ContextCompat.getDrawable(this@MainActivity, R.drawable.badge_jni_bg)
            setPadding(dp(6), dp(1), dp(6), dp(1))
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { marginEnd = dp(6) }
        })
        subtitleRow.addView(TextView(this).apply { text = "${model.sizeMB} MB"; textSize = 10f; setTextColor(0xFF8B8B9E.toInt()) })
        info.addView(subtitleRow); decorateRecommendation(row, info, model.recommendation); row.addView(info)
        val isGGUF = model.method == "GGUF"
        val isDownloaded = isGGUF && downloadManager.isModelDownloaded(model.file)
        if (inferenceMode == "server") {
            if (isGGUF) {
                row.addView(Button(this).apply {
                    text = "Chat \u2192"; textSize = 12f; setTypeface(null, android.graphics.Typeface.BOLD)
                    setTextColor(0xFFFFFFFF.toInt())
                    background = ContextCompat.getDrawable(this@MainActivity, R.drawable.btn_chat_bg)
                    setPadding(dp(14), dp(7), dp(14), dp(7)); isAllCaps = false
                    setOnClickListener { launchChat(model) }
                })
            }
        } else if (isGGUF) {
            if (isDownloaded) {
                row.addView(Button(this).apply {
                    text = "Chat \u2192"; textSize = 12f; setTypeface(null, android.graphics.Typeface.BOLD)
                    setTextColor(0xFFFFFFFF.toInt())
                    background = ContextCompat.getDrawable(this@MainActivity, R.drawable.btn_chat_bg)
                    setPadding(dp(14), dp(7), dp(14), dp(7)); isAllCaps = false
                    setOnClickListener { launchChat(model) }
                })
            } else {
                row.addView(Button(this).apply {
                    text = "Get"; textSize = 12f; setTypeface(null, android.graphics.Typeface.BOLD)
                    setTextColor(0xFFFFFFFF.toInt())
                    background = ContextCompat.getDrawable(this@MainActivity, R.drawable.btn_download_bg)
                    setPadding(dp(16), dp(7), dp(16), dp(7)); isAllCaps = false
                    tag = "dl_btn_${model.file}"; setOnClickListener { startModelDownload(model.file) }
                })
            }
        }
        outerContainer.addView(row)
        if (isGGUF && !isDownloaded) {
            outerContainer.addView(ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
                max = 100; progress = 0; visibility = View.GONE; tag = "progress_${model.file}"
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(3)).apply { topMargin = dp(2); marginStart = dp(14); marginEnd = dp(14) }
            })
            outerContainer.addView(TextView(this).apply {
                text = ""; textSize = 10f; setTextColor(0xFF8B8B9E.toInt()); visibility = View.GONE
                tag = "progress_text_${model.file}"; setPadding(dp(14), dp(2), dp(14), 0)
            })
        }
        return outerContainer
    }

    private fun startModelDownload(filename: String) {
        val serverUrl = prefs.getString("server_url", "") ?: ""
        if (serverUrl.isEmpty()) { log("Error: No server URL configured"); return }
        log("Downloading $filename (continues in the background)")
        ModelDownloadService.start(this, serverUrl, apiClient.getAuthToken(), filename, false)
    }

    @Suppress("UNCHECKED_CAST")
    private fun <T : View> findViewByTag(tag: String): T? = findViewWithTag(modelsContainer, tag) as? T
    private fun findViewWithTag(root: View, tag: String): View? {
        if (root.tag == tag) return root
        if (root is android.view.ViewGroup) { for (i in 0 until root.childCount) { findViewWithTag(root.getChildAt(i), tag)?.let { return it } } }
        return null
    }

    private fun launchChat(model: ModelInfo) {
        if (inferenceMode == "server") {
            val serverUrl = prefs.getString("server_url", "") ?: ""; if (serverUrl.isEmpty()) { log("Error: No server URL configured"); return }
            startActivity(Intent(this, ChatActivity::class.java).apply {
                putExtra(ChatActivity.EXTRA_MODEL_NAME, model.name); putExtra(ChatActivity.EXTRA_INFERENCE_MODE, ChatActivity.MODE_SERVER)
                putExtra(ChatActivity.EXTRA_SERVER_URL, serverUrl); putExtra(ChatActivity.EXTRA_MODEL_FILE, model.file)
                putExtra(ChatActivity.EXTRA_MODEL_METHOD, model.method); putExtra(ChatActivity.EXTRA_AUTH_TOKEN, apiClient.getAuthToken())
                putExtra(ChatActivity.EXTRA_IS_VLM, model.isVLM)
            })
        } else {
            val modelFile = downloadManager.getModelFile(model.file)
            if (!modelFile.exists()) { log("Model file not found: ${model.file}"); return }
            startActivity(Intent(this, ChatActivity::class.java).apply {
                putExtra(ChatActivity.EXTRA_MODEL_PATH, modelFile.absolutePath); putExtra(ChatActivity.EXTRA_MODEL_NAME, model.name)
                putExtra(ChatActivity.EXTRA_INFERENCE_MODE, ChatActivity.MODE_ON_DEVICE); putExtra(ChatActivity.EXTRA_AUTH_TOKEN, apiClient.getAuthToken())
            })
        }
    }

    // ── Vision Models ──

    private fun loadVisionModels() {
        scope.launch {
            try {
                val models = apiClient.getVisionModels()
                currentVisionModels = models
                displayVisionModels(models)
                log("Found ${models.size} vision models")
            } catch (e: Exception) { log("Failed to load vision models: ${e.message}") }
        }
    }

    private fun displayVisionModels(models: List<VisionModelInfo>) {
        visionModelsContainer.removeAllViews()
        if (models.isEmpty()) {
            visionModelsContainer.addView(TextView(this).apply {
                text = "No vision models available"; textSize = 11f; setTextColor(0xFF6B6B7E.toInt())
                gravity = Gravity.CENTER; setPadding(0, dp(12), 0, dp(12))
            })
            return
        }
        for (model in models) {
            val row = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
                background = ContextCompat.getDrawable(this@MainActivity, R.drawable.model_row_bg)
                setPadding(dp(12), dp(8), dp(12), dp(8))
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(4) }
            }
            val info = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL; layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            }
            info.addView(TextView(this).apply { text = model.name; textSize = 11f; setTextColor(0xFFF0F0F5.toInt()); isSingleLine = true })
            val badges = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; setPadding(0, dp(2), 0, 0) }
            badges.addView(TextView(this).apply {
                text = model.format; textSize = 9f; setTextColor(0xFF34D399.toInt())
                background = ContextCompat.getDrawable(this@MainActivity, R.drawable.badge_jni_bg)
                setPadding(dp(4), dp(1), dp(4), dp(1))
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { marginEnd = dp(4) }
            })
            badges.addView(TextView(this).apply {
                text = model.task.replaceFirstChar { it.uppercase() }; textSize = 9f; setTextColor(0xFF06B6D4.toInt())
                background = ContextCompat.getDrawable(this@MainActivity, R.drawable.badge_task_bg)
                setPadding(dp(4), dp(1), dp(4), dp(1))
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { marginEnd = dp(4) }
            })
            badges.addView(TextView(this).apply { text = "${model.sizeMB}MB"; textSize = 9f; setTextColor(0xFF8B8B9E.toInt()) })
            info.addView(badges); row.addView(info)
            visionModelsContainer.addView(row)
        }
    }

    // ── System Metrics ──

    private fun getCpuUsage(): Int {
        try {
            val line: String; RandomAccessFile("/proc/stat", "r").use { reader -> line = reader.readLine() }
            val parts = line.split("\\s+".toRegex()); val idle = parts[4].toLong()
            val total = parts.drop(1).take(7).sumOf { it.toLong() }; Thread.sleep(100)
            val line2: String; RandomAccessFile("/proc/stat", "r").use { reader -> line2 = reader.readLine() }
            val parts2 = line2.split("\\s+".toRegex()); val idle2 = parts2[4].toLong()
            val total2 = parts2.drop(1).take(7).sumOf { it.toLong() }
            val idleDiff = idle2 - idle; val totalDiff = total2 - total
            return if (totalDiff > 0) ((totalDiff - idleDiff) * 100 / totalDiff).toInt() else 0
        } catch (e: Exception) { return -1 }
    }

    private fun getBatteryLevel(): Int {
        val bm = getSystemService(Context.BATTERY_SERVICE) as? android.os.BatteryManager
        return bm?.getIntProperty(android.os.BatteryManager.BATTERY_PROPERTY_CAPACITY) ?: -1
    }

    private fun setConnectionStatus(@Suppress("UNUSED_PARAMETER") connected: Boolean) { renderStatusPill(ConnectionManager.state.value) }

    private fun log(msg: String) { val time = String.format("%tT", Date()); logText.append("[$time] $msg\n"); logScroll.post { logScroll.fullScroll(ScrollView.FOCUS_DOWN) } }
    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    // ── Network Monitoring ──

    private fun registerNetworkCallback() {
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        isNetworkAvailable = NexusApiClient.isNetworkAvailable(this)

        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                runOnUiThread {
                    if (!isNetworkAvailable) {
                        isNetworkAvailable = true
                        log("Network restored")
                        Toast.makeText(this@MainActivity, "Network restored", Toast.LENGTH_SHORT).show()
                        updateConnectionStatusForNetwork()
                    }
                }
            }
            override fun onLost(network: Network) {
                runOnUiThread {
                    isNetworkAvailable = false
                    log("Network lost")
                    updateConnectionStatusForNetwork()
                    if (inferenceMode == "server") {
                        val localModels = buildLocalModels()
                        if (localModels.isNotEmpty()) {
                            log("Auto-switching to on-device mode (${localModels.size} local models)")
                            setInferenceMode("on_device")
                            Toast.makeText(this@MainActivity, "Offline — switched to on-device mode", Toast.LENGTH_LONG).show()
                        }
                    }
                }
            }
        }
        networkCallback = callback
        val request = NetworkRequest.Builder()
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .build()
        cm.registerNetworkCallback(request, callback)
    }

    private fun unregisterNetworkCallback() {
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        networkCallback?.let { cm?.unregisterNetworkCallback(it) }
    }

    private fun updateConnectionStatusForNetwork() { renderStatusPill(ConnectionManager.state.value); if (isNetworkAvailable) ConnectionManager.reconnectNow() }

    override fun onResume() {
        super.onResume()
        if (ConnectionManager.state.value.status != ConnectionManager.Status.ONLINE) ConnectionManager.reconnectNow()
        if (inferenceMode == "on_device" && currentMobileModels.isNotEmpty()) displayMobileModels(currentMobileModels)
        else if (inferenceMode == "server" && currentModels.isNotEmpty()) displayModels(currentModels)
        val chatPrefs = getSharedPreferences("nexus_chat_metrics_v7", Context.MODE_PRIVATE)
        val savedTokPerSec = chatPrefs.getFloat("lastTokPerSec", 0f).toDouble()
        val savedModelName = chatPrefs.getString("activeModelName", null)
        if (savedTokPerSec > 0) lastTokPerSec = savedTokPerSec
        if (!savedModelName.isNullOrEmpty()) activeModelName = savedModelName
        updateStorageStatus()
    }

    override fun onDestroy() {
        super.onDestroy(); unregisterNetworkCallback(); apiClient.disconnectSSE(); downloadJobs.values.forEach { it.cancel() }; scope.cancel()
    }
}
