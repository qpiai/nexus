package com.nexus.v7.core

import android.content.Context
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/** One question/answer inside a remote test, with the exact measurements for it. */
data class TraceItem(
    val id: String, val prompt: String, val output: String, val passed: Boolean?,
    val tokensPerSec: Double, val promptTokens: Long, val completionTokens: Long,
    val ttftMs: Long, val latencyMs: Long, val tempC: Double, val memPct: Int, val error: String?,
)

/** A whole remote test (prompt or eval) that ran on this phone. */
data class TraceRun(
    val id: String, val kind: String, val model: String, val startedAt: Long, var finishedAt: Long,
    var status: String, val total: Int, val items: MutableList<TraceItem>, var note: String?,
) {
    val passed: Int get() = items.count { it.passed == true }
    val checked: Int get() = items.count { it.passed != null }
    val medianTps: Double get() = items.map { it.tokensPerSec }.filter { it > 0 }.sorted().let { if (it.isEmpty()) 0.0 else it[it.size / 2] }
}

/** What is running right now (shown live on the Activity screen). */
data class LiveRun(
    val runId: String, val model: String, val index: Int, val total: Int, val phase: String,
    val prompt: String, val partial: String, val tokensPerSec: Double, val tempC: Double, val memPct: Int, val startedAt: Long,
)

data class AccessEvent(val at: Long, val text: String, val kind: String)

/**
 * Everything the phone did on request from the server, kept on the phone: each test with its answers and timings,
 * plus a short log of remote activity. Stored as small JSON files in the app's private folder.
 */
object TraceStore {
    private val _live = MutableStateFlow<LiveRun?>(null)
    val live: StateFlow<LiveRun?> = _live.asStateFlow()
    private val _version = MutableStateFlow(0)
    /** Changes whenever a run or event is saved, so screens know to refresh. */
    val version: StateFlow<Int> = _version.asStateFlow()
    @Volatile private var stopRequested = false

    private fun dir(ctx: Context) = File(ctx.applicationContext.filesDir, "traces").also { it.mkdirs() }
    private fun bump() { _version.value = _version.value + 1 }

    fun setLive(l: LiveRun?) { _live.value = l }
    fun requestStop() { stopRequested = true }
    fun clearStop() { stopRequested = false }
    fun stopWanted(): Boolean = stopRequested

    fun save(ctx: Context, r: TraceRun) {
        val items = JSONArray()
        r.items.forEach { i ->
            items.put(JSONObject().put("id", i.id).put("prompt", i.prompt.take(4000)).put("output", i.output.take(8000))
                .apply { i.passed?.let { put("passed", it) }; i.error?.let { put("error", it) } }
                .put("tps", i.tokensPerSec).put("pt", i.promptTokens).put("ct", i.completionTokens)
                .put("ttft", i.ttftMs).put("lat", i.latencyMs).put("temp", i.tempC).put("mem", i.memPct))
        }
        val o = JSONObject().put("id", r.id).put("kind", r.kind).put("model", r.model).put("start", r.startedAt)
            .put("end", r.finishedAt).put("status", r.status).put("total", r.total).put("items", items)
            .apply { r.note?.let { put("note", it) } }
        File(dir(ctx), "run_${r.id}.json").writeText(o.toString())
        prune(ctx)
        bump()
    }

    private fun parse(f: File): TraceRun? = try {
        val o = JSONObject(f.readText())
        val arr = o.getJSONArray("items")
        val items = (0 until arr.length()).map { k ->
            val i = arr.getJSONObject(k)
            TraceItem(i.optString("id"), i.optString("prompt"), i.optString("output"),
                if (i.has("passed")) i.getBoolean("passed") else null,
                i.optDouble("tps", 0.0), i.optLong("pt"), i.optLong("ct"), i.optLong("ttft"), i.optLong("lat"),
                i.optDouble("temp", 0.0), i.optInt("mem"), if (i.has("error")) i.optString("error") else null)
        }.toMutableList()
        TraceRun(o.getString("id"), o.optString("kind", "eval"), o.optString("model"), o.optLong("start"), o.optLong("end"),
            o.optString("status", "done"), o.optInt("total", items.size), items, if (o.has("note")) o.optString("note") else null)
    } catch (_: Exception) { null }

    fun runs(ctx: Context): List<TraceRun> =
        (dir(ctx).listFiles { f -> f.name.startsWith("run_") }?.toList() ?: emptyList()).mapNotNull { parse(it) }.sortedByDescending { it.startedAt }

    fun run(ctx: Context, id: String): TraceRun? = File(dir(ctx), "run_$id.json").takeIf { it.exists() }?.let { parse(it) }

    fun deleteRun(ctx: Context, id: String) { File(dir(ctx), "run_$id.json").delete(); bump() }
    fun clearRuns(ctx: Context) { dir(ctx).listFiles { f -> f.name.startsWith("run_") }?.forEach { it.delete() }; bump() }

    /** Keep the newest 60 tests so the store stays small. */
    private fun prune(ctx: Context) {
        val files = dir(ctx).listFiles { f -> f.name.startsWith("run_") }?.sortedByDescending { it.lastModified() } ?: return
        files.drop(60).forEach { it.delete() }
    }

    // ── Remote activity log ──
    private val logLock = Any()
    private fun logFile(ctx: Context) = File(dir(ctx), "events.jsonl")

    fun event(ctx: Context, text: String, kind: String = "info") {
        synchronized(logLock) {
            val f = logFile(ctx)
            f.appendText(JSONObject().put("t", System.currentTimeMillis()).put("x", text.take(300)).put("k", kind).toString() + "\n")
            if (f.length() > 120_000) f.writeText(f.readLines().takeLast(300).joinToString("\n") + "\n")
        }
        bump()
    }

    fun events(ctx: Context, limit: Int = 80): List<AccessEvent> = synchronized(logLock) {
        val f = logFile(ctx); if (!f.exists()) return emptyList()
        f.readLines().takeLast(limit).mapNotNull { try { JSONObject(it).let { o -> AccessEvent(o.getLong("t"), o.getString("x"), o.optString("k", "info")) } } catch (_: Exception) { null } }.reversed()
    }
    fun clearEvents(ctx: Context) { logFile(ctx).delete(); bump() }
}
