package com.nexus.v7

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import com.nexus.v7.core.ConnectionManager
import com.nexus.v7.core.Settings
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * A quiet, low-priority notification that keeps the connection to your Nexus server alive while the app is
 * closed, so your server can reach this phone (for tests) without the app being open. Turn it off in Settings.
 */
class ConnectionService : Service() {
    companion object {
        private const val CHANNEL = "nexus_connection"
        private const val NOTIF_ID = 4301
        const val ACTION_RECONNECT = "com.nexus.v7.connection.RECONNECT"
        const val ACTION_STOP = "com.nexus.v7.connection.STOP"

        /** Start or stop the service so it matches the "Stay connected" setting and the sign-in state. */
        fun sync(ctx: Context) {
            val s = Settings(ctx)
            val want = s.stayConnected && s.serverUrl.isNotBlank() && (s.authToken != null || s.deviceToken != null)
            val i = Intent(ctx, ConnectionService::class.java)
            if (want) { if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(i) else ctx.startService(i) }
            else ctx.stopService(i)
        }
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private var watcher: Job? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            getSystemService(NotificationManager::class.java).createNotificationChannel(NotificationChannel(CHANNEL, "Connection to your Nexus server", NotificationManager.IMPORTANCE_MIN))
        }
        when (intent?.action) {
            ACTION_RECONNECT -> ConnectionManager.reconnectNow()
            ACTION_STOP -> { Settings(this).stayConnected = false; stopForegroundCompat(); stopSelf(); return START_NOT_STICKY }
        }
        show(ConnectionManager.state.value)
        ConnectionManager.start(this)
        if (watcher?.isActive != true) watcher = scope.launch { ConnectionManager.state.collect { show(it) } }
        return START_STICKY
    }

    private fun stopForegroundCompat() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) stopForeground(STOP_FOREGROUND_REMOVE) else @Suppress("DEPRECATION") stopForeground(true)
    }

    private fun show(st: ConnectionManager.State) {
        val open = PendingIntent.getActivity(this, 0, Intent(this, ActivityActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        fun act(a: String, code: Int) = PendingIntent.getService(this, code, Intent(this, ConnectionService::class.java).setAction(a), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val host = try { java.net.URI(st.serverUrl).host ?: st.serverUrl } catch (_: Exception) { st.serverUrl }
        val title = when (st.status) {
            ConnectionManager.Status.ONLINE -> "Nexus · connected"
            ConnectionManager.Status.OFFLINE -> "Nexus · offline, retrying"
            ConnectionManager.Status.SIGNED_OUT -> "Nexus · please sign in"
            else -> "Nexus · connecting…"
        }
        val text = when (st.status) { ConnectionManager.Status.ONLINE -> "Ready for tests from $host"; else -> st.detail.take(80) }
        val b = NotificationCompat.Builder(this, CHANNEL).setSmallIcon(R.mipmap.ic_launcher).setContentTitle(title).setContentText(text)
            .setOngoing(true).setOnlyAlertOnce(true).setContentIntent(open).setPriority(NotificationCompat.PRIORITY_MIN)
            .addAction(0, "Reconnect", act(ACTION_RECONNECT, 1)).addAction(0, "Turn off", act(ACTION_STOP, 2))
        val n: Notification = b.build()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        else startForeground(NOTIF_ID, n)
    }

    override fun onDestroy() { scope.cancel(); super.onDestroy() }
}
