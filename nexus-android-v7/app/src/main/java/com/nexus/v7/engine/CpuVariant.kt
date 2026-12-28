package com.nexus.v7.engine

import android.content.Context
import java.io.File

/**
 * Which build of the llama.cpp CPU kernels to run. The baseline build uses only the ARMv8.0 instruction set; the "fast"
 * build is compiled for dot-product, fp16 and int8 matrix-multiply (armv8.6-a+dotprod+fp16+i8mm), which most phones
 * from 2021 on have. Choosing at run time keeps older phones working: with no i8mm the baseline build is used.
 * Preference "cpu_variant" in nexus_v7: "auto" (default: fast when the phone has the instructions), "base", "fast".
 */
object CpuVariant {
    /** The phone's own claim in /proc/cpuinfo: asimddp = dot product, i8mm = int8 matrix multiply, asimdhp/fphp = fp16 arithmetic. */
    fun phoneHasFast(): Boolean = try {
        val f = File("/proc/cpuinfo").readLines().firstOrNull { it.startsWith("Features") }?.split(' ')?.toSet() ?: emptySet()
        "asimddp" in f && "i8mm" in f && ("asimdhp" in f || "fphp" in f)
    } catch (_: Exception) { false }

    fun preference(ctx: Context): String = ctx.getSharedPreferences("nexus_v7", Context.MODE_PRIVATE).getString("cpu_variant", "auto") ?: "auto"

    /** "fast" or "base" for the given preference ("auto", "base", "fast") on this phone and this APK. */
    fun resolve(ctx: Context, pref: String = preference(ctx), lib: String = "libnexus_llama_i8mm.so"): String {
        val present = File(ctx.applicationInfo.nativeLibraryDir, lib).exists()
        return when {
            !present || pref == "base" -> "base"
            pref == "fast" -> "fast"
            else -> if (phoneHasFast()) "fast" else "base"
        }
    }
}
