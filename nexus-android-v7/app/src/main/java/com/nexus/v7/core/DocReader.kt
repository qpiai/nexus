package com.nexus.v7.core

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.pdf.PdfRenderer
import android.net.Uri
import android.provider.OpenableColumns
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.latin.TextRecognizerOptions
import com.tom_roush.pdfbox.android.PDFBoxResourceLoader
import com.tom_roush.pdfbox.pdmodel.PDDocument
import com.tom_roush.pdfbox.text.PDFTextStripper
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.util.zip.ZipInputStream
import kotlin.coroutines.resume

/** A file turned into plain text the model can read. */
data class Doc(val name: String, val text: String, val chars: Int, val truncated: Boolean, val kind: String)

class DocError(message: String) : Exception(message)

/**
 * Reads documents and pictures on the phone (nothing is uploaded anywhere): plain text and code, CSV/JSON, HTML,
 * Word (.docx), PDF (text, with text recognition for scanned pages) and text in photos.
 * The result is capped so it fits the model's memory, and says so when it was cut.
 */
object DocReader {
    /** About 3,500 tokens: leaves room for the question and the answer in the phone model's 8,192-token memory. */
    const val MAX_CHARS = 14_000
    private const val MAX_BYTES = 15L * 1024 * 1024

    private val TEXT_EXT = setOf("txt", "md", "markdown", "csv", "tsv", "json", "jsonl", "xml", "yaml", "yml", "toml", "ini", "cfg", "conf", "log",
        "py", "js", "ts", "tsx", "jsx", "java", "kt", "c", "h", "cpp", "hpp", "cs", "go", "rs", "rb", "php", "swift", "sh", "bat", "sql", "r", "tex", "srt", "env")

    fun displayName(ctx: Context, uri: Uri): String {
        var name: String? = null
        try { ctx.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { if (it.moveToFirst()) name = it.getString(0) } } catch (_: Exception) {}
        return name ?: (uri.lastPathSegment ?: "file")
    }

    private fun size(ctx: Context, uri: Uri): Long {
        try { ctx.contentResolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)?.use { if (it.moveToFirst() && !it.isNull(0)) return it.getLong(0) } } catch (_: Exception) {}
        return -1
    }

    suspend fun read(ctx: Context, uri: Uri): Doc = withContext(Dispatchers.IO) {
        val name = displayName(ctx, uri)
        val ext = name.substringAfterLast('.', "").lowercase()
        val sz = size(ctx, uri)
        if (sz > MAX_BYTES) throw DocError("\"$name\" is larger than 15 MB. Try a smaller file or a few pages of it.")
        val raw: String; val kind: String
        when {
            ext == "pdf" || ctx.contentResolver.getType(uri) == "application/pdf" -> { raw = readPdf(ctx, uri); kind = "PDF" }
            ext == "docx" -> { raw = readDocx(ctx, uri); kind = "Word" }
            ext in setOf("html", "htm") -> { raw = stripTags(readAll(ctx, uri)); kind = "Web page" }
            ext in TEXT_EXT || (ctx.contentResolver.getType(uri) ?: "").startsWith("text/") -> { raw = readAll(ctx, uri); kind = "Text" }
            ext in setOf("doc", "xls", "xlsx", "ppt", "pptx", "odt", "rtf", "pages", "numbers") ->
                throw DocError("This phone can read PDF, Word (.docx), text, CSV, JSON, HTML and code files. For \"$name\", save or export it as PDF or .docx first.")
            else -> {
                // Unknown type: try as text, refuse binary data.
                val t = readAll(ctx, uri)
                if (t.take(2000).count { it == '\u0000' || it == '�' } > 20) throw DocError("\"$name\" does not look like a text document. Try a PDF, Word (.docx) or text file.")
                raw = t; kind = "Text"
            }
        }
        val text = tidy(raw)
        if (text.isBlank()) throw DocError("No readable text was found in \"$name\".")
        val cut = text.length > MAX_CHARS
        val used = if (cut) cutAtBoundary(text, MAX_CHARS) else text
        Doc(name, used, used.length, cut, kind)
    }

    private fun readAll(ctx: Context, uri: Uri): String {
        ctx.contentResolver.openInputStream(uri)?.use { input ->
            val out = ByteArrayOutputStream()
            val buf = ByteArray(64 * 1024); var total = 0
            while (true) { val n = input.read(buf); if (n < 0) break; out.write(buf, 0, n); total += n; if (total > MAX_BYTES) break }
            return out.toString(Charsets.UTF_8.name())
        }
        throw DocError("Could not open the file.")
    }

    private fun readDocx(ctx: Context, uri: Uri): String {
        ctx.contentResolver.openInputStream(uri)?.use { input ->
            ZipInputStream(input).use { zip ->
                while (true) {
                    val e = zip.nextEntry ?: break
                    if (e.name == "word/document.xml") {
                        val xml = zip.readBytes().toString(Charsets.UTF_8)
                        return xml.replace(Regex("</w:p>"), "\n").replace(Regex("<w:tab/>"), "\t").replace(Regex("<w:br/>"), "\n")
                            .let { stripTags(it) }
                    }
                }
            }
        }
        throw DocError("This Word file could not be read. Save it as .docx or PDF and try again.")
    }

    private fun readPdf(ctx: Context, uri: Uri): String {
        PDFBoxResourceLoader.init(ctx.applicationContext)
        val text = try {
            ctx.contentResolver.openInputStream(uri)?.use { input ->
                PDDocument.load(input).use { doc ->
                    if (doc.isEncrypted) throw DocError("This PDF is password protected.")
                    PDFTextStripper().apply { startPage = 1; endPage = minOf(doc.numberOfPages, 60); sortByPosition = true }.getText(doc)
                }
            } ?: ""
        } catch (e: DocError) { throw e } catch (_: Exception) { "" }
        if (text.trim().length >= 40) return text
        // A scanned PDF has no text layer: recognise the first pages like a photo.
        return readScannedPdf(ctx, uri)
    }

    private fun readScannedPdf(ctx: Context, uri: Uri): String {
        val pfd = ctx.contentResolver.openFileDescriptor(uri, "r") ?: return ""
        val sb = StringBuilder()
        pfd.use {
            PdfRenderer(it).use { r ->
                for (i in 0 until minOf(r.pageCount, 4)) {
                    r.openPage(i).use { page ->
                        val scale = 1500f / maxOf(page.width, 1)
                        val bmp = Bitmap.createBitmap((page.width * scale).toInt(), (page.height * scale).toInt(), Bitmap.Config.ARGB_8888)
                        bmp.eraseColor(Color.WHITE)
                        page.render(bmp, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                        sb.append(ocrBlocking(bmp)).append("\n\n")
                    }
                }
            }
        }
        return sb.toString()
    }

    private fun ocrBlocking(bmp: Bitmap): String {
        val latch = java.util.concurrent.CountDownLatch(1); var out = ""
        TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS).process(InputImage.fromBitmap(bmp, 0))
            .addOnSuccessListener { out = it.text; latch.countDown() }.addOnFailureListener { latch.countDown() }
        latch.await(30, java.util.concurrent.TimeUnit.SECONDS)
        return out
    }

    /** Text in a photo (a receipt, a screenshot, a page), for models that cannot see pictures. */
    suspend fun readPhotoText(bitmap: Bitmap, name: String = "Text from photo"): Doc {
        val text = suspendCancellableCoroutine<String> { cont ->
            TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS).process(InputImage.fromBitmap(bitmap, 0))
                .addOnSuccessListener { if (cont.isActive) cont.resume(it.text) }
                .addOnFailureListener { if (cont.isActive) cont.resume("") }
        }
        val t = tidy(text)
        if (t.isBlank()) throw DocError("No text was found in this picture.")
        val cut = t.length > MAX_CHARS
        val used = if (cut) cutAtBoundary(t, MAX_CHARS) else t
        return Doc(name, used, used.length, cut, "Photo text")
    }

    private fun stripTags(s: String): String = s
        .replace(Regex("(?is)<(script|style)[^>]*>.*?</\\1>"), " ")
        .replace(Regex("(?i)<br\\s*/?>|</p>|</div>|</li>|</h[1-6]>|</tr>"), "\n")
        .replace(Regex("<[^>]+>"), " ")
        .replace("&nbsp;", " ").replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&#39;", "'")

    /** Collapse runs of spaces and blank lines so the text uses few tokens. */
    private fun tidy(s: String): String = s.replace("\r\n", "\n").replace(' ', ' ')
        .replace(Regex("[ \\t]+"), " ").replace(Regex(" ?\\n ?"), "\n").replace(Regex("\\n{3,}"), "\n\n").trim()

    private fun cutAtBoundary(s: String, max: Int): String {
        val head = s.take(max)
        val i = maxOf(head.lastIndexOf("\n\n"), head.lastIndexOf(". "), head.lastIndexOf('\n'))
        return if (i > max * 0.7) head.take(i + 1).trim() else head.trim()
    }

    /** What the model is told: the document, clearly separated from the question. */
    fun promptFor(doc: Doc, question: String): String =
        "Use the document below to answer.\n\n[Document: ${doc.name}]\n${doc.text}\n[End of document]\n\n$question"
}

/** The person's chat choices (style, answer length, custom instructions), kept on the phone. */
class ChatPrefs(ctx: Context) {
    private val p = ctx.applicationContext.getSharedPreferences("nexus_chat_prefs", Context.MODE_PRIVATE)

    /** 0 = precise, 1 = balanced, 2 = creative. */
    var style: Int
        get() = p.getInt("style", 1)
        set(v) { p.edit().putInt("style", v).apply() }
    var length: Int
        get() = p.getInt("length", 1)
        set(v) { p.edit().putInt("length", v).apply() }
    var instructions: String
        get() = p.getString("instructions", "") ?: ""
        set(v) { p.edit().putString("instructions", v.take(600)).apply() }

    val temperature: Float get() = when (style) { 0 -> 0.0f; 2 -> 0.8f; else -> 0.3f }
    val maxTokens: Int get() = when (length) { 0 -> 160; 2 -> 1200; else -> 512 }
    fun systemPrompt(): String {
        val base = "You are a helpful AI assistant."
        return if (instructions.isBlank()) base else "$base Follow these instructions from the user: ${instructions.trim()}"
    }
}
