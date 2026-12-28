package com.nexus.v7.models

import com.google.gson.JsonParser
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.util.concurrent.TimeUnit

/** A vision-language model the server offers: the phone can download it and then answer questions about pictures. */
data class VisionModelOption(
    val id: String, val label: String, val file: String, val sizeMB: Int, val ramMB: Int, val note: String, val ready: Boolean,
)

/** Result of asking the server to get a vision model ready. */
data class VisionPrepare(val ready: Boolean, val jobId: String?, val error: String?)

/** Progress of the server's own download of the model (not the phone's). */
data class VisionJob(val status: String, val bytesDone: Long, val bytesTotal: Long, val error: String?)

/** Talks to /api/mobile/vision-models. Parsing is separate from the network calls so it can be tested without either. */
object VisionModels {
    private val http = OkHttpClient.Builder().connectTimeout(15, TimeUnit.SECONDS).readTimeout(30, TimeUnit.SECONDS).build()

    fun parseList(json: String): List<VisionModelOption> {
        val arr = JsonParser.parseString(json).asJsonObject.getAsJsonArray("models") ?: return emptyList()
        return arr.map { e ->
            val o = e.asJsonObject
            VisionModelOption(
                o.get("id").asString, o.get("label").asString, o.get("file").asString,
                o.get("sizeMB").asInt, o.get("ramMB").asInt, o.get("note")?.asString ?: "", o.get("ready")?.asBoolean ?: false,
            )
        }
    }

    fun parsePrepare(json: String): VisionPrepare {
        val o = JsonParser.parseString(json).asJsonObject
        if (o.has("error")) return VisionPrepare(false, null, o.get("error").asString)
        val ready = o.get("ready")?.asBoolean ?: false
        val job = o.getAsJsonObject("job")?.get("id")?.asString
        return VisionPrepare(ready, job, null)
    }

    fun parseJob(json: String): VisionJob {
        val j = JsonParser.parseString(json).asJsonObject.getAsJsonObject("job")
        return VisionJob(j.get("status").asString, j.get("bytesDone")?.asLong ?: 0, j.get("bytesTotal")?.asLong ?: 0, j.get("error")?.takeIf { !it.isJsonNull }?.asString)
    }

    private fun call(base: String, token: String?, path: String, body: String? = null): String {
        val b = Request.Builder().url(base.trimEnd('/') + path).apply { if (token != null) header("Authorization", "Bearer $token") }
        if (body != null) b.post(body.toRequestBody("application/json".toMediaType())) else b.get()
        http.newCall(b.build()).execute().use { r -> return r.body?.string() ?: "{}" }
    }

    fun list(base: String, token: String?, freeRamMB: Long): List<VisionModelOption> = parseList(call(base, token, "/api/mobile/vision-models?freeRamMB=$freeRamMB"))
    fun prepare(base: String, token: String?, id: String): VisionPrepare = parsePrepare(call(base, token, "/api/mobile/vision-models", "{\"id\":\"$id\"}"))
    fun job(base: String, token: String?, jobId: String): VisionJob = parseJob(call(base, token, "/api/mobile/vision-models?job=$jobId"))
}
