package com.nexus.v7.api

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import com.google.gson.Gson
import com.google.gson.reflect.TypeToken
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.sse.EventSource
import okhttp3.sse.EventSourceListener
import okhttp3.sse.EventSources
import java.io.File
import java.io.IOException
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** A newer app build the server offers (url is server-relative; sha256 is checked by the installer flow). */
data class UpdateOffer(val version: String, val url: String, val size: Long = 0, val sha256: String = "", val llamaCpp: String? = null)
data class RegisterResponse(val id: String, val token: String? = null, val message: String, val wsEndpoint: String, val update: UpdateOffer? = null)
/** The server's safety-checked verdict for one model on THIS device (verdict: best | safe | tight | too_big). */
data class Recommendation(val verdict: String, val label: String, val reason: String, val needGB: Double = 0.0, val budgetGB: Double = 0.0, val placement: String = "cpu", val pick: Int? = null)
data class ModelInfo(val name: String, val file: String, val method: String, val sizeMB: Int, val recommendation: Recommendation? = null, val isVLM: Boolean = false, val vision: Boolean = false)
data class ModelsResponse(val models: List<ModelInfo>)

data class DeviceHardware(
    val name: String, val platform: String, val cpuModel: String,
    val cpuCores: Int, val ramGB: Int, val storageGB: Int,
    // Measured values for the server's safety checks (Phase 2). Defaults keep old call sites valid.
    val ramTotalGB: Double = ramGB.toDouble(), val ramAvailableGB: Double? = null,
    val storageFreeGB: Double? = null, val abi: String? = null
)

/** llama.cpp build compiled into this app (must match app/src/main/cpp/CMakeLists.txt). */
const val NEXUS_LLAMA_CPP_BUILD = "b11972"

data class LoginResponse(val success: Boolean, val token: String?, val user: LoginUser?)
data class LoginUser(val id: String, val email: String, val name: String, val role: String)
data class MeResponse(val user: MeUser?)
data class MeUser(val id: String, val email: String, val name: String, val role: String)

// Vision model data classes
data class VisionModelInfo(
    val name: String, val dirName: String, val modelFile: String,
    val format: String, val task: String, val sizeMB: Int,
    val downloadUrl: String, val precision: String, val imgSize: Int,
    val mobileCompatible: Boolean
)

data class VisionModelsResponse(val models: List<VisionModelInfo>)

data class VisionDetection(
    val box: List<Double>, val `class`: String?, val confidence: Double?,
    val className: String?, val classId: Int?
)

data class VisionInferenceResult(
    val detections: List<VisionDetection>, val annotatedImage: String?,
    val inferenceTimeMs: Double, val detectionCount: Int
)

class NexusApiClient(private var serverUrl: String) {
    /** Set after registration so the server can score models against this device. */
    var deviceId: String? = null
    /** This app's versionName; lets the server tell when a newer build is available. */
    var appVersion: String? = null

    companion object {
        fun isNetworkAvailable(context: Context): Boolean {
            val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            val network = cm?.activeNetwork ?: return false
            val caps = cm.getNetworkCapabilities(network) ?: return false
            return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
        }
    }

    private var authToken: String? = null

    private val client = OkHttpClient.Builder()
        .connectTimeout(30, java.util.concurrent.TimeUnit.SECONDS)
        .readTimeout(60, java.util.concurrent.TimeUnit.SECONDS)
        .addInterceptor { chain ->
            val original = chain.request()
            val token = authToken
            val request = if (token != null) {
                original.newBuilder().header("Authorization", "Bearer $token").build()
            } else { original }
            chain.proceed(request)
        }
        .build()
    private val gson = Gson()
    private var eventSource: EventSource? = null
    private var disconnected = false
    private var sseRetryCount = 0

    fun updateServerUrl(url: String) { serverUrl = url.trimEnd('/') }
    fun getAuthToken(): String? = authToken
    fun setAuthToken(token: String?) { authToken = token }
    fun getServerUrl(): String = serverUrl

    // ── Auth Methods ──

    suspend fun login(email: String, password: String): LoginResponse = withContext(Dispatchers.IO) {
        val json = gson.toJson(mapOf("email" to email, "password" to password))
        val request = Request.Builder()
            .url("$serverUrl/api/auth/login")
            .post(json.toRequestBody("application/json".toMediaType()))
            .build()

        suspendCancellableCoroutine { cont ->
            client.newCall(request).enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    cont.resumeWithException(IOException("Cannot reach server: ${e.message}"))
                }
                override fun onResponse(call: Call, response: Response) {
                    response.use {
                        val body = it.body?.string() ?: "{}"
                        when (it.code) {
                            200 -> {
                                val result = gson.fromJson(body, LoginResponse::class.java)
                                if (result.token != null) authToken = result.token
                                cont.resume(result)
                            }
                            401 -> cont.resumeWithException(IOException("Wrong email or password"))
                            else -> cont.resumeWithException(IOException("Login failed (${it.code})"))
                        }
                    }
                }
            })
        }
    }

    suspend fun getMe(): MeUser? = withContext(Dispatchers.IO) {
        if (authToken == null) return@withContext null
        try {
            val request = Request.Builder().url("$serverUrl/api/auth/me").get().build()
            val response = client.newCall(request).execute()
            if (!response.isSuccessful) { response.close(); return@withContext null }
            val body = response.body?.string() ?: return@withContext null
            response.close()
            val parsed = gson.fromJson(body, MeResponse::class.java)
            parsed.user
        } catch (_: Exception) { null }
    }

    suspend fun isAuthenticated(): Boolean = withContext(Dispatchers.IO) {
        if (authToken == null) return@withContext false
        try {
            val request = Request.Builder().url("$serverUrl/api/auth/me").get().build()
            val response = client.newCall(request).execute()
            val isOk = response.isSuccessful
            response.close()
            isOk
        } catch (_: Exception) { false }
    }

    // ── Device Registration ──

    suspend fun registerDevice(deviceInfo: DeviceHardware, deviceId: String? = null): RegisterResponse = withContext(Dispatchers.IO) {
        val payload = mutableMapOf<String, Any>(
            "name" to deviceInfo.name, "platform" to deviceInfo.platform,
            "hardware" to mapOf(
                "cpuModel" to deviceInfo.cpuModel, "cpuCores" to deviceInfo.cpuCores,
                "ramGB" to deviceInfo.ramGB, "storageGB" to deviceInfo.storageGB
            )
        )
        val profile = mutableMapOf<String, Any>(
            "os" to "android", "formFactor" to "mobile",
            "cpuModel" to deviceInfo.cpuModel, "cpuCores" to deviceInfo.cpuCores,
            "ramTotalGB" to deviceInfo.ramTotalGB,
            "diskTotalGB" to deviceInfo.storageGB,
            "gpus" to emptyList<Any>(),
            // The server maps this build to the model architectures it can load.
            "runtime" to mapOf("engine" to "llama.cpp", "build" to NEXUS_LLAMA_CPP_BUILD, "cpuFast" to com.nexus.v7.engine.CpuVariant.phoneHasFast())
        )
        deviceInfo.ramAvailableGB?.let { profile["ramFreeGB"] = it }
        deviceInfo.storageFreeGB?.let { profile["diskFreeGB"] = it }
        deviceInfo.abi?.let { profile["arch"] = it }
        appVersion?.let { profile["appVersion"] = it }
        payload["profile"] = profile
        if (deviceId != null) payload["deviceId"] = deviceId
        val json = gson.toJson(payload)
        val request = Request.Builder()
            .url("$serverUrl/api/mobile/register")
            .post(json.toRequestBody("application/json".toMediaType()))
            .build()

        suspendCancellableCoroutine { cont ->
            client.newCall(request).enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) { cont.resumeWithException(e) }
                override fun onResponse(call: Call, response: Response) {
                    response.use {
                        val body = it.body?.string() ?: "{}"
                        if (it.isSuccessful) cont.resume(gson.fromJson(body, RegisterResponse::class.java))
                        else cont.resumeWithException(IOException("Register failed: ${it.code} $body"))
                    }
                }
            })
        }
    }

    // ── Models ──

    suspend fun getModels(): List<ModelInfo> = withContext(Dispatchers.IO) {
        val request = Request.Builder().url("$serverUrl/api/chat/models" + (deviceId?.let { "?deviceId=" + java.net.URLEncoder.encode(it, "UTF-8") } ?: "")).get().build()
        suspendCancellableCoroutine { cont ->
            client.newCall(request).enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) { cont.resumeWithException(e) }
                override fun onResponse(call: Call, response: Response) {
                    response.use {
                        val body = it.body?.string() ?: "{\"models\":[]}"
                        if (it.isSuccessful) {
                            val resp = gson.fromJson(body, ModelsResponse::class.java)
                            cont.resume(resp.models)
                        } else cont.resumeWithException(IOException("Failed: ${it.code}"))
                    }
                }
            })
        }
    }

    // ── Metrics ──

    /**
     * Send this phone's status. The reply can carry remote jobs the phone has not picked up yet and an app update
     * offer — polling this way works even where a proxy or tunnel holds back the live event stream.
     */
    suspend fun sendMetrics(deviceId: String, metrics: Map<String, Any>): com.google.gson.JsonObject? = withContext(Dispatchers.IO) {
        val json = gson.toJson(mapOf("deviceId" to deviceId, "type" to "metrics_update", "data" to metrics))
        val request = Request.Builder()
            .url("$serverUrl/api/mobile/ws")
            .post(json.toRequestBody("application/json".toMediaType()))
            .build()
        try {
            client.newCall(request).execute().use { r ->
                if (!r.isSuccessful) return@withContext null
                r.body?.string()?.let { gson.fromJson(it, com.google.gson.JsonObject::class.java) }
            }
        } catch (_: Exception) { null }
    }

    fun serverBaseUrl(): String = serverUrl.trimEnd('/')

    /** The result of one status report: HTTP code (0 = could not reach the server), reply body, and the error text. */
    data class MetricsResult(val code: Int, val body: com.google.gson.JsonObject?, val error: String? = null)

    suspend fun postMetrics(deviceId: String, metrics: Map<String, Any>): MetricsResult = withContext(Dispatchers.IO) {
        val json = gson.toJson(mapOf("deviceId" to deviceId, "type" to "metrics_update", "data" to metrics))
        val request = Request.Builder().url("$serverUrl/api/mobile/ws")
            .post(json.toRequestBody("application/json".toMediaType())).build()
        try {
            client.newBuilder().callTimeout(25, java.util.concurrent.TimeUnit.SECONDS).build().newCall(request).execute().use { r ->
                val text = r.body?.string()
                MetricsResult(r.code, if (r.isSuccessful && text != null) try { gson.fromJson(text, com.google.gson.JsonObject::class.java) } catch (_: Exception) { null } else null,
                    if (r.isSuccessful) null else "Server answered ${r.code}")
            }
        } catch (e: Exception) { MetricsResult(0, null, e.message ?: e.javaClass.simpleName) }
    }

    /** Tell the server how a job ended without a running test (for example when this phone declines it). */
    suspend fun postStatus(deviceId: String, jobId: String, status: String, error: String? = null) = withContext(Dispatchers.IO) {
        val data = mutableMapOf<String, Any>("jobId" to jobId, "status" to status); error?.let { data["error"] = it }
        val request = Request.Builder().url("$serverUrl/api/mobile/ws")
            .post(gson.toJson(mapOf("deviceId" to deviceId, "type" to "job_status", "data" to data)).toRequestBody("application/json".toMediaType())).build()
        try { client.newCall(request).execute().close() } catch (_: Exception) {}
    }

    enum class AuthState { OK, REJECTED, UNREACHABLE }

    /** Tells a rejected login (401/403) apart from a server that simply cannot be reached right now. */
    suspend fun authState(): AuthState = withContext(Dispatchers.IO) {
        if (authToken == null) return@withContext AuthState.REJECTED
        try {
            val request = Request.Builder().url("$serverUrl/api/auth/me").get().build()
            client.newBuilder().callTimeout(15, java.util.concurrent.TimeUnit.SECONDS).build().newCall(request).execute().use { r ->
                when { r.isSuccessful -> AuthState.OK; r.code == 401 || r.code == 403 -> AuthState.REJECTED; else -> AuthState.UNREACHABLE }
            }
        } catch (_: Exception) { AuthState.UNREACHABLE }
    }

    suspend fun sendInferenceMetrics(deviceId: String, metrics: Map<String, Any>) = withContext(Dispatchers.IO) {
        val json = gson.toJson(mapOf("deviceId" to deviceId, "type" to "inference_metrics", "data" to metrics))
        val request = Request.Builder()
            .url("$serverUrl/api/mobile/ws")
            .post(json.toRequestBody("application/json".toMediaType()))
            .build()
        client.newCall(request).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {}
            override fun onResponse(call: Call, response: Response) { response.close() }
        })
    }

    // ── SSE ──

    fun connectSSE(deviceId: String, listener: SSEListener) {
        sseRetryCount = 0; disconnected = false
        eventSource?.cancel(); eventSource = null
        val request = Request.Builder().url("$serverUrl/api/mobile/ws?deviceId=$deviceId").build()
        val factory = EventSources.createFactory(client)
        eventSource = factory.newEventSource(request, object : EventSourceListener() {
            override fun onOpen(eventSource: EventSource, response: Response) { listener.onConnected() }
            override fun onEvent(eventSource: EventSource, id: String?, type: String?, data: String) { listener.onEvent(type ?: "", data) }
            override fun onFailure(eventSource: EventSource, t: Throwable?, response: Response?) {
                listener.onError(t?.message ?: "Connection failed")
                if (!disconnected && sseRetryCount < 10) {
                    sseRetryCount++
                    val delay = minOf(5000L * sseRetryCount, 30000L)
                    android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({
                        connectSSE(deviceId, listener)
                    }, delay)
                }
            }
            override fun onClosed(eventSource: EventSource) { listener.onDisconnected() }
        })
    }

    fun disconnectSSE() { disconnected = true; eventSource?.cancel(); eventSource = null }

    // ── Vision ──

    suspend fun getVisionModels(): List<VisionModelInfo> = withContext(Dispatchers.IO) {
        val request = Request.Builder().url("$serverUrl/api/mobile/vision/models").get().build()
        val response = client.newCall(request).execute()
        if (!response.isSuccessful) throw IOException("Vision models failed: ${response.code}")
        val body = response.body?.string() ?: throw IOException("Empty response")
        val type = object : TypeToken<Map<String, List<VisionModelInfo>>>() {}.type
        val parsed: Map<String, List<VisionModelInfo>> = gson.fromJson(body, type)
        parsed["models"] ?: emptyList()
    }

    suspend fun runVisionInference(
        imageFile: File, model: VisionModelInfo, task: String, conf: Float, iou: Float
    ): VisionInferenceResult = withContext(Dispatchers.IO) {
        val requestBody = MultipartBody.Builder()
            .setType(MultipartBody.FORM)
            .addFormDataPart("image", "photo.jpg", imageFile.asRequestBody("image/jpeg".toMediaType()))
            .addFormDataPart("modelDirName", model.dirName)
            .addFormDataPart("modelFile", model.modelFile)
            .addFormDataPart("task", task)
            .addFormDataPart("conf", conf.toString())
            .addFormDataPart("iou", iou.toString())
            .build()

        val longClient = client.newBuilder()
            .readTimeout(120, java.util.concurrent.TimeUnit.SECONDS)
            .build()

        val request = Request.Builder()
            .url("$serverUrl/api/mobile/vision/infer")
            .post(requestBody)
            .build()

        val response = longClient.newCall(request).execute()
        if (!response.isSuccessful) throw IOException("Vision inference failed: ${response.code}")
        val body = response.body?.string() ?: throw IOException("Empty response")
        gson.fromJson(body, VisionInferenceResult::class.java)
    }

    interface SSEListener {
        fun onConnected()
        fun onDisconnected()
        fun onEvent(type: String, data: String)
        fun onError(message: String)
    }
}
