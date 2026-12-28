package com.nexus.v7.core

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import com.google.gson.Gson
import com.nexus.v7.RemoteJobService
import com.nexus.v7.api.NexusApiClient
import com.nexus.v7.api.UpdateOffer
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Keeps this phone connected to the Nexus server for as long as the app process lives (and, with "Stay connected",
 * for as long as the background notification is on). It registers, reports status every 10 seconds, picks up test
 * jobs and update offers from the reply, and when anything fails it retries by itself (3 s, 6 s, … up to 30 s),
 * immediately when the network comes back, and on demand from the "Reconnect" buttons.
 *
 * Before this existed the connection was made once when the main screen opened: if the server was unreachable at
 * that moment, or the live event stream dropped ten times, nothing ever tried again until the app was restarted —
 * and starting the app offline even deleted the saved login.
 */
object ConnectionManager {
    enum class Status { IDLE, CONNECTING, ONLINE, OFFLINE, SIGNED_OUT }

    data class State(
        val status: Status = Status.IDLE,
        val detail: String = "Not started",
        val lastOkAt: Long = 0,
        val lastError: String? = null,
        val nextRetryAt: Long = 0,
        val attempt: Int = 0,
        val deviceId: String? = null,
        val serverUrl: String = "",
    )

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()
    private val _update = MutableStateFlow<UpdateOffer?>(null)
    val updateOffer: StateFlow<UpdateOffer?> = _update.asStateFlow()
    private val _events = MutableSharedFlow<Pair<String, String>>(extraBufferCapacity = 16)
    /** Live events pushed by the server (for example "deploy"), when the event stream works. */
    val events: SharedFlow<Pair<String, String>> = _events.asSharedFlow()

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val wake = Channel<Unit>(Channel.CONFLATED)
    private val gson = Gson()
    private var app: Context? = null
    private var started = false
    private var client: NexusApiClient? = null
    private var clientKey = ""
    @Volatile private var needRegister = true
    @Volatile private var resetBackoff = false
    @Volatile private var sseUp = false
    private var sseTriedAt = 0L
    private var networkCb: ConnectivityManager.NetworkCallback? = null
    @Volatile private var internetUp = true

    fun start(ctx: Context) {
        synchronized(this) {
            if (started) { wake.trySend(Unit); return }
            started = true
            app = ctx.applicationContext
        }
        registerNetwork()
        scope.launch { loop() }
    }

    /** Stop trying (used after logging out). */
    fun stop() {
        synchronized(this) { started = false }
        client?.disconnectSSE(); sseUp = false
        _state.value = State(Status.SIGNED_OUT, "Signed out", serverUrl = _state.value.serverUrl)
        wake.trySend(Unit)
    }

    /** Try right now (the Reconnect buttons, the network coming back, the app being opened). */
    fun reconnectNow() { needRegister = true; resetBackoff = true; wake.trySend(Unit) }

    /** The server address or login changed: build a fresh connection. */
    fun settingsChanged() { client?.disconnectSSE(); client = null; clientKey = ""; sseUp = false; needRegister = true; resetBackoff = true; wake.trySend(Unit) }

    // ── internals ──

    private fun ctx(): Context = app ?: error("ConnectionManager not started")

    private fun set(s: State) { _state.value = s }

    private fun registerNetwork() {
        val cm = ctx().getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        internetUp = cm.getNetworkCapabilities(cm.activeNetwork ?: return)?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) { internetUp = true; reconnectNow() }
            override fun onLost(network: Network) {
                internetUp = false
                if (_state.value.status == Status.ONLINE) set(_state.value.copy(status = Status.OFFLINE, detail = "No internet connection", lastError = "No internet connection"))
            }
        }
        networkCb = cb
        try { cm.registerNetworkCallback(NetworkRequest.Builder().addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET).build(), cb) } catch (_: Exception) {}
    }

    private fun friendly(e: Throwable): String {
        val m = e.message ?: e.javaClass.simpleName
        return when {
            !internetUp -> "No internet connection"
            e is java.net.UnknownHostException || m.contains("Unable to resolve", true) -> "Can't find the server address. Check the address in Settings (tunnel links change when they restart)."
            e is java.net.SocketTimeoutException || m.contains("timeout", true) -> "The server took too long to answer."
            e is java.net.ConnectException || m.contains("Failed to connect", true) -> "Can't reach the server. It may be off, or the address changed."
            m.contains("530") || m.contains("502") || m.contains("503") || m.contains("504") -> "The server is not answering (it may be restarting)."
            else -> m.take(140)
        }
    }

    private fun clientFor(s: Settings): NexusApiClient {
        val key = s.serverUrl + "|" + (s.authToken ?: "") + "|" + (s.deviceToken ?: "")
        val c = client
        if (c != null && key == clientKey) return c
        client?.disconnectSSE(); sseUp = false
        val n = NexusApiClient(s.serverUrl)
        n.appVersion = try { ctx().packageManager.getPackageInfo(ctx().packageName, 0).versionName } catch (_: Exception) { null }
        n.setAuthToken(s.deviceToken ?: s.authToken)
        s.deviceId?.let { n.deviceId = it }
        client = n; clientKey = key
        return n
    }

    private class AuthRejected : Exception("Signed out")
    /** Consecutive 401/403 answers. One bad answer (a server restarting, a proxy hiccup) must not sign the phone out or throw its token away. */
    private var authRejects = 0

    private suspend fun loop() {
        var backoff = 1500L
        var attempt = 0
        while (scope.isActive && started) {
            if (resetBackoff) { resetBackoff = false; backoff = 1500L }
            val s = Settings(ctx())
            if (s.serverUrl.isBlank() || (s.authToken == null && s.deviceToken == null)) {
                set(State(Status.SIGNED_OUT, if (s.serverUrl.isBlank()) "No server address yet" else "Please sign in", serverUrl = s.serverUrl))
                withTimeoutOrNull(60_000) { wake.receive() }; continue
            }
            try {
                if (_state.value.status != Status.ONLINE) set(_state.value.copy(status = Status.CONNECTING, detail = "Connecting…", serverUrl = s.serverUrl, nextRetryAt = 0, attempt = attempt))
                if (!internetUp) throw java.io.IOException("No internet connection")
                var api = clientFor(s)
                if (needRegister || s.deviceId == null) {
                    // Registering needs the signed-in user's token (not the device token).
                    val reg = NexusApiClient(s.serverUrl).also { it.appVersion = api.appVersion; it.setAuthToken(s.authToken ?: s.deviceToken) }
                    val result = try { reg.registerDevice(DeviceInfo.hardware(ctx()), s.deviceId) }
                    catch (e: java.io.IOException) {
                        if (Regex("Register failed: (401|403)").containsMatchIn(e.message ?: "")) { if (++authRejects >= 4) throw AuthRejected() else throw java.io.IOException("The server did not accept the login yet; trying again…") } else throw e
                    }
                    s.deviceId = result.id
                    result.token?.let { s.deviceToken = it }
                    result.update?.let { _update.value = it }
                    needRegister = false
                    TraceStore.event(ctx(), "Connected to the server as this phone", "link")
                    api = clientFor(s)
                }
                val id = s.deviceId!!
                val res = api.postMetrics(id, metricsPayload())
                when {
                    // Keep the device token: the server may just be restarting. Re-register with it (the server accepts device tokens there) and only give up after several rejections in a row.
                    res.code == 401 || res.code == 403 -> { authRejects++; needRegister = true; if (authRejects >= 4 && s.authToken == null) { s.deviceToken = null }; throw java.io.IOException("Login not accepted yet (${authRejects}) — trying again…") }
                    res.code == 404 -> { needRegister = true; throw java.io.IOException("The server forgot this phone — registering again…") }
                    res.code !in 200..299 -> throw java.io.IOException(res.error ?: "Server answered ${res.code}")
                }
                val wasOnline = _state.value.status == Status.ONLINE
                set(State(Status.ONLINE, "Connected", lastOkAt = System.currentTimeMillis(), deviceId = id, serverUrl = s.serverUrl))
                if (!wasOnline) TraceStore.event(ctx(), "Back online", "link")
                backoff = 1500; attempt = 0; authRejects = 0
                res.body?.getAsJsonArray("jobs")?.forEach { handleJob(it.toString(), s, id) }
                res.body?.get("update")?.takeIf { it.isJsonObject }?.let { try { _update.value = gson.fromJson(it, UpdateOffer::class.java) } catch (_: Exception) {} }
                ensureEventStream(api, id)
                withTimeoutOrNull(10_000) { wake.receive() }
            } catch (e: AuthRejected) {
                client?.disconnectSSE(); sseUp = false
                set(State(Status.SIGNED_OUT, "Your login was not accepted. Please sign in again.", lastError = "Login rejected", serverUrl = s.serverUrl))
                TraceStore.event(ctx(), "The server rejected this phone's login", "error")
                withTimeoutOrNull(120_000) { wake.receive() }
            } catch (e: Exception) {
                attempt++
                val msg = friendly(e)
                val wasOnline = _state.value.status == Status.ONLINE
                set(State(Status.OFFLINE, msg, lastOkAt = _state.value.lastOkAt, lastError = msg, nextRetryAt = System.currentTimeMillis() + backoff, attempt = attempt, deviceId = s.deviceId, serverUrl = s.serverUrl))
                if (wasOnline) TraceStore.event(ctx(), "Lost the connection: $msg", "error")
                val wait = backoff; backoff = (backoff * 2).coerceAtMost(30_000)
                withTimeoutOrNull(wait) { wake.receive() }
            }
        }
    }

    private fun metricsPayload(): Map<String, Any> {
        val c = ctx()
        val chat = c.getSharedPreferences("nexus_chat_metrics_v7", Context.MODE_PRIVATE)
        return mapOf(
            "cpuUsage" to DeviceInfo.cpuUsagePct(), "memoryUsage" to DeviceInfo.memoryUsedPct(c), "batteryLevel" to DeviceInfo.batteryPct(c),
            "temperature" to DeviceInfo.batteryTempC(c), "charging" to DeviceInfo.isCharging(c),
            "tokensPerSec" to chat.getFloat("lastTokPerSec", 0f).toDouble(), "activeModel" to (chat.getString("activeModelName", null) ?: ""),
            "totalInferences" to chat.getInt("totalInferences", 0), "totalTokens" to chat.getInt("totalTokens", 0), "engineType" to "JNI",
        )
    }

    private fun handleJob(json: String, s: Settings, deviceId: String) {
        val c = ctx()
        val jobId = try { gson.fromJson(json, com.google.gson.JsonObject::class.java).get("id").asString } catch (_: Exception) { return }
        val refusal = when {
            !s.allowRemoteTests -> "Remote tests are turned off on this phone"
            s.testsOnlyWhileCharging && !DeviceInfo.isCharging(c) -> "This phone only runs tests while charging"
            else -> null
        }
        if (refusal != null) {
            if (RemoteJobService.markSeen(jobId)) {
                TraceStore.event(c, "Declined a test from the server: $refusal", "warn")
                scope.launch { clientFor(s).postStatus(deviceId, jobId, "failed", refusal) }
            }
            return
        }
        RemoteJobService.startIfNew(c, json, s.serverUrl, s.deviceToken ?: s.authToken, deviceId)
    }

    private fun ensureEventStream(api: NexusApiClient, deviceId: String) {
        val now = System.currentTimeMillis()
        if (sseUp || now - sseTriedAt < 60_000) return
        sseTriedAt = now
        api.connectSSE(deviceId, object : NexusApiClient.SSEListener {
            override fun onConnected() { sseUp = true }
            override fun onDisconnected() { sseUp = false }
            override fun onError(message: String) { sseUp = false }
            override fun onEvent(type: String, data: String) {
                if (type == "job") { val s = Settings(ctx()); handleJob(data, s, deviceId) }
                else _events.tryEmit(type to data)
            }
        })
    }
}
