package com.nexus.v7.models

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import com.nexus.v7.MainActivity
import com.nexus.v7.R
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.concurrent.TimeUnit

/** What the model list shows for one download. */
data class DownloadState(
    val file: String,
    val status: Status,
    val bytesDone: Long = 0,
    val bytesTotal: Long = 0,
    val bytesPerSec: Long = 0,
    /** "model" or "vision" (the vision add-on is fetched right after the model). */
    val part: String = "model",
    val error: String? = null,
) {
    enum class Status { QUEUED, DOWNLOADING, WAITING_NETWORK, PAUSED, FAILED, DONE }
    val fraction: Float get() = if (bytesTotal > 0) (bytesDone.toFloat() / bytesTotal).coerceIn(0f, 1f) else 0f
    val active: Boolean get() = status == Status.QUEUED || status == Status.DOWNLOADING || status == Status.WAITING_NETWORK
}

/** Process-wide view of downloads, shared by the service and the screens. */
object DownloadCenter {
    private val _states = MutableStateFlow<Map<String, DownloadState>>(emptyMap())
    val states: StateFlow<Map<String, DownloadState>> = _states.asStateFlow()

    fun get(file: String): DownloadState? = _states.value[file]
    internal fun put(s: DownloadState) { _states.value = _states.value + (s.file to s) }
    internal fun remove(file: String) { _states.value = _states.value - file }

    /** Downloads that were paused or interrupted before the app was closed (shown as "Paused"). */
    fun restore(context: Context) {
        val p = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val dir = File(context.filesDir, "models")
        for (key in p.all.keys.filter { it.startsWith("pending_") }) {
            val file = key.removePrefix("pending_")
            if (_states.value.containsKey(file)) continue
            val part = File(dir, "$file.part")
            val total = p.getLong("total_$file", 0)
            put(DownloadState(file, DownloadState.Status.PAUSED, part.length(), total))
        }
    }

    const val PREFS = "nexus_downloads"
}

/**
 * Downloads models in a foreground service so they keep going when the screen turns off or the app is
 * closed. Downloads resume where they stopped (HTTP Range + ETag), wait for the network to come back,
 * and can be paused, resumed or cancelled from the app or the notification.
 */
class ModelDownloadService : Service() {

    companion object {
        private const val CHANNEL = "nexus_downloads"
        private const val NOTIF_ID = 4101
        const val ACTION_START = "com.nexus.v7.download.START"
        const val ACTION_PAUSE = "com.nexus.v7.download.PAUSE"
        const val ACTION_CANCEL = "com.nexus.v7.download.CANCEL"
        const val EXTRA_FILE = "file"
        const val EXTRA_SERVER = "server"
        const val EXTRA_TOKEN = "token"
        const val EXTRA_WITH_VISION = "with_vision"

        fun start(ctx: Context, serverUrl: String, token: String?, file: String, withVision: Boolean) {
            DownloadCenter.put(DownloadState(file, DownloadState.Status.QUEUED, DownloadCenter.get(file)?.bytesDone ?: 0, DownloadCenter.get(file)?.bytesTotal ?: 0))
            val i = Intent(ctx, ModelDownloadService::class.java).setAction(ACTION_START)
                .putExtra(EXTRA_FILE, file).putExtra(EXTRA_SERVER, serverUrl).putExtra(EXTRA_TOKEN, token)
                .putExtra(EXTRA_WITH_VISION, withVision)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(i) else ctx.startService(i)
        }

        fun pause(ctx: Context, file: String) = send(ctx, ACTION_PAUSE, file)
        fun cancel(ctx: Context, file: String) = send(ctx, ACTION_CANCEL, file)

        private fun send(ctx: Context, action: String, file: String) {
            if (DownloadCenter.get(file)?.active != true) {
                // Not running in the service (e.g. paused before the app was closed): handle it here.
                if (action == ACTION_CANCEL) cleanup(ctx, file)
                return
            }
            ctx.startService(Intent(ctx, ModelDownloadService::class.java).setAction(action).putExtra(EXTRA_FILE, file))
        }

        internal fun cleanup(ctx: Context, file: String) {
            val dir = File(ctx.filesDir, "models")
            File(dir, "$file.part").delete()
            File(dir, visionName(file) + ".part").delete()
            ctx.getSharedPreferences(DownloadCenter.PREFS, Context.MODE_PRIVATE).edit()
                .remove("pending_$file").remove("total_$file").remove("etag_$file").remove("etag_${visionName(file)}").apply()
            DownloadCenter.remove(file)
        }

        fun visionName(modelFile: String) = modelFile.removeSuffix(".gguf") + ".mmproj.gguf"
    }

    private data class Task(val file: String, val server: String, val token: String?, val withVision: Boolean)

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val queue = ArrayDeque<Task>()
    private var runner: Job? = null
    private var current: Task? = null
    @Volatile private var stopReason: String? = null   // "pause" | "cancel" while a transfer runs
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private lateinit var http: OkHttpClient

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        http = OkHttpClient.Builder().connectTimeout(30, TimeUnit.SECONDS).readTimeout(60, TimeUnit.SECONDS).build()
        createChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        goForeground("Preparing download…", 0, true)
        val file = intent?.getStringExtra(EXTRA_FILE)
        when (intent?.action) {
            ACTION_START -> if (file != null && synchronized(queue) { queue.none { it.file == file } } && current?.file != file) {
                synchronized(queue) { queue.addLast(Task(file, intent.getStringExtra(EXTRA_SERVER) ?: "", intent.getStringExtra(EXTRA_TOKEN), intent.getBooleanExtra(EXTRA_WITH_VISION, false))) }
                getSharedPreferences(DownloadCenter.PREFS, MODE_PRIVATE).edit().putBoolean("pending_$file", true).apply()
            }
            ACTION_PAUSE -> if (file != null) {
                if (current?.file == file) { stopReason = "pause" } else { queue.removeAll { it.file == file }; DownloadCenter.get(file)?.let { DownloadCenter.put(it.copy(status = DownloadState.Status.PAUSED)) } }
            }
            ACTION_CANCEL -> if (file != null) {
                if (current?.file == file) { stopReason = "cancel" } else { queue.removeAll { it.file == file }; cleanup(this, file) }
            }
        }
        if (runner?.isActive != true) runner = scope.launch { runQueue() }
        return START_REDELIVER_INTENT
    }

    private suspend fun runQueue() {
        acquireLocks()
        try {
            while (true) {
                val t = synchronized(queue) { queue.removeFirstOrNull() } ?: break
                current = t; stopReason = null
                runTask(t)
                current = null
            }
        } finally {
            releaseLocks()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) stopForeground(STOP_FOREGROUND_DETACH) else @Suppress("DEPRECATION") stopForeground(false)
            stopSelf()
        }
    }

    private suspend fun runTask(t: Task) {
        val dir = File(filesDir, "models").also { it.mkdirs() }
        val modelUrl = "${t.server.trimEnd('/')}/api/quantization/download?file=${java.net.URLEncoder.encode(t.file, "UTF-8")}"
        // Adding vision to a model that is already on the phone: skip straight to the add-on.
        val already = File(dir, t.file).exists() && getSharedPreferences("nexus_models_v7", MODE_PRIVATE).getBoolean("downloaded_${t.file}", false)
        val ok = already || transfer(t, modelUrl, File(dir, t.file), "model")
        if (!ok) return
        getSharedPreferences("nexus_models_v7", MODE_PRIVATE).edit().putBoolean("downloaded_${t.file}", true).apply()
        if (t.withVision) {
            // The vision add-on is optional: the model is usable even if this part fails.
            transfer(t, "$modelUrl&projector=1", File(dir, visionName(t.file)), "vision")
        }
        getSharedPreferences(DownloadCenter.PREFS, MODE_PRIVATE).edit().remove("pending_${t.file}").remove("total_${t.file}").apply()
        DownloadCenter.put(DownloadState(t.file, DownloadState.Status.DONE, 1, 1))
        notifyDone(t.file)
    }

    /** One file, resumable. Returns true when the file is complete. */
    private suspend fun transfer(t: Task, url: String, dest: File, part: String): Boolean {
        val prefs = getSharedPreferences(DownloadCenter.PREFS, MODE_PRIVATE)
        val partFile = File(dest.path + ".part")
        var attempt = 0
        while (scope.isActive) {
            if (stopReason != null) return handleStop(t)
            val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            val needWifi = com.nexus.v7.core.Settings(this).wifiOnlyDownloads && (cm?.isActiveNetworkMetered == true)
            if (!online() || needWifi) {
                val why = if (needWifi) "Waiting for Wi-Fi (change this in Settings)" else null
                DownloadCenter.put(DownloadState(t.file, DownloadState.Status.WAITING_NETWORK, partFile.length(), prefs.getLong("total_${t.file}", 0), 0, part, why))
                goForeground(why ?: "Waiting for the network…", -1, true)
                delay(3000); continue
            }
            try {
                val have = partFile.length()
                val etag = prefs.getString("etag_${dest.name}", null)
                val req = Request.Builder().url(url).apply {
                    t.token?.let { header("Authorization", "Bearer $it") }
                    if (have > 0) { header("Range", "bytes=$have-"); etag?.let { header("If-Range", it) } }
                }.build()
                http.newCall(req).execute().use { resp ->
                    if (resp.code == 416) { partFile.delete(); throw IOException("restart") }
                    if (!resp.isSuccessful) {
                        if (resp.code == 404 && part == "vision") return false
                        throw IOException("Server answered ${resp.code}")
                    }
                    val resumed = resp.code == 206
                    if (!resumed && have > 0) partFile.delete()  // file changed on the server (or no resume): start over
                    val start = if (resumed) have else 0L
                    val total = start + (resp.body?.contentLength() ?: -1L).coerceAtLeast(0)
                    resp.header("ETag")?.let { prefs.edit().putString("etag_${dest.name}", it).apply() }
                    if (part == "model") prefs.edit().putLong("total_${t.file}", total).apply()
                    if (freeBytes() < (total - start) + 50L * 1024 * 1024) throw IllegalStateException("Not enough free space on the phone")
                    val body = resp.body ?: throw IOException("Empty response")
                    var done = start; var lastUi = 0L; var lastBytes = start; var lastT = System.currentTimeMillis(); var speed = 0L
                    FileOutputStream(partFile, resumed).use { out ->
                        body.byteStream().use { input ->
                            val buf = ByteArray(256 * 1024)
                            while (true) {
                                if (stopReason != null) break
                                val n = input.read(buf); if (n < 0) break
                                out.write(buf, 0, n); done += n
                                val now = System.currentTimeMillis()
                                if (now - lastUi > 700) {
                                    speed = ((done - lastBytes) * 1000 / (now - lastT).coerceAtLeast(1))
                                    lastBytes = done; lastT = now; lastUi = now
                                    DownloadCenter.put(DownloadState(t.file, DownloadState.Status.DOWNLOADING, done, total, speed, part))
                                    val label = if (part == "vision") "Vision add-on" else t.file.removeSuffix(".gguf")
                                    goForeground("$label · ${mb(done)} / ${mb(total)} MB", if (total > 0) (done * 100 / total).toInt() else -1, false, t.file)
                                }
                            }
                        }
                    }
                    if (stopReason != null) return handleStop(t)
                    if (total > 0 && partFile.length() != total) throw IOException("Connection dropped")
                    if (dest.exists()) dest.delete()
                    if (!partFile.renameTo(dest)) throw IOException("Could not save the file")
                    prefs.edit().remove("etag_${dest.name}").apply()
                    return true
                }
            } catch (e: IllegalStateException) {
                DownloadCenter.put(DownloadState(t.file, DownloadState.Status.FAILED, partFile.length(), prefs.getLong("total_${t.file}", 0), 0, part, e.message))
                return false
            } catch (e: Exception) {
                if (e.message == "restart") continue
                attempt++
                if (attempt > 40) {
                    DownloadState(t.file, DownloadState.Status.FAILED, partFile.length(), prefs.getLong("total_${t.file}", 0), 0, part, e.message ?: "Download failed").let { DownloadCenter.put(it) }
                    return false
                }
                DownloadCenter.put(DownloadState(t.file, DownloadState.Status.WAITING_NETWORK, partFile.length(), prefs.getLong("total_${t.file}", 0), 0, part, e.message))
                delay((2000L * attempt).coerceAtMost(30_000))
            }
        }
        return false
    }

    private fun handleStop(t: Task): Boolean {
        val why = stopReason; stopReason = null
        if (why == "cancel") cleanup(this, t.file)
        else DownloadCenter.get(t.file).let { DownloadCenter.put((it ?: DownloadState(t.file, DownloadState.Status.PAUSED)).copy(status = DownloadState.Status.PAUSED, bytesPerSec = 0)) }
        return false
    }

    private fun online(): Boolean {
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return true
        val caps = cm.getNetworkCapabilities(cm.activeNetwork ?: return false) ?: return false
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
    }

    private fun freeBytes(): Long = android.os.StatFs(filesDir.path).availableBytes
    private fun mb(b: Long) = b / (1024 * 1024)

    private fun acquireLocks() {
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "nexus:model-download").apply { setReferenceCounted(false); acquire(6 * 60 * 60 * 1000L) }
        val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
        @Suppress("DEPRECATION")
        wifiLock = wm?.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "nexus:model-download")?.apply { setReferenceCounted(false); acquire() }
    }

    private fun releaseLocks() {
        try { wakeLock?.takeIf { it.isHeld }?.release() } catch (_: Exception) {}
        try { wifiLock?.takeIf { it.isHeld }?.release() } catch (_: Exception) {}
    }

    private fun createChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(NotificationManager::class.java)
            nm.createNotificationChannel(NotificationChannel(CHANNEL, "Model downloads", NotificationManager.IMPORTANCE_LOW))
        }
    }

    private fun openAppIntent(): PendingIntent = PendingIntent.getActivity(this, 0,
        Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE)

    private fun goForeground(text: String, pct: Int, indeterminate: Boolean, file: String? = null) {
        val b = NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("Downloading a model")
            .setContentText(text)
            .setOnlyAlertOnce(true).setOngoing(true)
            .setContentIntent(openAppIntent())
            .setProgress(100, pct.coerceAtLeast(0), indeterminate || pct < 0)
        if (file != null) {
            fun action(act: String, code: Int) = PendingIntent.getService(this, code,
                Intent(this, ModelDownloadService::class.java).setAction(act).putExtra(EXTRA_FILE, file), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            b.addAction(0, "Pause", action(ACTION_PAUSE, 1)).addAction(0, "Cancel", action(ACTION_CANCEL, 2))
        }
        val n: Notification = b.build()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        else startForeground(NOTIF_ID, n)
    }

    private fun notifyDone(file: String) {
        val n = NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("Model ready")
            .setContentText("${file.removeSuffix(".gguf")} is downloaded — tap to chat")
            .setAutoCancel(true).setContentIntent(openAppIntent()).build()
        (getSystemService(NOTIFICATION_SERVICE) as NotificationManager).notify(file.hashCode(), n)
    }

    override fun onDestroy() {
        releaseLocks()
        scope.cancel()
        super.onDestroy()
    }
}
