package com.nexus.v7.core

import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.BatteryManager
import android.os.Build
import android.os.Environment
import android.os.StatFs
import com.nexus.v7.api.DeviceHardware
import java.io.RandomAccessFile

/** Hardware and live readings, shared by the app screens, the connection manager and the test runner. */
object DeviceInfo {
    fun hardware(ctx: Context): DeviceHardware {
        val am = ctx.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        val mem = ActivityManager.MemoryInfo(); am.getMemoryInfo(mem)
        val ramGB = (mem.totalMem / (1024L * 1024L * 1024L)).toInt()
        val stat = StatFs(Environment.getDataDirectory().path)
        val storageGB = (stat.totalBytes / (1024L * 1024L * 1024L)).toInt()
        val cores = Runtime.getRuntime().availableProcessors()
        val cpuModel = try {
            RandomAccessFile("/proc/cpuinfo", "r").use { r ->
                var line = r.readLine()
                while (line != null) {
                    if (line.startsWith("Hardware") || line.startsWith("model name")) return@use line.split(":").lastOrNull()?.trim() ?: Build.HARDWARE
                    line = r.readLine()
                }
                Build.HARDWARE
            }
        } catch (_: Exception) { Build.HARDWARE }
        val gib = 1024.0 * 1024.0 * 1024.0
        return DeviceHardware(
            "${Build.MANUFACTURER} ${Build.MODEL}", "Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})",
            cpuModel, cores, ramGB, storageGB,
            ramTotalGB = Math.round(mem.totalMem / gib * 100) / 100.0,
            ramAvailableGB = Math.round(mem.availMem / gib * 100) / 100.0,
            storageFreeGB = Math.round(stat.availableBytes / 1e9 * 100) / 100.0,
            abi = Build.SUPPORTED_ABIS.firstOrNull(),
        )
    }

    fun memoryUsedPct(ctx: Context): Int {
        val am = ctx.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        val mem = ActivityManager.MemoryInfo(); am.getMemoryInfo(mem)
        return ((1.0 - mem.availMem.toDouble() / mem.totalMem) * 100).toInt()
    }

    fun batteryPct(ctx: Context): Int {
        val bm = ctx.getSystemService(Context.BATTERY_SERVICE) as? BatteryManager
        return bm?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY) ?: -1
    }

    /** Battery temperature in °C, the best phone-wide heat signal apps can read. */
    fun batteryTempC(ctx: Context): Double {
        val i = ctx.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED)) ?: return 0.0
        return i.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, 0) / 10.0
    }

    fun isCharging(ctx: Context): Boolean {
        val i = ctx.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED)) ?: return false
        val st = i.getIntExtra(BatteryManager.EXTRA_STATUS, -1)
        return st == BatteryManager.BATTERY_STATUS_CHARGING || st == BatteryManager.BATTERY_STATUS_FULL
    }

    /** CPU busy share over 100 ms, or -1 when the phone does not allow reading it. */
    fun cpuUsagePct(): Int = try {
        val l1 = RandomAccessFile("/proc/stat", "r").use { it.readLine() }
        val p1 = l1.split("\\s+".toRegex()); val idle1 = p1[4].toLong(); val tot1 = p1.drop(1).take(7).sumOf { it.toLong() }
        Thread.sleep(100)
        val l2 = RandomAccessFile("/proc/stat", "r").use { it.readLine() }
        val p2 = l2.split("\\s+".toRegex()); val idle2 = p2[4].toLong(); val tot2 = p2.drop(1).take(7).sumOf { it.toLong() }
        val dt = tot2 - tot1
        if (dt > 0) (((dt - (idle2 - idle1)) * 100) / dt).toInt() else 0
    } catch (_: Exception) { -1 }
}
