package com.nexus.v7.engine

import android.util.Log
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okio.BufferedSink
import okio.source
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

/**
 * Ollama running in Termux (http://127.0.0.1:11434). The GGUF is handed to Ollama over its own HTTP API (blob upload +
 * create), so no shared-storage access is needed. Prompts are sent raw in ChatML so Ollama's template guessing cannot
 * change what the model reads; Ollama only takes threads, context and batch per request (flash attention and cache type
 * are server-wide environment variables there).
 */
class OllamaEngine private constructor(private val appCtx: android.content.Context) : JobEngine {
    companion object {
        private const val TAG = "OllamaEngine"
        @Volatile private var inst: OllamaEngine? = null
        fun get(c: android.content.Context): OllamaEngine = inst ?: synchronized(this) { inst ?: OllamaEngine(c.applicationContext).also { inst = it } }
        fun chatMl(system: String, user: String, noThink: Boolean) =
            "<|im_start|>system\n$system<|im_end|>\n<|im_start|>user\n$user<|im_end|>\n<|im_start|>assistant\n" + if (noThink) "<think>\n\n</think>\n\n" else ""
    }
    override val backend = "ollama"
    private val base = "http://127.0.0.1:11434"
    private val http = OkHttpClient.Builder().connectTimeout(10, TimeUnit.SECONDS).readTimeout(30, TimeUnit.MINUTES).writeTimeout(30, TimeUnit.MINUTES).build()
    private var tag: String? = null
    private var temp = 0f
    private var system = "You are a helpful AI assistant."
    @Volatile private var cancel = false
    private var stats = LlamaEngine.GenStats(0, 0, 0, 0, 0)
    private var opts = LlamaEngine.Options()
    private var version = "?"
    private var noThink = false
    @Volatile override var loadedModelPath: String? = null; private set
    override val appliedOptions get() = opts
    private var infoText = ""

    private fun get(path: String) = http.newCall(Request.Builder().url(base + path).build()).execute()
    private fun postJson(path: String, j: JSONObject) = http.newCall(Request.Builder().url(base + path).post(j.toString().toRequestBody("application/json".toMediaType())).build()).execute()

    private var proc: Process? = null
    private fun reachable(): Boolean = try { get("/api/version").use { r -> if (r.isSuccessful) { version = JSONObject(r.body!!.string()).optString("version", "?"); true } else false } } catch (_: Exception) { false }

    /** Ollama is reachable on 127.0.0.1:11434 if Termux runs it; otherwise start the copy built into this APK (libollama_bin.so + its llama-server and CPU backends). */
    override suspend fun awaitReady(): Boolean = withContext(Dispatchers.IO) {
        if (reachable()) return@withContext true
        val dir = appCtx.applicationInfo.nativeLibraryDir
        val bin = File(dir, "libollama_bin.so"); val srv = File(dir, "libollama_llamaserver.so")
        if (!bin.exists() || !srv.exists()) return@withContext false
        val home = File(appCtx.filesDir, "ollama").apply { mkdirs() }
        val pb = ProcessBuilder(bin.absolutePath, "serve").redirectErrorStream(true).redirectOutput(File(appCtx.cacheDir, "ollama.log"))
        pb.environment().apply {
            put("HOME", home.absolutePath); put("OLLAMA_MODELS", File(home, "models").absolutePath); put("OLLAMA_HOST", "127.0.0.1:11434")
            put("NEXUS_LLAMA_SERVER", srv.absolutePath); put("LD_LIBRARY_PATH", dir); put("OLLAMA_NUM_PARALLEL", "1"); put("OLLAMA_MAX_LOADED_MODELS", "1")
            put("OLLAMA_NOPRUNE", "1"); put("OLLAMA_KEEP_ALIVE", "30m"); put("TMPDIR", appCtx.cacheDir.absolutePath)
        }
        proc = pb.start()
        val t0 = System.currentTimeMillis()
        while (System.currentTimeMillis() - t0 < 60_000) {
            if (proc?.isAlive != true) return@withContext false
            if (reachable()) { infoText = "built-in"; return@withContext true }
            kotlinx.coroutines.delay(300)
        }
        false
    }
    override fun setOptions(o: LlamaEngine.Options) { opts = o }
    override suspend fun loadProjector(path: String) = false
    override fun info() = infoText
    override suspend fun setTemperature(t: Float) { temp = t }
    override suspend fun setSystemPrompt(s: String) { system = s }
    override suspend fun resetConversation() {}
    override fun cancelChat() { cancel = true }
    override fun lastStats() = stats
    override suspend fun ensureLoaded(path: String) { if (loadedModelPath != path) reload(path) }

    private fun sha256(f: File): String { val md = MessageDigest.getInstance("SHA-256"); f.inputStream().use { i -> val b = ByteArray(1 shl 20); while (true) { val n = i.read(b); if (n < 0) break; md.update(b, 0, n) } }; return md.digest().joinToString("") { "%02x".format(it) } }

    override suspend fun reload(path: String) = withContext(Dispatchers.IO) {
        if (!awaitReady()) throw IllegalStateException("Ollama did not start (see cache/ollama.log in the app)")
        val f = File(path)
        val hash = sha256(f)
        val name = "nexus-ab-" + hash.take(12)
        val have = get("/api/tags").use { r -> r.body!!.string().contains("\"$name") }
        if (!have) {
            val body = object : RequestBody() {
                override fun contentType() = "application/octet-stream".toMediaType()
                override fun contentLength() = f.length()
                override fun writeTo(sink: BufferedSink) { f.source().use { sink.writeAll(it) } }
            }
            http.newCall(Request.Builder().url("$base/api/blobs/sha256:$hash").post(body).build()).execute().use { r -> if (!r.isSuccessful) throw IllegalStateException("Ollama blob upload failed (${r.code})") }
            postJson("/api/create", JSONObject().put("model", name).put("files", JSONObject().put(f.name, "sha256:$hash")).put("stream", false)).use { r ->
                if (!r.isSuccessful) throw IllegalStateException("Ollama could not create the model (${r.code}): ${r.body?.string()?.take(200)}")
            }
        }
        tag = name; loadedModelPath = path; noThink = f.name.contains("Qwen3", true)
        // Load it now so the first test does not include load time (keep it resident).
        postJson("/api/generate", JSONObject().put("model", name).put("prompt", "").put("keep_alive", "30m").put("stream", false).put("options", options(8))).use { r ->
            if (!r.isSuccessful) throw IllegalStateException("Ollama could not load the model (${r.code}): ${r.body?.string()?.take(200)}")
        }
        infoText = "ollama v$version ${if (proc != null) "built-in" else "external"} threads=${opts.threads} ctx=${opts.ctx} batch=${opts.batch} (flash/kv: server-wide env) raw ChatML"
    }

    private fun options(maxTokens: Int) = JSONObject().put("num_predict", maxTokens).put("temperature", temp.toDouble()).put("seed", 1).put("num_ctx", opts.ctx).put("num_batch", opts.batch)
        .put("num_gpu", 0).put("use_mmap", opts.mmap).apply { if (opts.threads > 0) put("num_thread", opts.threads) }

    override fun unload() {
        val t = tag ?: return
        try { postJson("/api/generate", JSONObject().put("model", t).put("keep_alive", 0).put("stream", false)).close() } catch (_: Exception) {}
        tag = null; loadedModelPath = null
    }

    override fun chat(prompt: String, maxTokens: Int, image: ByteArray?): Flow<String> = flow {
        cancel = false
        val body = JSONObject().put("model", tag).put("prompt", chatMl(system, prompt, noThink)).put("raw", true).put("stream", true).put("keep_alive", "30m").put("options", options(maxTokens))
        http.newCall(Request.Builder().url("$base/api/generate").post(body.toString().toRequestBody("application/json".toMediaType())).build()).execute().use { r ->
            if (!r.isSuccessful) throw IllegalStateException("ollama ${r.code}: ${r.body?.string()?.take(200)}")
            val src = r.body!!.source()
            while (!cancel) {
                val line = src.readUtf8Line() ?: break
                if (line.isBlank()) continue
                val j = try { JSONObject(line) } catch (_: Exception) { continue }
                val piece = j.optString("response", "")
                if (piece.isNotEmpty()) emit(piece)
                if (j.optBoolean("done")) {
                    val pn = j.optLong("prompt_eval_count"); val pd = j.optLong("prompt_eval_duration") / 1_000_000
                    val gn = j.optLong("eval_count"); val gd = j.optLong("eval_duration") / 1_000_000
                    stats = LlamaEngine.GenStats(pn, pd, gn, gd, pn + gn)
                    break
                }
            }
        }
    }.flowOn(Dispatchers.IO)
}
