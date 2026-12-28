package com.nexus.v7.engine

import android.content.Context
import com.google.gson.JsonObject
import kotlinx.coroutines.flow.Flow

/**
 * The part of an inference engine that a remote test job needs. JNI (llama.cpp inside the app) is the default;
 * "server" (a llama-server process the app starts) and "ollama" (Ollama running in Termux) exist for the backend
 * ablation: the same model, prompts and settings through three different ways of running llama.cpp.
 */
interface JobEngine {
    val backend: String
    val loadedModelPath: String?
    val appliedOptions: LlamaEngine.Options
    suspend fun awaitReady(): Boolean
    fun setOptions(o: LlamaEngine.Options)
    suspend fun reload(path: String)
    suspend fun ensureLoaded(path: String)
    suspend fun loadProjector(path: String): Boolean
    fun info(): String
    suspend fun setTemperature(t: Float)
    suspend fun setSystemPrompt(s: String)
    fun chat(prompt: String, maxTokens: Int, image: ByteArray?): Flow<String>
    fun cancelChat()
    fun lastStats(): LlamaEngine.GenStats
    fun unload()
    suspend fun resetConversation()
    /** Resident memory of the engine process in MB where the app can see it (0 = unknown). */
    fun engineRssMb(): Int = 0

    companion object {
        fun forJob(ctx: Context, job: JsonObject): JobEngine {
            val chosen = com.nexus.v7.core.Settings(ctx).engineChoice
            val name = job.getAsJsonObject("engine")?.get("backend")?.takeIf { !it.isJsonNull }?.asString ?: (if (chosen == "auto") "jni" else chosen)
            return when (name) {
                "server", "server-base", "server-fast" -> LlamaServerEngine.get(ctx).also { it.variantPref = name.substringAfter('-', "auto"); it.clearProjector() }
                "ollama" -> OllamaEngine.get(ctx)
                else -> JniJobEngine(LlamaEngine.getInstance(ctx))   // jni: the variant is chosen when the engine is created (setting cpu_variant)
            }
        }
    }
}

class JniJobEngine(private val e: LlamaEngine) : JobEngine {
    override val backend = "jni"
    override val loadedModelPath get() = e.loadedModelPath
    override val appliedOptions get() = e.appliedOptions
    override suspend fun awaitReady() = e.awaitReady()
    override fun setOptions(o: LlamaEngine.Options) = e.setOptions(o)
    override suspend fun reload(path: String) = e.reload(path)
    override suspend fun ensureLoaded(path: String) = e.ensureLoaded(path)
    override suspend fun loadProjector(path: String) = e.loadProjector(path)
    override fun info() = "jni " + e.info()
    override suspend fun setTemperature(t: Float) = e.setTemperature(t)
    override suspend fun setSystemPrompt(s: String) { e.setSystemPrompt(s) }
    override fun chat(prompt: String, maxTokens: Int, image: ByteArray?) = e.chat(prompt, maxTokens, image)
    override fun cancelChat() = e.cancelChat()
    override fun lastStats() = e.lastStats()
    override fun unload() = e.unload()
    override suspend fun resetConversation() = e.resetConversation()
    override fun engineRssMb(): Int = ProcMem.selfRssMb()
}

object ProcMem {
    private fun rss(path: String): Int = try {
        java.io.File(path).readLines().first { it.startsWith("VmRSS:") }.filter { it.isDigit() }.toLong().div(1024).toInt()
    } catch (_: Exception) { 0 }
    fun selfRssMb() = rss("/proc/self/status")
    fun pidRssMb(pid: Long) = rss("/proc/$pid/status")
}
