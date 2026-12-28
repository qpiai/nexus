package com.nexus.v7.core

import android.content.Context
import android.graphics.Typeface
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Switch
import android.widget.TextView
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import com.nexus.v7.R

/** Small building blocks so every screen looks and behaves the same. */
object Ui {
    const val BG = 0xFF080A12.toInt()
    const val TEXT = 0xFFF0F0F5.toInt()
    const val MUTED = 0xFF8B8B9E.toInt()
    const val DIM = 0xFF6B6B7E.toInt()
    const val GREEN = 0xFF34D399.toInt()
    const val RED = 0xFFF87171.toInt()
    const val AMBER = 0xFFFBBF24.toInt()
    const val BLUE = 0xFF7B9FC7.toInt()
    const val VIOLET = 0xFFC4B5FD.toInt()

    fun dp(ctx: Context, v: Int): Int = (v * ctx.resources.displayMetrics.density).toInt()

    /**
     * Keeps a screen out from under the status bar, the gesture bar and (with [ime]) the keyboard.
     * Android 15 draws apps edge to edge, so without this the header sits behind the clock and notification icons.
     * Call once on the root view, after the screen's own padding is set.
     */
    fun insets(activity: android.app.Activity, root: View, ime: Boolean = false) {
        // Never let layout polish take the app down: any failure here just means no extra padding.
        try {
            WindowCompat.setDecorFitsSystemWindows(activity.window, false)
            val l = root.paddingLeft; val t = root.paddingTop; val r = root.paddingRight; val b = root.paddingBottom
            if (root is android.view.ViewGroup) root.clipToPadding = false
            ViewCompat.setOnApplyWindowInsetsListener(root) { v, w ->
                val bars = w.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
                val kb = if (ime) w.getInsets(WindowInsetsCompat.Type.ime()).bottom else 0
                v.setPadding(l + bars.left, t + bars.top, r + bars.right, b + maxOf(bars.bottom, kb))
                WindowInsetsCompat.CONSUMED
            }
            root.post { ViewCompat.requestApplyInsets(root) }
        } catch (e: Throwable) { android.util.Log.w("Ui", "insets skipped", e) }
    }

    /** A flat icon button (no minimum width, so it never squeezes the text box). */
    fun iconButton(ctx: Context, glyph: String, desc: String, size: Int = 40, onClick: () -> Unit) = TextView(ctx).apply {
        text = glyph; textSize = 20f; setTextColor(TEXT); gravity = Gravity.CENTER; contentDescription = desc
        layoutParams = LinearLayout.LayoutParams(dp(ctx, size), dp(ctx, size))
        val out = android.util.TypedValue(); ctx.theme.resolveAttribute(android.R.attr.selectableItemBackgroundBorderless, out, true)
        if (out.resourceId != 0) setBackgroundResource(out.resourceId)
        setOnClickListener { onClick() }
    }

    class Page(val root: LinearLayout, val content: LinearLayout, val titleView: TextView, val actions: LinearLayout)

    /** A full screen with a back arrow, a title, room for header buttons, and a scrolling body. */
    fun page(ctx: Context, title: String, onBack: () -> Unit): Page {
        val root = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; setBackgroundColor(BG) }
        val header = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(0xFF0A0D18.toInt()); setPadding(dp(ctx, 8), dp(ctx, 12), dp(ctx, 12), dp(ctx, 12))
        }
        header.addView(ImageButton(ctx).apply {
            setImageResource(R.drawable.ic_back); setBackgroundColor(0x00000000); contentDescription = "Back"
            setPadding(dp(ctx, 10), dp(ctx, 8), dp(ctx, 12), dp(ctx, 8)); setOnClickListener { onBack() }
        })
        val titleView = TextView(ctx).apply {
            text = title; textSize = 18f; setTextColor(TEXT); setTypeface(null, Typeface.BOLD); isSingleLine = true
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        header.addView(titleView)
        val actions = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        header.addView(actions)
        root.addView(header)
        val content = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(ctx, 16), dp(ctx, 14), dp(ctx, 16), dp(ctx, 28)) }
        root.addView(ScrollView(ctx).apply { isVerticalScrollBarEnabled = false; addView(content) },
            LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
        return Page(root, content, titleView, actions)
    }

    fun card(ctx: Context): LinearLayout = LinearLayout(ctx).apply {
        orientation = LinearLayout.VERTICAL; setPadding(dp(ctx, 16), dp(ctx, 14), dp(ctx, 16), dp(ctx, 14))
        background = ContextCompat.getDrawable(ctx, R.drawable.card_bg)
        layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { bottomMargin = dp(ctx, 12) }
    }

    fun title(ctx: Context, text: String, size: Float = 15f, color: Int = TEXT) = TextView(ctx).apply {
        this.text = text; textSize = size; setTextColor(color); setTypeface(null, Typeface.BOLD)
    }

    fun body(ctx: Context, text: String, color: Int = MUTED, size: Float = 12f) = TextView(ctx).apply {
        this.text = text; textSize = size; setTextColor(color); setLineSpacing(dp(ctx, 2).toFloat(), 1f)
    }

    fun section(ctx: Context, text: String, icon: String = "") = TextView(ctx).apply {
        this.text = (if (icon.isEmpty()) "" else "$icon  ") + text.uppercase(); textSize = 10f; setTextColor(DIM); letterSpacing = 0.08f; setTypeface(null, Typeface.BOLD)
        setPadding(dp(ctx, 4), dp(ctx, 8), 0, dp(ctx, 6))
    }

    enum class Kind { PRIMARY, GHOST, DANGER, SUCCESS }

    fun button(ctx: Context, text: String, kind: Kind = Kind.PRIMARY, onClick: () -> Unit) = Button(ctx).apply {
        this.text = text; textSize = 13f; isAllCaps = false; setTypeface(null, Typeface.BOLD)
        minHeight = dp(ctx, 40); minimumHeight = dp(ctx, 40)
        setPadding(dp(ctx, 16), dp(ctx, 8), dp(ctx, 16), dp(ctx, 8))
        when (kind) {
            Kind.PRIMARY -> { setTextColor(0xFFFFFFFF.toInt()); background = ContextCompat.getDrawable(ctx, R.drawable.btn_download_bg) }
            Kind.SUCCESS -> { setTextColor(0xFFFFFFFF.toInt()); background = ContextCompat.getDrawable(ctx, R.drawable.btn_chat_bg) }
            Kind.GHOST -> { setTextColor(BLUE); background = ContextCompat.getDrawable(ctx, R.drawable.badge_jni_bg) }
            Kind.DANGER -> { setTextColor(RED); background = ContextCompat.getDrawable(ctx, R.drawable.badge_jni_bg) }
        }
        setOnClickListener { onClick() }
    }

    fun chip(ctx: Context, text: String, color: Int = GREEN) = TextView(ctx).apply {
        this.text = text; textSize = 10f; setTextColor(color); setTypeface(null, Typeface.BOLD)
        background = ContextCompat.getDrawable(ctx, R.drawable.badge_jni_bg)
        setPadding(dp(ctx, 8), dp(ctx, 3), dp(ctx, 8), dp(ctx, 3))
        layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { marginEnd = dp(ctx, 6); topMargin = dp(ctx, 4) }
    }

    fun row(ctx: Context): LinearLayout = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }

    /** A wrapping row of chips (simple: horizontal, they are short). */
    fun chips(ctx: Context, vararg items: Pair<String, Int>): LinearLayout = row(ctx).apply { items.forEach { addView(chip(ctx, it.first, it.second)) } }

    fun gap(ctx: Context, h: Int) = View(ctx).apply { layoutParams = LinearLayout.LayoutParams(1, dp(ctx, h)) }

    /** A setting with a switch: title, a plain-language line under it, and the switch on the right. */
    fun switchRow(ctx: Context, title: String, hint: String, checked: Boolean, onChange: (Boolean) -> Unit): View {
        val r = row(ctx).apply { setPadding(0, dp(ctx, 8), 0, dp(ctx, 8)) }
        val col = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dp(ctx, 12) } }
        col.addView(TextView(ctx).apply { text = title; textSize = 14f; setTextColor(TEXT) })
        col.addView(body(ctx, hint, DIM, 11f))
        r.addView(col)
        r.addView(Switch(ctx).apply { isChecked = checked; setOnCheckedChangeListener { _, v -> onChange(v) } })
        return r
    }

    fun divider(ctx: Context) = View(ctx).apply { setBackgroundColor(0x14FFFFFF); layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 1) }

    fun statusColor(s: ConnectionManager.Status): Int = when (s) {
        ConnectionManager.Status.ONLINE -> GREEN
        ConnectionManager.Status.CONNECTING -> AMBER
        ConnectionManager.Status.OFFLINE -> RED
        ConnectionManager.Status.SIGNED_OUT -> AMBER
        ConnectionManager.Status.IDLE -> MUTED
    }

    fun statusWord(s: ConnectionManager.State): String = when (s.status) {
        ConnectionManager.Status.ONLINE -> "Online"
        ConnectionManager.Status.CONNECTING -> "Connecting…"
        ConnectionManager.Status.OFFLINE -> "Offline"
        ConnectionManager.Status.SIGNED_OUT -> "Signed out"
        ConnectionManager.Status.IDLE -> "Starting…"
    }

    fun ago(ms: Long): String {
        if (ms <= 0) return "never"
        val s = (System.currentTimeMillis() - ms) / 1000
        return when { s < 10 -> "just now"; s < 60 -> "${s}s ago"; s < 3600 -> "${s / 60} min ago"; s < 86400 -> "${s / 3600} h ago"; else -> "${s / 86400} d ago" }
    }

    fun clock(ms: Long): String = String.format("%tR", java.util.Date(ms))
    fun frame(ctx: Context) = FrameLayout(ctx)
}
