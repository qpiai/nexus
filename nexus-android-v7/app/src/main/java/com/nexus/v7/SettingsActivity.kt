package com.nexus.v7

import android.content.Context
import android.app.Activity
import android.content.Intent
import androidx.activity.result.contract.ActivityResultContracts
import android.net.Uri
import android.os.Bundle
import android.text.InputType
import android.view.View
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import com.nexus.v7.core.ConnectionManager
import com.nexus.v7.core.DeviceInfo
import com.nexus.v7.core.Settings
import com.nexus.v7.core.TraceStore
import com.nexus.v7.core.Ui
import com.nexus.v7.core.Ui.dp
import com.nexus.v7.api.NEXUS_LLAMA_CPP_BUILD
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/** Connect, reconnect and sign in again without restarting the app, plus the phone's own choices. */
class SettingsActivity : AppCompatActivity() {
    private val scope = CoroutineScope(Dispatchers.Main + SupervisorJob())
    private lateinit var settings: Settings
    private lateinit var statusBox: LinearLayout
    private lateinit var updateBox: LinearLayout
    private lateinit var urlField: EditText
    private lateinit var bgBox: LinearLayout
    private lateinit var modelsBox: LinearLayout
    private var busyModel: String? = null

    /** Scan the QR on the Nexus web page (Devices) to point this phone at a server and sign in, no typing. */
    private val qrLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        if (r.resultCode != Activity.RESULT_OK) return@registerForActivityResult
        val url = r.data?.getStringExtra(QRScanActivity.EXTRA_SERVER_URL) ?: return@registerForActivityResult
        val token = r.data?.getStringExtra(QRScanActivity.EXTRA_PAIRING_TOKEN)
        urlField.setText(url)
        settings.serverUrl = url
        if (token != null) settings.prefs.edit().putString("auth_token", token).remove("device_token").remove("offline_mode").apply()
        else settings.deviceToken = null
        ConnectionManager.settingsChanged(); ConnectionService.sync(this)
        Toast.makeText(this, if (token != null) "Paired. Connecting\u2026" else "Address saved. Connecting\u2026", Toast.LENGTH_SHORT).show()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        settings = Settings(this)
        val page = Ui.page(this, "Settings") { finish() }
        val c = page.content

        // ── Connection ──
        c.addView(Ui.section(this, "Connection", "\uD83D\uDD17"))
        statusBox = Ui.card(this)
        c.addView(statusBox)

        val addr = Ui.card(this)
        addr.addView(Ui.button(this, "\uD83D\uDCF7  Scan QR to connect") { qrLauncher.launch(Intent(this, QRScanActivity::class.java)) }
            .apply { layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(this@SettingsActivity, 48)).apply { bottomMargin = dp(this@SettingsActivity, 14) } })
        addr.addView(Ui.title(this, "Or type the address", 14f))
        addr.addView(Ui.body(this, "Link changed? Paste the new one.", Ui.DIM, 11f).apply { setPadding(0, dp(this@SettingsActivity, 2), 0, dp(this@SettingsActivity, 8)) })
        urlField = EditText(this).apply {
            setText(settings.serverUrl); hint = "https://your-nexus-address"; textSize = 13f; setTextColor(Ui.TEXT); setHintTextColor(0xFF4B4B5E.toInt())
            inputType = InputType.TYPE_TEXT_VARIATION_URI; isSingleLine = true
            background = ContextCompat.getDrawable(this@SettingsActivity, R.drawable.input_bg_dark)
            setPadding(dp(this@SettingsActivity, 14), dp(this@SettingsActivity, 10), dp(this@SettingsActivity, 14), dp(this@SettingsActivity, 10))
        }
        addr.addView(urlField)
        addr.addView(Ui.row(this).apply {
            setPadding(0, dp(this@SettingsActivity, 10), 0, 0)
            addView(Ui.button(this@SettingsActivity, "Save") { saveAddress() })
        })
        c.addView(addr)

        // ── Updates ──
        updateBox = Ui.card(this)
        c.addView(updateBox)

        // ── Models on this phone ──
        c.addView(Ui.section(this, "Models", "\uD83E\uDDE0"))
        modelsBox = Ui.card(this)
        c.addView(modelsBox)

        // ── Remote tests and background ──
        c.addView(Ui.section(this, "Remote tests", "\uD83D\uDCE1"))
        val rt = Ui.card(this)
        rt.addView(Ui.switchRow(this, "Stay connected", "Your server can reach this phone with the app closed.", settings.stayConnected) {
            settings.stayConnected = it; ConnectionService.sync(this); if (it) ConnectionManager.reconnectNow()
        })
        rt.addView(Ui.divider(this))
        rt.addView(Ui.switchRow(this, "Allow remote tests", "Let your server run questions and speed tests here.", settings.allowRemoteTests) { settings.allowRemoteTests = it })
        rt.addView(Ui.divider(this))
        rt.addView(Ui.switchRow(this, "Only while charging", "Tests warm up the phone.", settings.testsOnlyWhileCharging) { settings.testsOnlyWhileCharging = it })
        c.addView(rt)

        c.addView(Ui.section(this, "Speed", "\u26A1"))
        val sp = Ui.card(this)
        fun pick(title: String, hint: String, names: List<String>, keys: List<String>, cur: String, set: (String) -> Unit, note: String) {
            val label = Ui.body(this, "$hint\nNow: ${names[keys.indexOf(cur).coerceAtLeast(0)]}", Ui.MUTED, 12f)
            sp.addView(Ui.title(this, title, 14f)); sp.addView(label)
            sp.addView(Ui.button(this, "Change", Ui.Kind.GHOST) {
                androidx.appcompat.app.AlertDialog.Builder(this).setTitle(title).setSingleChoiceItems(names.toTypedArray(), keys.indexOf(cur).coerceAtLeast(0)) { d, i ->
                    set(keys[i]); label.text = "$hint\nNow: ${names[i]}\n$note"; d.dismiss() }.show()
            })
        }
        pick("Engine for server tests", "Which llama.cpp engine runs tests your server sends. Chat in the app always uses the in-app engine.",
            listOf("Auto (fastest measured)", "In-app (JNI)", "llama-server (separate process)", "Ollama (built in)"), listOf("auto", "jni", "server", "ollama"), settings.engineChoice, { settings.engineChoice = it }, "Saved.")
        sp.addView(Ui.divider(this))
        pick("CPU kernels", "Newer phones have instructions that make 4-bit models much faster; Auto uses them when the phone reports them.",
            listOf("Auto (recommended)", "Baseline (works everywhere)", "Fast (needs dot product + int8 matmul)"), listOf("auto", "base", "fast"), settings.cpuVariant, { settings.cpuVariant = it }, "Restart the app to apply.")
        c.addView(sp)

        c.addView(Ui.section(this, "Background", "\uD83D\uDD0B"))
        bgBox = Ui.card(this)
        c.addView(bgBox)

        c.addView(Ui.section(this, "Downloads", "\u2B07\uFE0F"))
        val dl = Ui.card(this)
        dl.addView(Ui.switchRow(this, "Wi-Fi only", "Big downloads wait for Wi-Fi.", settings.wifiOnlyDownloads) { settings.wifiOnlyDownloads = it })
        c.addView(dl)

        // ── This phone ──
        c.addView(Ui.section(this, "This phone", "\uD83D\uDCF1"))
        val me = Ui.card(this)
        val hw = DeviceInfo.hardware(this)
        val ver = try { packageManager.getPackageInfo(packageName, 0).versionName } catch (_: Exception) { "?" }
        me.addView(Ui.body(this, "${hw.name}\n${hw.platform}\n${hw.cpuModel} · ${hw.cpuCores} cores · ${hw.ramGB} GB RAM\nApp ${ver} · llama.cpp $NEXUS_LLAMA_CPP_BUILD" + (settings.deviceId?.let { "\nDevice id: $it" } ?: ""), Ui.MUTED, 12f))
        c.addView(me)

        // ── Last crash (kept on the phone so it can be sent to us) ──
        com.nexus.v7.NexusApp.lastCrash(this)?.let { crash ->
            c.addView(Ui.section(this, "Last crash", "\u26A0\uFE0F"))
            val cc = Ui.card(this)
            cc.addView(Ui.body(this, crash.lineSequence().take(6).joinToString("\n"), Ui.AMBER, 10f))
            cc.addView(Ui.row(this).apply {
                setPadding(0, dp(this@SettingsActivity, 10), 0, 0)
                addView(Ui.button(this@SettingsActivity, "Copy", Ui.Kind.GHOST) {
                    (getSystemService(Context.CLIPBOARD_SERVICE) as android.content.ClipboardManager).setPrimaryClip(android.content.ClipData.newPlainText("crash", crash))
                    Toast.makeText(this@SettingsActivity, "Copied", Toast.LENGTH_SHORT).show()
                })
                addView(Ui.button(this@SettingsActivity, "Clear", Ui.Kind.GHOST) { com.nexus.v7.NexusApp.clearCrash(this@SettingsActivity); recreate() }
                    .apply { (layoutParams as? LinearLayout.LayoutParams)?.marginStart = dp(this@SettingsActivity, 8) })
            })
            c.addView(cc)
        }

        // ── Data ──
        c.addView(Ui.section(this, "Data", "\uD83D\uDDC2\uFE0F"))
        val data = Ui.card(this)
        val tests = TraceStore.runs(this).size
        val chats = ChatHistoryStore(this).listAll().size
        data.addView(Ui.body(this, "$tests saved tests · $chats saved chats", Ui.MUTED))
        data.addView(Ui.row(this).apply {
            setPadding(0, dp(this@SettingsActivity, 10), 0, 0)
            addView(Ui.button(this@SettingsActivity, "Clear tests", Ui.Kind.GHOST) { confirm("Delete all saved tests?") { TraceStore.clearRuns(this@SettingsActivity); TraceStore.clearEvents(this@SettingsActivity); recreate() } })
            addView(Ui.button(this@SettingsActivity, "Clear chats", Ui.Kind.GHOST) { confirm("Delete all saved chats?") { ChatHistoryStore(this@SettingsActivity).clearAll(); recreate() } }.apply { (layoutParams as? LinearLayout.LayoutParams)?.marginStart = dp(this@SettingsActivity, 8) })
        })
        c.addView(data)

        // ── Account ──
        c.addView(Ui.section(this, "Account", "\uD83D\uDC64"))
        val acct = Ui.card(this)
        acct.addView(Ui.body(this, (settings.prefs.getString("user_name", null)?.let { "Signed in as $it" } ?: "Not signed in"), Ui.MUTED))
        acct.addView(Ui.row(this).apply {
            setPadding(0, dp(this@SettingsActivity, 10), 0, 0)
            addView(Ui.button(this@SettingsActivity, "Sign in again") { startActivity(Intent(this@SettingsActivity, LoginActivity::class.java).putExtra("relogin", true)) })
            addView(Ui.button(this@SettingsActivity, "Log out", Ui.Kind.DANGER) { confirm("Log out of Nexus on this phone?") { logOut() } }.apply { (layoutParams as? LinearLayout.LayoutParams)?.marginStart = dp(this@SettingsActivity, 8) })
        })
        c.addView(acct)

        setContentView(page.root); Ui.insets(this, page.root)
        renderStatus(); renderUpdate(); renderBackground(); renderModels()
        scope.launch { ConnectionManager.state.collect { renderStatus() } }
        scope.launch { ConnectionManager.updateOffer.collect { renderUpdate() } }
        scope.launch { while (isActive) { delay(1000); renderStatus() } }
    }

    private fun renderStatus() {
        val st = ConnectionManager.state.value
        statusBox.removeAllViews()
        val top = Ui.row(this)
        top.addView(TextView(this).apply { text = "●"; textSize = 16f; setTextColor(Ui.statusColor(st.status)); setPadding(0, 0, dp(this@SettingsActivity, 8), 0) })
        top.addView(Ui.title(this, Ui.statusWord(st), 16f))
        statusBox.addView(top)
        val line = when (st.status) {
            ConnectionManager.Status.ONLINE -> "Connected to ${st.serverUrl.removePrefix("https://").removePrefix("http://")}. Last check ${Ui.ago(st.lastOkAt)}."
            ConnectionManager.Status.OFFLINE -> {
                val wait = ((st.nextRetryAt - System.currentTimeMillis()) / 1000).coerceAtLeast(0)
                st.detail + "\n" + (if (wait > 0) "Trying again in ${wait}s." else "Trying again now.") + (if (st.lastOkAt > 0) " Last online ${Ui.ago(st.lastOkAt)}." else "")
            }
            else -> st.detail
        }
        statusBox.addView(Ui.body(this, line).apply { setPadding(0, dp(this@SettingsActivity, 6), 0, dp(this@SettingsActivity, 10)) })
        statusBox.addView(Ui.row(this).apply {
            if (st.status == ConnectionManager.Status.SIGNED_OUT) addView(Ui.button(this@SettingsActivity, "Sign in again") { startActivity(Intent(this@SettingsActivity, LoginActivity::class.java).putExtra("relogin", true)) })
            else addView(Ui.button(this@SettingsActivity, if (st.status == ConnectionManager.Status.ONLINE) "Check now" else "Reconnect now") { ConnectionManager.reconnectNow() })
            addView(Ui.button(this@SettingsActivity, "Activity", Ui.Kind.GHOST) { ActivityActivity.launch(this@SettingsActivity) }.apply { (layoutParams as? LinearLayout.LayoutParams)?.marginStart = dp(this@SettingsActivity, 8) })
        })
    }

    /** Phones slow or pause apps in the background when the screen is off; this is how to ask them not to. */
    private fun renderBackground() {
        bgBox.removeAllViews()
        val pm = getSystemService(Context.POWER_SERVICE) as android.os.PowerManager
        val free = pm.isIgnoringBatteryOptimizations(packageName)
        bgBox.addView(Ui.title(this, if (free) "Runs fine in the background" else "Background is limited", 14f, if (free) Ui.GREEN else Ui.AMBER))
        bgBox.addView(Ui.body(this, if (free) "All good. On Xiaomi/Redmi, also set Battery saver to No restrictions and turn on Autostart."
            else "With the screen off, your phone may pause Nexus. Allow it to stay connected.", Ui.MUTED, 12f).apply { setPadding(0, dp(this@SettingsActivity, 6), 0, dp(this@SettingsActivity, 10)) })
        bgBox.addView(Ui.row(this).apply {
            if (!free) addView(Ui.button(this@SettingsActivity, "Allow background use") {
                try { startActivity(Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName"))) }
                catch (_: Exception) { startActivity(Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName"))) }
            })
            addView(Ui.button(this@SettingsActivity, "App settings", Ui.Kind.GHOST) { startActivity(Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName"))) }.apply { if (!free) (layoutParams as? LinearLayout.LayoutParams)?.marginStart = dp(this@SettingsActivity, 8) })
        })
    }

    override fun onResume() { super.onResume(); if (::bgBox.isInitialized) { renderBackground(); renderModels() } }

    /** What is downloaded, what is in memory, and Load / Unload / Delete for each. Only one model is in memory at a time. */
    private fun renderModels() {
        modelsBox.removeAllViews()
        val dm = com.nexus.v7.models.ModelDownloadManager(this)
        val files = dm.getDownloadedModelFiles().sortedBy { it.first }
        val loaded = com.nexus.v7.engine.LlamaEngine.loadedPath()
        val (free, total) = com.nexus.v7.core.MemoryGuard.freeMB(this)
        modelsBox.addView(Ui.body(this, "Free memory now: ${com.nexus.v7.core.MemoryGuard.gb(free)} of ${com.nexus.v7.core.MemoryGuard.gb(total)}. " +
            (if (loaded != null) "In memory: ${java.io.File(loaded).name.removeSuffix(".gguf")}." else "No model is in memory."), Ui.MUTED, 12f).apply { setPadding(0, 0, 0, dp(this@SettingsActivity, 6)) })
        if (files.isEmpty()) { modelsBox.addView(Ui.body(this, "Nothing downloaded yet. Pick one on the home screen.", Ui.DIM, 12f)); return }
        files.forEachIndexed { i, (name, f) ->
            if (i > 0) modelsBox.addView(Ui.divider(this))
            val isLoaded = loaded == f.absolutePath
            val hasVision = java.io.File(f.path.removeSuffix(".gguf") + ".mmproj.gguf").exists()
            val col = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(0, dp(this@SettingsActivity, 10), 0, dp(this@SettingsActivity, 10)) }
            col.addView(Ui.title(this, name.removeSuffix(".gguf"), 13f).apply { isSingleLine = true })
            col.addView(Ui.row(this).apply {
                addView(Ui.chip(this@SettingsActivity, "${f.length() / (1024 * 1024)} MB", Ui.MUTED))
                if (isLoaded) addView(Ui.chip(this@SettingsActivity, "\u25CF In memory", Ui.GREEN))
                if (hasVision) addView(Ui.chip(this@SettingsActivity, "\uD83D\uDC41 Sees pictures", Ui.VIOLET))
            })
            val verdict = com.nexus.v7.core.MemoryGuard.check(this, f, loadedPath = loaded)
            if (!isLoaded && !verdict.ok) col.addView(Ui.body(this, verdict.message, Ui.AMBER, 11f).apply { setPadding(0, dp(this@SettingsActivity, 4), 0, 0) })
            col.addView(Ui.row(this).apply {
                setPadding(0, dp(this@SettingsActivity, 8), 0, 0)
                when {
                    busyModel == name -> addView(Ui.body(this@SettingsActivity, "Working…", Ui.AMBER, 12f))
                    isLoaded -> addView(Ui.button(this@SettingsActivity, "Unload", Ui.Kind.GHOST) { unloadModel(name) })
                    else -> addView(Ui.button(this@SettingsActivity, "Load", Ui.Kind.GHOST) { loadModel(name, f) })
                }
                addView(Ui.button(this@SettingsActivity, "Delete", Ui.Kind.DANGER) {
                    confirm("Delete ${name.removeSuffix(".gguf")}? It frees ${f.length() / (1024 * 1024)} MB.") { deleteModel(name, f, isLoaded) }
                }.apply { (layoutParams as? LinearLayout.LayoutParams)?.marginStart = dp(this@SettingsActivity, 8) })
            })
            modelsBox.addView(col)
        }
    }

    private fun loadModel(name: String, f: java.io.File) {
        val engine = com.nexus.v7.engine.LlamaEngine.getInstance(this)
        val v = com.nexus.v7.core.MemoryGuard.check(this, f, loadedPath = com.nexus.v7.engine.LlamaEngine.loadedPath())
        if (!v.ok) { AlertDialog.Builder(this, R.style.Theme_NexusV7).setTitle("Can't load this model now").setMessage(v.message).setPositiveButton("OK", null).show(); return }
        busyModel = name; renderModels()
        scope.launch {
            val err = try {
                if (!engine.awaitReady()) "The on-device engine did not start" else {
                    engine.ensureLoaded(f.absolutePath)
                    val proj = java.io.File(f.path.removeSuffix(".gguf") + ".mmproj.gguf")
                    if (proj.exists()) engine.loadProjector(proj.absolutePath)
                    null
                }
            } catch (e: Exception) { e.message ?: "Could not load" }
            busyModel = null; renderModels()
            Toast.makeText(this@SettingsActivity, err ?: "${name.removeSuffix(".gguf")} is in memory", Toast.LENGTH_SHORT).show()
        }
    }

    private fun unloadModel(name: String) {
        busyModel = name; renderModels()
        scope.launch(kotlinx.coroutines.Dispatchers.IO) {
            try { com.nexus.v7.engine.LlamaEngine.getInstance(this@SettingsActivity).unload() } catch (_: Exception) {}
            kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.Main) { busyModel = null; renderModels(); Toast.makeText(this@SettingsActivity, "Unloaded — memory freed", Toast.LENGTH_SHORT).show() }
        }
    }

    private fun deleteModel(name: String, f: java.io.File, isLoaded: Boolean) {
        busyModel = name; renderModels()
        scope.launch(kotlinx.coroutines.Dispatchers.IO) {
            if (isLoaded) try { com.nexus.v7.engine.LlamaEngine.getInstance(this@SettingsActivity).unload() } catch (_: Exception) {}
            com.nexus.v7.models.ModelDownloadManager(this@SettingsActivity).deleteModel(name)
            kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.Main) { busyModel = null; renderModels(); Toast.makeText(this@SettingsActivity, "Deleted", Toast.LENGTH_SHORT).show() }
        }
    }

    private var checkedAt = 0L

    private fun renderUpdate() {
        updateBox.removeAllViews()
        val offer = ConnectionManager.updateOffer.value
        val ver = try { packageManager.getPackageInfo(packageName, 0).versionName } catch (_: Exception) { "?" }
        val top = Ui.row(this)
        top.addView(Ui.title(this, "Version $ver", 14f).apply { layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f) })
        top.addView(Ui.button(this, "Check for updates", Ui.Kind.GHOST) {
            checkedAt = System.currentTimeMillis(); ConnectionManager.reconnectNow()
            Toast.makeText(this, "Checking\u2026", Toast.LENGTH_SHORT).show()
            scope.launch { delay(2500); renderUpdate() }
        })
        updateBox.addView(top)
        if (offer != null && offer.version != ver) {
            updateBox.addView(Ui.title(this, "\u2728 ${offer.version} is ready", 14f, Ui.GREEN).apply { setPadding(0, dp(this@SettingsActivity, 10), 0, 0) })
            updateBox.addView(Ui.body(this, "Your chats and models stay.", Ui.MUTED, 12f).apply { setPadding(0, dp(this@SettingsActivity, 2), 0, dp(this@SettingsActivity, 8)) })
            updateBox.addView(Ui.button(this, "Download and install") {
                com.nexus.v7.core.AppUpdater.start(this, settings.serverUrl.trimEnd('/') + offer.url, offer.version)
            })
        } else if (checkedAt > 0 && System.currentTimeMillis() - checkedAt > 2000) {
            updateBox.addView(Ui.body(this, "\u2713 You are up to date.", Ui.GREEN, 12f).apply { setPadding(0, dp(this@SettingsActivity, 8), 0, 0) })
        }
    }

    private fun saveAddress() {
        val raw = urlField.text.toString().trim().trimEnd('/')
        if (!(raw.startsWith("http://") || raw.startsWith("https://")) || raw.length < 10) {
            Toast.makeText(this, "Enter a full address, like https://your-nexus-address", Toast.LENGTH_LONG).show(); return
        }
        val changed = raw != settings.serverUrl
        settings.serverUrl = raw
        if (changed) { settings.deviceToken = null }   // a different server needs a fresh registration
        ConnectionManager.settingsChanged()
        ConnectionService.sync(this)
        Toast.makeText(this, if (changed) "Saved. Connecting to the new address…" else "Reconnecting…", Toast.LENGTH_SHORT).show()
    }

    private fun confirm(question: String, then: () -> Unit) {
        AlertDialog.Builder(this, R.style.Theme_NexusV7).setTitle(question).setPositiveButton("Yes") { _, _ -> then() }.setNegativeButton("Cancel", null).show()
    }

    private fun logOut() {
        settings.prefs.edit().remove("auth_token").remove("device_token").remove("user_name").remove("user_email").remove("user_role").remove("device_id").apply()
        ConnectionManager.stop(); stopService(Intent(this, ConnectionService::class.java))
        startActivity(Intent(this, LoginActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK))
        finish()
    }

    override fun onDestroy() { super.onDestroy(); scope.cancel() }
}
