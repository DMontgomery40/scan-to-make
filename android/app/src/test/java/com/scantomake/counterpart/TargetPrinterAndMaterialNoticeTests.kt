package com.scantomake.counterpart

import android.app.Application
import android.content.Context
import android.content.ContextWrapper
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.isEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import com.scantomake.counterpart.api.CompanionClient
import com.scantomake.counterpart.api.PrinterCatalog
import com.scantomake.counterpart.api.PrinterDestination
import com.scantomake.counterpart.api.Project
import com.scantomake.counterpart.api.createBody
import com.scantomake.counterpart.api.makeFromScanBody
import com.scantomake.counterpart.app.AppState
import com.scantomake.counterpart.app.Counterpart
import com.scantomake.counterpart.core.WireJson
import com.scantomake.counterpart.core.str
import com.scantomake.counterpart.pairing.MemoryStore
import com.scantomake.counterpart.pairing.PairingClient
import com.scantomake.counterpart.pairing.PairingStore
import com.scantomake.counterpart.ui.NewProjectScreen
import com.scantomake.counterpart.ui.PrintSheetScreen
import com.scantomake.counterpart.ui.ProjectScreen
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers
import org.robolectric.util.ReflectionHelpers.ClassParameter

@RunWith(RobolectricTestRunner::class)
@Config(application = Application::class, sdk = [35])
class TargetPrinterAndMaterialNoticeTests {
    @get:Rule val compose = createComposeRule()
    private lateinit var app: Counterpart
    private lateinit var state: AppState

    private val p1sDest = PrinterDestination(id = "p1s", name = "Bambu Lab P1S", backend = "bambu-printer-mcp", model = "P1S", state = "ready")
    private val h3cDest = PrinterDestination(id = "h3c", name = "Bambu Lab H3C", backend = "bambu-printer-mcp", model = "H3C", state = "ready")
    private val projectId = "1f1c5515-0000-4000-8000-000000000950"

    @Before fun setup() {
        app = Counterpart()
        ReflectionHelpers.callInstanceMethod<Void>(
            app,
            "attach",
            ClassParameter.from(Context::class.java, RuntimeEnvironment.getApplication()),
        )
        app.pairingStore = PairingStore(MemoryStore())
        app.pairingStore.save(v2Record(ADDRESSES[0]), false)
        val transport = FakeTransport { _, _ -> json(404, mapOf("error" to "not-found")) }
        app.pairing = PairingClient(app.pairingStore, transport)
        app.companion = CompanionClient(app.pairing, transport, null, null, app.cacheDir)
        state = AppState(app)
        app.state = state
        ReflectionHelpers.setStaticField(Counterpart::class.java, "instance", app)
    }

    @After fun cleanup() {
        app.prefs.edit().clear().apply()
        state.scope.cancel()
    }

    @Composable private fun WithApp(content: @Composable () -> Unit) {
        val activity = LocalContext.current
        val context = remember(activity) { object : ContextWrapper(activity) { override fun getApplicationContext(): Context = app } }
        CompositionLocalProvider(LocalContext provides context, content = content)
    }

    private fun makeProject(id: String = projectId, stateWire: String = "ready", destinationId: String? = "p1s", scan: String? = null) =
        requireNotNull(Project.decode(WireJson.parseToJsonElement(
            buildString {
                append("""{"id":"$id","title":"Camera bumper","instructions":"TPU camera bumper","state":"$stateWire","createdAtMs":1,"updatedAtMs":2""")
                append(""","current":{"model":"current/part.stl"}""")
                if (destinationId != null) append(""","printerDestinationId":"$destinationId"""")
                if (scan != null) append(""","scan":"$scan"""")
                append("}")
            },
        ).jsonObject))

    @Test fun createAndMakeFromScanBodiesCarryOptionalDestinationId() {
        assertNull(createBody("A hook", "fit", null, null)["destinationId"])
        assertEquals("h3c", createBody("A hook", "fit", null, null, "h3c")["destinationId"].str)
        assertNull(makeFromScanBody("fit", "A sleeve", null)["destinationId"])
        assertEquals("h3c", makeFromScanBody("fit", "A sleeve", null, "h3c")["destinationId"].str)
    }

    @Test fun clientDecodesLoadedSpoolsNoticeAndSendsDestinationId() = runBlocking {
        val createdJson = mapOf(
            "id" to projectId,
            "title" to "Bumper",
            "instructions" to "A bumper",
            "state" to "new",
            "createdAtMs" to 1,
            "updatedAtMs" to 2,
            "printerDestinationId" to "h3c",
        )
        val noticeText = "The printer does not report a tpu 90a spool on this feed. Load one or choose another material."
        val transport = FakeTransport { request, _ ->
            when {
                request.url.endsWith("/v1/objects") && request.method == "POST" -> json(201, mapOf("object" to createdJson))
                request.url.endsWith("/v1/objects/$projectId/make-from-scan") -> json(201, mapOf("object" to createdJson))
                request.url.endsWith("/v1/objects/$projectId/filaments") -> json(
                    200,
                    mapOf(
                        "filaments" to listOf(
                            mapOf("slot" to 0, "colour" to "#FFFFFF", "material" to "PLA", "name" to "White PLA", "filamentId" to "GFA00", "destinationId" to "h3c", "label" to "A1", "feed" to "ams"),
                        ),
                        "notice" to noticeText,
                    ),
                )
                else -> json(404, mapOf("error" to "not-found"))
            }
        }
        val pairing = PairingClient(app.pairingStore, transport)
        val client = CompanionClient(pairing, transport, null, null, app.cacheDir)

        val created = client.create("A bumper", "fit", destinationId = "h3c")
        assertEquals("h3c", created.printerDestinationId)
        val createReq = WireJson.parseToJsonElement(String(transport.calls[0].request.body!!)).jsonObject
        assertEquals("h3c", createReq["destinationId"]?.jsonPrimitive?.content)

        val fromScan = client.makeFromScan(projectId, "fit", "A case", destinationId = "h3c")
        assertEquals("h3c", fromScan.printerDestinationId)
        val scanReq = WireJson.parseToJsonElement(String(transport.calls[1].request.body!!)).jsonObject
        assertEquals("h3c", scanReq["destinationId"]?.jsonPrimitive?.content)

        val loaded = client.filaments(projectId)
        assertEquals(noticeText, loaded.notice)
        assertEquals(1, loaded.filaments.size)
        assertNull(loaded.filaments[0].suggested)
    }

    @Test fun targetPrinterPickerHiddenForZeroOrOnePrinterInNewProjectAndProjectScreen() {
        state.catalog.value = PrinterCatalog(emptyList(), "")
        state.projects.value = listOf(makeProject())
        compose.setContent { WithApp { NewProjectScreen(job = null, close = {}, started = {}, scan = {}) } }
        compose.onAllNodesWithTag("target-printer-picker").assertCountEquals(0)

        state.catalog.value = PrinterCatalog(listOf(p1sDest), "p1s")
        compose.waitForIdle()
        compose.onAllNodesWithTag("target-printer-picker").assertCountEquals(0)
    }

    @Test fun targetPrinterPickerInNewProjectSendsChosenDestinationIdWhenMultiplePrintersExist() {
        val createdJson = mapOf(
            "id" to projectId,
            "title" to "Bumper",
            "instructions" to "A flexible bumper",
            "state" to "new",
            "createdAtMs" to 1,
            "updatedAtMs" to 2,
            "printerDestinationId" to "h3c",
        )
        val transport = FakeTransport { request, _ ->
            when {
                request.url.endsWith("/v1/objects") && request.method == "POST" -> json(201, mapOf("object" to createdJson))
                request.url.endsWith("/v1/objects/$projectId/start") -> json(200, mapOf("object" to (createdJson + ("state" to "touching-up"))))
                else -> json(404, mapOf("error" to "not-found"))
            }
        }
        app.pairing = PairingClient(app.pairingStore, transport)
        app.companion = CompanionClient(app.pairing, transport, null, null, app.cacheDir)
        state.catalog.value = PrinterCatalog(listOf(p1sDest, h3cDest), "p1s")

        var startedId: String? = null
        compose.setContent { WithApp { NewProjectScreen(job = null, close = {}, started = { startedId = it }, scan = {}) } }
        compose.onNodeWithTag("target-printer-picker").assertExists()
        compose.onNodeWithText("Bambu Lab P1S").assertExists()

        compose.onNodeWithTag("target-printer-picker").performClick()
        compose.onNodeWithTag("target-printer-option-h3c").performClick()
        compose.onNodeWithText("Bambu Lab H3C").assertExists()

        compose.onNodeWithTag("describe").performTextInput("A flexible bumper")
        compose.onNodeWithTag("send").performClick()

        compose.waitUntil(5_000) { startedId == projectId }
        val createCall = transport.calls.first { it.request.method == "POST" && it.request.url.endsWith("/v1/objects") }
        val sentBody = WireJson.parseToJsonElement(String(createCall.request.body!!)).jsonObject
        assertEquals("h3c", sentBody["destinationId"]?.jsonPrimitive?.content)
    }

    @Test fun targetPrinterPickerOnProjectScreenSwitchesPrinterAndDisablesWhileBusy() {
        var currentDest = "p1s"
        val transport = FakeTransport { request, _ ->
            when {
                request.url.endsWith("/v1/objects/$projectId") && request.method == "GET" -> json(
                    200,
                    mapOf("object" to mapOf(
                        "id" to projectId, "title" to "Camera bumper", "instructions" to "TPU camera bumper",
                        "state" to "ready", "createdAtMs" to 1, "updatedAtMs" to 2,
                        "current" to mapOf("model" to "current/part.stl"),
                        "printerDestinationId" to currentDest,
                    )),
                )
                request.url.endsWith("/v1/objects/$projectId/printer") && request.method == "POST" -> {
                    val body = WireJson.parseToJsonElement(String(request.body!!)).jsonObject
                    currentDest = body["destinationId"]!!.jsonPrimitive.content
                    json(
                        200,
                        mapOf("object" to mapOf(
                            "id" to projectId, "title" to "Camera bumper", "instructions" to "TPU camera bumper",
                            "state" to "ready", "createdAtMs" to 1, "updatedAtMs" to 3,
                            "current" to mapOf("model" to "current/part.stl"),
                            "printerDestinationId" to currentDest,
                        )),
                    )
                }
                else -> json(404, mapOf("error" to "not-found"))
            }
        }
        app.pairing = PairingClient(app.pairingStore, transport)
        app.companion = CompanionClient(app.pairing, transport, null, null, app.cacheDir)
        state.catalog.value = PrinterCatalog(listOf(p1sDest, h3cDest), "p1s")
        state.projects.value = listOf(makeProject(destinationId = "p1s"))

        compose.setContent { WithApp { ProjectScreen(projectId, back = {}, print = {}, printing = {}, scan = {}) } }
        compose.onNodeWithTag("target-printer-picker").performScrollTo().assertIsEnabled()
        compose.onNodeWithTag("target-printer-picker").performClick()
        compose.onNodeWithTag("target-printer-option-h3c").performClick()

        compose.waitUntil(5_000) { currentDest == "h3c" }
        assertEquals("h3c", state.projects.value.first { it.id == projectId }.printerDestinationId)

        // While touching-up or printing, switching printers is disabled.
        state.projects.value = listOf(makeProject(stateWire = "touching-up", destinationId = "h3c"))
        compose.waitForIdle()
        compose.onNodeWithTag("target-printer-picker").assertIsNotEnabled()
    }

    @Test fun printSheetShowsMaterialNoticeAndRequiresExplicitSpoolSelectionBeforeSlicing() {
        val noticeText = "The printer does not report a tpu 90a spool on this feed. Load one or choose another material."
        val transport = FakeTransport { request, _ ->
            when {
                request.url.endsWith("/v1/objects/$projectId/filaments") -> json(
                    200,
                    mapOf(
                        "filaments" to listOf(
                            mapOf("slot" to 0, "colour" to "#FFFFFF", "material" to "PLA", "name" to "White PLA Basic", "filamentId" to "GFA00", "destinationId" to "p1s", "label" to "A1", "feed" to "ams"),
                            mapOf("slot" to 1, "colour" to "#1188CC", "material" to "PETG", "name" to "Blue PETG HF", "filamentId" to "GFG02", "destinationId" to "p1s", "label" to "A2", "feed" to "ams"),
                        ),
                        "notice" to noticeText,
                    ),
                )
                request.url.endsWith("/v1/objects/$projectId/colour-mapping") -> json(200, mapOf("filaments" to emptyList<Any>(), "trays" to emptyList<Any>()))
                else -> json(404, mapOf("error" to "not-found"))
            }
        }
        app.pairing = PairingClient(app.pairingStore, transport)
        app.companion = CompanionClient(app.pairing, transport, null, null, app.cacheDir)
        state.catalog.value = PrinterCatalog(listOf(p1sDest), "p1s")
        state.projects.value = listOf(makeProject(destinationId = "p1s"))

        compose.setContent { WithApp { PrintSheetScreen(projectId, close = {}, printing = {}) } }
        compose.waitUntil(10_000) { compose.onAllNodesWithTag("spool-notice").fetchSemanticsNodes().isNotEmpty() }

        // Notice banner is shown, no PLA spool is auto-selected, and Slice to Print stays disabled.
        compose.onNodeWithTag("spool-notice").assertExists()
        compose.onNodeWithText(noticeText).assertExists()
        compose.onAllNodesWithTag("selected-spool-header").assertCountEquals(0)
        compose.onNodeWithTag("slice-to-print").assertIsNotEnabled()

        // Explicitly tapping a spool overrides the missing material and enables Slice to Print.
        compose.onNodeWithTag("spool-chip-0").performScrollTo().performClick()
        compose.waitUntil(5_000) { compose.onAllNodes(hasTestTag("slice-to-print") and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("selected-spool-header").assertExists()
        compose.onNodeWithTag("slice-to-print").assertIsEnabled()
    }
}
