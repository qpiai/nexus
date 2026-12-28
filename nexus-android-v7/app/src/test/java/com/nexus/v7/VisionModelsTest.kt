package com.nexus.v7

import com.nexus.v7.models.VisionModels
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VisionModelsTest {
    @Test fun parsesTheModelList() {
        val json = """{"models":[{"id":"smolvlm-256m","label":"SmolVLM 256M","repo":"r","file":"S.gguf","sizeMB":280,"ramMB":700,"note":"n","ready":true},
            {"id":"b","label":"B","repo":"r","file":"B.gguf","sizeMB":560,"ramMB":1100,"note":"","ready":false}]}"""
        val l = VisionModels.parseList(json)
        assertEquals(2, l.size); assertEquals("S.gguf", l[0].file); assertTrue(l[0].ready); assertFalse(l[1].ready)
    }
    @Test fun parsesPrepareResults() {
        assertTrue(VisionModels.parsePrepare("""{"ready":true,"file":"S.gguf"}""").ready)
        val p = VisionModels.parsePrepare("""{"ready":false,"job":{"id":"j1"}}""")
        assertFalse(p.ready); assertEquals("j1", p.jobId)
        assertEquals("blocked", VisionModels.parsePrepare("""{"error":"blocked"}""").error)
    }
    @Test fun parsesJobProgress() {
        val j = VisionModels.parseJob("""{"job":{"status":"downloading","bytesDone":50,"bytesTotal":200}}""")
        assertEquals("downloading", j.status); assertEquals(50L, j.bytesDone); assertNull(j.error)
    }
}
