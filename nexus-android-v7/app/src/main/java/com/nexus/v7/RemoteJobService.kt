package com.nexus.v7

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.os.BatteryManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import com.google.gson.Gson
import com.google.gson.JsonObject
import com.nexus.v7.core.DeviceInfo
import com.nexus.v7.core.LiveRun
import com.nexus.v7.core.TraceItem
import com.nexus.v7.core.TraceRun
import com.nexus.v7.core.TraceStore
import com.nexus.v7.engine.JobEngine
import com.nexus.v7.engine.LlamaEngine
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

/**
 * Runs a remote prompt/eval job sent by the Nexus server on this phone's own llama.cpp, the same way the
 * desktop app does: acknowledge, run every prompt, report each result with exact timings, then report done.
 * A foreground service + partial wake lock keep it running with the screen off.
 */
class RemoteJobService : Service() {

    companion object {
        private const val TAG = "RemoteJob"
        private const val CHANNEL = "nexus_jobs"
        private const val NOTIF_ID = 4201
        const val EXTRA_JOB = "job"
        const val EXTRA_JOB_FILE = "job_file"
        const val EXTRA_SERVER = "server"
        const val EXTRA_TOKEN = "token"
        const val EXTRA_DEVICE = "device"

        /** Ids already started in this process, so a re-delivered job is not run twice. */
        private val seen = java.util.Collections.synchronizedSet(mutableSetOf<String>())

        /** True the first time this job id is seen (so a re-delivered job is handled only once). */
        fun markSeen(jobId: String): Boolean = seen.add(jobId)

        fun startIfNew(ctx: Context, jobJson: String, server: String, token: String?, deviceId: String) {
            val id = try { Gson().fromJson(jobJson, JsonObject::class.java).get("id").asString } catch (_: Exception) { return }
            if (!seen.add(id)) return
            // An Intent may carry only about 1 MB in all (Binder limit): a bigger job (pictures) crashed the whole app. Large jobs go through a file.
            val i = Intent(ctx, RemoteJobService::class.java)
                .putExtra(EXTRA_SERVER, server).putExtra(EXTRA_TOKEN, token).putExtra(EXTRA_DEVICE, deviceId)
            if (jobJson.length > 100_000) {
                val f = java.io.File(ctx.cacheDir, "job-$id.json")
                try { f.writeText(jobJson) } catch (e: Exception) { Log.w(TAG, "could not stage job: ${e.message}"); seen.remove(id); return }
                i.putExtra(EXTRA_JOB_FILE, f.absolutePath)
            } else i.putExtra(EXTRA_JOB, jobJson)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(i) else ctx.startService(i)
        }
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val gson = Gson()
    private val http = OkHttpClient.Builder().connectTimeout(30, TimeUnit.SECONDS).readTimeout(10, TimeUnit.MINUTES).build()
    private var wakeLock: PowerManager.WakeLock? = null
    private var running = 0

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            getSystemService(NotificationManager::class.java).createNotificationChannel(NotificationChannel(CHANNEL, "Remote evaluations", NotificationManager.IMPORTANCE_LOW))
        }
        foreground("Running a test from your Nexus server…")
        if (intent == null) return START_NOT_STICKY
        val job = intent.getStringExtra(EXTRA_JOB)
            ?: intent.getStringExtra(EXTRA_JOB_FILE)?.let { path -> try { java.io.File(path).let { f -> f.readText().also { f.delete() } } } catch (e: Exception) { Log.w(TAG, "could not read staged job: ${e.message}"); null } }
            ?: return START_NOT_STICKY
        val server = intent.getStringExtra(EXTRA_SERVER) ?: return START_NOT_STICKY
        val token = intent.getStringExtra(EXTRA_TOKEN)
        val device = intent.getStringExtra(EXTRA_DEVICE) ?: return START_NOT_STICKY
        running++
        if (wakeLock == null) {
            wakeLock = (getSystemService(Context.POWER_SERVICE) as PowerManager)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "nexus:remote-job").apply { setReferenceCounted(false); acquire(3 * 60 * 60 * 1000L) }
        }
        scope.launch {
            try { runJob(gson.fromJson(job, JsonObject::class.java), server.trimEnd('/'), token, device) }
            catch (e: Exception) { Log.e(TAG, "job failed", e) }
            finally {
                running--
                if (running <= 0) {
                    try { wakeLock?.takeIf { it.isHeld }?.release() } catch (_: Exception) {}
                    wakeLock = null
                    stopSelf()
                }
            }
        }
        return START_NOT_STICKY
    }

    private fun foreground(text: String) {
        val n = NotificationCompat.Builder(this, CHANNEL).setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("Nexus evaluation").setContentText(text).setOngoing(true).setOnlyAlertOnce(true).build()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        else startForeground(NOTIF_ID, n)
    }

    private fun post(server: String, token: String?, body: Map<String, Any?>): JsonObject? = try {
        val req = Request.Builder().url("$server/api/mobile/ws")
            .apply { token?.let { header("Authorization", "Bearer $it") } }
            .post(gson.toJson(body).toRequestBody("application/json".toMediaType())).build()
        http.newCall(req).execute().use { r -> r.body?.string()?.let { gson.fromJson(it, JsonObject::class.java) } }
    } catch (e: Exception) { Log.w(TAG, "post failed: ${e.message}"); null }

    private fun status(server: String, token: String?, device: String, jobId: String, st: String, error: String? = null, progress: Map<String, Any>? = null) =
        post(server, token, mapOf("type" to "job_status", "deviceId" to device, "data" to buildMap {
            put("jobId", jobId); put("status", st); error?.let { put("error", it) }; progress?.let { put("progress", it) }
        }))

    private suspend fun runJob(job: JsonObject, server: String, token: String?, device: String) {
        val id = job.get("id").asString
        status(server, token, device, id, "running")
        val engine: JobEngine = JobEngine.forJob(this, job)
        val total = job.getAsJsonArray("items").size()
        val kind = job.get("kind")?.asString ?: "eval"
        val startedAt = System.currentTimeMillis()
        var modelLabel = job.get("model")?.takeIf { !it.isJsonNull }?.asString ?: "loaded model"
        val trace = TraceRun(id.take(8), kind, modelLabel, startedAt, 0, "running", total, mutableListOf(), null)
        TraceStore.clearStop()
        TraceStore.event(this, "Test received from your server: $total ${if (kind == "eval") "checks" else "prompts"} on $modelLabel", "job")
        TraceStore.save(this, trace)
        TraceStore.setLive(LiveRun(trace.id, modelLabel, 0, total, "Getting ready", "", "", 0.0, DeviceInfo.batteryTempC(this), DeviceInfo.memoryUsedPct(this), startedAt))
        var finalStatus = "failed"; var finalNote: String? = null
        try {
            if (!engine.awaitReady()) throw IllegalStateException("The on-device engine did not start")
            val modelName = job.get("model")?.takeIf { !it.isJsonNull }?.asString
            val modelsDir = File(filesDir, "models")
            val path: String = when {
                modelName != null -> {
                    val f = File(modelsDir, File(modelName).name)
                    if (!f.exists()) {
                        val src = job.getAsJsonObject("modelSource") ?: throw IllegalStateException("$modelName is not on this phone")
                        TraceStore.event(this, "Downloading ${f.name} for this test", "job")
                        fetchModel(server, token, src, f) { pct ->
                            status(server, token, device, id, "progress", progress = mapOf("phase" to "download", "pct" to pct, "note" to f.name))
                            TraceStore.setLive(LiveRun(trace.id, modelLabel, 0, total, "Downloading the model… $pct%", "", "", 0.0, DeviceInfo.batteryTempC(this), DeviceInfo.memoryUsedPct(this), startedAt))
                        }
                    }
                    f.absolutePath
                }
                engine.loadedModelPath != null -> engine.loadedModelPath!!
                else -> throw IllegalStateException("No model is loaded on this phone. Open a model, or name one in the job.")
            }
            modelLabel = File(path).name
            status(server, token, device, id, "progress", progress = mapOf("phase" to "loading", "note" to File(path).name))
            foreground("Loading ${File(path).name}…")
            TraceStore.setLive(LiveRun(trace.id, modelLabel, 0, total, "Loading the model into memory…", "", "", 0.0, DeviceInfo.batteryTempC(this), DeviceInfo.memoryUsedPct(this), startedAt))
            // Engine settings for ablation runs: applied by reloading the model with them (changed settings need a reload).
            val eo = job.getAsJsonObject("engine")
            val wanted = LlamaEngine.Options(
                threads = eo?.get("threads")?.asInt ?: 0, ctx = eo?.get("ctx")?.asInt ?: 8192,
                batch = eo?.get("batch")?.asInt ?: 512, ubatch = eo?.get("ubatch")?.asInt ?: (eo?.get("batch")?.asInt ?: 512),
                flash = eo?.get("flash")?.asInt ?: -1, kv = eo?.get("kv")?.asString ?: "f16", mmap = eo?.get("mmap")?.asBoolean ?: true,
                threadsBatch = eo?.get("threadsBatch")?.asInt ?: 0)
            val visionNeeded = job.getAsJsonArray("items").any { it.asJsonObject.get("image")?.takeIf { x -> !x.isJsonNull } != null }
            val projPath = File(path.removeSuffix(".gguf") + ".mmproj.gguf")
            if (visionNeeded && !projPath.exists()) {
                val ps = job.getAsJsonObject("projectorSource") ?: throw IllegalStateException("This test has pictures but no vision add-on for ${File(path).name}")
                TraceStore.event(this, "Downloading the vision add-on for this test", "job")
                fetchModel(server, token, ps, projPath) { pct ->
                    status(server, token, device, id, "progress", progress = mapOf("phase" to "download", "pct" to pct, "note" to projPath.name))
                    TraceStore.setLive(LiveRun(trace.id, modelLabel, 0, total, "Downloading the vision add-on… $pct%", "", "", 0.0, DeviceInfo.batteryTempC(this), DeviceInfo.memoryUsedPct(this), startedAt))
                }
            }
            val fit = com.nexus.v7.core.MemoryGuard.check(this, File(path), wanted.ctx, engine.loadedModelPath)
            if (!fit.ok) throw IllegalStateException(fit.message)
            val optionsChanged = eo != null || engine.appliedOptions != LlamaEngine.Options() || engine.backend != "jni"
            engine.setOptions(wanted)
            if (optionsChanged || visionNeeded) engine.reload(path) else engine.ensureLoaded(path)
            var visionReady = false
            if (visionNeeded) visionReady = engine.loadProjector(projPath.absolutePath)
            if (visionNeeded && !visionReady) throw IllegalStateException("The vision add-on could not be loaded")
            val engineInfo = engine.info()
            TraceStore.event(this, "Engine: $engineInfo" + if (visionReady) " · vision on" else "", "job")
            val params = job.getAsJsonObject("params")
            val maxTokens = params?.get("maxTokens")?.asInt ?: 256
            val temp = params?.get("temperature")?.asFloat ?: 0f
            engine.setTemperature(temp)
            status(server, token, device, id, "running")

            val items = job.getAsJsonArray("items")
            var passedN = 0; var checkedN = 0; val speeds = mutableListOf<Double>()
            for ((i, el) in items.withIndex()) {
                val item = el.asJsonObject
                foreground("Test ${i + 1} of ${items.size()}")
                val system = item.get("system")?.takeIf { !it.isJsonNull }?.asString ?: "You are a helpful AI assistant."
                val prompt = item.get("prompt").asString
                engine.setSystemPrompt(system)   // also clears the previous item's conversation
                val sb = StringBuilder()
                var ttft = -1L
                val t0 = System.currentTimeMillis()
                var lastLive = 0L
                var error: String? = null
                TraceStore.setLive(LiveRun(trace.id, modelLabel, i + 1, total, "Reading the question…", prompt, "", 0.0, DeviceInfo.batteryTempC(this), DeviceInfo.memoryUsedPct(this), startedAt))
                val imgB64 = item.get("image")?.takeIf { !it.isJsonNull }?.asString
                val imgBytes = imgB64?.let { try { android.util.Base64.decode(it.substringAfter("base64,"), android.util.Base64.DEFAULT) } catch (_: Exception) { null } }
                try {
                    engine.chat(prompt, maxTokens, imgBytes).collect { piece ->
                        if (ttft < 0 && piece.isNotEmpty()) ttft = System.currentTimeMillis() - t0
                        sb.append(piece)
                        if (TraceStore.stopWanted()) engine.cancelChat()
                        val now = System.currentTimeMillis()
                        if (now - lastLive > 250) {
                            lastLive = now
                            val live = engine.lastStats()
                            TraceStore.setLive(LiveRun(trace.id, modelLabel, i + 1, total, "Answering…", prompt, sb.toString().takeLast(600), live.tokensPerSec, DeviceInfo.batteryTempC(this), DeviceInfo.memoryUsedPct(this), startedAt))
                        }
                    }
                } catch (e: Exception) { error = e.message ?: "generation failed" }
                val wall = System.currentTimeMillis() - t0
                val st = engine.lastStats()
                val out = sb.toString().replace(Regex("(?s)<think>.*?</think>\\s*"), "")
                val statsMissing = st.genTokens == 0L && st.promptTokens == 0L && sb.isNotEmpty()
                val passed = checkPass(item, out)
                val result = buildMap<String, Any?> {
                    put("id", item.get("id").asString); put("output", out.take(8000))
                    error?.let { put("error", it) }; passed?.let { put("passed", it) }
                    if (statsMissing) { put("error", "timing unavailable"); put("tokensPerSec", 0); put("promptTokens", 0); put("completionTokens", 0) }
                    else { put("tokensPerSec", st.tokensPerSec); put("promptTokens", st.promptTokens); put("completionTokens", st.genTokens) }
                    put("latencyMs", wall); if (ttft >= 0) put("timeToFirstTokenMs", ttft)
                    put("promptMs", st.promptMs); put("generationMs", st.genMs); put("engine", engineInfo); put("backend", engine.backend); put("engineRssMb", engine.engineRssMb())
                    put("cpuUsage", 0); put("memoryUsage", DeviceInfo.memoryUsedPct(this@RemoteJobService)); put("temperature", DeviceInfo.batteryTempC(this@RemoteJobService))
                    put("finishedAt", System.currentTimeMillis())
                }
                trace.items.add(TraceItem(item.get("id").asString, prompt, out, passed, if (statsMissing) 0.0 else st.tokensPerSec, if (statsMissing) 0 else st.promptTokens,
                    if (statsMissing) 0 else st.genTokens, ttft, wall, DeviceInfo.batteryTempC(this), DeviceInfo.memoryUsedPct(this), if (statsMissing) "timing unavailable" else error))
                TraceStore.save(this, trace)
                if (TraceStore.stopWanted()) {
                    status(server, token, device, id, "failed", "Stopped on the phone")
                    finalStatus = "stopped"; finalNote = "Stopped on the phone after ${i + 1} of $total"
                    TraceStore.event(this, "You stopped the test on the phone (${i + 1} of $total done)", "warn")
                    finished("Test stopped on the phone · ${i + 1} of $total done")
                    return
                }
                if (passed != null) { checkedN++; if (passed) passedN++ }
                if (!statsMissing && st.tokensPerSec > 0) speeds.add(st.tokensPerSec)
                val reply = post(server, token, mapOf("type" to "job_item", "deviceId" to device, "data" to mapOf("jobId" to id, "result" to result)))
                if (reply?.get("cancelled")?.asBoolean == true) {
                    Log.i(TAG, "cancelled by server"); finalStatus = "cancelled"; finalNote = "Cancelled from the server"
                    TraceStore.event(this, "The server cancelled the test", "warn"); return
                }
            }
            status(server, token, device, id, "done")
            finalStatus = "done"
            val med = speeds.sorted().let { if (it.isEmpty()) 0.0 else it[it.size / 2] }
            TraceStore.event(this, "Test finished: " + (if (checkedN > 0) "$passedN of $checkedN correct · " else "") + String.format("%.1f tokens/s", med), "job")
            finished("Test finished: " + (if (checkedN > 0) "$passedN of $checkedN correct · " else "") + String.format("%.1f tokens/s · %s", med, File(path).name.removeSuffix(".gguf")))
        } catch (e: Exception) {
            finished("Test stopped: ${e.message ?: "failed"}")
            finalNote = e.message ?: "failed"
            TraceStore.event(this, "Test failed: ${e.message ?: "failed"}", "error")
            status(server, token, device, id, "failed", e.message ?: "failed")
        } finally {
            trace.status = finalStatus; trace.finishedAt = System.currentTimeMillis(); trace.note = finalNote
            TraceStore.save(this, trace)
            TraceStore.setLive(null); TraceStore.clearStop()
            try {
                // A test may have changed engine settings (threads, context, cache type…). Put the app's normal
                // settings back and unload, so the next chat or test starts from the defaults.
                if (engine.backend != "jni" || engine.appliedOptions != LlamaEngine.Options()) { engine.setOptions(LlamaEngine.Options()); engine.unload() }
                else { engine.setTemperature(0.3f); engine.resetConversation() }
            } catch (_: Exception) {}
        }
    }

    /** A notification that stays after the test, so the result can be seen on the phone. */
    private fun finished(text: String) {
        val n = NotificationCompat.Builder(this, CHANNEL).setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("Nexus evaluation").setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text)).setAutoCancel(true).build()
        (getSystemService(NOTIFICATION_SERVICE) as NotificationManager).notify(NOTIF_ID + 1, n)
        getSharedPreferences("nexus_chat_metrics_v7", MODE_PRIVATE).edit().putString("lastEvalSummary", text).apply()
    }

    private fun checkPass(item: JsonObject, out: String): Boolean? {
        val contains = item.get("expectContains")?.takeIf { !it.isJsonNull }?.asString
        val regex = item.get("expectRegex")?.takeIf { !it.isJsonNull }?.asString
        if (contains == null && regex == null) return null
        if (contains != null && !out.lowercase().contains(contains.lowercase())) return false
        if (regex != null && !(try { Regex(regex).containsMatchIn(out) } catch (_: Exception) { false })) return false
        return true
    }

    /** Download a model named by the job from this server only, and check its SHA-256. */
    private fun fetchModel(server: String, token: String?, src: JsonObject, dest: File, onPct: (Int) -> Unit) {
        val url = src.get("url").asString
        require(url.startsWith("/")) { "models can only come from your Nexus server" }
        val want = src.get("sha256")?.asString?.lowercase()
        val tmp = File(dest.path + ".part")
        val req = Request.Builder().url(server + url).apply { token?.let { header("Authorization", "Bearer $it") } }.build()
        http.newCall(req).execute().use { r ->
            if (!r.isSuccessful) throw IllegalStateException("model download failed (${r.code})")
            val total = r.body?.contentLength() ?: -1
            val md = MessageDigest.getInstance("SHA-256")
            var done = 0L; var lastPct = -1
            FileOutputStream(tmp).use { out ->
                r.body!!.byteStream().use { input ->
                    val buf = ByteArray(256 * 1024)
                    while (true) {
                        val n = input.read(buf); if (n < 0) break
                        out.write(buf, 0, n); md.update(buf, 0, n); done += n
                        val pct = if (total > 0) (done * 100 / total).toInt() else 0
                        if (pct >= lastPct + 5) { lastPct = pct; onPct(pct) }
                    }
                }
            }
            val got = md.digest().joinToString("") { "%02x".format(it) }
            if (want != null && want.isNotEmpty() && got != want) { tmp.delete(); throw IllegalStateException("model checksum mismatch") }
        }
        if (!tmp.renameTo(dest)) throw IllegalStateException("could not save the model")
        getSharedPreferences("nexus_models_v7", MODE_PRIVATE).edit().putBoolean("downloaded_${dest.name}", true).apply()
    }

    override fun onDestroy() {
        scope.cancel()
        try { wakeLock?.takeIf { it.isHeld }?.release() } catch (_: Exception) {}
        super.onDestroy()
    }
}
