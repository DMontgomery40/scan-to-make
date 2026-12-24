package com.scantomake.counterpart

import com.scantomake.counterpart.api.CompanionClient
import com.scantomake.counterpart.api.Project
import com.scantomake.counterpart.core.jsonOf
import com.scantomake.counterpart.core.parseObject
import com.scantomake.counterpart.pairing.MemoryStore
import com.scantomake.counterpart.pairing.PairingClient
import com.scantomake.counterpart.pairing.PairingStore
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test
import java.io.File

class IncompleteCaptureTests {
    private val draft = Project.decode(parseObject(kitFixture("partial-capture.json").readText())!!)!!

    @Test fun onlyAnIncompleteDraftWithTwentyReceivedPhotosCanStart() {
        val partial = draft.incompleteCapture!!
        assertTrue(partial.enough)
        assertTrue(partial.canStart)
        assertNull(draft.copy(capture = null).incompleteCapture)
        assertNull(draft.copy(capture = emptyList()).incompleteCapture)
        val declared = requireNotNull(draft.captureDeclared)
        for (allowed in listOf(false, null)) {
            val other = draft.copy(captureDeclared = declared.copy(canStartIncomplete = allowed))
            assertFalse(other.incompleteCapture!!.canStart)
        }
        assertEquals("Start with 20 photos", partial.action)
        assertTrue(partial.confirmation.contains("20 of 23"))
        assertTrue(partial.confirmation.contains("remaining 3 will be skipped"))
        assertFalse(draft.copy(capture = draft.capture!!.take(19)).incompleteCapture!!.enough)
        assertNull(draft.copy(capture = declared.images).incompleteCapture)
        assertNull(draft.copy(captureDeclared = null).incompleteCapture)
        assertNull(draft.copy(state = Project.State.Failed).incompleteCapture)
        assertNull(draft.copy(capture = listOf("other.heic")).incompleteCapture)
    }

    @Test fun onlyConfirmedStartSendsConsentAndTheDisplayedScan() = runBlocking {
        val fake = FakeTransport { _, _ -> json(200, mapOf("object" to draft.raw)) }
        val store = PairingStore(MemoryStore()).apply { save(v2Record(), false) }
        val client = CompanionClient(PairingClient(store, fake), fake, "Pixel 8", "Pixel", File(requireNotNull(System.getProperty("java.io.tmpdir"))))
        client.start(draft.id)
        client.startIncompleteCapture(draft.id, draft.incompleteCapture!!)
        val bodies = fake.calls.map { parseObject(it.request.body!!.toString(Charsets.UTF_8)) }
        assertEquals(jsonOf(), bodies.first())
        assertEquals(jsonOf("allowIncompleteCapture" to true, "expectedCapture" to
            jsonOf("received" to 20, "total" to 23, "run" to draft.captureDeclared!!.run)), bodies.last())
        assertTrue(fake.paths.last().endsWith("/v1/objects/${draft.id}/start"))
    }
}
