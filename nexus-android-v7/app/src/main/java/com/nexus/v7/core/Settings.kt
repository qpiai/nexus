package com.nexus.v7.core

import android.content.Context
import android.content.SharedPreferences

/** The app's saved choices (same preferences file the rest of the app already uses). */
class Settings(ctx: Context) {
    val prefs: SharedPreferences = ctx.applicationContext.getSharedPreferences("nexus_v7", Context.MODE_PRIVATE)

    var serverUrl: String
        get() = prefs.getString("server_url", "") ?: ""
        set(v) { prefs.edit().putString("server_url", v.trim().trimEnd('/')).apply() }

    var authToken: String?
        get() = prefs.getString("auth_token", null)
        set(v) { prefs.edit().apply { if (v == null) remove("auth_token") else putString("auth_token", v) }.apply() }

    var deviceId: String?
        get() = prefs.getString("device_id", null)
        set(v) { prefs.edit().apply { if (v == null) remove("device_id") else putString("device_id", v) }.apply() }

    var deviceToken: String?
        get() = prefs.getString("device_token", null)
        set(v) { prefs.edit().apply { if (v == null) remove("device_token") else putString("device_token", v) }.apply() }

    /** Keep a quiet notification so the phone stays reachable (for tests from your server) when the app is closed. */
    var stayConnected: Boolean
        get() = prefs.getBoolean("stay_connected", true)
        set(v) { prefs.edit().putBoolean("stay_connected", v).apply() }

    /** Let your Nexus server send test jobs to this phone. */
    var allowRemoteTests: Boolean
        get() = prefs.getBoolean("allow_remote_tests", true)
        set(v) { prefs.edit().putBoolean("allow_remote_tests", v).apply() }

    /** Which engine runs tests sent from the server when the test does not name one: "auto" (the fastest measured, in-app), "jni", "server" (llama-server), "ollama". */
    var engineChoice: String
        get() = prefs.getString("engine_choice", "auto") ?: "auto"
        set(v) { prefs.edit().putString("engine_choice", v).apply() }

    /** CPU kernels of the in-app engine: "auto" (fast build when the phone has dot-product and int8 matrix multiply), "base", "fast". Takes effect after the app restarts. */
    var cpuVariant: String
        get() = prefs.getString("cpu_variant", "auto") ?: "auto"
        set(v) { prefs.edit().putString("cpu_variant", v).apply() }

    var wifiOnlyDownloads: Boolean
        get() = prefs.getBoolean("wifi_only_downloads", false)
        set(v) { prefs.edit().putBoolean("wifi_only_downloads", v).apply() }

    /** Only run remote tests while charging (they use the CPU for minutes). */
    var testsOnlyWhileCharging: Boolean
        get() = prefs.getBoolean("tests_only_charging", false)
        set(v) { prefs.edit().putBoolean("tests_only_charging", v).apply() }
}
