package com.nexus.v7

import android.content.Intent
import android.os.Bundle
import android.view.Gravity
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import com.nexus.v7.core.TraceStore
import com.nexus.v7.core.Ui
import com.nexus.v7.core.Ui.dp

/** A saved test or chat shown as a conversation, with each answer's measurements under it. Read-only. */
class TranscriptActivity : AppCompatActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val kind = intent.getStringExtra("kind") ?: "run"
        val id = intent.getStringExtra("id") ?: run { finish(); return }
        val page = Ui.page(this, if (kind == "run") "Test" else "Chat") { finish() }
        var shareText = ""

        if (kind == "run") {
            val r = TraceStore.run(this, id) ?: run { finish(); return }
            page.titleView.text = (if (r.kind == "eval") "Evaluation" else "Prompts") + " · " + r.model.removeSuffix(".gguf")
            val head = Ui.card(this)
            val ttft = r.items.map { it.ttftMs }.filter { it > 0 }.sorted().let { if (it.isEmpty()) 0L else it[it.size / 2] }
            val temps = r.items.map { it.tempC }.filter { it > 0 }
            head.addView(Ui.chips(this,
                (if (r.checked > 0) "${r.passed} of ${r.checked} correct" else "${r.items.size} answers") to (if (r.checked > 0 && r.passed == r.checked) Ui.GREEN else Ui.AMBER),
                String.format("%.1f tok/s", r.medianTps) to Ui.GREEN,
                "first word ${String.format("%.2f", ttft / 1000.0)}s" to Ui.BLUE))
            if (temps.isNotEmpty()) head.addView(Ui.chips(this, String.format("%.1f → %.1f °C", temps.first(), temps.last()) to Ui.AMBER, "status: ${r.status}" to Ui.MUTED))
            head.addView(Ui.body(this, "Started ${String.format("%tF %<tR", java.util.Date(r.startedAt))}" + (r.note?.let { " · $it" } ?: ""), Ui.DIM, 11f).apply { setPadding(0, dp(this@TranscriptActivity, 6), 0, 0) })
            page.content.addView(head)
            r.items.forEach { i ->
                page.content.addView(bubble("user", i.prompt))
                page.content.addView(bubble("assistant", i.output.ifBlank { "(no answer)" }))
                val tag = when (i.passed) { true -> "✓ correct" to Ui.GREEN; false -> "✗ wrong" to Ui.RED; null -> "" to Ui.MUTED }
                page.content.addView(Ui.row(this).apply {
                    if (tag.first.isNotEmpty()) addView(Ui.chip(this@TranscriptActivity, tag.first, tag.second))
                    addView(Ui.chip(this@TranscriptActivity, String.format("%.1f tok/s", i.tokensPerSec) + " · ${i.completionTokens} tokens", Ui.MUTED))
                    addView(Ui.chip(this@TranscriptActivity, "first word ${String.format("%.2f", i.ttftMs / 1000.0)}s", Ui.MUTED))
                    if (i.error != null) addView(Ui.chip(this@TranscriptActivity, i.error, Ui.RED))
                })
            }
            shareText = buildString {
                appendLine("Nexus test on this phone — ${r.model} (${r.status})")
                appendLine("${r.passed}/${r.checked} correct, median ${String.format("%.1f", r.medianTps)} tok/s, ${r.items.size}/${r.total} done")
                r.items.forEach { appendLine("\nQ: ${it.prompt}\nA: ${it.output}\n[${it.passed ?: "-"}] ${String.format("%.1f", it.tokensPerSec)} tok/s, ${it.completionTokens} tokens, first word ${it.ttftMs} ms") }
            }
            page.actions.addView(Ui.button(this, "Delete", Ui.Kind.DANGER) {
                AlertDialog.Builder(this, R.style.Theme_NexusV7).setTitle("Delete this test?").setMessage("It is removed from this phone only.")
                    .setPositiveButton("Delete") { _, _ -> TraceStore.deleteRun(this, r.id); finish() }.setNegativeButton("Keep", null).show()
            })
        } else {
            val e = ChatHistoryStore(this).listAll().firstOrNull { it.modelKey == id } ?: run { finish(); return }
            page.titleView.text = e.title
            e.turns.forEach { page.content.addView(bubble(it.role, it.shown ?: it.content)) }
            shareText = e.turns.joinToString("\n\n") { (if (it.role == "user") "You: " else "AI: ") + (it.shown ?: it.content) }
            page.actions.addView(Ui.button(this, "Delete", Ui.Kind.DANGER) {
                AlertDialog.Builder(this, R.style.Theme_NexusV7).setTitle("Delete this chat?").setMessage("It is removed from this phone only.")
                    .setPositiveButton("Delete") { _, _ -> ChatHistoryStore(this).clear(e.modelKey); finish() }.setNegativeButton("Keep", null).show()
            })
        }
        page.actions.addView(Ui.button(this, "Share", Ui.Kind.GHOST) {
            startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, shareText), "Share"))
        }.apply { (layoutParams as? LinearLayout.LayoutParams)?.marginStart = dp(this@TranscriptActivity, 6) })
        setContentView(page.root); Ui.insets(this, page.root)
    }

    private fun bubble(role: String, text: String) = TextView(this).apply {
        this.text = text; textSize = 13f; setTextColor(Ui.TEXT); setTextIsSelectable(true)
        background = ContextCompat.getDrawable(this@TranscriptActivity, if (role == "user") R.drawable.bubble_user else R.drawable.bubble_assistant)
        setPadding(dp(this@TranscriptActivity, 12), dp(this@TranscriptActivity, 8), dp(this@TranscriptActivity, 12), dp(this@TranscriptActivity, 8))
        layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
            topMargin = dp(this@TranscriptActivity, 8); gravity = if (role == "user") Gravity.END else Gravity.START; if (role == "user") marginStart = dp(this@TranscriptActivity, 40) else marginEnd = dp(this@TranscriptActivity, 40) }
    }
}
