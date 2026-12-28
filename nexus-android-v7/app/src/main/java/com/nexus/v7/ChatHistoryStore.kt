package com.nexus.v7

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/**
 * Keeps the latest conversation per model on the device (SharedPreferences, JSON), so closing the
 * chat or the app does not lose it. Images are not stored. Capped so the store stays small.
 */
class ChatHistoryStore(context: Context) {
    private val prefs = context.getSharedPreferences("nexus_chat_history_v1", Context.MODE_PRIVATE)

    /** [shown] is what to display when it differs from what the model was given (for example "📎 report.pdf · question"). */
    data class Turn(val role: String, val content: String, val shown: String? = null)

    fun load(modelKey: String): List<Turn> = try {
        val arr = JSONArray(prefs.getString(key(modelKey), "[]"))
        (0 until arr.length()).mapNotNull {
            val o = arr.getJSONObject(it)
            val role = o.optString("role"); val content = o.optString("content")
            if ((role == "user" || role == "assistant") && content.isNotEmpty()) Turn(role, content, if (o.has("shown")) o.optString("shown") else null) else null
        }
    } catch (e: Exception) { emptyList() }

    fun save(modelKey: String, turns: List<Turn>, title: String? = null) {
        val kept = turns.filter { it.content.isNotEmpty() }.takeLast(MAX_TURNS)
        if (kept.isEmpty()) { clear(modelKey); return }
        val arr = JSONArray()
        kept.forEach { arr.put(JSONObject().put("role", it.role).put("content", it.content.take(MAX_CHARS)).apply { it.shown?.let { sh -> put("shown", sh.take(2000)) } }) }
        prefs.edit().putString(key(modelKey), arr.toString())
            .putLong(metaKey(modelKey, "at"), System.currentTimeMillis())
            .apply { if (title != null) putString(metaKey(modelKey, "title"), title) }.apply()
    }

    fun clear(modelKey: String) {
        prefs.edit().remove(key(modelKey)).remove(metaKey(modelKey, "at")).remove(metaKey(modelKey, "title")).apply()
    }

    fun clearAll() { prefs.edit().clear().apply() }

    /** One saved conversation (the latest per model), newest first, for the History screen. */
    data class Entry(val modelKey: String, val title: String, val turns: List<Turn>, val updatedAt: Long)

    fun listAll(): List<Entry> = prefs.all.keys.filter { it.startsWith("chat_") }.mapNotNull { k ->
        val turns = try {
            val arr = JSONArray(prefs.getString(k, "[]"))
            (0 until arr.length()).mapNotNull { val o = arr.getJSONObject(it); val r = o.optString("role"); val c = o.optString("content"); if (c.isNotEmpty() && (r == "user" || r == "assistant")) Turn(r, c, if (o.has("shown")) o.optString("shown") else null) else null }
        } catch (_: Exception) { emptyList() }
        if (turns.isEmpty()) null else {
            val id = k.removePrefix("chat_")
            val title = prefs.getString("title_$id", null) ?: id.substringAfterLast('/').removeSuffix(".gguf").replace('-', ' ').replace('_', ' ')
            Entry(id, title, turns, prefs.getLong("at_$id", 0L))
        }
    }.sortedByDescending { it.updatedAt }

    private fun metaKey(modelKey: String, what: String) = "${what}_" + modelKey.takeLast(120)

    private fun key(modelKey: String) = "chat_" + modelKey.takeLast(120)

    companion object { const val MAX_TURNS = 100; const val MAX_CHARS = 50_000 }
}
