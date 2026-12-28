package com.nexus.v7

import android.app.Application
import java.io.File

/** Keeps the last crash on the phone so it can be read in Settings and sent to us, instead of vanishing. */
class NexusApp : Application() {
    override fun onCreate() {
        super.onCreate()
        val previous = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { t, e ->
            try {
                File(filesDir, CRASH_FILE).writeText("${java.util.Date()}  thread ${t.name}\n" + android.util.Log.getStackTraceString(e).take(6000))
            } catch (_: Throwable) {}
            previous?.uncaughtException(t, e)
        }
    }
    companion object {
        const val CRASH_FILE = "last_crash.txt"
        fun lastCrash(ctx: android.content.Context): String? = try { File(ctx.filesDir, CRASH_FILE).takeIf { it.exists() }?.readText() } catch (_: Throwable) { null }
        fun clearCrash(ctx: android.content.Context) { try { File(ctx.filesDir, CRASH_FILE).delete() } catch (_: Throwable) {} }
    }
}
