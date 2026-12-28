package com.nexus.v7.engine

import android.content.Context
import android.util.Log
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.TimeUnit

/**
 * llama.cpp's own llama-server, shipped inside the APK (libllama_server.so, same commit and compile flags as the JNI
 * build), started by the app as a child process and used over HTTP on 127.0.0.1 — the way the first Nexus app did it.
 */
class LlamaServerEngine private constructor(private val ctx: Context) : JobEngine {
    companion object {
        private const val TAG = "LlamaServerEngine"; private const val PORT = 8099
        @Volatile private var inst: LlamaServerEngine? = null
        fun get(c: Context): LlamaServerEngine = inst ?: synchronized(this) { inst ?: LlamaServerEngine(c.applicationContext).also { inst = it } }
    }
    override val backend = "server"
    /** "auto", "base" or "fast": which compiled build of llama-server to run (see CpuVariant). */
    @Volatile var variantPref = "auto"
    private val http = OkHttpClient.Builder().connectTimeout(10, TimeUnit.SECONDS).readTimeout(15, TimeUnit.MINUTES).build()
    private val base = "http://127.0.0.1:$PORT"
    private var proc: Process? = null
    private var temp = 0f
    private var system = "You are a helpful AI assistant."
    @Volatile private var cancel = false
    private var stats = LlamaEngine.GenStats(0, 0, 0, 0, 0)
    private var opts = LlamaEngine.Options()
    @Volatile override var loadedModelPath: String? = null; private set
    override val appliedOptions get() = opts
    private var infoText = ""

    override suspend fun awaitReady() = File(ctx.applicationInfo.nativeLibraryDir, "libllama_server.so").exists()
    override fun setOptions(o: LlamaEngine.Options) { opts = o }
    private var projector: String? = null
    fun clearProjector() { projector = null }
    /** Vision: llama-server takes the projector as --mmproj, so (re)start with it. */
    override suspend fun loadProjector(path: String): Boolean {
        if (!File(path).exists()) return false
        projector = path
        loadedModelPath?.let { reload(it) }
        return proc?.isAlive == true
    }
    override fun info() = infoText
    override suspend fun setTemperature(t: Float) { temp = t }
    override suspend fun setSystemPrompt(s: String) { system = s }
    override suspend fun resetConversation() {}
    override fun cancelChat() { cancel = true }
    override fun lastStats() = stats
    override fun engineRssMb(): Int = proc?.let { try { val f = it.javaClass.getDeclaredField("pid"); f.isAccessible = true; ProcMem.pidRssMb(f.getInt(it).toLong()) } catch (_: Throwable) { 0 } } ?: 0

    override suspend fun ensureLoaded(path: String) { if (loadedModelPath != path || proc?.isAlive != true) reload(path) }

    override suspend fun reload(path: String) = withContext(Dispatchers.IO) {
        unload()
        val fast = CpuVariant.resolve(ctx, variantPref, "libllama_server_i8mm.so") == "fast"
        val bin = File(ctx.applicationInfo.nativeLibraryDir, if (fast) "libllama_server_i8mm.so" else "libllama_server.so")
        check(bin.exists()) { "libllama_server.so is not in this APK" }
        val cmd = mutableListOf(bin.absolutePath, "-m", path, "--host", "127.0.0.1", "--port", "$PORT", "-c", "${opts.ctx}", "-np", "1",
            "-b", "${opts.batch}", "-ub", "${opts.ubatch}", "-ngl", "0", "--no-webui", "--no-warmup", "--cache-ram", "0")
        if (opts.threads > 0) { cmd += listOf("-t", "${opts.threads}"); cmd += listOf("-tb", "${if (opts.threadsBatch > 0) opts.threadsBatch else opts.threads}") }
        cmd += listOf("-fa", when (opts.flash) { 0 -> "off"; 1 -> "on"; else -> "auto" })
        if (opts.kv != "f16") { cmd += listOf("-ctk", opts.kv, "-ctv", opts.kv, "-fa", "on") }
        if (!opts.mmap) cmd += listOf("-lm", "none")
        projector?.let { cmd += listOf("--mmproj", it) }
        val log = File(ctx.cacheDir, "llama-server.log")
        proc = ProcessBuilder(cmd).redirectErrorStream(true).redirectOutput(log).start()
        val t0 = System.currentTimeMillis()
        while (System.currentTimeMillis() - t0 < 180_000) {
            if (proc?.isAlive != true) throw IllegalStateException("llama-server exited: " + log.readText().takeLast(300))
            try { http.newCall(Request.Builder().url("$base/health").build()).execute().use { if (it.isSuccessful) { loadedModelPath = path; infoText = "server llama-server cpu=${if (fast) "fast" else "base"} threads=${opts.threads} tb=${opts.threadsBatch} ctx=${opts.ctx} batch=${opts.batch}/${opts.ubatch} fa=${opts.flash} kv=${opts.kv} mmap=${opts.mmap} load_s=${(System.currentTimeMillis() - t0) / 1000.0}"; return@withContext } } } catch (_: Exception) {}
            kotlinx.coroutines.delay(300)
        }
        throw IllegalStateException("llama-server did not become ready in 3 min")
    }

    override fun unload() {
        try { proc?.destroy(); proc?.waitFor(5, TimeUnit.SECONDS); if (proc?.isAlive == true) proc?.destroyForcibly() } catch (_: Exception) {}
        proc = null; loadedModelPath = null
    }

    override fun chat(prompt: String, maxTokens: Int, image: ByteArray?): Flow<String> = flow {
        cancel = false
        val body = JSONObject().put("model", "x").put("stream", true).put("max_tokens", maxTokens).put("temperature", temp.toDouble()).put("seed", 1)
            .put("cache_prompt", false)   // every test starts cold, like JNI, which clears its conversation
            .put("chat_template_kwargs", JSONObject().put("enable_thinking", false))
            .put("messages", JSONArray().put(JSONObject().put("role", "system").put("content", system)).put(JSONObject().put("role", "user").put("content",
                if (image == null) prompt else JSONArray()
                    .put(JSONObject().put("type", "image_url").put("image_url", JSONObject().put("url", "data:" + (if (image.size > 3 && image[0] == 0x89.toByte()) "image/png" else "image/jpeg") + ";base64," + android.util.Base64.encodeToString(image, android.util.Base64.NO_WRAP))))
                    .put(JSONObject().put("type", "text").put("text", prompt)))))
        val req = Request.Builder().url("$base/v1/chat/completions").post(body.toString().toRequestBody("application/json".toMediaType())).build()
        http.newCall(req).execute().use { r ->
            if (!r.isSuccessful) throw IllegalStateException("llama-server ${r.code}: ${r.body?.string()?.take(200)}")
            val src = r.body!!.source()
            while (!cancel) {
                val line = src.readUtf8Line() ?: break
                if (!line.startsWith("data:")) continue
                val d = line.removePrefix("data:").trim()
                if (d == "[DONE]") break
                val j = try { JSONObject(d) } catch (_: Exception) { continue }
                j.optJSONObject("timings")?.let { t ->
                    stats = LlamaEngine.GenStats(t.optLong("prompt_n"), t.optDouble("prompt_ms").toLong(), t.optLong("predicted_n"), t.optDouble("predicted_ms").toLong(), t.optLong("prompt_n") + t.optLong("predicted_n"))
                }
                val piece = (j.optJSONArray("choices")?.optJSONObject(0)?.optJSONObject("delta")?.opt("content") as? String) ?: ""
                if (piece.isNotEmpty()) emit(piece)
            }
        }
    }.flowOn(Dispatchers.IO)
}
