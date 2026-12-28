package com.nexus.v7

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import com.nexus.v7.core.ConnectionManager
import com.nexus.v7.core.TraceStore
import com.nexus.v7.core.Ui
import com.nexus.v7.core.Ui.dp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * Everything your Nexus server does with this phone, live: whether the phone is reachable, the test running right
 * now (question, streaming answer, speed, heat), a log of remote activity, and the history of past tests and chats
 * stored on the phone.
 */
class ActivityActivity : AppCompatActivity() {
    private val scope = CoroutineScope(Dispatchers.Main + SupervisorJob())
    private lateinit var page: Ui.Page
    private lateinit var connectionBox: LinearLayout
    private lateinit var tabsRow: LinearLayout
    private lateinit var body: LinearLayout
    private var tab = "live"

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        tab = intent.getStringExtra("tab") ?: "live"
        page = Ui.page(this, "Activity") { finish() }
        page.actions.addView(Ui.button(this, "Settings", Ui.Kind.GHOST) { startActivity(Intent(this, SettingsActivity::class.java)) })
        connectionBox = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        tabsRow = Ui.row(this).apply { layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { bottomMargin = dp(this@ActivityActivity, 10) } }
        body = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        page.content.addView(connectionBox); page.content.addView(tabsRow); page.content.addView(body)
        setContentView(page.root); Ui.insets(this, page.root)
        renderTabs(); renderConnection(); renderBody()

        // Re-draw when the connection changes, a test makes progress, or something is saved.
        scope.launch { ConnectionManager.state.collect { renderConnection(); if (tab == "live") renderBody() } }
        scope.launch { TraceStore.live.collect { if (tab == "live") renderBody() } }
        scope.launch { TraceStore.version.collect { renderBody() } }
        // A once-a-second tick keeps "retrying in 12s" and "3 min ago" honest.
        scope.launch { while (isActive) { delay(1000); renderConnection() } }
    }

    private fun renderTabs() {
        tabsRow.removeAllViews()
        listOf("live" to "Live", "tests" to "Tests", "chats" to "Chats").forEach { (id, label) ->
            tabsRow.addView(Ui.button(this, label, if (tab == id) Ui.Kind.PRIMARY else Ui.Kind.GHOST) { tab = id; renderTabs(); renderBody() }.apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dp(this@ActivityActivity, 6) }
            })
        }
    }

    private fun renderConnection() {
        val st = ConnectionManager.state.value
        connectionBox.removeAllViews()
        val c = Ui.card(this)
        val top = Ui.row(this)
        top.addView(TextView(this).apply { text = "●"; textSize = 16f; setTextColor(Ui.statusColor(st.status)); setPadding(0, 0, dp(this@ActivityActivity, 8), 0) })
        top.addView(Ui.title(this, "This phone is ${Ui.statusWord(st).lowercase().trimEnd('…')}", 16f).apply { layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f) })
        c.addView(top)
        val line = when (st.status) {
            ConnectionManager.Status.ONLINE -> "Your Nexus server can send it tests and updates. Last check ${Ui.ago(st.lastOkAt)}."
            ConnectionManager.Status.OFFLINE -> {
                val wait = ((st.nextRetryAt - System.currentTimeMillis()) / 1000).coerceAtLeast(0)
                "${st.detail}\nTrying again " + (if (wait > 0) "in ${wait}s" else "now") + (if (st.lastOkAt > 0) " · last online ${Ui.ago(st.lastOkAt)}" else "")
            }
            ConnectionManager.Status.SIGNED_OUT -> st.detail
            else -> st.detail
        }
        c.addView(Ui.body(this, line).apply { setPadding(0, dp(this@ActivityActivity, 6), 0, 0) })
        val btns = Ui.row(this).apply { setPadding(0, dp(this@ActivityActivity, 10), 0, 0) }
        if (st.status == ConnectionManager.Status.SIGNED_OUT) {
            btns.addView(Ui.button(this, "Sign in again") { startActivity(Intent(this, LoginActivity::class.java).putExtra("relogin", true)) })
        } else if (st.status != ConnectionManager.Status.ONLINE) {
            btns.addView(Ui.button(this, "Reconnect now") { ConnectionManager.reconnectNow() })
        }
        if (st.status != ConnectionManager.Status.ONLINE) btns.addView(Ui.button(this, "Server address", Ui.Kind.GHOST) { startActivity(Intent(this, SettingsActivity::class.java)) }.apply {
            (layoutParams as? LinearLayout.LayoutParams)?.marginStart = dp(this@ActivityActivity, 8) })
        if (btns.childCount > 0) c.addView(btns)
        connectionBox.addView(c)
    }

    private fun renderBody() {
        body.removeAllViews()
        when (tab) { "live" -> renderLive(); "tests" -> renderTests(); else -> renderChats() }
    }

    // ── Live ──

    private fun renderLive() {
        val live = TraceStore.live.value
        if (live != null) {
            val c = Ui.card(this)
            val head = Ui.row(this)
            head.addView(Ui.title(this, "Running a test from your server", 15f).apply { layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f) })
            head.addView(Ui.chip(this, "LIVE", Ui.RED))
            c.addView(head)
            c.addView(Ui.body(this, "${live.model} · ${live.phase}").apply { setPadding(0, dp(this@ActivityActivity, 4), 0, dp(this@ActivityActivity, 8)) })
            if (live.total > 0) {
                c.addView(ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
                    max = live.total * 100; progress = (maxOf(live.index - 1, 0)) * 100 + 50
                    layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(this@ActivityActivity, 6))
                })
                c.addView(Ui.body(this, "Question ${live.index.coerceAtLeast(1)} of ${live.total}", Ui.TEXT, 12f).apply { setPadding(0, dp(this@ActivityActivity, 6), 0, 0) })
            }
            if (live.prompt.isNotEmpty()) c.addView(bubble("user", live.prompt))
            if (live.partial.isNotEmpty()) c.addView(bubble("assistant", live.partial + " ▌"))
            c.addView(Ui.chips(this,
                String.format("%.1f tok/s", live.tokensPerSec) to Ui.GREEN,
                String.format("%.1f °C", live.tempC) to (if (live.tempC >= 40) Ui.RED else if (live.tempC >= 37) Ui.AMBER else Ui.BLUE),
                "RAM ${live.memPct}%" to Ui.BLUE,
                "${(System.currentTimeMillis() - live.startedAt) / 1000}s" to Ui.MUTED))
            c.addView(Ui.button(this, "Stop this test", Ui.Kind.DANGER) { TraceStore.requestStop() }.apply { (layoutParams as? LinearLayout.LayoutParams); setPadding(dp(this@ActivityActivity, 16), dp(this@ActivityActivity, 8), dp(this@ActivityActivity, 16), dp(this@ActivityActivity, 8)) })
            body.addView(c)
        } else {
            val c = Ui.card(this)
            c.addView(Ui.title(this, "No test running", 15f))
            c.addView(Ui.body(this, "When your Nexus server sends a test to this phone, you can watch it here — the question, the answer as it is written, the speed and the phone's temperature. Every test is saved on this phone under Tests.").apply { setPadding(0, dp(this@ActivityActivity, 6), 0, 0) })
            body.addView(c)
        }
        body.addView(Ui.section(this, "Remote activity"))
        val events = TraceStore.events(this)
        if (events.isEmpty()) body.addView(Ui.body(this, "Nothing yet. Connections, tests and updates from your server will be listed here.", Ui.DIM))
        else {
            val c = Ui.card(this)
            events.take(40).forEachIndexed { i, e ->
                if (i > 0) c.addView(Ui.divider(this))
                val r = Ui.row(this).apply { setPadding(0, dp(this@ActivityActivity, 8), 0, dp(this@ActivityActivity, 8)) }
                r.addView(TextView(this).apply { text = Ui.clock(e.at); textSize = 11f; setTextColor(Ui.DIM); setPadding(0, 0, dp(this@ActivityActivity, 10), 0); setTypeface(android.graphics.Typeface.MONOSPACE) })
                r.addView(TextView(this).apply { text = e.text; textSize = 12f; setTextColor(when (e.kind) { "error" -> Ui.RED; "warn" -> Ui.AMBER; "job" -> Ui.GREEN; else -> Ui.MUTED }); layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f) })
                c.addView(r)
            }
            body.addView(c)
        }
    }

    private fun bubble(role: String, text: String): View = TextView(this).apply {
        this.text = text; textSize = 13f; setTextColor(Ui.TEXT)
        background = ContextCompat.getDrawable(this@ActivityActivity, if (role == "user") R.drawable.bubble_user else R.drawable.bubble_assistant)
        setPadding(dp(this@ActivityActivity, 12), dp(this@ActivityActivity, 8), dp(this@ActivityActivity, 12), dp(this@ActivityActivity, 8))
        layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
            topMargin = dp(this@ActivityActivity, 6); gravity = if (role == "user") Gravity.END else Gravity.START }
    }

    // ── Tests ──

    private fun renderTests() {
        val runs = TraceStore.runs(this)
        if (runs.isEmpty()) {
            body.addView(Ui.card(this).apply { addView(Ui.title(this@ActivityActivity, "No tests yet", 15f)); addView(Ui.body(this@ActivityActivity, "Tests your server runs on this phone are saved here, with every question, answer and measurement.").apply { setPadding(0, dp(this@ActivityActivity, 6), 0, 0) }) })
            return
        }
        runs.forEach { r ->
            val c = Ui.card(this).apply { isClickable = true; setOnClickListener { startActivity(Intent(this@ActivityActivity, TranscriptActivity::class.java).putExtra("kind", "run").putExtra("id", r.id)) } }
            val top = Ui.row(this)
            top.addView(Ui.title(this, (if (r.kind == "eval") "Evaluation" else "Prompts") + " · " + r.model.removeSuffix(".gguf"), 14f).apply { layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f); isSingleLine = true })
            top.addView(Ui.chip(this, when (r.status) { "done" -> "Done"; "running" -> "Running"; "stopped" -> "Stopped"; "cancelled" -> "Cancelled"; else -> "Failed" },
                when (r.status) { "done" -> Ui.GREEN; "running" -> Ui.AMBER; "stopped", "cancelled" -> Ui.AMBER; else -> Ui.RED }))
            c.addView(top)
            val sum = buildString {
                if (r.checked > 0) append("${r.passed} of ${r.checked} correct · ")
                if (r.medianTps > 0) append(String.format("%.1f tok/s · ", r.medianTps))
                append("${r.items.size} of ${r.total} done · ${Ui.ago(r.startedAt)}")
            }
            c.addView(Ui.body(this, sum).apply { setPadding(0, dp(this@ActivityActivity, 4), 0, 0) })
            body.addView(c)
        }
    }

    // ── Chats ──

    private fun renderChats() {
        val chats = ChatHistoryStore(this).listAll()
        if (chats.isEmpty()) {
            body.addView(Ui.card(this).apply { addView(Ui.title(this@ActivityActivity, "No chats yet", 15f)); addView(Ui.body(this@ActivityActivity, "Your conversations are saved on this phone and picked up again when you open the same model.").apply { setPadding(0, dp(this@ActivityActivity, 6), 0, 0) }) })
            return
        }
        chats.forEach { e ->
            val c = Ui.card(this).apply { isClickable = true; setOnClickListener { startActivity(Intent(this@ActivityActivity, TranscriptActivity::class.java).putExtra("kind", "chat").putExtra("id", e.modelKey)) } }
            c.addView(Ui.title(this, e.title, 14f).apply { isSingleLine = true })
            c.addView(Ui.body(this, (e.turns.last().shown ?: e.turns.last().content).replace('\n', ' ').take(110), Ui.MUTED).apply { setPadding(0, dp(this@ActivityActivity, 4), 0, 0); maxLines = 2 })
            c.addView(Ui.body(this, "${e.turns.size} messages" + (if (e.updatedAt > 0) " · ${Ui.ago(e.updatedAt)}" else ""), Ui.DIM, 11f).apply { setPadding(0, dp(this@ActivityActivity, 4), 0, 0) })
            body.addView(c)
        }
    }

    override fun onResume() { super.onResume(); ConnectionManager.start(this); renderBody() }
    override fun onDestroy() { super.onDestroy(); scope.cancel() }

    companion object { fun launch(ctx: Context, tab: String = "live") = ctx.startActivity(Intent(ctx, ActivityActivity::class.java).putExtra("tab", tab)) }
}
