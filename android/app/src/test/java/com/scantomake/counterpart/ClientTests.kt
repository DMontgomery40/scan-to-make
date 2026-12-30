package com.scantomake.counterpart

import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import com.scantomake.counterpart.api.withSerial
import com.scantomake.counterpart.api.keepFields
import com.scantomake.counterpart.api.lacks
import com.scantomake.counterpart.api.ColourMapping
import com.scantomake.counterpart.api.LoadedSpools
import com.scantomake.counterpart.api.CompanionClient
import com.scantomake.counterpart.api.OnDeviceLibrary
import com.scantomake.counterpart.api.ModelColourFilament
import com.scantomake.counterpart.api.CompanionException
import com.scantomake.counterpart.api.CounterpartEvent
import com.scantomake.counterpart.api.EventsPage
import com.scantomake.counterpart.api.Format
import com.scantomake.counterpart.api.FilamentOpacity
import com.scantomake.counterpart.api.FilamentSlicerSettings
import com.scantomake.counterpart.api.PlatePlan
import com.scantomake.counterpart.api.PrinterCatalog
import com.scantomake.counterpart.api.SpareFilamentForm
import com.scantomake.counterpart.api.SpareFilament
import com.scantomake.counterpart.ui.shouldShowWhatsNew
import com.scantomake.counterpart.api.PrintChoice
import com.scantomake.counterpart.api.PrintColour
import com.scantomake.counterpart.api.PrintLive
import com.scantomake.counterpart.api.PrintQuality
import com.scantomake.counterpart.api.PrintStrength
import com.scantomake.counterpart.api.loadedByHand
import com.scantomake.counterpart.api.makeDefaultPrinter
import com.scantomake.counterpart.api.printerPrintRoute
import com.scantomake.counterpart.api.choosePrinterMcp
import com.scantomake.counterpart.api.updatePrinterMcp
import com.scantomake.counterpart.api.PrinterDestination
import com.scantomake.counterpart.api.PrinterFilament
import com.scantomake.counterpart.api.Project
import com.scantomake.counterpart.api.ProjectAction
import com.scantomake.counterpart.api.ProjectPhase
import com.scantomake.counterpart.api.ProjectUploader
import com.scantomake.counterpart.api.ProjectWords
import com.scantomake.counterpart.api.PublishedModelLink
import com.scantomake.counterpart.api.UploadFile
import com.scantomake.counterpart.core.WireJson
import com.scantomake.counterpart.core.arr
import com.scantomake.counterpart.core.encodeURIComponent
import com.scantomake.counterpart.core.obj
import com.scantomake.counterpart.core.parseObject
import com.scantomake.counterpart.core.str
import com.scantomake.counterpart.net.HttpReply
import com.scantomake.counterpart.net.TransportException
import com.scantomake.counterpart.net.TrustPolicy
import com.scantomake.counterpart.pairing.MemoryStore
import com.scantomake.counterpart.pairing.PairingClient
import com.scantomake.counterpart.pairing.PairingException
import com.scantomake.counterpart.pairing.PairingFreshness
import com.scantomake.counterpart.pairing.PairingInvitation
import com.scantomake.counterpart.pairing.PairingStatus
import com.scantomake.counterpart.pairing.PairingStore
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File

class PairingClientTests {
    private val code = "C".repeat(32)
    private fun paired(extra: Map<String, Any?> = emptyMap()): Map<String, Any?> = mapOf("deviceId" to DEVICE_ID, "token" to TOKEN, "protocolVersion" to "0.1.0",
        "expiresAt" to System.currentTimeMillis() + 30.0 * 86_400_000, "scopes" to SCOPES) + extra
    private fun invitation() = PairingInvitation(ADDRESSES[0], code, Long.MAX_VALUE, addresses = ADDRESSES, publicKeySha256 = KEY_PIN)

    @Test fun v2PairsAtTheFirstAddressThatAnswersAndKeepsTheInvitationsPin() = runBlocking {
        val fake = FakeTransport { request, _ ->
            if (request.url.contains("192.168.68.123")) throw TransportException("network")
            // A response can't move the address or pin.
            json(200, paired(mapOf("publicKeySha256" to "cd".repeat(32), "addresses" to listOf("https://evil"), "activeUrl" to "https://evil")))
        }
        val client = PairingClient(PairingStore(MemoryStore()), fake)
        val status = client.pair(invitation(), "David's Pixel")
        assertEquals(PairingStatus.State.Paired, status.state)
        assertEquals("https://davids-mac-mini.local:9077", status.baseUrl)
        assertEquals(listOf("https://192.168.68.123:9077/v1/pair", "https://davids-mac-mini.local:9077/v1/pair"), fake.paths)
        val record = client.store.read()!!
        assertEquals(KEY_PIN, record.publicKeySha256)
        assertNull(record.activeUrl)
        assertEquals(3, record.addresses?.size)
        val body = parseObject(fake.calls[1].request.body!!)!!
        assertEquals(code, body["code"].str)
        assertEquals("David's Pixel", body["deviceName"].str)
        assertEquals(43, body["installationKey"].str?.length)
        assertNull("no earlier pairing, no token sent", fake.calls[1].request.headers["Authorization"])
        val trust = fake.calls[1].trust
        assertTrue("pairing must be pinned", trust is TrustPolicy.Pending && trust.record.publicKeySha256 == KEY_PIN)
    }

    @Test fun repairingTheSameMacSendsTheOldTokenSoItReplacesThisPhone() = runBlocking {
        val store = PairingStore(MemoryStore())
        store.save(v2Record(), false)
        val fake = FakeTransport { _, _ -> json(200, paired()) }
        PairingClient(store, fake).pair(invitation(), "Pixel")
        assertEquals("Bearer $TOKEN", fake.calls[0].request.headers["Authorization"])
        assertEquals(DEVICE_ID, fake.calls[0].request.headers["X-Scan-Device"])
        // Another Mac never sees it.
        store.save(v2Record(), false)
        val fake2 = FakeTransport { _, _ -> json(200, paired()) }
        PairingClient(store, fake2).pair(invitation().copy(publicKeySha256 = "cd".repeat(32)), "Pixel")
        assertNull(fake2.calls[0].request.headers["Authorization"])
    }

    @Test fun failuresInPlainCodes() = runBlocking {
        for ((status, expected) in listOf(401 to PairingException.Code.Unauthorized, 403 to PairingException.Code.Forbidden,
            429 to PairingException.Code.RateLimited, 302 to PairingException.Code.WrongHost, 500 to PairingException.Code.Unavailable)) {
            val client = PairingClient(PairingStore(MemoryStore()), FakeTransport { _, _ -> json(status, emptyMap<String, Any>()) })
            try { client.pair(invitation(), "Pixel"); fail() } catch (e: PairingException) { assertEquals(expected, e.code) }
        }
        // A certificate that isn't the pinned one, everywhere: reported as changed, after trying every address.
        val fake = FakeTransport { _, _ -> throw TransportException("certificate-changed") }
        try { PairingClient(PairingStore(MemoryStore()), fake).pair(invitation(), "Pixel"); fail() } catch (e: PairingException) {
            assertEquals(PairingException.Code.CertificateChanged, e.code)
        }
        assertEquals(3, fake.calls.size)
        // An answer whose credential lasts too long is refused.
        val greedy = PairingClient(PairingStore(MemoryStore()), FakeTransport { _, _ -> json(200, paired(mapOf("expiresAt" to System.currentTimeMillis() + 90.0 * 86_400_000))) })
        try { greedy.pair(invitation(), "Pixel"); fail() } catch (e: PairingException) { assertEquals(PairingException.Code.InvalidResponse, e.code) }
    }

    @Test fun forgetWinsAndCheckMovesToTheAddressThatAnswers() = runBlocking {
        val store = PairingStore(MemoryStore())
        store.save(v2Record(), false)
        val fake = FakeTransport { request, _ ->
            if (request.url.startsWith(ADDRESSES[0])) throw TransportException("timeout")
            json(200, mapOf("status" to "ok", "protocolVersion" to "0.1.0"))
        }
        val client = PairingClient(store, fake)
        val status = client.check()
        assertEquals(ADDRESSES[1], status.activeUrl)
        assertEquals(listOf("${ADDRESSES[0]}/healthz", "${ADDRESSES[1]}/healthz"), fake.paths)
        assertTrue(store.read()!!.isSamePairing(v2Record()))
        client.forget()
        assertNull(store.read())
    }

    @Test fun refreshTakesOnlyTheExpiryAndScopes() = runBlocking {
        val store = PairingStore(MemoryStore())
        store.save(v2Record(expiresAt = System.currentTimeMillis() + 5.0 * 86_400_000), false)
        val later = System.currentTimeMillis() + 30.0 * 86_400_000
        val fake = FakeTransport { _, _ -> json(200, paired(mapOf("expiresAt" to later))) }
        assertEquals(PairingFreshness.Refreshed, PairingFreshness.keep(PairingClient(store, fake)))
        assertEquals("${ADDRESSES[0]}/v1/auth/refresh", fake.paths.single())
        assertEquals(later, store.read()!!.expiresAtMs, 1.0)
        assertEquals(KEY_PIN, store.read()!!.publicKeySha256)
        assertEquals(PairingFreshness.Fresh, PairingFreshness.keep(PairingClient(store, fake)))
        // A Mac that refuses the credential: pair again.
        store.save(v2Record(expiresAt = System.currentTimeMillis() + 86_400_000.0), false)
        assertEquals(PairingFreshness.PairAgain, PairingFreshness.keep(PairingClient(store, FakeTransport { _, _ -> json(401, emptyMap<String, Any>()) })))
    }
}

class CompanionClientTests {
    private val id = "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a01"

    private fun client(fake: FakeTransport, record: com.scantomake.counterpart.pairing.PairingRecord = v2Record()): CompanionClient {
        val store = PairingStore(MemoryStore())
        store.save(record, false)
        return CompanionClient(PairingClient(store, fake), fake, "Pixel 8", "David’s Pixel", File(System.getProperty("java.io.tmpdir"), "cp-test-${System.nanoTime()}"))
    }

    /** #741 review (Codex P1): a file the library doesn't keep (Keep → pictures only, a model) carries its validator in
     *  the cache, so the next version asks with If-None-Match and a 304 reuses the copy instead of downloading it again. */
    @Test fun anUnchangedModelTheLibraryDoesNotKeepIsNotDownloadedAgainAfterANewVersion() = kotlinx.coroutines.runBlocking {
        val etag = "\"sha256-abc\""
        val fake = FakeTransport { request, _ ->
            when {
                !request.url.endsWith("/model.stl") -> json(200, emptyMap<String, Any>())
                request.headers.entries.any { it.key.equals("If-None-Match", true) && it.value == etag } -> HttpReply(304, ByteArray(0), mapOf("ETag" to etag))
                else -> HttpReply(200, "solid model".toByteArray(), mapOf("ETag" to etag))
            }
        }
        val companion = client(fake)
        val pid = "0b6f0f43-7c35-4b8a-9a3c-8f0b4c4b2a11"
        fun version(endedAt: Int) = Project.decode(parseObject("""{"id":"$pid","createdAtMs":1,"updatedAtMs":2,"state":"ready","photos":[],"passes":[{"startedAtMs":${endedAt - 1},"endedAtMs":$endedAt,"status":"done"}]}""")!!)!!
        val first = companion.download(version(10), "model.stl")
        val second = companion.download(version(20), "model.stl")
        val asks = fake.calls.map { it.request }.filter { it.url.endsWith("/model.stl") }
        assertEquals(2, asks.size)
        assertEquals(null, asks[0].headers.entries.firstOrNull { it.key.equals("If-None-Match", true) }?.value)
        assertEquals(etag, asks[1].headers.entries.firstOrNull { it.key.equals("If-None-Match", true) }?.value)
        assertEquals("solid model", second.readText())
        assertEquals("20", second.parentFile!!.name)
        assertEquals(false, first.exists())
        assertEquals(false, java.io.File(first.parentFile, "model.stl.etag").exists())
        // The next version again: still one copy, still asked by its validator.
        assertEquals("solid model", companion.download(version(30), "model.stl").readText())
    }

    /** #748 (review of #741, P2): a file cached before its kind was kept goes into the library with the validator it was
     *  fetched with, as the iPhone's `validator(of: target)`. Without it the next version asked with no If-None-Match and
     *  downloaded the unchanged model again. */
    @Test fun aCachedFileMovedIntoTheLibraryKeepsItsETagAndANewVersionIsAnswered304() = kotlinx.coroutines.runBlocking {
        val etag = "\"sha256-model\""
        val fake = FakeTransport { request, _ ->
            when {
                !request.url.endsWith("/model.stl") -> json(404, mapOf("error" to "not-found"))
                request.headers.entries.any { it.key.equals("If-None-Match", true) && it.value == etag } -> HttpReply(304, ByteArray(0), mapOf("ETag" to etag))
                else -> HttpReply(200, "solid model".toByteArray(), mapOf("ETag" to etag))
            }
        }
        val store = PairingStore(MemoryStore()).apply { save(v2Record(), false) }
        val dir = File(System.getProperty("java.io.tmpdir"), "cp-promote-${System.nanoTime()}")
        val library = OnDeviceLibrary(File(dir, "library")).apply { use("m") }
        val companion = CompanionClient(PairingClient(store, fake), fake, "Pixel 8", "David’s Pixel", File(dir, "cache"), library)
        val pid = "0b6f0f43-7c35-4b8a-9a3c-8f0b4c4b2a12"
        fun version(endedAt: Int) = Project.decode(parseObject("""{"id":"$pid","createdAtMs":1,"updatedAtMs":2,"state":"ready","photos":[],"passes":[{"startedAtMs":${endedAt - 1},"endedAtMs":$endedAt,"status":"done"}]}""")!!)!!
        fun asks() = fake.calls.map { it.request }.filter { it.url.endsWith("/model.stl") }
        try {
            // Fetched while models weren't kept: into the cache, with its validator beside it.
            library.keep = OnDeviceLibrary.Keep.Pictures
            companion.download(version(10), "model.stl")
            assertEquals(1, asks().size)
            // Now kept: the same version moves into the library without the network, carrying that validator.
            library.keep = OnDeviceLibrary.Keep.Models
            assertEquals("solid model", companion.download(version(10), "model.stl").readText())
            assertEquals("promoted without asking the computer", 1, asks().size)
            assertEquals(etag, library.entries.single { it.name == "model.stl" }.etag)
            // The next version asks by that validator, and the 304 keeps the promoted copy.
            assertEquals("solid model", companion.download(version(20), "model.stl").readText())
            assertEquals(2, asks().size)
            assertEquals(etag, asks().last().headers.entries.firstOrNull { it.key.equals("If-None-Match", true) }?.value)
            assertEquals(20L, library.entries.single { it.name == "model.stl" }.version)
        } finally { dir.deleteRecursively() }
    }

    /** Review of #869 (P2-1, P3-4): a part's mesh is asked about every time the stage opens, by the copy's own validator,
     *  but a part the phone has is drawn with the computer away; its remade bytes replace it; a 404 is still gone; and a
     *  413 is remembered, so an oversized part isn't asked for again. Cache and library copies alike. */
    @Test fun aPartMeshIsRevalidatedButDrawnFromThePhonesCopyWithTheComputerAway() = kotlinx.coroutines.runBlocking {
        val mesh = "current/parts/part-1.stl"
        var mode = "ok"
        var bytes = "solid one"
        val fake = FakeTransport { request, _ ->
            val asked = request.headers.entries.firstOrNull { it.key.equals("If-None-Match", true) }?.value
            when (mode) {
                "away" -> throw com.scantomake.counterpart.net.TransportException("network")
                "gone" -> json(404, mapOf("error" to "not-found"))
                "large" -> HttpReply(413, """{"error":{"code":"file-too-large"}}""".toByteArray())
                else -> if (asked == "\"$bytes\"") HttpReply(304, ByteArray(0)) else HttpReply(200, bytes.toByteArray(), mapOf("ETag" to "\"$bytes\""))
            }
        }
        val store = PairingStore(MemoryStore()).apply { save(v2Record(), false) }
        val dir = File(System.getProperty("java.io.tmpdir"), "cp-parts-${System.nanoTime()}")
        val library = OnDeviceLibrary(File(dir, "library")).apply { use("m") }
        val companion = CompanionClient(PairingClient(store, fake), fake, "Pixel 8", "David’s Pixel", File(dir, "cache"), library)
        fun projectOf(pid: String) = Project.decode(parseObject("""{"id":"$pid","createdAtMs":1,"updatedAtMs":2,"state":"ready","photos":[],"passes":[{"startedAtMs":9,"endedAtMs":10,"status":"done"}]}""")!!)!!
        var project = projectOf("0b6f0f43-7c35-4b8a-9a3c-8f0b4c4b2a13")
        fun asks() = fake.calls.map { it.request }.filter { it.url.endsWith(mesh) }
        fun validatorAsked() = asks().last().headers.entries.firstOrNull { it.key.equals("If-None-Match", true) }?.value
        try {
            for (keep in listOf(OnDeviceLibrary.Keep.Pictures, OnDeviceLibrary.Keep.Models)) {
                library.keep = keep
                // Its own project each time, so the library's copy is the only one the phone has.
                project = projectOf(if (keep == OnDeviceLibrary.Keep.Models) "0b6f0f43-7c35-4b8a-9a3c-8f0b4c4b2a15" else "0b6f0f43-7c35-4b8a-9a3c-8f0b4c4b2a13")
                fake.calls.clear(); mode = "ok"; bytes = "solid one"
                val where = if (keep == OnDeviceLibrary.Keep.Models) "library" else "cache"
                assertEquals(where, "solid one", companion.download(project, mesh, revalidate = true).readText())
                if (keep == OnDeviceLibrary.Keep.Models) assertTrue("kept in the library", library.entries.any { it.project == project.id && it.name == mesh })
                // The computer away: the copy the phone has, asked about by its own validator first.
                mode = "away"
                assertEquals(where, "solid one", companion.download(project, mesh, revalidate = true).readText())
                assertEquals(where, "\"solid one\"", validatorAsked())
                // Unchanged: 304 keeps it. Remade under the same name: the new bytes replace it.
                mode = "ok"
                assertEquals(where, "solid one", companion.download(project, mesh, revalidate = true).readText())
                bytes = "solid two"
                assertEquals(where, "solid two", companion.download(project, mesh, revalidate = true).readText())
                mode = "away"
                assertEquals(where, "solid two", companion.download(project, mesh, revalidate = true).readText())
                // Gone from the computer: said so, never the stale copy.
                mode = "gone"
                try { companion.download(project, mesh, revalidate = true); fail(where) } catch (e: CompanionException) { assertEquals(where, "not-found", e.code) }
            }
            // A 413 is remembered: the oversized part is not asked for again.
            val big = "current/parts/part-9.stl"
            mode = "large"; fake.calls.clear()
            repeat(2) { try { companion.download(project, big, revalidate = true); fail("too large") } catch (e: CompanionException) { assertEquals("file-too-large", e.code) } }
            assertEquals(1, fake.calls.count { it.request.url.endsWith(big) })
            assertTrue(library.isTooLarge(project.id, big, project.mediaVersion))
        } finally { dir.deleteRecursively() }
    }

    /** P3-4 when the phone has a copy and the part grows past the limit: also remembered, also not asked again. */
    @Test fun aPartThatGrowsTooLargeIsRememberedWhileRevalidating() = kotlinx.coroutines.runBlocking {
        val mesh = "current/parts/part-1.stl"
        var large = false
        val fake = FakeTransport { _, _ -> if (large) HttpReply(413, """{"error":{"code":"file-too-large"}}""".toByteArray()) else HttpReply(200, "solid".toByteArray(), mapOf("ETag" to "\"a\"")) }
        val store = PairingStore(MemoryStore()).apply { save(v2Record(), false) }
        val dir = File(System.getProperty("java.io.tmpdir"), "cp-parts-large-${System.nanoTime()}")
        val library = OnDeviceLibrary(File(dir, "library")).apply { use("m"); keep = OnDeviceLibrary.Keep.Pictures }
        val companion = CompanionClient(PairingClient(store, fake), fake, null, null, File(dir, "cache"), library)
        val project = Project.decode(parseObject("""{"id":"0b6f0f43-7c35-4b8a-9a3c-8f0b4c4b2a14","createdAtMs":1,"updatedAtMs":2,"state":"ready","photos":[],"passes":[]}""")!!)!!
        try {
            companion.download(project, mesh, revalidate = true)
            large = true; fake.calls.clear()
            repeat(2) { try { companion.download(project, mesh, revalidate = true); fail() } catch (e: CompanionException) { assertEquals("file-too-large", e.code) } }
            assertEquals(1, fake.calls.size)
        } finally { dir.deleteRecursively() }
    }

    @Test fun gridPreviewsAndOriginalScanFramesNeverReplaceOneAnother() = runBlocking {
        val fake = FakeTransport { request, _ ->
            HttpReply(200, (if (request.url.endsWith("?size=grid")) "small" else "original").toByteArray())
        }
        val companion = client(fake)
        val project = Project.decode(parseObject("""{"id":"$id","createdAtMs":1,"updatedAtMs":2,"state":"ready","photos":[],"passes":[]}""")!!)!!
        val frame = "capture/side 02.heic"
        val tile = companion.download(project, frame, grid = true)
        val photo = companion.download(project, frame)
        assertEquals(tile, companion.download(project, frame, grid = true))
        assertEquals("small", tile.readText())
        assertEquals("original", photo.readText())
        assertEquals(2, fake.calls.size)
        assertTrue(fake.calls.all { java.net.URI(it.request.url).path.endsWith(frame) })
    }

    /** #616 (#743): an earlier design's thumbnail and model come from `versions/<id>/…`, as CounterpartKit's
     *  `testASealedDesignsFilesDownloadAndNothingElseUnderVersions`: the allowlist and the scope table both know it, and
     *  nothing else under versions is fetched. Its It works / Needs changes names the design. */
    @Test fun aSealedDesignsFilesDownloadAndNothingElseUnderVersions() = runBlocking {
        val fake = FakeTransport { request, _ -> if (request.method == "PATCH") json(200, mapOf("object" to null)) else HttpReply(200, "png".toByteArray()) }
        val companion = client(fake)
        val project = Project.decode(parseObject("""{"id":"$id","createdAtMs":1,"updatedAtMs":2,"state":"ready","photos":[],"passes":[]}""")!!)!!
        val version = "2d67e062-42b7-4d91-ab77-212a490a5a65"
        for (path in listOf("versions/$version/renders/0-1_overview.png", "versions/$version/touched.stl", "versions/$version/pictures/part-9080508a.png")) {
            assertEquals(path, "png", companion.download(project, path).readText())
        }
        assertTrue(fake.calls.any { it.request.url.endsWith("/v1/objects/$id/versions/$version/renders/0-1_overview.png") })
        assertEquals("projects:read", CompanionClient.scope("GET", "/v1/objects/$id/versions/$version/touched.stl"))
        assertEquals("projects:read", CompanionClient.scope("GET", "/v1/objects/$id/versions/$version/renders/front.png"))
        for (refused in listOf("versions/$version/../object.json", "versions/$version/design/inputs/scan.obj", "versions/not-a-design/touched.stl")) {
            try { companion.download(project, refused); fail(refused) } catch (_: CompanionException) {}
        }
        companion.setStatus(id, com.scantomake.counterpart.api.ProjectStatus.Works, versionId = version)
        val patch = fake.calls.last { it.request.method == "PATCH" }
        assertEquals("""{"status":"works","versionId":"$version"}""", String(patch.request.body!!))
    }

    @Test fun scopes() {
        assertEquals("projects:read", CompanionClient.scope("GET", "/v1/objects"))
        assertEquals("generation:health", CompanionClient.scope("GET", "/healthz"))
        assertEquals("projects:read", CompanionClient.scope("GET", "/v1/objects/printers"))
        assertEquals("printer-handoff:use", CompanionClient.scope("GET", "/v1/objects/$id/filaments"))
        // A project's pictures and See It Together.
        assertEquals("projects:read", CompanionClient.scope("GET", "/v1/objects/$id/pictures/part-0123456789abcdef.png"))
        assertEquals("captures:import", CompanionClient.scope("POST", "/v1/objects/$id/locate"))
        assertEquals("printer-handoff:use", CompanionClient.scope("GET", "/v1/objects/$id/camera.jpg"))
        assertEquals("printer-handoff:use", CompanionClient.scope("GET", "/v1/objects/printers/mcp-1a2b/camera.jpg"))
        assertEquals("printer-handoff:use", CompanionClient.scope("POST", "/v1/objects/$id/print/pause"))
        assertEquals("printer-handoff:use", CompanionClient.scope("POST", "/v1/objects/$id/estimate"))
        assertEquals("printer-handoff:use", CompanionClient.scope("POST", "/v1/objects/$id/estimate/cached"))
        assertEquals("captures:import", CompanionClient.scope("POST", "/v1/objects/$id/corrections"))
        assertEquals("captures:import", CompanionClient.scope("POST", "/v1/objects/$id/capture"))
        assertEquals("captures:import", CompanionClient.scope("PUT", "/v1/objects/$id/scan"))
        assertEquals("projects:read", CompanionClient.scope("GET", "/v1/objects/$id/scan/original.usdz"))
        assertEquals("projects:read", CompanionClient.scope("GET", "/v1/events"))
        assertEquals("projects:write", CompanionClient.scope("PATCH", "/v1/settings"))
        assertNull("the phone never calls routes it doesn't know", CompanionClient.scope("GET", "/v1/auth/devices"))
        assertNull(CompanionClient.scope("DELETE", "/v1/objects"))
    }

    @Test fun requestsCarryTheCredentialAndModelAndArePinned() = runBlocking {
        val data = kitFixture("objects.json").readBytes()
        val fake = FakeTransport { _, _ -> HttpReply(200, data) }
        val projects = client(fake).list()
        assertEquals(8, projects.size)
        val request = fake.calls[0].request
        assertEquals("https://192.168.68.123:9077/v1/objects", request.url)
        assertEquals("Bearer $TOKEN", request.headers["Authorization"])
        assertEquals(DEVICE_ID, request.headers["X-Scan-Device"])
        assertEquals("Pixel 8", request.headers["X-Scan-Device-Model"])
        assertEquals("David%E2%80%99s%20Pixel", request.headers["X-Scan-Device-Name"])
        assertTrue(fake.calls[0].trust is TrustPolicy.Record)
    }

    @Test fun anExpiredOrScopelessPairingNeverLeavesThePhone() = runBlocking {
        val fake = FakeTransport { _, _ -> fail("no request"); json(200, emptyMap<String, Any>()) }
        try { client(fake, v2Record(expiresAt = 10.0)).list(); fail() } catch (e: CompanionException) { assertEquals("pairing-required", e.code) }
        val limited = v2Record().with("scopes", com.scantomake.counterpart.core.toJson(listOf("generation:health", "projects:read")))
        try { client(fake, limited).filaments(id); fail() } catch (e: CompanionException) { assertEquals("scope-denied", e.code) }
    }

    @Test fun refusalsInPlainWords() = runBlocking {
        val conflict = client(FakeTransport { _, _ -> json(409, mapOf("error" to mapOf("code" to "invalid-state", "message" to "Wait until the print ends."))) })
        try { conflict.get(id); fail() } catch (e: CompanionException) { assertEquals("Wait until the print ends.", e.message) }
        val old = client(FakeTransport { _, _ -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "x"))) })
        try { old.control(id, CompanionClient.PrintControl.Pause); fail() } catch (e: CompanionException) { assertTrue(e.isUnsupported) }
        val gone = client(FakeTransport { _, _ -> throw TransportException("timeout") })
        try { gone.health(); fail() } catch (e: CompanionException) { assertTrue(e.isUnreachable) }
        // #827: an older computer with no printer refuses the list; say what's missing, not "isn't ready".
        assertEquals("Add your printer on your computer first: in Counterpart, open Settings › Printers.",
            CompanionClient.refusal(json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "Not found"))), "/v1/objects").message)
        // Nov 6: the computer's own sentence shows whatever the status, once it says it's written for the person.
        for ((status, code) in listOf(400 to "invalid-request", 503 to "unavailable", 404 to "not-found", 500 to "internal")) {
            val said = client(FakeTransport { _, _ -> json(status, mapOf("error" to mapOf("code" to code, "message" to "Update bambu-printer-mcp in Settings → Printers.",
                "sentence" to "Update bambu-printer-mcp in Settings → Printers."))) })
            try { said.get(id); fail() } catch (e: CompanionException) { assertEquals("$status", "Update bambu-printer-mcp in Settings → Printers.", e.message) }
        }
        val bare = client(FakeTransport { _, _ -> json(400, mapOf("error" to mapOf("code" to "invalid-request", "message" to "invalid-request"))) })
        try { bare.get(id); fail() } catch (e: CompanionException) { assertEquals("Your computer didn't accept that. Update Counterpart on your computer, then try again.", e.message) }
    }

    @Test fun printBodyIsWhatEveryCompanionAcceptsUnlessYouChooseMore() {
        val filament = PrinterFilament(0, "#141414", "PLA", "Bambu PLA Basic", "GFA00", "current")
        assertEquals(setOf("checked", "filament"), PrintChoice(PrintColour.Tray(filament)).body.keys)
        assertNull(PrintChoice(PrintColour.Tray(filament)).body["copies"])
        assertEquals(JsonPrimitive(1), PrintChoice(PrintColour.Tray(filament), copies = 0).body["copies"])
        val more = PrintChoice(PrintColour.Tray(filament), PrintQuality.Fine, PrintStrength.Strong).body
        assertEquals("fine", more["quality"].str)
        assertEquals("strong", more["strength"].str)
        assertEquals("""{"auto":true}""", PrintChoice(PrintColour.Auto).body["colour"].toString())
        assertEquals("""{"material":"PETG"}""", PrintChoice(PrintColour.Material("PETG")).body["colour"].toString())
        assertEquals(setOf("checked"), PrintChoice(null).body.keys)
        assertEquals("Bambu PLA Basic", filament.displayName)
        assertEquals("PETG", PrinterFilament(254, "#FFFFFF", "PETG", "Generic PETG #FFFFFF", "", "x").slotLabel)
        // The printer MCP's words.
        val named = PrinterFilament(1, "#FEC600", "PLA", "Sunflower Yellow PLA Basic", "GFA00", "x", label = "A2")
        assertEquals("A2", named.slotLabel)
        assertEquals("Sunflower Yellow PLA Basic", named.spoolName)
        assertEquals("A2 · Sunflower Yellow PLA Basic", named.title)
        // A multi-colour model's rows: the printer MCP's proposal and note, its feeds, and per-part spools sent with Print.
        val ext = PrinterFilament(254, "#FFFFFF", "PLA", "White PLA", "GFA00", "x", label = "External", feed = "external")
        val mapping = ColourMapping(listOf(ModelColourFilament(1, "body", "#000000", "PLA", slot = 1, verdict = "closest", note = "Black isn’t loaded. Closest loaded: A2 Sunflower Yellow PLA Basic.")),
            listOf(named.copy(feed = "ams"), ext), "v1")
        assertEquals(mapOf(1 to 1), mapping.proposedSlots)
        assertEquals("Black isn’t loaded. Closest loaded: A2 Sunflower Yellow PLA Basic.", mapping.note(mapping.filaments[0], mapOf(1 to 1)))
        assertEquals(null, mapping.note(mapping.filaments[0], mapOf(1 to 254)))
        assertEquals(false, mapping.mixesFeeds(mapOf(1 to 254)))
        val body = PrintChoice(spools = mapping.spools(mapOf(1 to 254)), modelVersion = "v1").body
        assertEquals("v1", (body["filamentsModelVersion"] as JsonPrimitive).content)
        assertEquals(null, body["filament"])
    }

    @Test fun theEstimateSlicesExactlyWhatPrintSendsAndPrintSendsOnlyTheSliceWhosePicturesWereShown() = runBlocking {
        val filament = PrinterFilament(2, "#FFD200", "PLA", "Bambu PLA Basic", "GFA00", "p1s")
        val choice = PrintChoice(PrintColour.Tray(filament), PrintQuality.Fine, PrintStrength.Strong, checked = true, copies = 2, pauseBeforeLayers = listOf(20, 3))
        val sha = "a".repeat(64)
        // Every choice Print makes, and nothing the estimate's strict schema refuses (`checked`, a slice not yet made).
        val asked = choice.estimateBody("p1s")
        assertEquals(setOf("filament", "quality", "strength", "copies", "pauseBeforeLayers", "destinationId"), asked.keys)
        assertEquals(choice.body - "checked", asked - "destinationId")
        assertEquals(sha, choice.copy(sliceSha256 = sha).body["sliceSha256"].str)
        assertNull(choice.body["sliceSha256"])
        // The design it was sliced from goes back with that slice, never alone, and the estimate is never asked with one.
        val named = choice.copy(sliceSha256 = sha, designId = "design-1")
        assertEquals("design-1", named.body["designId"].str)
        assertEquals(asked, named.estimateBody("p1s"))
        assertNull(choice.copy(designId = "design-1").body["designId"])
        assertNull(choice.copy(sliceSha256 = sha).body["designId"])
        assertNull(PrintChoice(PrintColour.Auto).estimateBody(null)["destinationId"])
        val response = contractFixture("print-estimate-preview.json").readBytes()
        val fake = FakeTransport { _, _ -> HttpReply(200, response) }
        val estimate = client(fake).estimate(id, "p1s", choice)
        assertEquals("/v1/objects/$id/estimate", java.net.URI(fake.calls.single().request.url).path)
        assertEquals(asked, parseObject(fake.calls.single().request.body!!))
        assertEquals(sha, estimate.shownSlice)
        assertEquals(listOf("From above", "From the side"), estimate.preview!!.views.map { it.label })
        assertEquals(listOf("top", "bed_side"), estimate.preview!!.views.map { it.name })
        // Decode the whole PNG, not just its signature: these shared images must be usable by the UI.
        // JVM ImageIO validates the fixture here; actual Android BitmapFactory rendering is a device check.
        // ImageIO is available to the JVM test runner, but absent from Android's compile-time API stubs.
        val readPng = Class.forName("javax.imageio.ImageIO").getMethod("read", java.io.InputStream::class.java)
        for (view in estimate.preview!!.views) {
            val bytes = java.util.Base64.getDecoder().decode(view.png)
            val image = requireNotNull(readPng.invoke(null, bytes.inputStream())) { "${view.name} is not a decodable PNG" }
            assertEquals(view.width, image.javaClass.getMethod("getWidth").invoke(image))
            assertEquals(view.height, image.javaClass.getMethod("getHeight").invoke(image))
        }
        // Only an estimate whose pictures are of its own sliced file can be printed.
        assertNull(estimate.copy(preview = null).shownSlice) // an MCP that draws nothing
        assertNull(estimate.copy(preview = estimate.preview!!.copy(sha256 = "b".repeat(64))).shownSlice) // pictures of another file
        assertNull(estimate.copy(sliceSha256 = null).shownSlice) // an older companion
    }

    @Test fun cachedEstimateUsesPairedRouteAndParsesHitRunningMissAndOlderCompanion() = runBlocking {
        val filament = PrinterFilament(5, "#FFD200", "PLA", "Bambu PLA Basic", "GFA00", "h3c", label = "Bay 2")
        val choice = PrintChoice(
            PrintColour.Tray(filament),
            PrintQuality.Standard,
            PrintStrength.Standard,
            copies = 1,
            overrideDefaults = true,
        )
        val previewJson = parseObject(contractFixture("print-estimate-preview.json").readBytes())!!
        val hitEstimate = JsonObject(
            previewJson + mapOf(
                "destinationId" to JsonPrimitive("h3c"),
                "designId" to JsonPrimitive("revision-two"),
                "seconds" to JsonPrimitive(3180),
                "grams" to JsonPrimitive(28),
                "layers" to JsonPrimitive(222),
                "wallLoops" to JsonPrimitive(4),
                "layerHeightMm" to JsonPrimitive(0.2),
            ),
        )
        val hitTransport = FakeTransport { _, _ ->
            json(200, mapOf("status" to "hit", "estimate" to hitEstimate))
        }
        val hit = client(hitTransport).cachedEstimate(id, "h3c", choice)
        assertTrue(hit is CompanionClient.CachedEstimateResult.Hit)
        val saved = (hit as CompanionClient.CachedEstimateResult.Hit).estimate
        assertEquals("h3c", saved.destinationId)
        assertEquals("revision-two", saved.designId)
        assertEquals("a".repeat(64), saved.shownSlice)
        assertEquals(4, saved.wallLoops)
        assertEquals(0.2, saved.layerHeightMm!!, 1e-6)
        val call = hitTransport.calls.single()
        assertEquals("POST", call.request.method)
        assertEquals("/v1/objects/$id/estimate/cached", java.net.URI(call.request.url).path)
        assertEquals("Bearer $TOKEN", call.request.headers["Authorization"])
        assertEquals(choice.estimateBody("h3c"), parseObject(call.request.body!!))
        assertTrue(call.trust is TrustPolicy.Record)

        val running = client(FakeTransport { _, _ -> json(200, mapOf("status" to "running")) }).cachedEstimate(id, "h3c", choice)
        assertEquals(CompanionClient.CachedEstimateResult.Running, running)

        val miss = client(FakeTransport { _, _ -> json(200, mapOf("status" to "miss", "estimate" to null)) }).cachedEstimate(id, "h3c", choice)
        assertEquals(CompanionClient.CachedEstimateResult.Miss, miss)

        val older = client(FakeTransport { _, _ ->
            json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "Not found")))
        }).cachedEstimate(id, "h3c", choice)
        assertEquals(CompanionClient.CachedEstimateResult.Miss, older)

        // Pairing without printer-handoff:use never leaves the phone.
        val limited = v2Record().with("scopes", com.scantomake.counterpart.core.toJson(listOf("generation:health", "projects:read")))
        val blocked = FakeTransport { _, _ -> fail("no request"); json(200, emptyMap<String, Any>()) }
        try {
            client(blocked, limited).cachedEstimate(id, "h3c", choice)
            fail("expected scope-denied")
        } catch (e: CompanionException) {
            assertEquals("scope-denied", e.code)
        }
    }

    @Test fun printerSettingsUseTheCompanionsAuthorizedScopes() {
        assertEquals("printer-handoff:use", CompanionClient.scope("GET", "/v1/objects/printers/current/route"))
        assertEquals("printer-handoff:use", CompanionClient.scope("POST", "/v1/objects/printers/current/route"))
        assertEquals("projects:write", CompanionClient.scope("POST", "/v1/objects/printers/current/mcp"))
        assertEquals("projects:write", CompanionClient.scope("POST", "/v1/printers/mcp/mcp-0123456789abcdef/update"))
        assertNull(CompanionClient.scope("POST", "/v1/printers/mcp/bad-id/update"))
        assertNull(CompanionClient.scope("POST", "/v1/objects/printers/current/route/extra"))
        assertEquals("projects:write", CompanionClient.scope("POST", "/v1/objects/printers/current/default"))
        assertNull(CompanionClient.scope("GET", "/v1/objects/printers/current/default"))
        assertNull(CompanionClient.scope("POST", "/v1/objects/printers/current/default/extra"))
    }

    @Test fun extendedJsonRequestBudgetMatchesCompanionLocalControl() = runBlocking {
        val id = "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a01"
        assertEquals(64 * 1024, CompanionClient.jsonRequestLimit("POST", "/v1/objects/$id/estimate"))
        assertEquals(64 * 1024, CompanionClient.jsonRequestLimit("POST", "/v1/objects/$id/estimate/cached"))
        assertEquals(64 * 1024, CompanionClient.jsonRequestLimit("POST", "/v1/objects/$id/print"))
        assertEquals(64 * 1024, CompanionClient.jsonRequestLimit("POST", "/v1/filaments/lab"))
        assertEquals(128 * 1024, CompanionClient.jsonRequestLimit("POST", "/v1/objects/$id/start"))
        assertEquals(16 * 1024, CompanionClient.jsonRequestLimit("POST", "/v1/objects/$id/printer"))
        for (method in listOf("POST", "DELETE")) {
            assertEquals(256 * 1024, CompanionClient.jsonRequestLimit(method, "/v1/objects/$id/capture-manifest"))
        }

        val transport = FakeTransport { _, _ -> json(200, mapOf("status" to "miss")) }
        val bigNote = "Verify spool path tension and dry box humidity. ".repeat(15)
        val filaments = (0 until 12).map { i ->
            mapOf(
                "slot" to (28 + i), "colour" to "#FFFFFF", "opacity" to "translucent",
                "material" to "PETG-TRANSLUCENT", "name" to "Tool ${i + 1} Optical PETG",
                "filamentId" to "GFG01", "destinationId" to "h3c",
                "manualFeedNote" to bigNote, "suggestion" to bigNote,
            )
        }
        val payload = com.scantomake.counterpart.core.toJson(mapOf("destinationId" to "h3c", "filaments" to filaments)).obj!!
        client(transport).request("POST", "/v1/objects/$id/estimate/cached", payload)
        assertEquals(1, transport.calls.size)
        assertTrue((transport.calls[0].request.body?.size ?: 0) > 16 * 1024)

        // >64 KiB on extended routes and >16 KiB on small routes still stop before leaving the phone.
        val blocked = FakeTransport { _, _ -> fail("oversized request must not leave the phone"); json(200, emptyMap<String, Any>()) }
        for ((path, size) in listOf("/v1/objects/$id/estimate" to 65 * 1024, "/v1/filaments/lab" to 65 * 1024, "/v1/objects/$id/printer" to 17 * 1024)) {
            try {
                client(blocked).request("POST", path, com.scantomake.counterpart.core.toJson(mapOf("pad" to "a".repeat(size))).obj!!)
                fail("expected invalid-request for $path ($size bytes)")
            } catch (e: CompanionException) {
                assertEquals("invalid-request", e.code)
            }
        }
    }

    /** #912: spools that are loaded but can't print now come beside the choices, from both reads, with the computer's reason. */
    @Test fun loadedSpoolsThatCantBeUsedAreReadApartFromTheChoices() = runBlocking {
        var reply = JsonObject(emptyMap())
        val c = client(FakeTransport { _, _ -> json(200, reply) })
        suspend fun menu(case: String) = run { reply = printerSelection("spools", case); c.filaments(id) }
        suspend fun mapping(case: String) = run { reply = printerSelection("colours", case); c.colourMapping(id) }

        val mixed = menu("mixed")
        assertEquals(listOf(28, 31, 33, 35), mixed.filaments.map { it.slot })
        assertEquals(listOf("AMS-3H 2 · Spool 2", "AMS-3H 3 · Spool 3", "AMS-3H 5", "AMS-3H 7 · Spool 7", "AMS-3H 9 · Spool 9"), mixed.unavailable.map { it.title })
        assertEquals("The hotend in dock 2 is unverified. Re-read it, then refresh the spools.", mixed.unavailable[0].reason)
        assertNull(mixed.problem)
        menu("blocked").let { assertTrue(it.filaments.isEmpty()); assertEquals((28..36).toList(), it.unavailable.map { spool -> spool.slot })
            assertEquals("The hotend in dock 1 is unverified. Re-read it, then refresh the spools.", it.problem) }
        menu("recovered").let { assertEquals(9, it.filaments.size); assertTrue(it.unavailable.isEmpty()); assertNull(it.problem) }

        // The mapping: a proposal can't reach a blocked spool, whatever slot it names.
        val parts = mapping("mixed")
        assertEquals(mixed.unavailable, parts.unavailable)
        assertEquals(listOf(28, 33), parts.spools(parts.proposedSlots)!!.map { it.slot })
        assertNull(parts.spools(mapOf(1 to 28, 2 to 29)))
        mapping("blocked").let { assertEquals(9, it.unavailable.size); assertEquals(it.unavailable[0].reason, it.problem); assertNull(it.spools(it.proposedSlots)) }
        mapping("recovered").let { assertTrue(it.unavailable.isEmpty()); assertNull(it.problem); assertEquals(listOf(28, 32), it.spools(it.proposedSlots)!!.map { spool -> spool.slot }) }

        // A computer or printer software that doesn't list them sends neither: nothing is blocked, nothing is wrong.
        menu("omitted").let { assertEquals(2, it.filaments.size); assertTrue(it.unavailable.isEmpty()); assertNull(it.problem) }
        mapping("omitted").let { assertTrue(it.unavailable.isEmpty()); assertNull(it.problem); assertEquals(2, it.spools(it.proposedSlots)!!.size) }
    }

    /** One print can use spools from different feeds only when the computer says so, and how to load a chosen one is said. */
    @Test fun twoFeedsPrintTogetherOnlyWhenTheComputerSaysSoAndTheLoadingNoteIsSaid() = runBlocking {
        val replies = parseObject(contractFixture("mixed-feeds.json").readText())!!
        val colours = replies.getValue("colours").jsonObject
        var reply: JsonObject = colours
        val c = client(FakeTransport { _, _ -> json(200, reply) })
        for ((answer, allowed) in listOf(colours to true, JsonObject(colours - "mixedFeeds") to false, JsonObject(colours + ("mixedFeeds" to JsonPrimitive(false))) to false)) {
            reply = answer
            val mapping = c.colourMapping(id)
            assertEquals(mapOf(1 to 0, 2 to 254), mapping.proposedSlots)
            assertEquals(!allowed, mapping.mixesFeeds(mapping.proposedSlots))
            assertEquals(false, mapping.mixesFeeds(mapOf(1 to 0, 2 to 1)))
            assertEquals(false, mapping.mixesFeeds(mapOf(1 to 254, 2 to 254)))
            fun loaded(vararg slots: Pair<Int, Int>) = mapping.chosen(mapOf(*slots)).loadedByHand().map { it.title to it.manualFeedNote }
            val external = "External · Red PLA Basic" to "Load this spool by hand before you print."
            assertEquals(listOf(external), loaded(1 to 0, 2 to 254))
            assertEquals("before every part has a spool", listOf(external), loaded(1 to 254))
            assertEquals("one spool to load, said once", listOf(external), loaded(1 to 254, 2 to 254))
            assertEquals("not for a spool that is only loaded", emptyList<Any>(), loaded(1 to 0, 2 to 1))
        }
        reply = replies.getValue("spools").jsonObject
        val external = c.filaments(id).filaments.last()
        assertEquals(listOf(external), listOf(external).loadedByHand())
        assertTrue(listOf(external.copy(manualFeedNote = " "), null).loadedByHand().isEmpty())
    }

    /** The computer checks that the loading step a print needs is the one its sheet said: every chosen spool goes back with
     *  its own note, word for word, in the preview and in the print. An ordinary spool sends no key, as before. */
    @Test fun estimateAndPrintReturnEachChosenSpoolsOwnLoadingNote() = runBlocking {
        val replies = parseObject(contractFixture("mixed-feeds.json").readText())!!
        var reply: Any = replies.getValue("colours")
        val fake = FakeTransport { _, _ -> json(200, reply) }
        val c = client(fake)
        val ordinary = setOf("slot", "colour", "material", "name", "filamentId", "destinationId")
        suspend fun sent(choice: PrintChoice): List<JsonObject> {
            val before = fake.calls.size
            reply = printerSelection("print", "estimate")
            c.estimate(id, "p1s", choice)
            reply = mapOf("object" to mapOf("id" to id, "state" to "printing", "createdAtMs" to 1, "updatedAtMs" to 2))
            c.print(id, choice)
            return fake.calls.drop(before).also { calls -> assertEquals(listOf("estimate", "print"), calls.map { it.request.url.substringAfterLast('/') }) }
                .map { parseObject(it.request.body!!)!! }
        }
        val mapping = c.colourMapping(id)
        for (body in sent(PrintChoice(spools = mapping.spools(mapping.proposedSlots), modelVersion = mapping.modelVersion))) {
            val (black, external) = body.getValue("filaments").jsonArray.map { it.jsonObject }
            assertEquals(ordinary, black.keys)
            assertEquals(ordinary + "manualFeedNote", external.keys)
            assertEquals(JsonPrimitive("Load this spool by hand before you print."), external["manualFeedNote"])
        }

        reply = replies.getValue("spools")
        val (black, listed) = c.filaments(id).filaments
        val external = listed.copy(manualFeedNote = " Feed it until it stops.\nThen close the lid. ")
        for (body in sent(PrintChoice(PrintColour.Tray(external)))) assertEquals(JsonPrimitive(external.manualFeedNote), body.getValue("filament").jsonObject["manualFeedNote"])
        for (body in sent(PrintChoice(PrintColour.Tray(black)))) assertEquals(ordinary, body.getValue("filament").jsonObject.keys)

        // The sheet slices again when this body changes: another note on the same spool is another preview.
        fun preview(note: String?) = PrintChoice(PrintColour.Tray(external.copy(manualFeedNote = note))).estimateBody("p1s")
        assertEquals(3, setOf(preview(external.manualFeedNote), preview("Load it into the right nozzle."), preview(null)).size)
    }

    /** A printer can feel a spool and know nothing else about it: the row says only what was sent. A choice says it all. */
    @Test fun aBlockedSpoolMayLackWhatThePrinterDoesntKnowButAChoiceMayNot() = runBlocking {
        val menuCase = printerSelection("spools", "mixed")
        val mappingCase = printerSelection("colours", "mixed")
        val whole = menuCase.rows("filaments")[1]
        val least = menuCase.rows("unavailable").single { "name" !in it }
        assertEquals(setOf("slot", "label", "feed", "reason", "destinationId"), least.keys)
        var reply: Map<String, Any?> = emptyMap()
        val c = client(FakeTransport { _, _ -> json(200, reply) })
        suspend fun menu(filament: Map<String, Any?>, blocked: Map<String, Any?>) = run { reply = menuCase + mapOf("filaments" to listOf(filament), "unavailable" to listOf(blocked)); c.filaments(id) }
        suspend fun mapping(tray: Map<String, Any?>, blocked: Map<String, Any?>) = run { reply = mappingCase + mapOf("trays" to listOf(tray), "unavailable" to listOf(blocked)); c.colourMapping(id) }

        for (spool in listOf(menu(whole, least).unavailable.single(), mapping(whole, least).unavailable.single())) {
            assertEquals("AMS-3H 5", spool.title)
            assertEquals("The hotend in dock 5 is unverified. Re-read it, then refresh the spools.", spool.reason)
            assertEquals(listOf(null, null, null, null), listOf(spool.name, spool.material, spool.colour, spool.filamentId))
        }
        // Whatever part it does know is shown.
        assertEquals("AMS-3H 5 · PLA", menu(whole, least + ("material" to "PLA")).unavailable.single().title)

        suspend fun refused(what: String, read: suspend () -> Any) = try { read(); throw AssertionError("$what was read") } catch (_: kotlinx.serialization.SerializationException) {}
        for (key in least.keys) { refused("a blocked spool without $key") { menu(whole, least - key) }; refused("a blocked spool without $key") { mapping(whole, least - key) } }
        for (key in listOf("slot", "colour", "name", "material", "filamentId", "destinationId")) {
            refused("a choice without $key") { menu(whole - key, least) }; refused("a choice without $key") { mapping(whole - key, least) }
        }
    }

    /** #913: the default is saved by the computer, and its answer is the printer list (the same shape `GET` sends). */
    @Test fun makingAPrinterTheDefaultSendsNothingButItsIdAndReadsTheSavedList() = runBlocking {
        val exchange = printerSelection("defaultPrinter")
        var reply = json(200, exchange.getValue("saved"))
        val fake = FakeTransport { _, _ -> reply }
        val c = client(fake)
        val saved = c.makeDefaultPrinter(H3C)
        val sent = fake.calls.single().request
        assertEquals(exchange["request"], JsonObject(mapOf("method" to JsonPrimitive(sent.method), "path" to JsonPrimitive(java.net.URI(sent.url).path), "body" to parseObject(sent.body!!)!!)))
        assertEquals("H3C", saved.resolved(null)!!.name)
        assertEquals(setOf(P1S, H3C), saved.destinations.map { it.id }.toSet())

        suspend fun refused(): CompanionException = try { c.makeDefaultPrinter(H3C); throw AssertionError("not refused") } catch (e: CompanionException) { e }
        // A reply that isn't a printer list is an error, never "no printers".
        for (bad in listOf("{}", """{"ok":true}""", """{"defaultDestinationId":"$H3C","destinations":"none"}""")) { reply = HttpReply(200, bad.toByteArray()); assertEquals(bad, "invalid-response", refused().code) }
        // A printer that has gone and a choice that couldn't be saved are both 409, in the computer's own words.
        for (case in listOf("gone", "notSaved")) {
            val refusal = printerSelection("defaultPrinter", case)
            reply = refusal.reply()
            refused().let { assertEquals(refusal.sentence, it.message); assertEquals("invalid-state", it.code) }
        }
        // The computer's own check of the scopes: connect again.
        reply = printerSelection("defaultPrinter", "missingScope").reply()
        assertTrue(refused().needsPairing)

        val calls = fake.calls.size
        try { c.makeDefaultPrinter("../bad"); fail("Invalid printer escaped validation") } catch (e: CompanionException) { assertEquals("invalid-request", e.code) }
        assertEquals(calls, fake.calls.size)

        // It takes printing and settings together: a pairing with only one of them never sends it.
        val silent = FakeTransport { _, _ -> fail("no request"); json(200, emptyMap<String, Any>()) }
        val scopes = exchange.getValue("scopes").jsonArray.map { it.jsonPrimitive.content }
        assertEquals(2, scopes.size)
        for (one in scopes) {
            val limited = v2Record().with("scopes", com.scantomake.counterpart.core.toJson(listOf("generation:health", "projects:read", one)))
            try { client(silent, limited).makeDefaultPrinter(H3C); fail(one) } catch (e: CompanionException) { assertEquals(one, "scope-denied", e.code) }
        }
        val both = v2Record().with("scopes", com.scantomake.counterpart.core.toJson(listOf("generation:health", "projects:read") + scopes))
        reply = json(200, exchange.getValue("saved"))
        assertEquals(H3C, client(fake, both).makeDefaultPrinter(H3C).defaultDestinationId)
    }

    @Test fun printNamesThePrinterItsPreviewWasSlicedForOnlyWhenAsked() = runBlocking {
        var reply = json(200, printerSelection("print", "estimate"))
        val fake = FakeTransport { _, _ -> reply }
        val c = client(fake)
        val request = printerSelection("print", "request")
        val spool = PrintChoice(colour = PrintColour.Tray(WireJson.decodeFromJsonElement<PrinterFilament>(request.getValue("filament"))))
        val estimate = c.estimate(id, H3C, spool)
        val choice = spool.copy(sliceSha256 = estimate.sliceSha256)
        reply = json(200, mapOf("object" to mapOf("id" to id, "state" to "printing", "createdAtMs" to 1, "updatedAtMs" to 2)))
        c.print(id, choice, "plate-1", estimate.destinationId)
        c.print(id, choice)
        val bodies = fake.calls.drop(1).map { parseObject(it.request.body!!)!! }
        assertEquals(request + mapOf("checked" to JsonPrimitive(false), "expectedPlate" to JsonPrimitive("plate-1")), bodies[0].toMap())
        assertEquals(request - "expectedDestinationId" + ("checked" to JsonPrimitive(false)), bodies[1].toMap())
        val changed = printerSelection("print", "printerChanged")
        reply = changed.reply()
        try { c.print(id, choice, "plate-1", estimate.destinationId); fail() } catch (e: CompanionException) { assertEquals(changed.sentence, e.message) }
    }

    @Test fun printerSettingsSendExactChoicesAndKeepTheReportedResult() = runBlocking {
        val fixture = parseObject(contractFixture("printer-settings-http.json").readText())!!
        val fake = FakeTransport { request, _ ->
            val reply = when {
                request.url.endsWith("/route") -> JsonObject(mapOf("route" to fixture["route"]!!))
                request.url.endsWith("/mcp") -> fixture["selection"]!!
                else -> JsonObject(mapOf("update" to fixture["update"]!!))
            }
            HttpReply(200, reply.toString().toByteArray())
        }
        val c = client(fake)
        val route = c.printerPrintRoute("current", "cloud")!!
        assertEquals("cloud", route.route)
        assertFalse(route.available("lan"))
        assertEquals("No local address", route.options!![0].reason)
        assertEquals("{\"route\":\"cloud\"}", String(fake.calls[0].request.body!!))
        assertEquals("generic", c.choosePrinterMcp("current", "mcp-3d-printer-server").catalog.defaultDestinationId)
        assertEquals("{\"backend\":\"mcp-3d-printer-server\"}", String(fake.calls[1].request.body!!))
        assertEquals("waiting", c.updatePrinterMcp("mcp-0123456789abcdef").state)
        assertEquals("{}", String(fake.calls[2].request.body!!))
        c.updatePrinterMcp("mcp-0123456789abcdef", fresh = true)
        assertEquals("{\"fresh\":true}", String(fake.calls[3].request.body!!))
        for (attempt in listOf<suspend () -> Unit>({ c.printerPrintRoute("../bad") },
            { c.printerPrintRoute("current", "../cloud") }, { c.choosePrinterMcp("current", "bad") }, { c.updatePrinterMcp("bad") })) {
            try { attempt(); fail("Invalid setting escaped validation") } catch (e: CompanionException) { assertEquals("invalid-request", e.code) }
        }
        assertEquals(4, fake.calls.size)
    }

    @Test fun uploadsSkipWhatTheMacHasAndUseTheCaptureRoute() = runBlocking {
        val project = mapOf("id" to id, "createdAtMs" to 1, "updatedAtMs" to 2, "state" to "new", "photos" to listOf("photo-a.jpg"), "capture" to listOf("0001.jpg"), "passes" to emptyList<Any>())
        val fake = FakeTransport { _, _ -> json(200, mapOf("object" to project)) }
        val c = client(fake)
        val sent = ProjectUploader(c).send(listOf(
            UploadFile(UploadFile.Kind.Photo, "photo-a.jpg", bytes = byteArrayOf(1), type = "image/jpeg"),
            UploadFile(UploadFile.Kind.Photo, "photo b&c.jpg", bytes = byteArrayOf(1), type = "image/jpeg"),
            UploadFile(UploadFile.Kind.Capture, "0001.jpg", bytes = byteArrayOf(1), type = "image/jpeg"),
            UploadFile(UploadFile.Kind.Capture, "0002.jpg", bytes = byteArrayOf(1), type = "image/jpeg"),
        ), id)
        assertEquals(2, sent)
        assertEquals(listOf("https://192.168.68.123:9077/v1/objects/$id",
            "https://192.168.68.123:9077/v1/objects/$id/photos?name=photo%20b%26c.jpg",
            "https://192.168.68.123:9077/v1/objects/$id/capture?name=0002.jpg"), fake.paths)
        assertEquals("image/jpeg", fake.calls[2].request.contentType)
    }

    @Test fun uploadsRetryTransientDropsAndReportCounts() = runBlocking {
        val project = mapOf("id" to id, "createdAtMs" to 1, "updatedAtMs" to 2, "state" to "new", "photos" to emptyList<String>(), "capture" to listOf("0001.jpg"), "passes" to emptyList<Any>())
        var frame2Attempts = 0
        val fake = FakeTransport { request, _ ->
            if (request.method == "GET") return@FakeTransport json(200, mapOf("object" to project))
            if (request.url.contains("name=0002.jpg")) {
                frame2Attempts += 1
                if (frame2Attempts == 1) throw com.scantomake.counterpart.net.TransportException("network")
            }
            json(200, mapOf("object" to project))
        }
        val reported = mutableListOf<Pair<Int, Int>>()
        val sent = ProjectUploader(client(fake)).send(
            listOf(
                UploadFile(UploadFile.Kind.Capture, "0001.jpg", bytes = byteArrayOf(1), type = "image/jpeg"),
                UploadFile(UploadFile.Kind.Capture, "0002.jpg", bytes = byteArrayOf(2), type = "image/jpeg"),
                UploadFile(UploadFile.Kind.Capture, "0003.jpg", bytes = byteArrayOf(3), type = "image/jpeg"),
            ),
            id,
            maxAttempts = 3,
            retryDelayMs = 0L,
            counts = { arrived, total -> reported += arrived to total },
        )
        assertEquals(2, sent)
        assertEquals(2, frame2Attempts)
        assertEquals(listOf(1 to 3, 2 to 3, 3 to 3), reported)
    }

    @Test fun uploadsDoNotRetryNonTransientRefusal() = runBlocking {
        val project = mapOf("id" to id, "createdAtMs" to 1, "updatedAtMs" to 2, "state" to "new", "photos" to emptyList<String>(), "capture" to emptyList<String>(), "passes" to emptyList<Any>())
        var posts = 0
        val fake = FakeTransport { request, _ ->
            if (request.method == "GET") json(200, mapOf("object" to project))
            else {
                posts += 1
                json(409, mapOf("error" to "conflict"))
            }
        }
        try {
            ProjectUploader(client(fake)).send(
                listOf(UploadFile(UploadFile.Kind.Capture, "0001.jpg", bytes = byteArrayOf(1), type = "image/jpeg")),
                id,
                maxAttempts = 3,
                retryDelayMs = 0L,
            )
            fail("expected conflict")
        } catch (e: CompanionException) {
            assertEquals("conflict", e.code)
        }
        assertEquals(1, posts)
    }

    @Test fun startWithoutManifestAndCreateWithKind() = runBlocking {
        val project = mapOf("id" to id, "createdAtMs" to 1, "updatedAtMs" to 2, "state" to "touching-up")
        val fake = FakeTransport { _, _ -> json(200, mapOf("object" to project)) }
        val c = client(fake)
        c.start(id)
        assertEquals("{}", String(fake.calls[0].request.body!!))
        c.create("A mount", "fit")
        assertEquals("""{"instructions":"A mount","kind":"fit"}""", String(fake.calls[1].request.body!!))
        c.create("", "published", "https://makerworld.com/en/models/12345")
        assertEquals("""{"kind":"published","url":"https://makerworld.com/en/models/12345"}""", String(fake.calls[2].request.body!!))
        c.answerAsk(id, bestGuess = true)
        assertEquals("""{"bestGuess":true,"photoNames":[]}""", String(fake.calls[3].request.body!!))
    }
}

class ContractTests {
    private val samples = parseObject(contractFixture("counterpart-v1.json").readText())!!

    @Test fun objectsFromTheCompanionDecode() {
        val objects = parseObject(kitFixture("objects.json").readText())!!["objects"].arr!!.map { Project.decode(it.obj!!)!! }
        assertEquals(8, objects.size)
        assertTrue(objects.any { it.state == Project.State.Ready && it.current != null })
        // Every project has words, whatever its state.
        objects.forEach { ProjectWords(it).line.isNotEmpty().let(::assertTrue) }
        // An unknown state from a newer Mac decodes as unknown instead of dropping the project.
        val newer = Project.decode(parseObject("""{"id":"x","createdAtMs":1,"updatedAtMs":2,"state":"teleporting","passes":"oops"}""")!!)!!
        assertEquals(Project.State.Unknown, newer.state)
        assertTrue(newer.passes.isEmpty())
        assertEquals(ProjectPhase.Unknown, ProjectWords(newer).phase)
    }

    @Test fun sendingToThePrinterShowsTheCompanionsPercentage() {
        // The companion's status while the printer MCP sends the file (counterpart/1 upload progress), as ProjectWords.swift shows it.
        val sending = Project.decode(parseObject("""{"id":"x","createdAtMs":1,"updatedAtMs":2,"state":"printing","progress":"Sending to the printer… 62%"}""")!!)!!
        assertEquals("Sending to the printer… 62%", ProjectWords(sending).status)
    }

    /** New sends how a fit's size is settled as fields; the request is only what the person typed (the shared
     *  fit-fields.json, which the companion and CounterpartKit read too). */
    @Test fun aFitsSizeChoiceIsSentAsFieldsNeverInsideTheRequest() {
        val fixture = com.scantomake.counterpart.core.WireJson.parseToJsonElement(kitFixture("fit-fields.json").readText()).obj!!
        val typed = fixture["typed"].str!!
        val fits = mapOf(
            "lookup" to com.scantomake.counterpart.api.ProjectFit.of("lookup"),
            "measured" to com.scantomake.counterpart.api.ProjectFit.of("measured", listOf(com.scantomake.counterpart.api.ProjectFit.Size("longest", "longest side", 107.0), com.scantomake.counterpart.api.ProjectFit.Size("middle", "middle side", 63.5))),
            "scan" to com.scantomake.counterpart.api.ProjectFit.of("scan"))
        val rows = fixture["cases"].arr!!
        assertEquals(fits.keys.sorted(), rows.map { it.obj!!["name"].str!! }.sorted())
        for (row in rows) {
            val r = row.obj!!
            val body = com.scantomake.counterpart.api.createBody("  $typed\n", "fit", null, fits[r["name"].str])
            assertEquals(r["name"].str, r["create"], body)
            assertEquals(typed, body["instructions"].str)
        }
        assertNull(com.scantomake.counterpart.api.createBody("Copy this.", "copy", null, com.scantomake.counterpart.api.ProjectFit.of("scan"))["fit"])
        assertNull(com.scantomake.counterpart.api.createBody(" ", "fit", null, com.scantomake.counterpart.api.ProjectFit.of("scan"))["fit"])
        assertNull(com.scantomake.counterpart.api.ProjectFit.of("measured"))
        assertNull(com.scantomake.counterpart.api.ProjectFit.of("guess"))
        assertEquals(kotlinx.serialization.json.JsonNull, com.scantomake.counterpart.api.draftBody("Copy this.", "copy", com.scantomake.counterpart.api.ProjectFit.of("scan"))["fit"])
        assertEquals(kotlinx.serialization.json.JsonNull, com.scantomake.counterpart.api.draftBody("A clip.", "fit", null)["fit"])
        assertEquals("scan", com.scantomake.counterpart.api.draftBody("A clip.", "fit", com.scantomake.counterpart.api.ProjectFit.of("scan"))["fit"].obj!!["sizeSource"].str)
    }

    @Test fun newSendsAKindOnlyWhenThePersonChoseOne() {
        // #867: "A replica of …" with nothing chosen sends no kind, so the computer reads the words and makes a copy.
        val chosen = com.scantomake.counterpart.api.chosenNewKind(null, null)
        assertNull(chosen)
        assertNull(com.scantomake.counterpart.api.createBody("A replica of this desk thing", chosen, null, null)["kind"])
        assertNull(com.scantomake.counterpart.api.chosenNewKind("later", null))
        assertEquals("copy", com.scantomake.counterpart.api.chosenNewKind("copy", null))
        assertEquals("fit", com.scantomake.counterpart.api.chosenNewKind("fit", null))
        assertEquals("fit", com.scantomake.counterpart.api.createBody("A belt case", "fit", null, null)["kind"].str)
    }

    @Test fun cappedPassesOfferRetryAndChangesAsTheSwiftDoes() {
        val rows = com.scantomake.counterpart.core.WireJson.parseToJsonElement(kitFixture("capped-projects.json").readText()).arr!!
        assertEquals(8, rows.size)
        for (row in rows) {
            val r = row.obj!!
            val name = r["name"].str
            val expected = Project.decode(r["expected"].obj!!)!!
            val words = ProjectWords(expected)
            if (name?.startsWith("limit-") == true) {
                val reason = mapOf(
                    "limit-inactivity" to "Stopped after 10 minutes without worker activity",
                    "limit-absolute" to "Stopped at the absolute time limit of 2 hours",
                    "limit-tool-calls" to "Stopped at the 120 tool-call limit"
                ).getValue(name)
                assertEquals("$reason. Trying again carries on from where it stopped.", words.status)
                assertFalse(words.line.lowercase().contains("cancelled"))
            }
            val actions = words.actions
            assertEquals(name, r["retry"].toString() == "true", ProjectAction.Retry in actions)
            assertTrue(name, ProjectAction.Correct in actions)
            assertTrue(name, (if (r["checkedPrint"].toString() == "true") ProjectAction.PrintChecked else ProjectAction.Print) in actions)
        }
    }

    @Test fun everyEventSampleDecodes() {
        val events = samples["events"].arr!!.mapNotNull { it.obj?.let(CounterpartEvent::decode) }
        assertEquals(samples["events"].arr!!.size, events.size)
        assertTrue(events.any { it.type == "print.milestone" })
        val macEvents = samples["macEvents"].arr!!.mapNotNull { it.obj?.let(CounterpartEvent::decode) }
        assertEquals(samples["macEvents"].arr!!.size, macEvents.size)
        assertTrue(macEvents.all { it.projectId == null })
        val page = EventsPage.decode(samples["eventsPage"].obj!!)!!
        assertEquals(page.events.last().seq, page.next)
        assertTrue(EventsPage.decode(samples["eventsPageTruncated"].obj!!)!!.needsResync)
        assertTrue(EventsPage.decode(samples["eventsPageReset"].obj!!)!!.needsResync)
        // One unreadable event never costs the page.
        val mixed = EventsPage.decode(parseObject("""{"events":[{"seq":"x"},${samples["events"].arr!![0]}],"next":1,"latest":1}""")!!)!!
        assertEquals(1, mixed.events.size)
    }

    @Test fun liveDestinationsAndStatusesDecode() {
        val live: PrintLive = WireJson.decodeFromJsonElement(samples["printLive"]!!)
        assertTrue(live.state.isNotEmpty())
        val destinations = samples["destinations"].arr!!.map { WireJson.decodeFromJsonElement<PrinterDestination>(it) }
        assertTrue(destinations.isNotEmpty())
        assertEquals(samples["destinations"].arr!!.map { it.obj!!["id"].str }, destinations.map { it.id })
        samples["statuses"].arr!!.forEach { s ->
            val phase = s.obj!!["phase"].str
            assertTrue("every status phase is known: $phase", ProjectPhase.of(phase) != null)
        }
    }
}

class WordsTests {
    private fun project(json: String) = Project.decode(parseObject("""{"id":"0b6f0f43-7c35-4b8a-9a3c-8f0b4c4b2a11","createdAtMs":1,"updatedAtMs":2,"photos":[],"passes":[],$json}""")!!)!!

    @Test fun sizesTimesAndGrams() {
        assertEquals("48 × 50 × 54 mm", Format.size(listOf(48.2, 49.6, 54.0)))
        assertEquals("45 s", Format.duration(45.0))
        assertEquals("38 min", Format.duration(38 * 60.0))
        assertEquals("1 h 12 m", Format.duration(72 * 60.0))
        assertEquals("3 h", Format.duration(180 * 60.0))
        assertEquals("less than a minute", Format.about(20.0))
        assertEquals("4.5 g", Format.grams(4.5))
        assertEquals("22 g", Format.grams(22.4))
        assertEquals("42%", Format.percent(42.9))
    }

    // The connect screens say "connect", never "pair" (docs/design/messaging.md).
    @Test fun noConnectMessageSaysPair() {
        for (code in com.scantomake.counterpart.pairing.PairingException.Code.entries) {
            val words = com.scantomake.counterpart.pairing.PairingWords.message(code)
            assertTrue("$code: $words", !words.contains("pair", ignoreCase = true))
        }
        val fallback = com.scantomake.counterpart.pairing.PairingWords.failure(RuntimeException("x"))
        assertTrue(fallback, !fallback.contains("pair", ignoreCase = true))
    }

    @Test fun phasesAndActions() {
        assertEquals(ProjectPhase.Draft, ProjectWords(project(""""state":"new"""")).phase)
        assertEquals(ProjectPhase.Sending, ProjectWords(project(""""state":"new""""), sending = true).phase)
        val local = ProjectWords(project(""""state":"new""""), localScan = true)
        assertEquals("Scan saved on this phone. Send it to your computer to begin.", local.status)
        assertEquals(listOf(ProjectAction.FinishSending), local.actions)
        val ready = ProjectWords(project(""""state":"ready","current":{"model":"m.stl","renders":[],"sizeMm":[10,20,30]}"""))
        assertEquals(ProjectPhase.Ready, ready.phase)
        assertEquals("Ready to print · 10 × 20 × 30 mm", ready.line)
        assertEquals(listOf(ProjectAction.Print, ProjectAction.Correct), ready.actions)
        val printing = project(""""state":"printing","print":{"bundleId":"b","printId":"p","live":{"state":"printing","job":{"name":"j","progress":42,"remainingSec":2280}}}""")
        assertEquals("Printing on P1S · 42% · 38 min left", ProjectWords(printing, printerName = "P1S").line)
        val done = project(""""state":"printed","current":{"model":"m.stl","renders":[]},"print":{"bundleId":"b","monitor":{"phase":"ended","endState":"done"}}""")
        assertTrue(ProjectAction.ItWorks in ProjectWords(done).actions)
        val sentOnly = project(""""state":"printed","print":{"bundleId":"b"}""")
        assertEquals(ProjectPhase.Sent, ProjectWords(sentOnly).phase)
        val mac = project(""""state":"touching-up","status":{"phase":"working","text":"Your Mac is working · Designing it","symbol":"x","tint":"blue"}""")
        assertEquals("Your Mac is working · Designing it", ProjectWords(mac).line)
        assertEquals("A hook for my stroller handle", ProjectWords.title(project(""""state":"new","instructions":"A hook for my stroller handle. It is 3 cm wide."""")))
    }

    @Test fun publishedLinksAndHeaderEncoding() {
        assertEquals("https://makerworld.com/en/models/12345", PublishedModelLink.find("Print this https://makerworld.com/en/models/12345."))
        assertEquals("https://www.printables.com/model/1-hook", PublishedModelLink.find("https://www.printables.com/model/1-hook"))
        assertNull(PublishedModelLink.find("see https://example.com/thing"))
        assertEquals("https://example.com/files/hook.3mf", PublishedModelLink.find("https://example.com/files/hook.3mf"))
        assertEquals("David%E2%80%99s%20Pixel", encodeURIComponent("David’s Pixel"))
    }

    @Test fun printConfirmationAnswers() {
        val c: com.scantomake.counterpart.api.PrintConfirmation = WireJson.decodeFromJsonElement(parseObject("""{"id":"c1","message":"Is the plate clear?","expiresAtMs":9999999999999,"supported":true,
            "fields":[{"name":"clear","title":"Plate clear","required":true},{"name":"speed","title":"Speed","type":"string","enum":["a","b"],"enumNames":["Slow","Fast"],"default":"a"}]}""")!!)
        val now = System.currentTimeMillis()
        assertFalse("a required switch starts off", c.canAccept(emptyMap(), now))
        assertTrue(c.canAccept(mapOf("clear" to JsonPrimitive(true)), now))
        val body = c.response("accept", mapOf("clear" to JsonPrimitive(true)), now)!!
        assertEquals("""{"confirmationId":"c1","answer":{"action":"accept","content":{"clear":true,"speed":"a"}}}""", body.toString())
        assertEquals("""{"confirmationId":"c1","answer":{"action":"cancel"}}""", c.response("cancel", emptyMap(), now).toString())
        assertEquals("Fast", c.fields[1].displayName("b"))
    }
}

/** Codex on #392: a found folder's missing model is the MCP's own declared model setting, never a variable name the app knows. */
class PrinterCandidateModelTests {
    private fun options(modelEnv: String) = com.scantomake.counterpart.api.PrinterSetupOptions(types = listOf(
        com.scantomake.counterpart.api.PrinterSetupOptions.PrinterType("bambu", "Bambu Lab", listOf("bambu-printer-mcp"), serial = true,
            fields = listOf(com.scantomake.counterpart.api.PrinterSetupOptions.Field("model", modelEnv, "Model", required = true)))))
    private fun candidate(missing: List<String>, fill: Map<String, String> = emptyMap()) = com.scantomake.counterpart.api.PrinterCandidate(
        "folder:/x", "folder", "P1S", "bambu-printer-mcp", "bambu", folder = "/x", missing = missing, fill = fill)

    @org.junit.Test fun theModelSettingIsWhateverTheMcpDeclares() {
        val renamed = options("PRINTER_MODEL")
        org.junit.Assert.assertTrue("the MCP's own name asks for a model", candidate(listOf("PRINTER_MODEL")).needsModel(renamed))
        org.junit.Assert.assertFalse("a name the MCP doesn't declare isn't its model", candidate(listOf("BAMBU_MODEL")).needsModel(renamed))
        org.junit.Assert.assertFalse("Counterpart filled it", candidate(listOf("PRINTER_MODEL"), mapOf("PRINTER_MODEL" to "p1s")).needsModel(renamed))
        org.junit.Assert.assertEquals("p1s", candidate(listOf("PRINTER_MODEL"), mapOf("PRINTER_MODEL" to "p1s")).filledModel(renamed))
        org.junit.Assert.assertFalse("another missing setting isn't a model", candidate(listOf("PRINTER_HOST")).needsModel(renamed))
        org.junit.Assert.assertFalse("no fields from the MCP: no guess", candidate(listOf("PRINTER_MODEL")).needsModel(null))
    }
}

/** Codex on #392: a model the serial named follows a corrected serial; a model the person chose stays. */
class PrinterFormSerialTests {
    private val options = com.scantomake.counterpart.api.PrinterSetupOptions(
        types = listOf(com.scantomake.counterpart.api.PrinterSetupOptions.PrinterType("bambu", "Bambu Lab", listOf("bambu-printer-mcp"), serial = true)),
        models = mapOf("bambu-printer-mcp" to listOf(com.scantomake.counterpart.api.PrinterSetupOptions.Choice("p1s", "P1S"), com.scantomake.counterpart.api.PrinterSetupOptions.Choice("p1p", "P1P"))),
        serialModels = mapOf("01P" to "p1s", "01S" to "p1p"))

    @org.junit.Test fun aCorrectedSerialPicksItsModelAgain() {
        var form = com.scantomake.counterpart.api.PrinterForm(backend = "bambu-printer-mcp", printerType = "bambu").withSerial("01P00A", options)
        org.junit.Assert.assertEquals("p1s", form.model)
        form = form.withSerial("01S00A", options)
        org.junit.Assert.assertEquals("the corrected serial names another model", "p1p", form.model)
        form = form.withSerial("XYZ", options)
        org.junit.Assert.assertNull("a serial the MCP doesn't know leaves the model to choose", form.model)
    }

    @org.junit.Test fun aModelThePersonChoseStays() {
        val form = com.scantomake.counterpart.api.PrinterForm(backend = "bambu-printer-mcp", printerType = "bambu", model = "p1p").withSerial("01P00A", options)
        org.junit.Assert.assertEquals("p1p", form.model)
    }

    @org.junit.Test fun discoveryLabelsComeFromTheCompanion() {
        val printer = com.scantomake.counterpart.api.PrinterDestination("maker", "Maker", backend = "a-new-mcp", mcpLabel = "Workshop service")
        org.junit.Assert.assertEquals("Workshop service", printer.via)
        org.junit.Assert.assertEquals("a-new-mcp", printer.copy(mcpLabel = null).via)
        val found = com.scantomake.counterpart.api.PrinterDiscovery(labels = mapOf("mcp-3d-printer-server" to "mcp-3D-printer-server"))
        org.junit.Assert.assertEquals("mcp-3D-printer-server", found.label("mcp-3d-printer-server"))
        org.junit.Assert.assertEquals("an MCP the companion didn't name keeps its own name", "some-new-mcp", found.label("some-new-mcp"))
    }
}

/** The form sends what the chosen kind's MCP declares, known only by its fields' roles: nothing keys on a kind called "bambu". */
class PrinterFormFieldsTests {
    private fun field(name: String, env: String, label: String, required: Boolean) = com.scantomake.counterpart.api.PrinterSetupOptions.Field(name, env, label, required = required)
    private val octoprint = com.scantomake.counterpart.api.PrinterSetupOptions.PrinterType("octoprint", "OctoPrint", listOf("mcp-3d-printer-server"),
        fields = listOf(field("host", "PRINTER_HOST", "Address", true), field("port", "PRINTER_PORT", "Port", false), field("secret", "API_KEY", "API key", true)))
    private val acme = com.scantomake.counterpart.api.PrinterSetupOptions.PrinterType("acme", "Acme", listOf("mcp-3d-printer-server"), serial = true,
        fields = listOf(field("host", "PRINTER_HOST", "Address", true), field("serial", "ACME_SN", "Serial", true), field("model", "ACME_KIND", "Kind", true)))

    @org.junit.Test fun eachKindSendsOnlyItsOwnFields() {
        val typed = com.scantomake.counterpart.api.PrinterForm(backend = "mcp-3d-printer-server", printerType = "octoprint", host = "octopi.local", port = "80", serial = "ignored", model = "p1s")
        val octo = typed.keepFields(octoprint).json().mapValues { (it.value as kotlinx.serialization.json.JsonPrimitive).content }
        org.junit.Assert.assertEquals(mapOf("backend" to "mcp-3d-printer-server", "printerType" to "octoprint", "host" to "octopi.local", "port" to "80"), octo)
        val other = typed.copy(printerType = "acme", serial = "", model = null).keepFields(acme)
        org.junit.Assert.assertEquals("its required fields, in its MCP's words and order", listOf("Serial", "Kind"), other.lacks(acme).map { it.label })
        val sent = other.copy(serial = " sn-1 ", model = "k2").json().mapValues { (it.value as kotlinx.serialization.json.JsonPrimitive).content }
        org.junit.Assert.assertEquals(mapOf("backend" to "mcp-3d-printer-server", "printerType" to "acme", "host" to "octopi.local", "serial" to "sn-1", "model" to "k2"), sent)
        org.junit.Assert.assertEquals("unknown fields: kept", typed, typed.keepFields(null))
        org.junit.Assert.assertEquals("", com.scantomake.counterpart.api.PrinterForm().printerType)
    }
}

/** #389's address field on Android: a web address only where the MCP's host field takes one (mcp-3D 1.2.55: OctoPrint). */
class PrinterAddressFieldTests {
    @org.junit.Test fun aWebAddressOnlyWhereTheMcpTakesOne() {
        val answers = com.scantomake.counterpart.core.WireJson.parseToJsonElement(contractFixture("printer-setup-phone.json").readText()).jsonObject
        val options = com.scantomake.counterpart.core.WireJson.decodeFromJsonElement<com.scantomake.counterpart.api.PrinterDiscovery>(answers["discover"]!!).options
        val octo = com.scantomake.counterpart.api.addressField(options, "octoprint")
        org.junit.Assert.assertTrue(octo.url)
        org.junit.Assert.assertTrue(octo.prompt.contains("https://"))
        org.junit.Assert.assertFalse(com.scantomake.counterpart.api.addressField(options, "bambu").url)
        org.junit.Assert.assertFalse(com.scantomake.counterpart.api.addressField(options, "bambu").prompt.contains("https://"))
    }
}

/**
 * H3C-era parity on Android: the spare filament library (`/v1/filaments`), Print Together (`POST /v1/objects/plate`),
 * the printer's `plateLayout`/`plateFilamentLimit`, offline printers and late replies in the print sheet.
 */
class H3cParityClientTests {
    private val id = "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a01"
    private val spool = "0d8f8e2a-5b7c-4f3e-9a1d-2c3b4a5d6e7f"

    private fun client(fake: FakeTransport, record: com.scantomake.counterpart.pairing.PairingRecord = v2Record()): CompanionClient {
        val store = PairingStore(MemoryStore())
        store.save(record, false)
        return CompanionClient(PairingClient(store, fake), fake, "Pixel 8", null, File(System.getProperty("java.io.tmpdir"), "cp-h3c-${System.nanoTime()}"))
    }

    private fun project(id: String, state: String = "ready", model: String? = "current/part.stl", updated: Long = 2, extra: String = "") =
        requireNotNull(Project.decode(WireJson.parseToJsonElement(
            """{"id":"$id","title":"Part $id","state":"$state","createdAtMs":1,"updatedAtMs":$updated${model?.let { ",\"current\":{\"model\":\"$it\"}" } ?: ""}$extra}""").jsonObject))

    @Test fun libraryAndPlateRoutesUseTheCompanionsScopes() {
        assertEquals("projects:read", CompanionClient.scope("GET", "/v1/filaments"))
        assertEquals("projects:write", CompanionClient.scope("POST", "/v1/filaments"))
        assertEquals("projects:write", CompanionClient.scope("PUT", "/v1/filaments"))
        assertEquals("projects:write", CompanionClient.scope("DELETE", "/v1/filaments/$spool"))
        assertNull(CompanionClient.scope("DELETE", "/v1/filaments/../settings"))
        assertNull(CompanionClient.scope("DELETE", "/v1/filaments"))
        assertEquals("captures:import", CompanionClient.scope("POST", "/v1/objects/plate"))
        assertNull(CompanionClient.scope("GET", "/v1/objects/plate"))
    }

    @Test fun labelScanNormalizesGalleryTypesBeforeUpload() = runBlocking {
        for ((source, expected) in listOf("image/heif" to "image/heic", "image/jpg" to "image/jpeg", "IMAGE/PNG" to "image/png")) {
            val fake = FakeTransport { request, _ ->
                assertEquals(expected, request.contentType)
                HttpReply(200, kitFixture("filament-photo.json").readBytes())
            }
            client(fake).identifyFilament(byteArrayOf(1, 2, 3), source)
        }
    }

    @Test fun labelScanPostsPhotoAndPrefillsANewProfile() = runBlocking {
        val bytes = byteArrayOf(-1, -40, -1)
        val fake = FakeTransport { request, _ ->
            assertTrue(request.url.endsWith("/v1/filaments/identify?destinationId=h3c"))
            assertTrue(bytes.contentEquals(request.body))
            HttpReply(200, kitFixture("filament-photo.json").readBytes())
        }
        assertEquals("projects:write", CompanionClient.scope("POST", "/v1/filaments/identify"))
        val scan = client(fake).identifyFilament(bytes, "image/jpeg", "h3c")
        assertEquals("Silk", scan.draft.finish)
        assertEquals("Generic PLA Silk", scan.draft.basePreset)
        assertEquals(215, scan.draft.settings.nozzleTemp)
        assertEquals(true, scan.draft.settings.wipe)
        assertNull(scan.draft.id)
        assertEquals("Check the plate temperature.", scan.warnings.single())
    }

    @Test fun slicerLibraryRoutesAndBothSlotScopes() = runBlocking {
        val printer = "/v1/objects/printers/h3c"
        assertEquals("projects:read", CompanionClient.scope("GET", "/v1/filaments/presets"))
        assertEquals("projects:write", CompanionClient.scope("POST", "/v1/filaments/import"))
        assertEquals("printer-handoff:use", CompanionClient.scope("GET", "$printer/filaments"))
        assertEquals("projects:write", CompanionClient.scope("POST", "$printer/slot"))
        assertNull(CompanionClient.scope("POST", "/v1/objects/printers/../slot"))
        val fake = FakeTransport { request, _ ->
            val reply = when (request.url.substringAfter(":9077").substringBefore("?")) {
                "/v1/filaments/presets" -> """{"slicer":"studio","model":"h3c","nozzleDiameter":"0.4",
                    "fallbackDefaults":{"PLA":{"nozzleTemp":212}},
                    "presets":[{"id":"Teal","displayName":"Teal PETG","vendor":"Brand","material":"PETG",
                    "source":"user","defaultColour":"#77EDD780","defaultOpacity":"translucent","filamentId":"G01",
                    "settings":{"nozzleTemp":248,"bedTempTextured":72,"maxVolumetricSpeed":6,"wipe":true,"zHop":0.4,"fanMinSpeed":10}}]}"""
                "/v1/filaments/import" -> """{"imported":1,"spools":[{"id":"$spool","material":"PETG","colour":"#77EDD780"}]}"""
                "/v1/filaments" -> """{"spools":[]}"""
                "$printer/filaments" -> """{"unavailable":[{"slot":248,"label":"8-Ext","feed":"external","destinationId":"h3c","reason":"Empty","opacity":"clear"}]}"""
                "$printer/slot" -> """{"result":{"applied":true},"spools":{"filaments":[]}}"""
                else -> error(request.url)
            }
            HttpReply(200, reply.toByteArray())
        }
        val c = client(fake)
        val data = c.filamentPresets("h3c", "PETG", "teal & blue")
        assertTrue(fake.calls.single().request.url.endsWith("?destinationId=h3c&material=PETG&query=teal%20%26%20blue"))
        assertEquals(212, data.fallbackDefaults["PLA"]?.nozzleTemp)
        val form = SpareFilamentForm().applyPreset(data.presets.single()).copy(finish = "Satin", notes = "Try slowly")
        assertEquals("248°C / 72°C · 6 mm³/s", form.settings.summary)
        assertEquals("Brand", form.vendor)
        assertEquals("Teal", form.basePreset)
        assertEquals("G01", form.filamentId)
        assertEquals("slicer-import", form.source)
        assertEquals(FilamentOpacity.TRANSLUCENT, form.opacity)
        assertEquals("#77EDD780", form.hex)
        c.saveSpareFilament(form)
        val saved = WireJson.decodeFromJsonElement<SpareFilament>(JsonObject(
            WireJson.parseToJsonElement(String(fake.calls.last().request.body!!)).jsonObject + ("id" to JsonPrimitive(spool))))
        assertEquals(form.copy(id = spool), SpareFilamentForm.editing(saved))
        assertEquals(1, c.importFilamentPresets("h3c", listOf("Teal")).imported)
        assertEquals("""{"destinationId":"h3c","presetIds":["Teal"]}""", String(fake.calls.last().request.body!!))
        val blocked = c.printerFilaments("h3c").unavailable.single()
        assertTrue(blocked.isExternal)
        assertEquals(FilamentOpacity.CLEAR, blocked.resolvedOpacity)
        assertNull(blocked.libraryFilamentId)
        val withLib = WireJson.decodeFromString<PrinterFilament>(
            """{"slot":2,"colour":"#111111","material":"PLA Matte","name":"PLA Matte Black","filamentId":"GFA01","destinationId":"h3c","label":"AMS-3H 2","feed":"ams","libraryFilamentId":"$spool"}"""
        )
        val withoutLib = WireJson.decodeFromString<PrinterFilament>(
            """{"slot":2,"colour":"#111111","material":"PLA Matte","name":"PLA Matte Black","filamentId":"GFA01","destinationId":"h3c","label":"AMS-3H 2","feed":"ams"}"""
        )
        assertEquals(spool, withLib.libraryFilamentId)
        assertNull(withoutLib.libraryFilamentId)
        assertTrue(withLib.isSameSpool(withoutLib))
        assertFalse(withLib.toJson().containsKey("libraryFilamentId"))
        val resumedSingle = WireJson.decodeFromString<LoadedSpools>(
            """{"filaments":[],"resume":{"quality":"fine","strength":"strong","copies":3,"pauseBeforeLayers":[12,4],"libraryFilamentId":"$spool"}}"""
        )
        assertEquals("fine", resumedSingle.resume?.quality)
        assertEquals("strong", resumedSingle.resume?.strength)
        assertEquals(3, resumedSingle.resume?.copies)
        assertEquals(listOf(12, 4), resumedSingle.resume?.pauseBeforeLayers)
        assertEquals(spool, resumedSingle.resume?.libraryFilamentId)
        val resumedMulti = WireJson.decodeFromString<ColourMapping>(
            """{"filaments":[],"trays":[],"resume":{"quality":"draft","strength":"max","copies":2,"libraryFilamentIds":[null,"$spool"]}}"""
        )
        assertEquals(listOf(null, spool), resumedMulti.resume?.libraryFilamentIds)
        val olderMenu = WireJson.decodeFromString<LoadedSpools>("""{"filaments":[]}""")
        assertNull(olderMenu.resume)
        assertTrue(c.setPrinterSlot("h3c", 32, 1, libraryFilamentId = spool).spools!!.filaments.isEmpty())
        assertEquals("""{"amsId":32,"trayId":1,"libraryFilamentId":"$spool"}""", String(fake.calls.last().request.body!!))
        c.setPrinterSlot("h3c", external = true, nozzle = "main", clear = true)
        assertEquals("""{"external":true,"nozzle":"main","clear":true}""", String(fake.calls.last().request.body!!))
        for (missing in listOf("printer-handoff:use", "projects:write")) {
            val limited = v2Record().with("scopes", com.scantomake.counterpart.core.toJson(SCOPES - missing))
            try { client(fake, limited).setPrinterSlot("h3c", external = true, clear = true); fail() }
            catch (e: CompanionException) { assertEquals("scope-denied", e.code) }
        }
        assertEquals(6, fake.calls.size)
    }

    @Test fun opacitySettingsAndPolymerCompatibility() {
        assertEquals(FilamentOpacity.CLEAR, FilamentOpacity.infer("#00000000"))
        assertEquals(FilamentOpacity.TRANSLUCENT, FilamentOpacity.infer("#12345680"))
        assertEquals(FilamentOpacity.OPAQUE, FilamentOpacity.infer("#123456FF"))
        assertEquals(FilamentOpacity.TRANSLUCENT, FilamentOpacity.infer(null, "Translucent Teal"))
        assertEquals(FilamentOpacity.CLEAR, FilamentOpacity.infer(null, "Transparent PETG"))
        val form = SpareFilamentForm(material = "PETG", colour = "ab0080", opacity = FilamentOpacity.TRANSLUCENT)
        assertEquals("#AB008080", form.hex)
        assertEquals("#AB008055", form.copy(colour = "#ab008055").hex)
        assertEquals("#00000000", form.copy(opacity = FilamentOpacity.CLEAR).hex)
        for (bad in listOf(FilamentSlicerSettings(nozzleTempMin = 250, nozzleTempMax = 240),
            FilamentSlicerSettings(nozzleTempInitial = 250, nozzleTempMax = 240),
            FilamentSlicerSettings(fanMinSpeed = 70, fanMaxSpeed = 60))) assertTrue(form.copy(settings = bad).problem != null)
        assertNull(form.copy(settings = FilamentSlicerSettings(fanMinSpeed = 50, fanMaxSpeed = 50)).problem)
        val petg = SpareFilament(spool, "PETG Translucent", "#77EDD780")
        assertTrue(petg.compatibleWith("petg"))
        assertTrue(petg.compatibleWith("PET-G"))
        assertTrue(SpareFilament(spool, "PET-G Translucent", "#FFFFFF80").compatibleWith("PETG"))
        assertTrue(SpareFilament(spool, "PET-G CF", "#222222").compatibleWith("PETG-CF"))
        assertFalse(SpareFilament(spool, "PET-GF", "#222222").compatibleWith("PETG"))
        assertTrue(petg.compatibleWith(null))
        assertFalse(petg.compatibleWith("PETG-CF"))
        assertFalse(petg.compatibleWith("PLA"))
    }

    @Test fun printerServiceCanAddAndExcludeLibraryProfiles() {
        val feeds = WireJson.decodeFromJsonElement<List<PrinterFilament>>(
            WireJson.parseToJsonElement(contractFixture("filament-profile-ids.json").readText()))
        val item = SpareFilament("6e205402-96f2-4492-89b8-aa05603b5913", "PA612-CF", "#202020")
        assertTrue(item.compatibleWith(feeds[0].material, feeds[0].compatibleLibraryIds))
        assertTrue(feeds[0].isSameSpool(feeds[0].copy(compatibleLibraryIds = emptyList())))
        assertTrue(feeds[0].isSameSpool(feeds[0].copy(compatibleLibraryIds = null)))
        assertFalse(feeds[0].isSameSpool(feeds[0].copy(material = "PA-GF")))
        assertFalse(item.copy(material = "PP-CF").compatibleWith(feeds[1].material, feeds[1].compatibleLibraryIds))
        assertTrue(item.copy(material = "PLA").compatibleWith(feeds[2].material, feeds[2].compatibleLibraryIds))
    }

    @Test fun profilesUseTheSameIdsForEstimatesAndPrints() {
        val tray = PrinterFilament(248, "#00000000", "PLA", "Clear", "G", "h3c", feed = "external", opacity = FilamentOpacity.CLEAR)
        val single = PrintChoice(PrintColour.Tray(tray), libraryFilamentId = spool)
        val multi = PrintChoice(spools = listOf(tray, tray), libraryFilamentIds = listOf(null, spool))
        for (body in listOf(single.body, single.estimateBody("h3c"))) {
            assertEquals(spool, body["libraryFilamentId"].str)
            assertEquals("clear", body["filament"].obj?.get("opacity").str)
        }
        for (body in listOf(multi.body, multi.estimateBody("h3c")))
            assertEquals("""[null,"$spool"]""", body["libraryFilamentIds"].toString())
        assertNull(multi.copy(libraryFilamentIds = listOf(null, null)).body["libraryFilamentIds"])
    }

    @Test fun homePlateDoesNotAnchorToOfflineDefaultOrAnyProject() {
        val caps = setOf("makePlate")
        val offline = PrinterDestination("one", "First", state = "offline", capabilities = PrinterDestination.Capabilities(plateLayout = true))
        val ready = offline.copy(id = "two", state = "ready")
        val catalog = PrinterCatalog(listOf(offline, ready), offline.id)
        val library = listOf(project(id), project(spool), project("other", model = "current/a.3mf"))
        val plan = requireNotNull(PlatePlan.fromHome(caps, catalog, library, emptySet()))
        assertEquals(ready, plan.printer)
        assertTrue(plan.selected.isEmpty())
        assertEquals(listOf(id, spool, "other"), plan.projects.map { it.id })
        assertTrue(plan.toggle(spool).toggle(id).canCreate)
        assertTrue(plan.addCopy("other").addCopy("other").canCreate)
        assertFalse(plan.toggle(spool).toggle(id).copy(printer = offline).canCreate)
        assertNull(PlatePlan.fromHome(emptySet(), catalog, library, emptySet()))
        requireNotNull(PlatePlan.fromHome(caps, catalog, listOf(project(id)), emptySet()))
        assertNull(PlatePlan.fromHome(caps, catalog, library, setOf(id, spool, "other")))
        assertNull(PlatePlan.fromHome(caps, PrinterCatalog(), library, emptySet()))
    }

    @Test fun releaseNotesOnlyOnIdleUpgrades() {
        assertFalse(shouldShowWhatsNew(null, 1, updated = false, idle = true))
        assertTrue(shouldShowWhatsNew(null, 2, updated = true, idle = true))
        assertFalse(shouldShowWhatsNew(1, 2, updated = true, idle = false))
        assertTrue(shouldShowWhatsNew(1, 2, updated = true, idle = true))
        assertFalse(shouldShowWhatsNew(2, 2, updated = true, idle = true))
        assertFalse(shouldShowWhatsNew(3, 2, updated = true, idle = true))
    }

    @Test fun theFilamentLibraryReadsAddsEditsAndRemovesSpools() = runBlocking {
        val walnut = mapOf("id" to spool, "material" to "PLA Wood", "colour" to "#7C4F35", "name" to "Walnut")
        val black = mapOf("id" to "1d8f8e2a-5b7c-4f3e-9a1d-2c3b4a5d6e7f", "material" to "PETG", "colour" to "#000000")
        val fake = FakeTransport { request, _ ->
            when (request.method) {
                "GET" -> json(200, mapOf("spools" to listOf(walnut)))
                "POST" -> json(200, mapOf("spools" to listOf(walnut, black)))
                "DELETE" -> json(200, mapOf("spools" to listOf(black)))
                else -> json(405, mapOf("error" to mapOf("code" to "method-not-allowed")))
            }
        }
        val c = client(fake)
        val read = c.spareFilaments()
        assertEquals(listOf(com.scantomake.counterpart.api.SpareFilament(spool, "PLA Wood", "#7C4F35", "Walnut")), read)
        assertEquals("Walnut", read[0].title)
        assertEquals("https://192.168.68.123:9077/v1/filaments", fake.calls[0].request.url)

        // Added: trimmed, upper-case hex, a blank name left out, no id.
        val added = c.saveSpareFilament(com.scantomake.counterpart.api.SpareFilamentForm(material = "  PETG ", colour = "000000", name = "   "))
        assertEquals(2, added.size)
        assertNull(added[1].name)
        assertEquals("""{"material":"PETG","colour":"#000000","opacity":"opaque","source":"manual"}""", String(fake.calls[1].request.body!!))
        assertEquals("POST", fake.calls[1].request.method)
        // Edited: the spool's id goes with it.
        c.saveSpareFilament(com.scantomake.counterpart.api.SpareFilamentForm.editing(read[0]).copy(colour = "#a0522d"))
        assertEquals("""{"id":"$spool","material":"PLA Wood","colour":"#A0522D","name":"Walnut","opacity":"opaque","source":"manual"}""", String(fake.calls[2].request.body!!))

        val removed = c.removeSpareFilament(spool)
        assertEquals("https://192.168.68.123:9077/v1/filaments/$spool", fake.calls[3].request.url)
        assertEquals("DELETE", fake.calls[3].request.method)
        assertEquals(listOf("PETG"), removed.map { it.material })

        // Nothing that the companion would refuse leaves the phone.
        try { c.removeSpareFilament("../settings"); fail() } catch (e: CompanionException) { assertEquals("invalid-request", e.code) }
        try { c.saveSpareFilament(com.scantomake.counterpart.api.SpareFilamentForm(material = "", colour = "#FFFFFF")); fail() }
        catch (e: CompanionException) { assertEquals("Enter the material printed on the spool.", e.message) }
        assertEquals(4, fake.calls.size)
    }

    @Test fun aSpareSpoolIsCheckedAsTheCompanionChecksIt() {
        val ok = com.scantomake.counterpart.api.SpareFilamentForm(material = "PLA Basic", colour = "#ff8800")
        assertNull(ok.problem)
        assertEquals("#FF8800", ok.hex)
        assertEquals("Use up to 48 characters for the material.", ok.copy(material = "x".repeat(49)).problem)
        assertNull(ok.copy(material = "x".repeat(48)).problem)
        assertEquals("Choose a color or enter six hex digits, such as #7C4F35.", ok.copy(colour = "#FF88").problem)
        assertEquals("Choose a color or enter six hex digits, such as #7C4F35.", ok.copy(colour = "#GG8800").problem)
        assertEquals("Use up to 80 characters for the name.", ok.copy(name = "n".repeat(81)).problem)
        assertNull(ok.copy(name = "n".repeat(80)).problem)
        assertEquals("Enter each label on one line using visible characters.", ok.copy(material = "PLA\nWood").problem)
        assertEquals("Enter each label on one line using visible characters.", ok.copy(name = "Wal\u200Bnut").problem)
        assertEquals("Enter each label on one line using visible characters.", ok.copy(name = "Wal\u2028nut").problem)
        // A full library takes no new spool, but an existing one can still be edited.
        assertEquals("Your library holds up to 256 spools. Remove an old spool before adding another.", ok.problem(256))
        assertNull(ok.problem(255))
        assertNull(ok.copy(id = spool).problem(256))
        // Search covers material, colour and name.
        val walnut = com.scantomake.counterpart.api.SpareFilament(spool, "PLA Wood", "#7C4F35", "Walnut")
        assertTrue(walnut.matches("wood")); assertTrue(walnut.matches("7c4f")); assertTrue(walnut.matches("WALNUT")); assertTrue(walnut.matches(" "))
        assertFalse(walnut.matches("PETG"))
    }

    @Test fun anOlderCompanionWithoutTheLibraryOrPlateAsksForAnUpdate() = runBlocking {
        val old = client(FakeTransport { _, _ -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "Not found"))) })
        try { old.spareFilaments(); fail() } catch (e: CompanionException) { assertTrue(e.isUnsupported) }
        try { old.makePlate("h3c", listOf(com.scantomake.counterpart.api.PlateLayoutItem(id, 2, 1))); fail() } catch (e: CompanionException) { assertTrue(e.isUnsupported) }
        // The companion's own words for a refused plate (its InvalidStateError) are shown as they are.
        val refused = client(FakeTransport { _, _ -> json(409, mapOf("error" to mapOf("code" to "invalid-state", "message" to "This printer cannot arrange projects on one plate."))) })
        try { refused.makePlate("h3c", listOf(com.scantomake.counterpart.api.PlateLayoutItem(id, 2, 1))); fail() }
        catch (e: CompanionException) { assertEquals("This printer cannot arrange projects on one plate.", e.message) }
    }

    @Test fun printTogetherSendsEachProjectWithItsColourGroupAndWaitsForTheCompanion() = runBlocking {
        val plate = "7a1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a99"
        val fake = FakeTransport { _, _ -> HttpReply(201, """{"object":{"id":"$plate","title":"Clip + Hook","state":"ready","createdAtMs":5,"updatedAtMs":6,
            "current":{"model":"current/plate.3mf","renders":[],"arrangedPlate":true}}}""".toByteArray()) }
        val c = client(fake)
        val other = "8b1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a02"
        val made = c.makePlate("h3c", listOf(com.scantomake.counterpart.api.PlateLayoutItem(id, 1734970000000, 1),
            com.scantomake.counterpart.api.PlateLayoutItem(other, 1734970000001, 1)))
        assertEquals(plate, made.id)
        assertEquals("current/plate.3mf", made.current?.model)
        val request = fake.calls.single().request
        assertEquals("https://192.168.68.123:9077/v1/objects/plate", request.url)
        assertEquals("POST", request.method)
        assertEquals(CompanionClient.PLATE_TIMEOUT_MS, request.timeoutMs)
        assertEquals("""{"destinationId":"h3c","items":[{"id":"$id","updatedAtMs":1734970000000,"filament":1},{"id":"$other","updatedAtMs":1734970000001,"filament":1}]}""",
            String(request.body!!))
        // Making a plate prints too: a pairing without printing never sends it.
        val noPrinting = v2Record().with("scopes", com.scantomake.counterpart.core.toJson(listOf("generation:health", "projects:read", "captures:import")))
        val silent = FakeTransport { _, _ -> fail("no request"); json(200, emptyMap<String, Any>()) }
        try { client(silent, noPrinting).makePlate("h3c", emptyList()); fail() } catch (e: CompanionException) { assertEquals("scope-denied", e.code) }
    }

    @Test fun thePrintersPlateLayoutAndSpoolLimitDecode() {
        val catalog = WireJson.decodeFromJsonElement<com.scantomake.counterpart.api.PrinterCatalog>(WireJson.parseToJsonElement("""{"defaultDestinationId":"h3c","destinations":[
            {"id":"h3c","name":"H3C","backend":"bambu-printer-mcp","state":"ready","capabilities":{"server":{"name":"bambu-printer-mcp","version":"1.1.130"},
              "progress":true,"layers":true,"camera":"bambu-tcp","filaments":"ams","pause":true,"resume":true,"cancel":true,"quality":true,"strength":true,
              "multiColour":true,"plateLayout":true,"plateFilamentLimit":9,"missing":[]}},
            {"id":"p1s","name":"P1S","backend":"bambu-printer-mcp","state":"offline","capabilities":{"progress":true,"layers":true,"camera":"none","filaments":"ams",
              "pause":true,"resume":true,"cancel":true,"quality":true,"strength":true,"multiColour":true,"missing":[]}}]}"""))
        val h3c = catalog.resolved("h3c")!!
        assertEquals(true, h3c.capabilities?.plateLayout)
        assertEquals(9, h3c.capabilities?.plateFilamentLimit)
        assertTrue(h3c.offersPlateLayout)
        val p1s = catalog.resolved("p1s")!!
        assertNull(p1s.capabilities?.plateLayout)
        assertNull(p1s.capabilities?.plateFilamentLimit)
        assertFalse(p1s.offersPlateLayout)
        // A saved offline printer stays the project's printer; nothing is prepared there until it reconnects.
        assertTrue(p1s.isOffline)
        assertFalse(p1s.canPreparePrint)
        assertTrue(h3c.canPreparePrint)
        assertFalse(PrinterDestination("m", "Monitor", state = "ready", capabilities = PrinterDestination.Capabilities(statusOnly = true, plateLayout = true)).offersPlateLayout)
    }

    @Test fun aPinnedOfflinePrinterStaysChosenAndAnUnpinnedProjectUsesTheDefault() {
        val catalog = com.scantomake.counterpart.api.PrinterCatalog(listOf(
            PrinterDestination("p1s", "P1S", state = "offline"), PrinterDestination("h3c", "H3C", state = "ready")), "p1s")
        // The sheet reads the project's printer, else the default (the same target the companion slices and prints on):
        // it never silently shows another printer than the computer would use.
        assertEquals("p1s", catalog.resolved(project(id, extra = ",\"printerDestinationId\":\"p1s\"").printerDestinationId)?.id)
        assertEquals("p1s", catalog.resolved(project(id).printerDestinationId)?.id)
        assertEquals("h3c", catalog.resolved(project(id, extra = ",\"printerDestinationId\":\"h3c\"").printerDestinationId)?.id)
    }

    @Test fun printTogetherPlansColoursInPickOrderAndHonoursTheSpoolLimit() {
        val a = "a0000000-0000-4000-8000-000000000001"; val b = "b0000000-0000-4000-8000-000000000002"
        val c = "c0000000-0000-4000-8000-000000000003"; val d = "d0000000-0000-4000-8000-000000000004"
        val printer = PrinterDestination("h3c", "H3C", state = "ready", capabilities = PrinterDestination.Capabilities(plateLayout = true, plateFilamentLimit = 2))
        val library = listOf(project(a), project(b, state = "printed"), project(c, state = "confirmed"), project(d, state = "failed"),
            project("e0000000-0000-4000-8000-000000000005", model = "current/part.3mf"),
            project("f0000000-0000-4000-8000-000000000006", state = "touching-up"),
            project("90000000-0000-4000-8000-000000000007", extra = ",\"print\":{\"uncertain\":true}"),
            project("91000000-0000-4000-8000-000000000008", model = null, extra = ",\"current\":{\"model\":\"current/part.stl\",\"draft\":{\"reasons\":[]}}"),
            project("92000000-0000-4000-8000-000000000009", model = "../escape.stl"),
            project("93000000-0000-4000-8000-00000000000a", model = null))
        var plan = com.scantomake.counterpart.api.PlatePlan.start(library[0], printer, library, busy = setOf(d))
        // Finished, checked STL and 3MF projects with no unknown print, not busy.
        assertEquals(listOf(a, b, c, "e0000000-0000-4000-8000-000000000005"), plan.projects.map { it.id })
        assertEquals(listOf(a), plan.selected)
        assertFalse(plan.canCreate)
        assertEquals(plan, plan.toggle(a))
        plan = plan.toggle(b).toggle(c)
        assertEquals(listOf(1, 2, 3), plan.items.map { it.filament })
        assertEquals(listOf(2L, 2L, 2L), plan.items.map { it.updatedAtMs })
        // Three spools on a two-spool plate: said, and Create waits.
        assertEquals(2, plan.exceededSpoolLimit)
        assertFalse(plan.canCreate)
        // c shares b's spool: the colours stay in pick order.
        plan = plan.useColour(c, b)
        assertEquals(listOf(1, 2, 2), plan.items.map { it.filament })
        assertNull(plan.exceededSpoolLimit)
        assertTrue(plan.canCreate)
        assertEquals(2, plan.colourCount)
        // b leaves: c keeps its spool and is numbered next.
        plan = plan.toggle(b)
        assertEquals(listOf(1, 2), plan.items.map { it.filament })
        // Its own spool again, then one shared spool for all: one colour and no limit.
        plan = plan.toggle(b).useColour(c, null)
        assertEquals(2, plan.exceededSpoolLimit)
        plan = plan.sharing(true)
        assertEquals(listOf(1, 1, 1), plan.items.map { it.filament })
        assertNull(plan.exceededSpoolLimit)
        assertEquals("""{"destinationId":"h3c","items":[{"id":"$a","updatedAtMs":2,"filament":1},{"id":"$c","updatedAtMs":2,"filament":1},{"id":"$b","updatedAtMs":2,"filament":1}]}""",
            plan.body().toString())
        // Without a reported limit, any number of colours.
        val open = com.scantomake.counterpart.api.PlatePlan.start(library[0], printer.copy(capabilities = PrinterDestination.Capabilities(plateLayout = true)), library)
            .toggle(b).toggle(c)
        assertNull(open.exceededSpoolLimit)
    }

    @Test fun printTogetherPicksAtMostSixtyFour() {
        val printer = PrinterDestination("h3c", "H3C", state = "ready", capabilities = PrinterDestination.Capabilities(plateLayout = true))
        val library = (0 until 70).map { project(String.format("%08x-0000-4000-8000-000000000000", it)) }
        var plan = com.scantomake.counterpart.api.PlatePlan.start(library[0], printer, library)
        library.drop(1).forEach { plan = plan.toggle(it.id) }
        assertEquals(com.scantomake.counterpart.api.PlatePlan.LIMIT, plan.items.size)
    }

    @Test fun onlyAnotherDesignMovesThePrintSheetOn() {
        val design = com.scantomake.counterpart.api.PrintDesign()
        // An older computer names none; named later, or left out of one read, it is the one already here.
        assertEquals(listOf(0, 0, 0, 0, 0, 1, 1, 2), listOf(null, null, "one", null, "one", "two", "two", "one").map { design.changes(it, null) })
    }

    @Test fun cancelPassPostsToCancelPassAndHandlesOlderCompanions() = runBlocking {
        val fake = FakeTransport { _, _ ->
            HttpReply(200, """{"object":{"id":"$id","state":"ready","createdAtMs":1,"updatedAtMs":3,
                "current":{"model":"current/part.stl","renders":[]},
                "passes":[{"startedAtMs":1,"endedAtMs":2,"status":"cancelled","words":"Cancelled"}]}}""".toByteArray())
        }
        val cancelled = client(fake).cancelPass(id)
        val req = fake.calls.single().request
        assertEquals("POST", req.method)
        assertEquals("https://192.168.68.123:9077/v1/objects/$id/cancel-pass", req.url)
        assertEquals("{}", String(req.body!!))
        assertEquals(Project.State.Ready, cancelled.state)
        assertEquals("cancelled", cancelled.passes.single().status)
        assertEquals("Cancelled", cancelled.passes.single().endingWords)
        assertEquals(Project.Pass.Ending.Stopped, cancelled.passes.single().ending)

        val old = client(FakeTransport { _, _ -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "Not found"))) })
        try { old.cancelPass(id); fail() } catch (e: CompanionException) { assertTrue(e.isUnsupported) }
    }

    @Test fun passEndingWordsAndEndingHandleCancelledAndOtherStatuses() {
        assertNull(Project.Pass(startedAtMs = 1.0, status = "cancelled").endingWords)
        assertNull(Project.Pass(startedAtMs = 1.0, status = "cancelled").ending)
        val cancelled = Project.Pass(startedAtMs = 1.0, endedAtMs = 2.0, status = "cancelled")
        assertEquals("Cancelled", cancelled.endingWords)
        assertEquals(Project.Pass.Ending.Stopped, cancelled.ending)
        assertEquals("Custom words", cancelled.copy(words = "Custom words").endingWords)
        assertEquals("Asked you a question", Project.Pass(startedAtMs = 1.0, endedAtMs = 2.0, status = "needs_closeup").endingWords)
        assertEquals(Project.Pass.Ending.Asked, Project.Pass(startedAtMs = 1.0, endedAtMs = 2.0, status = "needs_closeup").ending)
        assertEquals("Stopped when Counterpart restarted", Project.Pass(startedAtMs = 1.0, endedAtMs = 2.0, status = "interrupted").endingWords)
        assertEquals(Project.Pass.Ending.Stopped, Project.Pass(startedAtMs = 1.0, endedAtMs = 2.0, status = "interrupted").ending)
        assertEquals("Finished", Project.Pass(startedAtMs = 1.0, endedAtMs = 2.0, status = "done").endingWords)
        assertEquals(Project.Pass.Ending.Finished, Project.Pass(startedAtMs = 1.0, endedAtMs = 2.0, status = "done").ending)
    }

    @Test fun printTogetherAllowsThreeMfAndRepeatedCopiesWithIndependentSpools() {
        val threeMfId = "e0000000-0000-4000-8000-000000000005"
        val threeMf = project(threeMfId, model = "current/Part.3MF", extra = ",\"title\":\"Clip\"")
        assertTrue(PlatePlan.canUse(threeMf))
        assertFalse(PlatePlan.canUse(project(threeMfId, model = "../escape.3mf")))
        assertFalse(PlatePlan.canUse(project(threeMfId, model = "current/mesh.obj")))

        val printer = PrinterDestination("h3c", "H3C", state = "ready", capabilities = PrinterDestination.Capabilities(plateLayout = true, plateFilamentLimit = 2))
        var plan = PlatePlan.start(threeMf, printer, listOf(threeMf))
        assertFalse(plan.canCreate)
        assertEquals(1, plan.countOf(threeMfId))
        // Cannot remove the anchored project's last copy.
        assertEquals(plan, plan.removeCopy(threeMfId))
        // Add a second copy of the same 3MF project: distinct spool groups by default.
        plan = plan.addCopy(threeMfId)
        assertTrue(plan.canCreate)
        assertEquals(2, plan.countOf(threeMfId))
        assertEquals(listOf(threeMfId, threeMfId), plan.items.map { it.id })
        assertEquals(listOf(1, 2), plan.items.map { it.filament })
        assertEquals(listOf("Clip", "Clip (2)"), plan.entries.map { plan.labelFor(it.key) })

        // Add a third copy -> exceeds 2-spool limit until two copies share a spool.
        plan = plan.addCopy(threeMfId)
        assertEquals(2, plan.exceededSpoolLimit)
        assertFalse(plan.canCreate)
        val firstKey = plan.entries[0].key
        val thirdKey = plan.entries[2].key
        plan = plan.useEntryColour(thirdKey, firstKey)
        assertNull(plan.exceededSpoolLimit)
        assertTrue(plan.canCreate)
        assertEquals(listOf(1, 2, 1), plan.items.map { it.filament })

        // Removing a copy drops the last one cleanly while preserving earlier copies.
        plan = plan.removeCopy(threeMfId)
        assertEquals(2, plan.countOf(threeMfId))
        assertEquals(listOf(1, 2), plan.items.map { it.filament })

        // Repeating copies respects PlatePlan.LIMIT (64).
        repeat(70) { plan = plan.addCopy(threeMfId) }
        assertEquals(PlatePlan.LIMIT, plan.items.size)
    }

    @Test fun shortChipCaptionFormatsH3cAndExternalSpoolsConcisely() {
        assertEquals("1 · PLA", PrinterFilament(28, "#000000", "PLA", "Black PLA Basic", "GFA00", "h3c", label = "AMS-3H 1 · 0.4 mm Standard").shortChipCaption)
        assertEquals("7 · PETG", PrinterFilament(34, "#FF88CC", "PETG", "Pink PETG", "GFG02", "h3c", label = "AMS-3H 7 · 0.4 mm High Flow").shortChipCaption)
        assertEquals("2 · PLA", PrinterFilament(1, "#F4B400", "PLA", "Yellow PLA", "GFA01", "h3c", label = "Dock 2 · 0.2 mm High Flow").shortChipCaption)
        assertEquals("8-Ext · PETG", PrinterFilament(248, "#00000000", "PETG", "Clear PETG", "GFG00", "h3c", label = "8-Ext", feed = "external").shortChipCaption)
        assertEquals("Ext · ABS", PrinterFilament(254, "#FFFFFF", "ABS", "White ABS", "GFA10", "p1s", label = "External · 0.4 mm", feed = "external").shortChipCaption)
        assertEquals("A2 · PLA", PrinterFilament(1, "#F4B400", "PLA", "Yellow", "GFA01", "p1s", label = "A2").shortChipCaption)
        assertEquals("5", com.scantomake.counterpart.api.UnavailableSpool(32, "AMS-3H 5 · 0.4 mm Standard", "ams", "h3c", "Unknown").shortChipCaption)
    }

    @Test fun aLateReplyForAnotherPrinterNeverCounts() {
        val guard = com.scantomake.counterpart.api.PrintReadGuard()
        val p1s = guard.start("p1s", null, 10)
        assertTrue(guard.isCurrent(p1s))
        val h3c = guard.start("h3c", null, 10)
        assertFalse("the P1S read was replaced by the H3C's", guard.isCurrent(p1s))
        assertTrue(guard.isCurrent(h3c))
        // The same printer asked again is a new read too: only the latest answer counts.
        val again = guard.start("h3c", null, 10)
        assertFalse(guard.isCurrent(h3c))
        assertTrue(guard.isCurrent(again))
        guard.cancel()
        assertFalse(guard.isCurrent(again))
        assertEquals(com.scantomake.counterpart.api.PrintReadKey("h3c", "plate-1", 11, 5), guard.start("h3c", "plate-1", 11))
    }

    @Test fun choosingStandardOverridesSavedFineAndStrongFromCacheLookupThroughPrint() {
        val standard = PrintChoice(quality = PrintQuality.Fine, strength = PrintStrength.Strong, overrideDefaults = true)
            .copy(quality = PrintQuality.Standard, strength = PrintStrength.Standard)
        val preview = standard.estimateBody("p1s")
        val printing = standard.copy(sliceSha256 = "a".repeat(64), checked = true).body
        for (field in listOf("quality", "strength")) {
            assertEquals(JsonPrimitive("standard"), preview[field])
            assertEquals(preview[field], printing[field])
            assertNull(PrintChoice().estimateBody("p1s")[field])
        }
    }

    @Test fun explicitCopiesOneIsSentOnBothEstimateAndPrint() {
        val filament = PrinterFilament(28, "#1188CC", "PLA", "Blue PLA", "GFA00", "h3c")
        assertEquals(1, com.scantomake.counterpart.api.PrintPreview.effectiveCopies(slicedOriginal = false, offersCopies = true, copies = 1))
        assertEquals(1, com.scantomake.counterpart.api.PrintPreview.effectiveCopies(slicedOriginal = false, offersCopies = true, copies = 0))
        assertEquals(3, com.scantomake.counterpart.api.PrintPreview.effectiveCopies(slicedOriginal = false, offersCopies = true, copies = 3))
        assertEquals(1, com.scantomake.counterpart.api.PrintPreview.effectiveCopies(slicedOriginal = true, offersCopies = false, copies = 5))
        assertNull(com.scantomake.counterpart.api.PrintPreview.effectiveCopies(slicedOriginal = false, offersCopies = false, copies = 1))

        val copies = com.scantomake.counterpart.api.PrintPreview.effectiveCopies(slicedOriginal = false, offersCopies = true, copies = 1)
        val choice = PrintChoice(PrintColour.Tray(filament), copies = copies)
        assertEquals(JsonPrimitive(1), choice.estimateBody("h3c")["copies"])
        assertEquals(JsonPrimitive(1), choice.copy(sliceSha256 = "a".repeat(64)).body["copies"])
    }

    @Test fun projectPartDecodesFilamentIndexAndMatchesItBeforeNameOrColor() {
        val raw = WireJson.parseToJsonElement(
            """{"id":"11111111-1111-4111-8111-111111111111","title":"Sign","state":"ready","createdAtMs":1,"updatedAtMs":2,
                "current":{"model":"current/sign.3mf","renders":[],"parts":[
                  {"id":"p1","name":"Letters","colour":"#FF0000","filament":2,"mesh":"current/parts/part-1.stl"},
                  {"id":"p2","name":"Base","colour":"#00FF00","mesh":"current/parts/part-2.stl"},
                  {"id":"p3","name":"Trim","colour":"#0000FF","mesh":"current/parts/part-3.stl"}
                ]}}"""
        ).jsonObject
        val project = requireNotNull(Project.decode(raw))
        val parts = project.current!!.parts
        assertEquals(listOf(2, null, null), parts.map { it.filament })

        // Part 1 has name "Letters" and colour "#FF0000" (matching filament 1 by name & colour),
        // but explicit MCP `filament: 2` MUST win over both name and colour!
        val filaments = listOf(
            ModelColourFilament(1, name = "Letters", colour = "#FF0000"),
            ModelColourFilament(2, name = "Accent", colour = "#222222"),
            ModelColourFilament(3, name = "Trim", colour = "#0000FF"),
        )
        assertEquals(2, com.scantomake.counterpart.api.PrintPreview.matchPartFilamentIndex(parts[0], 0, filaments))
        // Part 2 has no filament index and name doesn't match, colour doesn't match -> positional fallback (index 1 -> filament 2)
        assertEquals(2, com.scantomake.counterpart.api.PrintPreview.matchPartFilamentIndex(parts[1], 1, filaments))
        // Part 3 matches by name/colour -> filament 3
        assertEquals(3, com.scantomake.counterpart.api.PrintPreview.matchPartFilamentIndex(parts[2], 2, filaments))

        val tints = com.scantomake.counterpart.api.PrintPreview.resolvePartTints(
            parts = parts,
            filaments = filaments,
            chosenByFilamentIndex = mapOf(
                1 to ("#FF0000" to FilamentOpacity.OPAQUE),
                2 to ("#00000000" to FilamentOpacity.CLEAR),
                3 to ("#1188CC80" to FilamentOpacity.TRANSLUCENT),
            ),
        )
        assertEquals(FilamentOpacity.CLEAR, tints[0].opacity)
        assertEquals("#DCE6F2", tints[0].hex)
        assertEquals(FilamentOpacity.CLEAR, tints[1].opacity)
        assertEquals(FilamentOpacity.TRANSLUCENT, tints[2].opacity)
        assertEquals("#1188CC", tints[2].hex)
        assertTrue(tints[2].alpha < 0.8f && tints[2].alpha > 0.4f)
    }

    @Test fun setPrinterSlotInspectsResultStatusAndSurfacesMismatchOrUnconfirmed() = runBlocking {
        val spool = "b30336b0-0000-4000-a000-000000000001"
        var replyJson = ""
        val fake = FakeTransport { _, _ -> HttpReply(200, replyJson.toByteArray()) }
        val c = client(fake)

        replyJson = """{"result":{"status":"applied","message":"Slot applied."},"spools":{"filaments":[]}}"""
        val applied = c.setPrinterSlot("h3c", 32, 1, libraryFilamentId = spool)
        assertTrue(applied.isConfirmed)
        assertFalse(com.scantomake.counterpart.api.slotUpdateOutcome(applied).isError)
        assertEquals("Slot updated.", com.scantomake.counterpart.api.slotUpdateOutcome(applied).text)

        replyJson = """{"result":{"status":"unchanged"},"spools":{"filaments":[]}}"""
        val unchanged = c.setPrinterSlot("h3c", 32, 1, libraryFilamentId = spool)
        assertTrue(unchanged.isConfirmed)
        assertFalse(com.scantomake.counterpart.api.slotUpdateOutcome(unchanged).isError)

        replyJson = """{"spools":{"filaments":[]}}"""
        val legacy = c.setPrinterSlot("h3c", 32, 1, libraryFilamentId = spool)
        assertTrue(legacy.isConfirmed)
        assertFalse(com.scantomake.counterpart.api.slotUpdateOutcome(legacy).isError)

        replyJson = """{"result":{"status":"mismatch","message":"Printer reported PLA instead of PETG in dock 2."},"spools":{"filaments":[]}}"""
        val mismatch = c.setPrinterSlot("h3c", 32, 1, libraryFilamentId = spool)
        assertFalse(mismatch.isConfirmed)
        val mismatchOutcome = com.scantomake.counterpart.api.slotUpdateOutcome(mismatch)
        assertTrue(mismatchOutcome.isError)
        assertEquals("Printer reported PLA instead of PETG in dock 2.", mismatchOutcome.text)

        replyJson = """{"result":{"status":"unconfirmed","message":"Timed out waiting for printer slot confirmation."}}"""
        val unconfirmed = c.setPrinterSlot("h3c", 32, 1, libraryFilamentId = spool)
        assertFalse(unconfirmed.isConfirmed)
        val unconfirmedOutcome = com.scantomake.counterpart.api.slotUpdateOutcome(unconfirmed)
        assertTrue(unconfirmedOutcome.isError)
        assertEquals("Timed out waiting for printer slot confirmation.", unconfirmedOutcome.text)
    }

    @Test fun polymerFamilyAlignsAbsGfAndAbsCfWithCompanion() {
        assertEquals("ABS-GF", SpareFilament.polymerFamily("ABS-GF"))
        assertEquals("ABS-GF", SpareFilament.polymerFamily("ABS-CF"))
        assertEquals("ABS-GF", SpareFilament.polymerFamily("ABS GF"))
        assertEquals("PLA-CF", SpareFilament.polymerFamily("PLA-GF"))
        val absGf = SpareFilament("id1", "ABS-GF", "#222222", "Black ABS-GF")
        assertTrue(absGf.compatibleWith("ABS-CF"))
        assertTrue(absGf.compatibleWith("ABS-GF"))
        assertFalse(absGf.compatibleWith("ABS"))
    }

    @Test fun projectPrintSheetStartReadsSavedDefaultsLastPrintSettingsAndOwnSettings() {
        val fixtures = WireJson.parseToJsonElement(contractFixture("print-sheet-start.json").readText()).jsonObject
        val withDefaults = requireNotNull(Project.decode(fixtures["withDefaults"]!!.jsonObject))
        val start = withDefaults.printSheetStart()
        assertEquals("fine", start.quality)
        assertEquals("strong", start.strength)
        assertEquals(3, start.copies)
        assertEquals(listOf(20, 10, 20), withDefaults.print?.settings?.pauseBeforeLayers)

        // Falls back to last print settings when printDefaults are absent.
        val fromLastPrint = requireNotNull(Project.decode(fixtures["fromLastPrint"]!!.jsonObject))
        val lastStart = fromLastPrint.printSheetStart()
        assertEquals("draft", lastStart.quality)
        assertEquals("max", lastStart.strength)
        assertEquals(4, lastStart.copies)

        // Designer 3MF with ownSettings resets quality & strength to standard while keeping copies.
        val ownSettings = requireNotNull(Project.decode(fixtures["ownSettings"]!!.jsonObject))
        val ownStart = ownSettings.printSheetStart()
        assertNull(ownStart.quality)
        assertNull(ownStart.strength)
        assertEquals(2, ownStart.copies)
    }

    @Test fun printControlFilamentAndCameraDeadlinesOutliveCompanionBudgets() = runBlocking {
        val fake = FakeTransport { req, _ ->
            when {
                req.url.endsWith("/filaments") -> json(200, mapOf("filaments" to emptyList<Any>()))
                req.url.endsWith("/colour-mapping") -> json(200, mapOf("filaments" to emptyList<Any>(), "trays" to emptyList<Any>()))
                req.url.endsWith("/slot") -> json(200, mapOf("spools" to mapOf("filaments" to emptyList<Any>())))
                req.url.contains("/presets") -> json(200, mapOf("presets" to emptyList<Any>(), "fallbackDefaults" to emptyMap<String, Any>()))
                req.url.endsWith("/import") -> json(200, mapOf("spools" to emptyList<Any>(), "imported" to 0))
                req.url.contains("/camera.jpg") -> HttpReply(200, byteArrayOf(0xff.toByte(), 0xd8.toByte(), 0xff.toByte(), 0xd9.toByte()))
                else -> json(200, mapOf("object" to mapOf("id" to id, "createdAtMs" to 1, "updatedAtMs" to 2, "state" to "ready", "photos" to emptyList<Any>(), "passes" to emptyList<Any>())))
            }
        }
        val c = client(fake)
        c.control(id, CompanionClient.PrintControl.Pause)
        assertEquals(CompanionClient.CONTROL_TIMEOUT_MS, fake.calls.last().request.timeoutMs)
        assertEquals(740_000L, CompanionClient.CONTROL_TIMEOUT_MS)
        assertEquals(190_000L, CompanionClient.PLATE_TIMEOUT_MS)
        c.filaments(id)
        assertEquals(CompanionClient.SHEET_FILAMENTS_TIMEOUT_MS, fake.calls.last().request.timeoutMs)
        c.colourMapping(id)
        assertEquals(CompanionClient.SHEET_FILAMENTS_TIMEOUT_MS, fake.calls.last().request.timeoutMs)
        c.printerFilaments("h3c")
        assertEquals(CompanionClient.FILAMENT_TIMEOUT_MS, fake.calls.last().request.timeoutMs)
        c.setPrinterSlot("h3c", amsId = 0, trayId = 0, clear = true)
        assertEquals(CompanionClient.FILAMENT_TIMEOUT_MS, fake.calls.last().request.timeoutMs)
        c.filamentPresets("h3c")
        assertEquals(CompanionClient.FILAMENT_TIMEOUT_MS, fake.calls.last().request.timeoutMs)
        c.importFilamentPresets("h3c")
        assertEquals(CompanionClient.FILAMENT_TIMEOUT_MS, fake.calls.last().request.timeoutMs)
        c.camera(projectId = id)
        assertEquals(30_000L, fake.calls.last().request.timeoutMs)
    }
}
