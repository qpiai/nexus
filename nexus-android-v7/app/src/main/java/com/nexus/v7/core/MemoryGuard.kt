package com.nexus.v7.core

import android.app.ActivityManager
import android.content.Context
import java.io.File

/**
 * Decides whether this phone can load a model right now, before anything is loaded (so the app shows a reason
 * instead of being killed for running out of memory). Only one model is ever in memory: the one already loaded is
 * counted as freed, because it is unloaded first.
 */
object MemoryGuard {
    data class Verdict(val ok: Boolean, val needMB: Long, val availableMB: Long, val message: String)

    private const val HEADROOM_MB = 450L   // left for Android and other apps

    fun check(ctx: Context, model: File, contextTokens: Int = 8192, loadedPath: String? = null): Verdict {
        val am = ctx.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        val mi = ActivityManager.MemoryInfo(); am.getMemoryInfo(mi)
        val fileMB = model.length() / (1024 * 1024)
        val projMB = File(model.path.removeSuffix(".gguf") + ".mmproj.gguf").takeIf { it.exists() }?.length()?.div(1024 * 1024) ?: 0
        // weights + working buffers (~10%) + KV cache (grows with model size and context) + vision add-on
        val kvMB = (contextTokens * (fileMB / 1024.0) * 0.065).toLong()
        val need = (fileMB * 1.1).toLong() + kvMB + projMB + 120
        val freedByUnload = if (loadedPath != null && loadedPath != model.absolutePath) File(loadedPath).length() / (1024 * 1024) else 0
        val avail = mi.availMem / (1024 * 1024) + freedByUnload
        val ok = need + HEADROOM_MB <= avail && !mi.lowMemory
        val msg = if (ok) "Fits: needs about ${gb(need)} of ${gb(avail)} free."
                  else "Not enough free memory: this model needs about ${gb(need)} but only ${gb(avail)} is free right now. Close other apps, or use a smaller model."
        return Verdict(ok, need, avail, msg)
    }

    fun freeMB(ctx: Context): Pair<Long, Long> {
        val am = ctx.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        val mi = ActivityManager.MemoryInfo(); am.getMemoryInfo(mi)
        return mi.availMem / (1024 * 1024) to mi.totalMem / (1024 * 1024)
    }

    fun gb(mb: Long) = String.format("%.1f GB", mb / 1024.0)
}
