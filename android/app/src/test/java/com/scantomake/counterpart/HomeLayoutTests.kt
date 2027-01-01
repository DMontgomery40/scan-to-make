package com.scantomake.counterpart

import kotlinx.serialization.json.jsonPrimitive

import android.app.Application
import android.content.Context
import android.content.ContextWrapper
import androidx.compose.runtime.Composable
import androidx.compose.ui.unit.dp
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.onNodeWithContentDescription
import org.junit.Assert.assertTrue
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performScrollTo
import com.scantomake.counterpart.api.PrinterCatalog
import com.scantomake.counterpart.api.PrinterDestination
import com.scantomake.counterpart.ui.PrintersScreen
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextClearance
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertAll
import androidx.compose.ui.test.hasStateDescription
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.isEnabled
import androidx.compose.ui.test.isSelected
import com.scantomake.counterpart.ui.ProjectPlates
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import androidx.compose.ui.test.hasText
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.isHeading
import androidx.compose.ui.test.hasContentDescription
import kotlinx.serialization.json.decodeFromJsonElement
import com.scantomake.counterpart.api.CompanionClient
import com.scantomake.counterpart.api.AskPicture
import com.scantomake.counterpart.api.ScanPhotos
import com.scantomake.counterpart.api.PrintQuality
import com.scantomake.counterpart.api.PrintStrength
import com.scantomake.counterpart.api.Project
import com.scantomake.counterpart.app.AppState
import com.scantomake.counterpart.app.Counterpart
import com.scantomake.counterpart.core.WireJson
import com.scantomake.counterpart.core.parseObject
import com.scantomake.counterpart.pairing.MemoryStore
import com.scantomake.counterpart.pairing.PairingClient
import com.scantomake.counterpart.pairing.PairingStore
import com.scantomake.counterpart.ui.HomeScreen
import com.scantomake.counterpart.ui.NewProjectScreen
import com.scantomake.counterpart.ui.SettingsScreen
import com.scantomake.counterpart.ui.PrintSheetScreen
import com.scantomake.counterpart.ui.designerSettingsWords
import com.scantomake.counterpart.ui.posterName
import com.scantomake.counterpart.net.HttpReply
import kotlinx.coroutines.cancel
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonArray
import com.scantomake.counterpart.api.CounterpartEvent
import com.scantomake.counterpart.net.TransportException
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers
import org.robolectric.util.ReflectionHelpers.ClassParameter
import java.io.File
import androidx.compose.ui.test.hasAnySibling
import androidx.compose.ui.test.isNotEnabled
import com.scantomake.counterpart.api.ScanLineage
import androidx.compose.ui.test.SemanticsNodeInteraction

/**
 * Every layout reaches the same things ("Every layout"). On the Mac and iPad they showed only with no projects or
 * nothing selected; these keep Android's Home and Settings honest.
 */
@RunWith(RobolectricTestRunner::class)
@Config(application = Application::class, sdk = [35])
class HomeLayoutTests {
    @get:Rule val compose = createComposeRule()
    private lateinit var app: Counterpart
    private lateinit var state: AppState

    @Before fun setup() {
        app = Counterpart()
        ReflectionHelpers.callInstanceMethod<Void>(app, "attach",
            ClassParameter.from(Context::class.java, RuntimeEnvironment.getApplication()))
        app.pairingStore = PairingStore(MemoryStore())
        val transport = FakeTransport { _, _ -> json(404, mapOf("error" to "not-found")) }
        app.pairing = PairingClient(app.pairingStore, transport)
        app.companion = CompanionClient(app.pairing, transport, null, null, app.cacheDir)
        state = AppState(app)
        app.state = state
        ReflectionHelpers.setStaticField(Counterpart::class.java, "instance", app)
    }

    @After fun cleanup() { state.scope.cancel() }

    private fun project(id: String, title: String, status: String) = requireNotNull(Project.decode(WireJson.parseToJsonElement(
        """{"id":"$id","title":"$title","instructions":"A useful part","state":"$status","createdAtMs":1,"updatedAtMs":2}"""
    ).jsonObject))

    /** The screens find AppState through the application context, as in the app; the activity stays underneath it. */
    @Composable private fun WithApp(content: @Composable () -> Unit) {
        val activity = LocalContext.current
        val context = remember(activity) { object : ContextWrapper(activity) { override fun getApplicationContext(): Context = app } }
        CompositionLocalProvider(LocalContext provides context, content = content)
    }

    private fun home() = compose.setContent { WithApp { HomeScreen(open = { _, _ -> }, newProject = {}, printers = {}, settings = {}) } }

    @Test fun inactivityStopShowsItsReasonAfterOpeningTheProjectWithProjectsPresent() {
        val rows = WireJson.parseToJsonElement(kitFixture("capped-projects.json").readText()).jsonArray
        val data = rows.first { it.jsonObject["name"]!!.jsonPrimitive.content == "limit-inactivity" }.jsonObject["expected"]!!.jsonObject
        val stopped = requireNotNull(Project.decode(data))
        val transport = FakeTransport { request, _ ->
            if (request.url.endsWith("/v1/objects/${stopped.id}")) HttpReply(200, WireJson.encodeToString(JsonElement.serializer(), JsonObject(mapOf("object" to data))).toByteArray())
            else json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "not here")))
        }
        app.pairing = PairingClient(app.pairingStore, transport)
        app.companion = CompanionClient(app.pairing, transport, null, null, app.cacheDir)
        state.projects.value = listOf(project("other", "Existing project", "ready"), stopped)
        state.loaded.value = true
        compose.setContent { WithApp {
            var selected by remember { mutableStateOf<String?>(null) }
            if (selected == null) HomeScreen(open = { id, _ -> selected = id }, newProject = {}, printers = {}, settings = {})
            else com.scantomake.counterpart.ui.ProjectScreen(selected!!, back = { selected = null }, print = {}, printing = {}, scan = {})
        } }
        val title = com.scantomake.counterpart.api.ProjectWords(stopped).title
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText(title))
        // Home names a stopped project twice: its Needs you card (which already says why it stopped) and its tile.
        compose.onAllNodesWithText(title, substring = true).onFirst().performClick()
        compose.onNodeWithText("Stopped after 10 minutes without worker activity. Trying again carries on from where it stopped.").performScrollTo().assertExists()
        compose.onNodeWithText("Try Again").performScrollTo().assertIsEnabled()
    }

    /**
     * The bottle project, with projects present: the question's picture spans the card with a caption true for any
     * question, and What you sent shows the scan as one strip that fetches five of its 130 frames.
     */
    @Test fun theQuestionsPictureIsLargeAndTheScanIsOneStripWithProjectsPresent() {
        val id = "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a04"
        val frames = (1..130).joinToString(",") { "\"%04d.heic\"".format(it) }
        val data = WireJson.parseToJsonElement(
            """{"id":"$id","title":"Wall holder for three","instructions":"Make something that holds three of these","state":"needs-closeup",
               "createdAtMs":1,"updatedAtMs":2,"photos":[],"capture":[$frames],"passes":[{"startedAtMs":1,"endedAtMs":2,"status":"needs_closeup"}],
               "ask":{"id":"1af638c1-ec63-46fc-aa2f-e74cd29df231","question":"Kroger doesn't publish this bottle's size. Can you confirm?",
                      "photo":"asks/1af638c1-ec63-46fc-aa2f-e74cd29df231.jpg","region":{"x":0.42,"y":0.3,"width":0.28,"height":0.34},
                      "answers":["camera","photos","best-guess","text"],"status":"open"}}""").jsonObject
        val picture = java.io.ByteArrayOutputStream().also {
            android.graphics.Bitmap.createBitmap(400, 300, android.graphics.Bitmap.Config.ARGB_8888).compress(android.graphics.Bitmap.CompressFormat.JPEG, 80, it)
        }.toByteArray()
        app.pairingStore.save(v2Record(ADDRESSES[0]), false)
        val fake = FakeTransport { request, _ -> when {
            request.url.endsWith("/v1/objects/$id") -> HttpReply(200, WireJson.encodeToString(JsonElement.serializer(), JsonObject(mapOf("object" to data))).toByteArray())
            request.url.contains("/v1/objects/$id/asks/") || request.url.contains("/v1/objects/$id/capture/") -> HttpReply(200, picture)
            else -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "not here")))
        } }
        app.pairing = PairingClient(app.pairingStore, fake)
        app.companion = CompanionClient(app.pairing, fake, null, null, app.cacheDir)
        state.projects.value = listOf(project("other", "Existing project", "ready"), requireNotNull(Project.decode(data)))
        state.loaded.value = true
        compose.setContent { WithApp { com.scantomake.counterpart.ui.ProjectScreen(id, back = {}, print = {}, printing = {}, scan = {}) } }
        val caption = "The outlined part is what this question is about."
        compose.onNode(hasTestTag("ask-picture")).performScrollTo().assertExists()
        compose.onNode(hasContentDescription(caption)).assertExists()
        compose.onNodeWithText(caption).assertExists()
        compose.onAllNodes(hasText("can't see", substring = true)).assertCountEquals(0)
        compose.onNode(hasTestTag("scan-strip")).performScrollTo().assertExists()
        compose.onNode(hasContentDescription("Your scan, 130 photos")).assertExists()
        compose.waitForIdle()
        val fetched = fake.paths.filter { "/capture/" in it }.toSet()
        assertTrue("only the strip's five frames: $fetched", fetched.size <= ScanPhotos.SHOWN)
        assertEquals(listOf(0, 32, 65, 97, 129), ScanPhotos.sample(130))
        assertEquals("Your project’s picture. No picture came with this question.", AskPicture.caption(null))
    }

    private fun showPage(id: String, data: JsonObject, fontScale: Float = 1f) {
        app.pairingStore.save(v2Record(ADDRESSES[0]), false)
        val fake = FakeTransport { request, _ -> when {
            request.url.endsWith("/v1/objects/$id") -> HttpReply(200, WireJson.encodeToString(JsonElement.serializer(), JsonObject(mapOf("object" to data))).toByteArray())
            else -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "not here")))
        } }
        app.pairing = PairingClient(app.pairingStore, fake)
        app.companion = CompanionClient(app.pairing, fake, null, null, app.cacheDir)
        state.projects.value = listOf(project("other", "Existing project", "ready"), requireNotNull(Project.decode(data)))
        state.loaded.value = true
        compose.setContent { WithApp {
            val density = androidx.compose.ui.platform.LocalDensity.current
            androidx.compose.runtime.CompositionLocalProvider(androidx.compose.ui.platform.LocalDensity provides androidx.compose.ui.unit.Density(density.density, fontScale)) {
                com.scantomake.counterpart.ui.ProjectScreen(id, back = {}, print = {}, printing = {}, scan = {})
            }
        } }
    }

    /** #842 with projects present: a project with nothing to draw has a short stage, so the question's card and its
     *  action are on the first screen; it was the full-width 1.1 stage and pushed them below the fold. */
    @Test fun anEmptyStageIsShortSoTheQuestionsActionIsOnTheFirstScreenWithProjectsPresent() {
        val id = "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a06"
        showPage(id, WireJson.parseToJsonElement(
            """{"id":"$id","title":"Wall holder for three","instructions":"Make something that holds three of these","state":"needs-closeup",
               "createdAtMs":1,"updatedAtMs":2,"photos":[],"passes":[{"startedAtMs":1,"endedAtMs":2,"status":"needs_closeup"}],
               "ask":{"id":"1af638c1-ec63-46fc-aa2f-e74cd29df231","question":"Can you send a photo of it from the side?",
                      "answers":["camera","photos","best-guess","text"],"status":"open"}}""").jsonObject)
        val stage = compose.onNode(hasTestTag("project-stage")).fetchSemanticsNode().boundsInRoot
        with(compose.density) { assertTrue("an empty stage is short: ${stage.height.toDp()}", stage.height.toDp() <= com.scantomake.counterpart.ui.EMPTY_STAGE + 1.dp) }
        // On the first screen, without scrolling.
        compose.onNodeWithText("Take a Photo").assertIsDisplayed()
    }

    /** #848 with projects present: at the largest font scale the size line is under the stage, never over the model;
     *  at the default scale it stays the chip on the stage. Android pins no bottom bar: the ask field and Print scroll
     *  with the page. */
    @Test fun atTheLargestFontTheSizeIsUnderTheStageWithProjectsPresent() {
        val id = "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a07"
        val data = WireJson.parseToJsonElement(
            """{"id":"$id","title":"Mic mount","state":"ready","kind":"fit","createdAtMs":1,"updatedAtMs":2,"photos":[],
               "passes":[{"startedAtMs":1,"endedAtMs":2,"status":"done"}],
               "current":{"model":"current/model.stl","renders":[],"sizeMm":[51.9,50,54.4]}}""").jsonObject
        assertTrue(com.scantomake.counterpart.ui.largeStageText(2f))
        assertTrue(!com.scantomake.counterpart.ui.largeStageText(1.3f))
        showPage(id, data, fontScale = 2f)
        val stage = compose.onNode(hasTestTag("project-stage")).fetchSemanticsNode().boundsInRoot
        val size = compose.onNode(hasTestTag("project-size"), useUnmergedTree = true).fetchSemanticsNode().boundsInRoot
        assertTrue("the size line ($size) is under the stage ($stage)", size.top >= stage.bottom)
    }

    @Test fun atTheDefaultFontTheSizeStaysOnTheStageWithProjectsPresent() {
        val id = "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a08"
        showPage(id, WireJson.parseToJsonElement(
            """{"id":"$id","title":"Mic mount","state":"ready","kind":"fit","createdAtMs":1,"updatedAtMs":2,"photos":[],
               "passes":[{"startedAtMs":1,"endedAtMs":2,"status":"done"}],
               "current":{"model":"current/model.stl","renders":[],"sizeMm":[51.9,50,54.4]}}""").jsonObject)
        val stage = compose.onNode(hasTestTag("project-stage")).fetchSemanticsNode().boundsInRoot
        val size = compose.onNode(hasTestTag("project-size"), useUnmergedTree = true).fetchSemanticsNode().boundsInRoot
        assertTrue("the size chip ($size) is on the stage ($stage)", size.bottom <= stage.bottom && size.top >= stage.top)
    }

    /** With projects present: the shown design's own checks, collapsed under two lines, apart from the draft's reasons and
     *  the plates; opened they are plain text; an earlier design shows its own, and one without any adds nothing. */
    @Test fun theShownDesignsChecksOpenAsPlainTextWithProjectsPresent() {
        val id = "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a09"
        fun version(id: String, at: Int, result: String) = """{"id":"$id","sealedAtMs":$at,"modelSha256":"1","result":$result}"""
        val newest = """{"model":"current/model.stl","renders":[],"draft":{"reasons":["Model the desk."]},"designChecks":{
            "id":"${"0a".repeat(32)}","scope":"assembly","conditions":["Phone in the cradle"],"findings":[
              {"name":"Hinge clearance","status":"checked","detail":"0.4 mm all round"},
              {"name":"Cable exit","status":"issue","detail":"<b>Blocked</b> by [the clip](https://example.com)"},
              {"name":"Tape hold","status":"unresolved","detail":"Adhesive strength wasn't measured."}],"limitations":["Heat was not modelled"]}}"""
        val part = """{"model":"versions/part/model.stl","renders":[],"designChecks":{"id":"${"1b".repeat(32)}","scope":"part",
            "conditions":[],"findings":[{"name":"Clip wall","status":"checked","detail":"3 mm thick"}],"limitations":["Only the clip"]}}"""
        showPage(id, WireJson.parseToJsonElement(
            """{"id":"$id","title":"Dash mount","state":"ready","kind":"fit","createdAtMs":1,"updatedAtMs":2,"photos":[],
               "passes":[{"startedAtMs":1,"endedAtMs":2,"status":"done"}],"current":$newest,
               "plates":[{"id":"1:1","fileIndex":0,"plateIndex":1,"name":"Plate 1","fileName":"mount.3mf","selected":true,"sliced":false,"status":"ready"}],
               "versions":[${version("none", 1, """{"model":"versions/none/model.stl","renders":[]}""")},${version("part", 2, part)},${version("newest", 3, newest)}]}""").jsonObject)
        val toggle = compose.onNode(hasTestTag("design-checks-toggle"))
        fun state(value: String) = SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, value)
        fun inChecks(text: String) = compose.onAllNodes(hasText(text) and hasAnyAncestor(hasTestTag("design-checks")))
        toggle.performScrollTo().assert(state("Collapsed")).assertTextContains("Design checks").assertTextContains("Whole assembly").assertTextContains("Physical testing needed")
        inChecks("Conditions").assertCountEquals(0)
        inChecks("Checked · Hinge clearance").assertCountEquals(0)
        fun top(tag: String) = compose.onNode(hasTestTag(tag)).fetchSemanticsNode().positionInRoot.y
        assertTrue("the checks are their own card under the draft's note", top("design-checks") > top("draft-design"))

        toggle.performClick().assert(state("Expanded")).assertTextContains("Whole assembly").assertTextContains("Physical testing needed")
        for (text in listOf("Conditions", "•  Phone in the cradle", "Checked · Hinge clearance", "0.4 mm all round", "Issue · Cable exit",
            "<b>Blocked</b> by [the clip](https://example.com)", "Unresolved · Tape hold", "Adhesive strength wasn't measured.", "Limitations", "•  Heat was not modelled"))
            inChecks(text).assertCountEquals(1)
        compose.onAllNodes(hasText("Hinge clearance", substring = true)).assertCountEquals(1)

        // An earlier design on the stage: its own checks, collapsed again with scope visible in the header.
        compose.onNode(hasTestTag("design-part")).performScrollTo().performClick()
        toggle.performScrollTo().assert(state("Collapsed")).assertTextContains("Part").assertTextContains("Physical testing needed").performClick()
        inChecks("Checked · Clip wall").assertCountEquals(1)
        inChecks("•  Only the clip").assertCountEquals(1)
        inChecks("Conditions").assertCountEquals(0)
        compose.onNode(hasTestTag("design-none")).performScrollTo().performClick()
        compose.onAllNodes(hasTestTag("design-checks")).assertCountEquals(0)
        compose.onAllNodes(hasText("Physical testing needed")).assertCountEquals(0)
    }

    /** #691 with projects present: a multi-part design's stage turns its parts, each in its own colour, and shows its
     *  picture until the meshes are here (here they never come, so it says so); a one-colour design keeps its picture. */
    @Test fun aMultiPartDesignsStageDrawsEachPartInItsOwnColourWithProjectsPresent() {
        val id = "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a05"
        val case = WireJson.parseToJsonElement(contractFixture("project-parts.json").readText()).jsonObject["cases"]!!.jsonArray[0].jsonObject
        val data = JsonObject(mapOf("id" to JsonPrimitive(id), "title" to JsonPrimitive("Desk sign"), "state" to JsonPrimitive("ready"),
            "createdAtMs" to JsonPrimitive(1), "updatedAtMs" to JsonPrimitive(2), "photos" to JsonArray(emptyList()),
            "passes" to WireJson.parseToJsonElement("[{\"startedAtMs\":1,\"endedAtMs\":2,\"status\":\"done\"}]")) + case["object"]!!.jsonObject)
        app.pairingStore.save(v2Record(ADDRESSES[0]), false)
        val fake = FakeTransport { request, _ -> when {
            request.url.endsWith("/v1/objects/$id") -> HttpReply(200, WireJson.encodeToString(JsonElement.serializer(), JsonObject(mapOf("object" to data))).toByteArray())
            else -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "not here")))
        } }
        app.pairing = PairingClient(app.pairingStore, fake)
        app.companion = CompanionClient(app.pairing, fake, null, null, app.cacheDir)
        state.projects.value = listOf(project("other", "Existing project", "ready"), requireNotNull(Project.decode(data)))
        state.loaded.value = true
        compose.setContent { WithApp { com.scantomake.counterpart.ui.ProjectScreen(id, back = {}, print = {}, printing = {}, scan = {}) } }
        compose.onNode(hasTestTag("gallery-stage-parts")).assertExists()
        compose.onNode(hasContentDescription("Your copy in 2 parts, each in its own colour")).assertExists()
        val notAvailable = hasTestTag("gallery-stage-parts") and androidx.compose.ui.test.SemanticsMatcher.expectValue(androidx.compose.ui.semantics.SemanticsProperties.StateDescription, "not available")
        compose.waitUntil(5_000) { compose.onAllNodes(notAvailable).fetchSemanticsNodes().isNotEmpty() }
        // The parts are asked for together, and the first refusal calls off the rest: either can be the one that was sent.
        assertTrue("the stage asked for a part's mesh: ${fake.paths}", fake.paths.any { "/current/parts/part-" in it })
        // Its meshes didn't come: the stage keeps the design's picture, never an empty stage.
        compose.onNode(hasTestTag("gallery-stage-picture")).assertExists()
        compose.onNode(notAvailable).assertExists()
    }

    /** Design §3.3 with projects present (AGENTS.md "Every layout"): a copy whose scan is really the thing a case must fit
     *  offers Make something else from this scan on its page, and its New opens holding that scan, asking first. */
    @Test fun aCopysPageOffersMakeSomethingElseFromItsScanWithProjectsPresent() {
        val id = "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a01"
        val data = WireJson.parseToJsonElement(
            """{"id":"$id","title":"Leatherman Wave+ replica","state":"ready","kind":"copy","scan":"scan.usdz","createdAtMs":1,"updatedAtMs":2,
               "photos":[],"passes":[{"startedAtMs":1,"endedAtMs":2,"status":"done"}]}""").jsonObject
        app.pairingStore.save(v2Record(ADDRESSES[0]), false)
        val fake = FakeTransport { request, _ -> when {
            request.url.endsWith("/v1/objects/$id") -> HttpReply(200, WireJson.encodeToString(JsonElement.serializer(), JsonObject(mapOf("object" to data))).toByteArray())
            else -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "not here")))
        } }
        app.pairing = PairingClient(app.pairingStore, fake)
        app.companion = CompanionClient(app.pairing, fake, null, null, app.cacheDir)
        state.projects.value = listOf(project("other", "Existing project", "ready"), requireNotNull(Project.decode(data)))
        state.loaded.value = true
        // One composition (a test can set its content once): the page's action opens New holding the scan.
        var seed by mutableStateOf<String?>(null)
        compose.setContent { WithApp {
            val held = seed
            if (held == null) com.scantomake.counterpart.ui.ProjectScreen(id, back = {}, print = {}, printing = {}, scan = {}, makeFromScan = { seed = id })
            else com.scantomake.counterpart.ui.NewProjectScreen(job = null, close = {}, started = {}, scan = {}, seed = held)
        } }
        compose.onNode(hasTestTag("make-from-scan")).performScrollTo().assertExists().performClick()
        compose.waitForIdle()
        assertEquals("the page's action opens New holding the scan", id, seed)
        compose.onNode(hasTestTag("scan-use")).assertExists()
        compose.onNodeWithText("Make something that fits this").assertExists()
        compose.onNodeWithText("Just save this scan").assertDoesNotExist()
    }

    /** The companion answers `GET /v1/objects/<id>` with [data] and `PATCH …/settings` with it too, keeping the bodies. */
    private fun answerProject(data: JsonObject, patches: MutableList<String> = mutableListOf()): FakeTransport {
        val id = data["id"]!!.jsonPrimitive.content
        val body = WireJson.encodeToString(JsonElement.serializer(), JsonObject(mapOf("object" to data))).toByteArray()
        app.pairingStore.save(v2Record(ADDRESSES[0]), false)
        val fake = FakeTransport { request, _ -> when {
            request.method == "PATCH" && request.url.endsWith("/v1/objects/$id/settings") -> { synchronized(patches) { patches += String(request.body!!) }; HttpReply(200, body) }
            request.url.endsWith("/v1/objects/$id") -> HttpReply(200, body)
            else -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "not here")))
        } }
        app.pairing = PairingClient(app.pairingStore, fake)
        app.companion = CompanionClient(app.pairing, fake, null, null, app.cacheDir)
        return fake
    }

    /**
     * #616 slice 1 on Android (#743), with projects present: a changed-but-printed project's page lists its printed
     * design under What you have with that design's own It works; opening it puts its own render on the stage with a
     * bar back to the newest, while Print, changes and the project's status wait. A one-design project's page has no
     * sections at all.
     */
    @Test fun aChangedButPrintedProjectStillShowsItsPrintedDesignWithProjectsPresent() {
        val raw = parseObject(contractFixture("project-versions.json").readText())!!["project"]!!.jsonObject
        val first = "10000000-0000-4000-8000-000000000001"
        // The printed design not yet answered, so its own Did it fit? is offered.
        val data = JsonObject(raw + ("versions" to JsonArray(raw["versions"]!!.jsonArray.map { v ->
            if (v.jsonObject["id"]!!.jsonPrimitive.content == first) JsonObject(v.jsonObject - "outcome") else v })))
        val id = data["id"]!!.jsonPrimitive.content
        val patches = mutableListOf<String>()
        val fake = answerProject(data, patches)
        state.projects.value = listOf(project("other", "Existing project", "ready"), requireNotNull(Project.decode(data)))
        state.loaded.value = true
        compose.setContent { WithApp { com.scantomake.counterpart.ui.ProjectScreen(id, back = {}, print = {}, printing = {}, scan = {}) } }
        compose.onNodeWithTag("design-history").performScrollTo().assertExists()
        compose.onNodeWithText("What you have").assertExists()
        compose.onNodeWithText("Earlier designs").assertExists()
        compose.onNodeWithTag("design-$first").performScrollTo().assertTextContains("Printed Nov", substring = true)
            .assertTextContains("Workshop printer", substring = true).assertTextContains("Did it fit?", substring = true)
        compose.onNodeWithTag("design-10000000-0000-4000-8000-000000000002").assertExists()
        compose.onNodeWithTag("design-10000000-0000-4000-8000-000000000003").assertDoesNotExist()
        // That design's own answer names it.
        compose.onNodeWithTag("design-$first-works").performScrollTo().performClick()
        compose.waitUntil(5_000) { synchronized(patches) { patches.isNotEmpty() } }
        assertEquals("""{"status":"works","versionId":"$first"}""", synchronized(patches) { patches.single() })
        // Opened: its own picture on the stage, the bar, and the project's actions wait for the newest.
        compose.onNodeWithTag("design-$first").performScrollTo().performClick()
        compose.onNodeWithTag("viewing-earlier-design").performScrollTo().assertExists()
        compose.onNodeWithText("Earlier design · Printed Nov", substring = true).assertExists()
        compose.onNodeWithText("Ready to print").assertDoesNotExist()
        compose.onNodeWithText("Show the newest design to print or ask for changes.").assertExists()
        compose.onNodeWithTag("print").performScrollTo().assertIsNotEnabled()
        compose.waitUntil(5_000) { fake.paths.any { it.endsWith("/versions/$first/renders/front.png") } }
        compose.onNodeWithContentDescription("More").performClick()
        compose.onAllNodesWithText("Status:", substring = true).assertCountEquals(0)
        compose.onNodeWithText("Duplicate").assertExists()
        compose.onNodeWithTag("show-newest").performScrollTo().performClick()
        compose.onNodeWithTag("viewing-earlier-design").assertDoesNotExist()
        compose.onNodeWithText("New one ready · printed", substring = true).assertExists()
        compose.onNodeWithTag("print").performScrollTo().assertIsEnabled()
    }

    @Test fun aProjectWithOneDesignHasNoDesignSectionsWithProjectsPresent() {
        val raw = parseObject(contractFixture("project-versions.json").readText())!!["project"]!!.jsonObject
        val data = JsonObject(raw + ("versions" to JsonArray(listOf(raw["versions"]!!.jsonArray.last()))) + ("prints" to JsonArray(emptyList())))
        val id = data["id"]!!.jsonPrimitive.content
        answerProject(data)
        state.projects.value = listOf(project("other", "Existing project", "ready"), requireNotNull(Project.decode(data)))
        state.loaded.value = true
        compose.setContent { WithApp { com.scantomake.counterpart.ui.ProjectScreen(id, back = {}, print = {}, printing = {}, scan = {}) } }
        compose.onNodeWithTag("print").performScrollTo().assertIsEnabled()
        compose.onNodeWithTag("design-history").assertDoesNotExist()
        compose.onNodeWithText("What you have").assertDoesNotExist()
    }

    /** #788 with projects present (AGENTS.md "Every layout"): a code design pass that ended with no run the engine let the
     *  designer make final keeps its last valid run as a draft. Its page shows the one plain line and the printer MCP's
     *  reasons as given (two, then Show all), and Print and Ask for changes stay. An older MCP's draft has no reasons.
     *  From the shared `packages/contracts/fixtures/project-draft.json`. */
    @Test fun aDraftDesignSaysItIsNotFinishedWithTheEnginesReasonsWithProjectsPresent() {
        val doc = parseObject(contractFixture("project-draft.json").readText())!!
        val projects = doc["projects"]!!.jsonObject
        val round4 = projects["round4"]!!.jsonObject
        val data = round4["project"]!!.jsonObject
        val reasons = round4["reasons"]!!.jsonArray.map { it.jsonPrimitive.content }
        val id = data["id"]!!.jsonPrimitive.content
        answerProject(data)
        state.projects.value = listOf(project("other", "Existing project", "ready"), requireNotNull(Project.decode(data)))
        state.loaded.value = true
        compose.setContent { WithApp { com.scantomake.counterpart.ui.ProjectScreen(id, back = {}, print = {}, printing = {}, scan = {}) } }
        compose.onNodeWithTag("draft-design-line").performScrollTo().assertTextContains(doc["line"]!!.jsonPrimitive.content, substring = true)
        compose.onNodeWithText("Not finished").assertExists() // the stage's capsule, exactly
        compose.onAllNodesWithTag("draft-design-reason").assertCountEquals(2)
        compose.onNodeWithText(reasons[0], substring = true).assertExists()
        compose.onNodeWithTag("draft-design-more").performScrollTo().assertTextContains("Show all 3").performClick()
        compose.onAllNodesWithTag("draft-design-reason").assertCountEquals(3)
        compose.onNodeWithTag("print").performScrollTo().assertIsEnabled()
        compose.onNodeWithText("Ask for changes").assertExists()
    }

    @Test fun anOlderMCPsDraftShowsTheLineAndNoReasonsWithProjectsPresent() {
        val doc = parseObject(contractFixture("project-draft.json").readText())!!
        val data = doc["projects"]!!.jsonObject["older"]!!.jsonObject["project"]!!.jsonObject
        val id = data["id"]!!.jsonPrimitive.content
        answerProject(data)
        state.projects.value = listOf(project("other", "Existing project", "ready"), requireNotNull(Project.decode(data)))
        state.loaded.value = true
        compose.setContent { WithApp { com.scantomake.counterpart.ui.ProjectScreen(id, back = {}, print = {}, printing = {}, scan = {}) } }
        compose.onNodeWithTag("draft-design-line").performScrollTo().assertExists()
        compose.onAllNodesWithTag("draft-design-reason").assertCountEquals(0)
        compose.onNodeWithTag("draft-design-more").assertDoesNotExist()
        compose.onNodeWithTag("print").performScrollTo().assertIsEnabled()
    }

    @Test fun anEarlierPrintRemainsVisibleOnItsCardWithProjectsPresent() {
        val data = parseObject(contractFixture("project-versions.json").readText())!!["project"]!!.jsonObject
        val printed = requireNotNull(Project.decode(data))
        state.projects.value = listOf(project("other", "Existing project", "ready"), printed)
        state.loaded.value = true
        home()
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText(requireNotNull(printed.title)))
        compose.onNodeWithText("New one ready · printed", substring = true).assertExists()
    }

    /** The page can show an earlier design, and the newest is then the one that opens. A design being looked at that
     *  becomes the page's own hands the stage back to the page, and a later one is never covered by it again. */
    @Test fun theStageFollowsThePagesOwnDesignWithProjectsPresent() {
        val raw = parseObject(contractFixture("project-versions.json").readText())!!["project"]!!.jsonObject
        val wider = "10000000-0000-4000-8000-000000000002"
        val newest = "10000000-0000-4000-8000-000000000003"
        fun at(designId: String) = JsonObject(raw + ("current" to JsonObject(raw["current"]!!.jsonObject + ("designId" to JsonPrimitive(designId)))))
        fun show(designId: String) { compose.runOnUiThread { state.show(requireNotNull(Project.decode(at(designId)))) }; compose.waitForIdle() }
        answerProject(at(newest))
        val id = raw["id"]!!.jsonPrimitive.content
        state.projects.value = listOf(project("other", "Existing project", "ready"), requireNotNull(Project.decode(at(newest))))
        state.loaded.value = true
        compose.setContent { WithApp { com.scantomake.counterpart.ui.ProjectScreen(id, back = {}, print = {}, printing = {}, scan = {}) } }
        compose.onNodeWithTag("design-$wider").performScrollTo().performClick()
        compose.onNodeWithTag("viewing-earlier-design").assertExists()
        show(wider)
        compose.onNodeWithTag("viewing-earlier-design").assertDoesNotExist()
        compose.onNodeWithTag("print").performScrollTo().assertIsEnabled()
        compose.onNodeWithTag("design-$wider").assertDoesNotExist()
        show(newest)
        compose.onNodeWithTag("viewing-earlier-design").assertDoesNotExist()
        show(wider)
        compose.onNodeWithTag("design-$newest").performScrollTo().performClick()
        compose.onNodeWithTag("viewing-earlier-design").assertExists()
        compose.onNodeWithText("Show current design").assertExists()
        compose.onNodeWithTag("print").performScrollTo().assertIsNotEnabled()
    }

    private val firstDesign = "10000000-0000-4000-8000-000000000001"

    /** The shared `project-versions.json` project with [extra] wire fields, on its page with another project present. */
    private fun versionsPage(extra: String, before: (String) -> Unit = {}): String {
        val raw = parseObject(contractFixture("project-versions.json").readText())!!["project"]!!.jsonObject
        val data = JsonObject(raw + parseObject("{$extra}")!!)
        val id = data["id"]!!.jsonPrimitive.content
        answerProject(data)
        state.projects.value = listOf(project("other", "Existing project", "ready"), requireNotNull(Project.decode(data)))
        state.loaded.value = true
        before(id)
        compose.setContent { WithApp { com.scantomake.counterpart.ui.ProjectScreen(id, back = {}, print = {}, printing = {}, scan = {}) } }
        compose.waitForIdle()
        return id
    }

    /** #755 review (the Mac's `blocked = viewingDesign != nil`): every send or answer on the page goes to the newest
     *  design, so each of [controls] acts with the newest on the stage, waits while the earlier printed design is shown,
     *  and acts again after Show the Newest. */
    private fun waitsWhileAnEarlierDesignIsShown(vararg controls: () -> SemanticsNodeInteraction) {
        controls.forEach { it().performScrollTo().assertIsEnabled() }
        compose.onNodeWithTag("design-$firstDesign").performScrollTo().performClick()
        compose.onNodeWithTag("viewing-earlier-design").assertExists()
        controls.forEach { it().performScrollTo().assertIsNotEnabled() }
        compose.onNodeWithTag("show-newest").performScrollTo().performClick()
        compose.onNodeWithTag("viewing-earlier-design").assertDoesNotExist()
        controls.forEach { it().performScrollTo().assertIsEnabled() }
    }

    @Test fun theComputersQuestionWaitsWhileAnEarlierDesignIsShownWithProjectsPresent() {
        versionsPage(""""state":"needs-closeup","ask":{"id":"1af638c1-ec63-46fc-aa2f-e74cd29df231","question":"Which side is the back?",
            "answers":["camera","photos","best-guess","text"],"status":"open"}""")
        compose.onNodeWithTag("ask-text").performScrollTo().performTextInput("The flat side.")
        waitsWhileAnEarlierDesignIsShown({ compose.onNodeWithText("Make Your Best Guess") }, { compose.onNodeWithText("Take a Photo") },
            { compose.onNodeWithText("Choose") }, { compose.onNodeWithText("Send Answer") })
    }

    @Test fun aSizeQuestionWaitsWhileAnEarlierDesignIsShownWithProjectsPresent() {
        versionsPage(""""state":"needs-closeup","ask":{"id":"1af638c1-ec63-46fc-aa2f-e74cd29df231","question":"Can you confirm the size?",
            "kind":"sizes","answers":["sizes","text","camera"],"status":"open","sizes":[{"id":"size-1","label":"width","mm":64,"from":"scan"}]}""")
        waitsWhileAnEarlierDesignIsShown({ compose.onNodeWithTag("ask-sizes-confirm") }, { compose.onNodeWithText("Caliper Photo") })
    }

    @Test fun aPlateOrFileQuestionWaitsWhileAnEarlierDesignIsShownWithProjectsPresent() {
        versionsPage(""""state":"needs-closeup","ask":{"id":"1af638c1-ec63-46fc-aa2f-e74cd29df231","question":"Which plate?","type":"choice","kind":"choice",
            "options":[{"id":"plate-1","label":"Plate 1"}],"status":"open"}""")
        waitsWhileAnEarlierDesignIsShown({ compose.onNodeWithText("Plate 1") })
    }

    @Test fun aModelFileQuestionWaitsWhileAnEarlierDesignIsShownWithProjectsPresent() {
        versionsPage(""""state":"needs-closeup","ask":{"id":"1af638c1-ec63-46fc-aa2f-e74cd29df231","question":"Choose the model file.","type":"file","kind":"file","status":"open"}""")
        waitsWhileAnEarlierDesignIsShown({ compose.onNodeWithText("Choose the Model File") })
    }

    @Test fun aRebuiltModelReviewWaitsWhileAnEarlierDesignIsShownWithProjectsPresent() {
        versionsPage(""""state":"needs-closeup","reconstructionReview":{"id":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","kind":"region",
            "preview":"reconstruction-preview.stl?reviewId=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","boundsMin":[0,0,0],"boundsMax":[2,3,4],
            "extents":{"x":2,"y":3,"z":4},"scaleKnown":false}""")
        waitsWhileAnEarlierDesignIsShown({ compose.onNodeWithText("Crop box") })
    }

    @Test fun thePrintersQuestionASavedSendAndTheMenuWaitWhileAnEarlierDesignIsShownWithProjectsPresent() {
        versionsPage(""""scan":"scan.usdz","printConfirmation":{"id":"c1","message":"Is the plate clear?","expiresAtMs":9999999999999,"supported":true,
            "fields":[{"name":"speed","title":"Speed","type":"string","enum":["a","b"],"enumNames":["Slow","Fast"],"default":"a"}]}""") { id ->
            state.sendFailures.value = mapOf(id to "Your computer didn't answer.")
        }
        waitsWhileAnEarlierDesignIsShown({ compose.onNodeWithText("Don't Print") }, { compose.onAllNodes(hasText("Print") and hasAnySibling(hasText("Don't Print")))[0] },
            { compose.onNodeWithText("Send to Your Computer") }, { compose.onNodeWithTag("make-from-scan") })
        // The ⋮ menu: nothing in it acts on the project while the earlier design is shown.
        compose.onNodeWithTag("design-$firstDesign").performScrollTo().performClick()
        compose.onNodeWithContentDescription("More").performClick()
        listOf("Hide from Home", "Duplicate", "Delete Project", ScanLineage.ACTION).forEach { compose.onAllNodesWithText(it).assertAll(isNotEnabled()) }
    }

    @Test fun importingMoreModelFilesWaitsWhileAnEarlierDesignIsShownWithProjectsPresent() {
        versionsPage(""""kind":"published","plates":[{"id":"0:1","fileIndex":0,"plateIndex":1,"name":"Plate 1","fileName":"hanger.3mf",
            "selected":true,"sliced":true,"status":"ready"}]""")
        waitsWhileAnEarlierDesignIsShown({ compose.onNodeWithText("Import More Model Files") })
    }

    @Test fun finishingADraftsSendWaitsWhileAnEarlierDesignIsShownWithProjectsPresent() {
        versionsPage(""""state":"new","scan":"scan.usdz"""")
        waitsWhileAnEarlierDesignIsShown({ compose.onNodeWithText("Send to Your Computer") })
    }

    /** #613 (from #600's review, F4), with projects present: a project made from another shows that one's conversation,
     *  read-only, above its own request; the From line opens the source, and says "since deleted" once it is gone. */
    @Test fun aProjectMadeFromAnotherShowsThatOnesConversationWithProjectsPresent() {
        val rows = WireJson.parseToJsonElement(contractFixture("inherited-history.json").readText()).jsonArray.map { it.jsonObject }
        val source = requireNotNull(Project.decode(rows[0]))
        val copy = requireNotNull(Project.decode(rows[1]))
        answerProject(rows[1])
        state.projects.value = listOf(project("other", "Existing project", "ready"), source, copy)
        state.loaded.value = true
        var opened: String? = null
        compose.setContent { WithApp { com.scantomake.counterpart.ui.ProjectScreen(copy.id, back = {}, print = {}, printing = {}, scan = {}, open = { opened = it }) } }
        compose.onNodeWithTag("inherited-from").performScrollTo().assertTextEquals("From “Forester phone mount”")
        compose.onNodeWithText("Which case is on the phone?").assertExists()
        compose.onNodeWithText("Made a holder for that case.").assertExists()
        // Its own request comes after the conversation it was made from.
        // Both read at one scroll position.
        val asked = compose.onNodeWithText("You asked").performScrollTo().fetchSemanticsNode().positionInRoot.y
        val from = compose.onNodeWithTag("inherited-from").fetchSemanticsNode().positionInRoot.y
        assertTrue("the source's words come first: $from < $asked", from < asked)
        compose.onNodeWithText("Add a swivel.").assertExists()
        compose.onNodeWithTag("inherited-from").performScrollTo().performClick()
        compose.waitForIdle()
        assertEquals(source.id, opened)
        // The source deleted: the line says so and opens nothing; the words stay.
        opened = null
        state.projects.value = listOf(project("other", "Existing project", "ready"), copy)
        compose.waitForIdle()
        compose.onNodeWithTag("inherited-from").performScrollTo().assertTextEquals("From “Forester phone mount”, since deleted").performClick()
        compose.waitForIdle()
        assertNull(opened)
        compose.onNodeWithText("Which case is on the phone?").assertExists()
    }

    private val keptScan = "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a0a"
    private fun keptScanProject(id: String = keptScan, title: String = "Leatherman Wave+ replica", createdAtMs: Long = 1, from: String? = null) =
        requireNotNull(Project.decode(WireJson.parseToJsonElement(
            """{"id":"$id","title":"$title","state":"ready","kind":"${if (from == null) "copy" else "fit"}","scan":"scan.usdz","createdAtMs":$createdAtMs,"updatedAtMs":2,"photos":[],"passes":[]""" +
                (from?.let { ""","scanFrom":{"id":"$it","title":"Leatherman Wave+ replica"}""" } ?: "") + "}").jsonObject))

    /** The companion answers make-from-scan with a new fit project, keeping the bodies it was sent; a kept scan is listed. */
    private fun answerMakeFromScan(sent: MutableList<JsonObject>) {
        app.pairingStore.save(v2Record(ADDRESSES[0]), false)
        val made = WireJson.parseToJsonElement(
            """{"id":"made","title":"Belt case","state":"new","kind":"fit","scan":"scan.usdz","createdAtMs":3,"updatedAtMs":3,"photos":[],"passes":[],
               "scanFrom":{"id":"$keptScan","title":"Leatherman Wave+ replica"}}""").jsonObject
        val fake = FakeTransport { request, _ -> when {
            request.url.endsWith("/v1/objects/$keptScan/make-from-scan") -> {
                synchronized(sent) { sent += WireJson.parseToJsonElement(String(request.body!!)).jsonObject }
                HttpReply(201, WireJson.encodeToString(JsonElement.serializer(), JsonObject(mapOf("object" to made))).toByteArray())
            }
            else -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "not here")))
        } }
        app.pairing = PairingClient(app.pairingStore, fake)
        app.companion = CompanionClient(app.pairing, fake, null, null, app.cacheDir)
        state.projects.value = listOf(project("other", "Existing project", "ready"), keptScanProject())
        state.loaded.value = true
    }

    /** PR #570 review: a fit made from a kept scan offers the same Exact size choice as New after a scan, starts on the
     *  scan's size (its checked sizes go with it), and sends that choice, with projects present. */
    @Config(qualifiers = "w411dp-h891dp")
    @Test fun aFitFromAKeptScanStartsOnTheScansSizeAndSendsItWithProjectsPresent() {
        val sent = mutableListOf<JsonObject>(); answerMakeFromScan(sent)
        var started: String? = null
        compose.setContent { WithApp { NewProjectScreen(job = null, close = {}, started = { started = it }, scan = {}, seed = keptScan) } }
        compose.onNodeWithTag("fit-size-scan").assertDoesNotExist()
        compose.onNodeWithTag("scan-use-fit").performClick()
        for (tag in listOf("fit-size-lookup", "fit-size-measured", "fit-size-scan")) compose.onNodeWithTag(tag).assertExists()
        compose.onNodeWithTag("fit-size-scan-line").performScrollTo().assertIsDisplayed()
        // As on the iPhone: a kept scan's caliper photo goes in its conversation after, not here.
        compose.onNodeWithTag("fit-caliper-photo").assertDoesNotExist()
        compose.onNodeWithTag("describe").performScrollTo().performTextInput("A belt case for it")
        compose.onNodeWithTag("send").performClick()
        compose.waitUntil(5_000) { started != null }
        assertEquals("made", started)
        assertEquals("""{"sizeSource":"scan"}""", synchronized(sent) { sent.single()["fit"].toString() })
    }

    /** I measured on a kept scan: Send with nothing measured goes to the fields and sends nothing; then the size goes. */
    @Config(qualifiers = "w411dp-h891dp")
    @Test fun aFitFromAKeptScanSendsWhatYouMeasuredWithProjectsPresent() {
        val sent = mutableListOf<JsonObject>(); answerMakeFromScan(sent)
        var started: String? = null
        compose.setContent { WithApp { NewProjectScreen(job = null, close = {}, started = { started = it }, scan = {}, seed = keptScan) } }
        compose.onNodeWithTag("scan-use-fit").performClick()
        compose.onNodeWithTag("describe").performScrollTo().performTextInput("A belt case for it")
        compose.onNodeWithTag("fit-size-measured").performScrollTo().performClick()
        compose.onNodeWithTag("send").performClick()
        compose.onNodeWithTag("fit-size-missing").assertExists().assertTextContains("Enter at least one measurement in millimetres.")
        compose.onNodeWithTag("fit-size-longest").assertIsFocused()
        compose.waitForIdle()
        assertTrue("nothing is sent without a size", synchronized(sent) { sent.isEmpty() })
        compose.onNodeWithTag("fit-size-longest").performTextInput("107")
        compose.onNodeWithTag("send").performClick()
        compose.waitUntil(5_000) { started != null }
        assertEquals("""{"sizeSource":"measured","measured":[{"id":"longest","label":"longest side","mm":107}]}""",
            synchronized(sent) { sent.single()["fit"].toString() })
    }

    /** PR #570 review: photos added to a draft, then a kept scan chosen, then Remove: the draft comes back with its photos. */
    @Config(qualifiers = "w411dp-h891dp")
    @Test fun choosingAKeptScanThenRemoveKeepsTheDraftsPhotosWithProjectsPresent() {
        state.projects.value = listOf(project("other", "Existing project", "ready"), keptScanProject())
        state.loaded.value = true
        val photo = File(app.cacheDir, "picked.jpg").apply {
            outputStream().use { android.graphics.Bitmap.createBitmap(8, 8, android.graphics.Bitmap.Config.ARGB_8888).compress(android.graphics.Bitmap.CompressFormat.JPEG, 90, it) }
        }
        // The photo picker answers at once with one JPEG.
        val registry = object : androidx.activity.result.ActivityResultRegistry() {
            override fun <I, O> onLaunch(requestCode: Int, contract: androidx.activity.result.contract.ActivityResultContract<I, O>, input: I,
                                         options: androidx.core.app.ActivityOptionsCompat?) {
                dispatchResult(requestCode, listOf(android.net.Uri.fromFile(photo)))
            }
        }
        val owner = object : androidx.activity.result.ActivityResultRegistryOwner {
            override val activityResultRegistry: androidx.activity.result.ActivityResultRegistry get() = registry
        }
        compose.setContent {
            CompositionLocalProvider(androidx.activity.compose.LocalActivityResultRegistryOwner provides owner) {
                WithApp { NewProjectScreen(job = null, close = {}, started = {}, scan = {}) }
            }
        }
        compose.onNodeWithText("From Photos").performScrollTo().performClick()
        compose.waitUntil(5_000) { compose.onAllNodesWithText("Added").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Added").performScrollTo().assertExists()
        compose.onNodeWithTag("existing-scan-$keptScan").performScrollTo().performClick()
        compose.onNodeWithTag("scan-use-source").assertExists()
        compose.onNodeWithText("Remove").performClick()
        compose.onNodeWithText("Added").performScrollTo().assertExists()
        compose.onAllNodes(hasContentDescription("Remove")).assertCountEquals(1)
    }

    /** PR #570 review: a scan with several projects made from it lists them all to choose from, not just the newest. */
    @Config(qualifiers = "w411dp-h891dp")
    @Test fun aScanWithSeveralProjectsMadeFromItListsThemAllWithProjectsPresent() {
        val source = keptScanProject()
        val data = WireJson.parseToJsonElement(
            """{"id":"$keptScan","title":"Leatherman Wave+ replica","state":"ready","kind":"copy","scan":"scan.usdz","createdAtMs":1,"updatedAtMs":2,"photos":[],"passes":[]}""").jsonObject
        app.pairingStore.save(v2Record(ADDRESSES[0]), false)
        val fake = FakeTransport { request, _ -> when {
            request.url.endsWith("/v1/objects/$keptScan") -> HttpReply(200, WireJson.encodeToString(JsonElement.serializer(), JsonObject(mapOf("object" to data))).toByteArray())
            else -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "not here")))
        } }
        app.pairing = PairingClient(app.pairingStore, fake)
        app.companion = CompanionClient(app.pairing, fake, null, null, app.cacheDir)
        state.projects.value = listOf(project("other", "Existing project", "ready"), source,
            keptScanProject("belt", "Belt case", 2, from = keptScan), keptScanProject("clip", "Pocket clip", 3, from = keptScan))
        state.loaded.value = true
        var opened: String? = null
        compose.setContent { WithApp { com.scantomake.counterpart.ui.ProjectScreen(keptScan, back = {}, print = {}, printing = {}, scan = {}, open = { opened = it }) } }
        compose.onNodeWithTag("scan-made").performScrollTo().assertTextContains("Also made from this scan: 2 projects").performClick()
        compose.waitForIdle()
        assertEquals("a tap with two made opens neither until one is chosen", null, opened)
        compose.onNodeWithTag("scan-made-clip").assertExists()
        compose.onNodeWithTag("scan-made-belt").assertExists().performClick()
        compose.waitForIdle()
        assertEquals("belt", opened)
    }

    /** A size question is number fields, not a camera:
     *  one field per size the computer asked about, in its words and prefilled, with Confirm; the numbers go back as
     *  numbers, with projects present. */
    @Test fun aSizeQuestionShowsItsNumbersPrefilledAndSendsNumbersWithProjectsPresent() {
        val id = "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a04"
        val data = WireJson.parseToJsonElement(
            """{"id":"$id","title":"Wall holder for three","instructions":"Make something that holds three of these","state":"needs-closeup","kind":"fit",
               "createdAtMs":1,"updatedAtMs":2,"photos":[],"passes":[{"startedAtMs":1,"endedAtMs":2,"status":"needs_closeup"}],
               "ask":{"id":"1af638c1-ec63-46fc-aa2f-e74cd29df231","question":"Can you confirm or correct what the scan reads?",
                      "kind":"sizes","answers":["sizes","text","camera"],"status":"open",
                      "sizes":[{"id":"size-1","label":"width at the widest point","mm":64,"from":"scan"},
                               {"id":"size-2","label":"width at the waist","mm":53.5,"from":"scan"}]}}""").jsonObject
        app.pairingStore.save(v2Record(ADDRESSES[0]), false)
        var sent: String? = null
        val fake = FakeTransport { request, _ -> when {
            request.url.endsWith("/v1/objects/$id/closeup") -> { sent = request.body?.toString(Charsets.UTF_8); HttpReply(200, WireJson.encodeToString(JsonElement.serializer(), JsonObject(mapOf("object" to data))).toByteArray()) }
            request.url.endsWith("/v1/objects/$id") -> HttpReply(200, WireJson.encodeToString(JsonElement.serializer(), JsonObject(mapOf("object" to data))).toByteArray())
            else -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "not here")))
        } }
        app.pairing = PairingClient(app.pairingStore, fake)
        app.companion = CompanionClient(app.pairing, fake, null, null, app.cacheDir)
        state.projects.value = listOf(project("other", "Existing project", "ready"), requireNotNull(Project.decode(data)))
        state.loaded.value = true
        compose.setContent { WithApp { com.scantomake.counterpart.ui.ProjectScreen(id, back = {}, print = {}, printing = {}, scan = {}) } }
        compose.onNode(hasTestTag("ask-size-size-1")).performScrollTo().assertTextContains("64")
        compose.onNode(hasTestTag("ask-size-size-2")).performScrollTo().assertTextContains("53.5")
        compose.onNodeWithText("Width at the waist").assertExists()
        compose.onAllNodes(hasText("Read from your scan")).assertCountEquals(2)
        compose.onAllNodes(hasText("Make Your Best Guess")).assertCountEquals(0)
        compose.onAllNodes(hasText("Choose")).assertCountEquals(0)
        compose.onNodeWithText("Caliper Photo").assertExists()
        compose.onNode(hasTestTag("ask-sizes-confirm")).performScrollTo().assertTextContains("Confirm These Sizes").performClick()
        compose.waitUntil(5_000) { sent != null }
        val body = WireJson.parseToJsonElement(sent!!).jsonObject
        assertEquals(WireJson.parseToJsonElement("""[{"id":"size-1","mm":64},{"id":"size-2","mm":53.5}]"""), body["sizes"])
        // #622: Confirm with nothing typed sends no measurement.
        assertEquals(WireJson.parseToJsonElement("[]"), body["measured"])
    }

    /** Review F2 on #456: a question picture that fails to load (the computer asleep) draws nothing, not an empty box
     *  under "The outlined part is what this question is about."; the question and its answers stay. */
    @Test fun aQuestionPictureThatFailsToLoadDrawsNothing() {
        val id = "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a04"
        val data = WireJson.parseToJsonElement(
            """{"id":"$id","title":"Wall holder for three","state":"needs-closeup","createdAtMs":1,"updatedAtMs":2,"photos":[],
               "passes":[{"startedAtMs":1,"endedAtMs":2,"status":"needs_closeup"}],
               "ask":{"id":"1af638c1-ec63-46fc-aa2f-e74cd29df231","question":"Can you confirm the size?",
                      "photo":"asks/1af638c1-ec63-46fc-aa2f-e74cd29df231.jpg","region":{"x":0.42,"y":0.3,"width":0.28,"height":0.34},
                      "answers":["camera","photos","best-guess","text"],"status":"open"}}""").jsonObject
        app.pairingStore.save(v2Record(ADDRESSES[0]), false)
        val fake = FakeTransport { request, _ -> when {
            request.url.endsWith("/v1/objects/$id") -> HttpReply(200, WireJson.encodeToString(JsonElement.serializer(), JsonObject(mapOf("object" to data))).toByteArray())
            else -> json(503, mapOf("error" to mapOf("code" to "unreachable", "message" to "asleep")))
        } }
        app.pairing = PairingClient(app.pairingStore, fake)
        app.companion = CompanionClient(app.pairing, fake, null, null, app.cacheDir)
        state.projects.value = listOf(project("other", "Existing project", "ready"), requireNotNull(Project.decode(data)))
        state.loaded.value = true
        compose.setContent { WithApp { com.scantomake.counterpart.ui.ProjectScreen(id, back = {}, print = {}, printing = {}, scan = {}) } }
        compose.waitUntil(5_000) { fake.paths.any { "/asks/" in it } }
        compose.waitForIdle()
        // The question shows in the status line and in its card; it stays, with its answers.
        compose.onAllNodesWithText("Can you confirm the size?").onFirst().assertExists()
        compose.onNodeWithText("Make Your Best Guess").assertExists()
        compose.onAllNodes(hasTestTag("ask-picture")).assertCountEquals(0)
        compose.onAllNodes(hasText("The outlined part is what this question is about.")).assertCountEquals(0)
    }

    /** Review F6 on #456: all eight EXIF orientations stand the photo upright, mirrored ones included. */
    @Test fun everyExifOrientationStandsThePhotoUpright() {
        val e = android.media.ExifInterface::class.java
        fun o(name: String) = e.getField(name).getInt(null)
        assertEquals(0f to false, com.scantomake.counterpart.ui.uprightTurn(o("ORIENTATION_NORMAL")))
        assertEquals(0f to true, com.scantomake.counterpart.ui.uprightTurn(o("ORIENTATION_FLIP_HORIZONTAL")))
        assertEquals(180f to false, com.scantomake.counterpart.ui.uprightTurn(o("ORIENTATION_ROTATE_180")))
        assertEquals(180f to true, com.scantomake.counterpart.ui.uprightTurn(o("ORIENTATION_FLIP_VERTICAL")))
        assertEquals(90f to true, com.scantomake.counterpart.ui.uprightTurn(o("ORIENTATION_TRANSPOSE")))
        assertEquals(90f to false, com.scantomake.counterpart.ui.uprightTurn(o("ORIENTATION_ROTATE_90")))
        assertEquals(-90f to true, com.scantomake.counterpart.ui.uprightTurn(o("ORIENTATION_TRANSVERSE")))
        assertEquals(-90f to false, com.scantomake.counterpart.ui.uprightTurn(o("ORIENTATION_ROTATE_270")))
    }

    @Test fun printerAttentionAndPrintingStayVisibleWithProjects() {
        state.projects.value = listOf(requireNotNull(Project.decode(WireJson.parseToJsonElement(
            """{"id":"clip","title":"Cable clip","state":"printing","createdAtMs":0,"updatedAtMs":0,"photos":[],"passes":[],"print":{"destinationId":"p1","monitor":{"phase":"watching"}}}"""
        ).jsonObject)))
        state.catalog.value = PrinterCatalog(listOf(PrinterDestination("p1", "Bambu Lab P1S", model = "p1s", state = "ready"),
            PrinterDestination("p2", "Desk", state = "offline")))
        state.macName.value = "Mac mini"
        state.link.value = com.scantomake.counterpart.api.MacLink.Connected
        state.loaded.value = true
        home()
        compose.onNodeWithContentDescription("Printers, 1 needs attention").assertExists()
        compose.onNodeWithText("Mac mini connected · Bambu Lab P1S printing").assertExists()
    }

    @Test fun failedProjectsAppearUnderNeedsYou() {
        state.projects.value = listOf(project("failed", "Failed scan", "failed"), project("ready", "Mic mount", "ready"))
        state.loaded.value = true
        home()
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("Needs you"))
        compose.onNodeWithText("Needs you").assertExists()
    }

    @Test fun aCardsLineNeverRepeatsItsPhaseWithProjectsPresent() {
        val asking = requireNotNull(Project.decode(WireJson.parseToJsonElement(
            """{"id":"asking","title":"Wall holder","instructions":"A useful part","state":"needs-closeup","createdAtMs":1,"updatedAtMs":2,""" +
                """"status":{"phase":"needs-you","text":"Needs you · Can you confirm these sizes?","detail":"Can you confirm these sizes?","symbol":"hand.raised","tint":"orange"}}"""
        ).jsonObject))
        state.projects.value = listOf(asking, project("other", "Mic mount", "ready"))
        state.loaded.value = true
        home()
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("Wall holder"))
        // The card is clickable and merges its children, so its line's tag is in the unmerged tree.
        compose.onNodeWithTag("row-line-asking", useUnmergedTree = true).assertTextEquals("Can you confirm these sizes?")
        compose.onAllNodes(SemanticsMatcher("text starts with the phase") { node ->
            node.config.getOrNull(SemanticsProperties.Text).orEmpty().any { it.text.startsWith("Needs you · ") }
        }, useUnmergedTree = true).assertCountEquals(0)
        // With no detail from the computer (an older one), the line shows as before.
        val plain = project("plain", "Cable clip", "ready")
        assertEquals("Ready to print", com.scantomake.counterpart.api.rowLine(plain, "Ready to print"))
    }

    @Test fun anOngoingPrintShowsTheCounterpartMarkAndTheRealObjectsPicture() = kotlinx.coroutines.runBlocking {
        // The project's picture is the object alone, as the computer drew it; never the photo of the room.
        val p = project("4a4c5c44-7379-4a92-8a20-11a4710331a2", "Bottle holder", "printing")
            .copy(photos = listOf("bottle.jpg"), capture = listOf("0001.heic"),
                raw = kotlinx.serialization.json.JsonObject(mapOf("picture" to kotlinx.serialization.json.JsonPrimitive("pictures/part-0123456789abcdef.png"))))
        state.projects.value = listOf(p, project("other", "Another project", "ready"))
        val folder = File(app.cacheDir, "${p.id}/${p.mediaVersion}").apply { mkdirs() }
        val photo = File(folder, "pictures_part-0123456789abcdef.png")
        val bitmap = android.graphics.Bitmap.createBitmap(40, 40, android.graphics.Bitmap.Config.ARGB_8888)
        photo.outputStream().use { bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it) }
        try {
            assertEquals("pictures/part-0123456789abcdef.png", p.posterName())
            org.junit.Assert.assertNotNull(com.scantomake.counterpart.app.NotificationPictures.refresh(p))
            val service = org.robolectric.Robolectric.buildService(com.scantomake.counterpart.app.WatchService::class.java).get()
            val notification = service.ongoing("Bottle holder", "Printing · 50%", p)
            assertEquals(R.drawable.ic_notification, notification.smallIcon.resId)
            org.junit.Assert.assertNotNull(notification.getLargeIcon())
            assertEquals("Bottle holder", notification.extras.getString(android.app.Notification.EXTRA_TITLE))
            val intent = org.robolectric.Shadows.shadowOf(notification.contentIntent).savedIntent
            assertEquals(p.id, intent.getStringExtra(MainActivity.EXTRA_PROJECT))
        } finally { photo.delete(); folder.delete(); folder.parentFile?.delete() }
    }

    @Test fun theStartersStayOnHomeWhileProjectsExist() {
        state.projects.value = listOf(project("a", "Stove gap filler", "ready"), project("b", "Cable clip", "printed"),
            project("c", "Guitar pick", "confirmed"))
        state.loaded.value = true
        home()
        // Projects appear first when projects exist; starters live below them at the end of Home.
        compose.onNodeWithText("Stove gap filler").assertIsDisplayed()
        // They are read from the app's files once their place in the list is reached, so the first scroll can arrive early.
        compose.waitUntil(5_000) {
            runCatching { compose.onNodeWithTag("home-list").performScrollToNode(hasText("Start with something useful")) }.isSuccess
        }
        compose.onNodeWithText("Start with something useful").assertExists()
        compose.onNodeWithTag("home-list").performScrollToNode(hasText("3D scan platform"))
        compose.onNodeWithText("3D scan platform").assertExists()
        compose.onNodeWithTag("home-list").performScrollToNode(hasText("Vernier caliper"))
        compose.onNodeWithText("Vernier caliper").assertExists()
        // This is Home with projects, not the empty Home's job cards.
        compose.onNodeWithText("Make something that fits").assertDoesNotExist()
    }

    // A phone-sized screen (Pixel 8, 411 × 891 dp): Robolectric's default 320 × 470 dp window is smaller than any phone this ships to.
    @Config(qualifiers = "w411dp-h891dp")
    @Test fun aFinishedScanAsksCopyFitOrSaveBeforeItCanSend() {
        state.projects.value = listOf(project("a", "Existing project", "ready"))
        app.prefs.edit().putString("CounterpartNewDraftId", "scan-draft").commit()
        val capture = File(File(app.filesDir, "Captures"), "scan-draft").apply { mkdirs() }
        File(capture, "finished").writeText("")
        File(capture, "0000.jpg").writeBytes(byteArrayOf(1))
        compose.setContent { WithApp { NewProjectScreen(job = null, close = {}, started = {}, scan = {}) } }
        compose.waitUntil(5_000) { compose.onAllNodes(hasTestTag("scan-use")).fetchSemanticsNodes().isNotEmpty() }
        // U5: the question is first, above "What do you need?", and its three choices are on screen without scrolling.
        // Positions are unclipped (positionInRoot + size): boundsInRoot is clipped to the viewport and is Rect.Zero for a node
        // scrolled out of view, which is where "What do you need?" now starts once the scan sits beside the question.
        fun top(tag: String) = compose.onNodeWithTag(tag).fetchSemanticsNode().positionInRoot.y
        fun bottom(tag: String) = compose.onNodeWithTag(tag).fetchSemanticsNode().let { it.positionInRoot.y + it.size.height }
        assertTrue("the question is above the description", bottom("scan-use") <= top("describe"))
        // The scan sits beside its question, above the answers (lead, Nov 10)...
        assertTrue("the scan is above the answers", bottom("scan-use-scan") <= top("scan-use-copy"))
        // ...and the scan and all three answers are whole on screen together, between the header and the button.
        for (tag in listOf("scan-use-scan", "scan-use-copy", "scan-use-fit", "scan-use-later")) compose.onNodeWithTag(tag).assertIsDisplayed()
        assertTrue("the last answer clears the button", bottom("scan-use-later") <= top("send"))
        compose.onNodeWithText("Added").assertDoesNotExist()
        // Greyed out, saying what to do, until a use is chosen; then the action for that use.
        compose.onNodeWithTag("send").assertIsNotEnabled().assertTextContains("Choose what this scan becomes")
        compose.onNodeWithTag("scan-use-copy").performClick()
        compose.onNodeWithTag("send").assertIsEnabled().assertTextContains("Copy this object")
        compose.onNodeWithTag("scan-use-fit").performScrollTo().performClick()
        compose.onNodeWithTag("send").assertIsEnabled().assertTextContains("Continue")
        compose.onNodeWithTag("fit-size-lookup").assertExists()
        compose.onNodeWithTag("fit-caliper-photo").assertExists()
        compose.onNodeWithTag("scan-use-later").performScrollTo().performClick()
        compose.onNodeWithTag("send").assertTextContains("Save this scan")
    }

    /** Review F4: a fit with words and "I measured" but no measurement: Send focuses the first field and says what's missing there. */
    @Config(qualifiers = "w411dp-h891dp")
    @Test fun sendOnAFitMissingItsMeasurementGoesToTheFields() {
        app.prefs.edit().putString("CounterpartNewDraftId", "scan-draft").commit()
        val capture = File(File(app.filesDir, "Captures"), "scan-draft").apply { mkdirs() }
        File(capture, "finished").writeText("")
        File(capture, "0000.jpg").writeBytes(byteArrayOf(1))
        compose.setContent { WithApp { NewProjectScreen(job = null, close = {}, started = {}, scan = {}) } }
        compose.waitUntil(5_000) { compose.onAllNodes(hasTestTag("scan-use")).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("scan-use-fit").performScrollTo().performClick()
        compose.onNodeWithTag("describe").performScrollTo().performTextInput("A wall holder for it")
        compose.onNodeWithTag("fit-size-measured").performScrollTo().performClick()
        compose.onNodeWithTag("send").performClick()
        compose.onNodeWithTag("fit-size-missing").assertIsDisplayed().assertTextContains("Enter at least one measurement in millimetres.")
        compose.onNodeWithTag("fit-size-longest").assertIsFocused()
    }

    /** First look U14: the second starter was cut off at the margin. Two fit whole on a phone; a third peeks. */
    @Test fun starterCardsFitWholeOrPeekDeliberately() {
        assertTrue(com.scantomake.counterpart.ui.starterCardWidth(800.dp, 2) == 256.dp)
        val phone = com.scantomake.counterpart.ui.starterCardWidth(372.dp, 2)
        assertTrue("two whole cards on a phone: $phone", phone * 2 + 12.dp <= 372.dp)
        val three = com.scantomake.counterpart.ui.starterCardWidth(372.dp, 3)
        val shown = (372.dp - (three + 12.dp) * 2) / three
        assertTrue("a deliberate peek of the third: $shown", shown > 0.2f && shown < 0.6f)
    }

    /** First look U10: "holder" listed projects with no hint why. A result whose title lacks it says where it matched. */
    @Test fun aSearchResultSaysWhereItMatched() {
        val hanger = project("h", "AirPods Max desk hanger", "ready").copy(instructions = "The main holder hooks over the desk edge and keeps the cups level while it charges overnight.")
        val wall = project("w", "Wall holder for three", "ready")
        assertTrue(com.scantomake.counterpart.ui.searchProjects(listOf(hanger, wall), "holder") { null }.size == 2)
        val snippet = requireNotNull(com.scantomake.counterpart.ui.searchSnippet(hanger, "holder") { null })
        assertTrue(snippet.text, snippet.text.contains("main holder hooks"))
        assertTrue(snippet.text.substring(snippet.start, snippet.end).equals("holder", ignoreCase = true))
        assertTrue("the title says it", com.scantomake.counterpart.ui.searchSnippet(wall, "holder") { null } == null)
        // On Home, with projects present.
        state.projects.value = listOf(hanger, wall)
        state.loaded.value = true
        home()
        compose.onNodeWithContentDescription("Search").performClick()
        compose.onNodeWithText("Projects, printers, notes").performTextInput("holder")
        compose.waitUntil(5_000) { compose.onAllNodes(hasTestTag("search-reason")).fetchSemanticsNodes().isNotEmpty() }
        compose.onAllNodes(hasTestTag("search-reason")).assertCountEquals(1)
    }

    /** Review F2: a project's printer saved under its other MCP's id is still that printer, as iOS and the print sheet resolve it. */
    @Test fun aPrinterSavedUnderItsOtherMcpsIdIsStillThatPrinter() {
        val catalog = PrinterCatalog(listOf(PrinterDestination(id = "current", name = "P1S", backend = "bambu-printer-mcp",
            mcps = listOf(PrinterDestination.McpChoice("bambu-printer-mcp", "current"), PrinterDestination.McpChoice("mcp-3d-printer-server", "mcp-1a2b")))), "current")
        assertTrue(catalog.resolved("mcp-1a2b")?.id == "current")
        assertTrue(catalog.resolved(null)?.id == "current")
        assertTrue(catalog.resolved("gone") == null)
        // S4: an id the catalog lists among a printer's aliases is that printer, as the Mac resolves it (PrinterSetupTests).
        val aliased = PrinterCatalog(listOf(PrinterDestination(id = "winner", name = "Printer", backend = "test", aliases = listOf("old-duplicate", "previous-mcp")),
            PrinterDestination(id = "other", name = "Printer", backend = "test")), "winner")
        assertTrue(aliased.resolved("old-duplicate")?.id == "winner")
        assertTrue(aliased.resolved("previous-mcp")?.id == "winner")
        assertTrue(aliased.resolved("other")?.id == "other")
        assertTrue(aliased.resolved("unknown") == null)
        assertTrue(aliased.resolved("Printer") == null)
        state.catalog.value = catalog
        assertTrue(state.printerName(project("a", "Clip", "ready").copy(printerDestinationId = "mcp-1a2b")) == "P1S")
    }

    /** Review F5: a project without a title still explains its match; a cut never splits an emoji; archived results explain too. */
    @Test fun searchReasonsSurviveNoTitleEmojiAndArchive() {
        val untitled = project("u", "x", "ready").copy(title = null, instructions = "A hook for the stroller handle")
        val reason = requireNotNull(com.scantomake.counterpart.ui.searchSnippet(untitled, "stroller") { null })
        assertTrue(reason.text, reason.text.contains("stroller handle"))
        val emoji = "\uD83D\uDE42".repeat(40)
        val noisy = project("n", "Clip", "ready").copy(instructions = emoji + "holder" + emoji)
        val cut = requireNotNull(com.scantomake.counterpart.ui.searchSnippet(noisy, "holder") { null })
        assertTrue(cut.text.substring(cut.start, cut.end) == "holder")
        assertTrue("no half of a surrogate pair: ${cut.text}", cut.text.indices.none { i ->
            (Character.isHighSurrogate(cut.text[i]) && (i + 1 >= cut.text.length || !Character.isLowSurrogate(cut.text[i + 1]))) ||
                (Character.isLowSurrogate(cut.text[i]) && (i == 0 || !Character.isHighSurrogate(cut.text[i - 1])))
        })
        // On Home: an archived project matched only in its instructions carries the reason too.
        val archived = requireNotNull(Project.decode(WireJson.parseToJsonElement(
            """{"id":"z","title":"Old hanger","instructions":"The main holder hooks over the desk","state":"ready","createdAtMs":1,"updatedAtMs":2,"settings":{"archived":true}}"""
        ).jsonObject))
        state.projects.value = listOf(archived, project("w", "Wall holder for three", "ready"))
        state.loaded.value = true
        home()
        compose.onNodeWithContentDescription("Search").performClick()
        compose.onNodeWithText("Projects, printers, notes").performTextInput("holder")
        // Home is a LazyColumn: the archived section is below the matching card, so bring its row into view first.
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("Old hanger"))
        compose.waitUntil(5_000) { compose.onAllNodes(hasTestTag("search-reason")).fetchSemanticsNodes().isNotEmpty() }
        compose.onAllNodes(hasTestTag("search-reason")).assertCountEquals(1)
        compose.onNodeWithTag("search-reason").assertTextContains("holder", substring = true)
    }

    @Test fun theStartersAreOnTheEmptyHomeToo() {
        state.loaded.value = true
        home()
        compose.waitUntil(5_000) { compose.onAllNodes(hasText("3D scan platform")).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Vernier caliper").assertExists()
    }

    /** F6: "…then try again" names a button; the banner carries it, plus the way to a different computer. */
    @Test fun theOfflineBannerOffersTryAgainAndADifferentComputerWithProjectsPresent() {
        state.projects.value = listOf(project("a", "Stove gap filler", "ready"))
        state.loaded.value = true
        state.error.value = com.scantomake.counterpart.api.CompanionException.unreachable
        home()
        compose.onNodeWithText("Try Again").assertExists()
        compose.onNodeWithText("Connect a Different Computer").assertExists()
    }

    /** Home's line and its banner read one value: a request the computer refused is not a connection problem, and
     *  the connection problem it replaces goes from both at once. */
    @Test fun homesConnectionLineAndBannerNeverDisagreeWithProjectsPresent() {
        state.projects.value = listOf(project("a", "Stove gap filler", "ready"))
        state.loaded.value = true
        state.requestFailed(com.scantomake.counterpart.api.CompanionException.unreachable)
        home()
        // The line, exactly; the banner says the same thing in its longer sentence.
        compose.onNodeWithText("Your computer isn't answering").assertExists()
        compose.onNodeWithText("Try Again").assertExists()
        // The computer answers, with a refusal about something else.
        state.requestFailed(com.scantomake.counterpart.api.CompanionException("invalid-state", "That project is printing."))
        compose.waitForIdle()
        compose.onNodeWithText("Try Again").assertDoesNotExist()
        compose.onNode(hasText("connected", substring = true)).assertExists()
        assertEquals(com.scantomake.counterpart.api.MacLink.Connected, state.link.value)
    }

    @Test fun printerSoftwareShowsTheHiddenCopyAndExplicitMoveWithProjectsPresent() = printerSoftwareMove(false)

    @Test fun printerSoftwareShowsEventsEvenWhenTheMoveReplyIsLost() = printerSoftwareMove(true)

    @Test fun printerSoftwareKeepsWaitingMoveCompletionAfterReturningHome() = printerSoftwareMove(false, navigateHome = true)

    @Test fun printerSoftwareRetainsWaitingMoveWhenAnotherUpdateStarts() = printerSoftwareMove(false, secondUpdate = true)

    /**
     * The Move asked the companion for that install, which answered "waiting", and its finishing event never came (a
     * companion restart). After the clock runs out the row says so, not "waiting" forever, and the Move stays
     * pressable.
     */
    @Test fun printerSoftwareMoveThatNeverHearsBackSaysSo() = printerSoftwareMove(false, neverHears = true)

    /** The clocks the companion's own bounds give (the Mac's and iPhone's), and an update under way that never finishes. */
    @Test fun anMcpUpdateUnderWayThatNeverFinishesSaysSoOnItsOwnClock() {
        org.junit.Assert.assertEquals(120_000L, state.mcpWaitLimitMs)
        org.junit.Assert.assertEquals(35 * 60_000L, state.mcpStartedLimitMs)
        state.mcpStartedLimitMs = 1_000
        state.noteMcpUpdate("mcp-000000000000000a", "started")
        state.noteMcpUpdate("mcp-000000000000000b", "started")
        state.noteMcpUpdate("mcp-000000000000000b", "done")
        org.robolectric.Shadows.shadowOf(android.os.Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(1_500))
        org.junit.Assert.assertEquals(setOf("mcp-000000000000000a"), state.mcpUnheard.value)
        state.noteMcpUpdate("mcp-000000000000000a", "started")
        org.junit.Assert.assertEquals("a new word clears it", emptySet<String>(), state.mcpUnheard.value)
    }

    private val USE_COUNTERPARTS = "Use Counterpart’s mcp-3D-printer-server for Bambu Lab P1S instead of your own copy (1.2.25)"

    private fun printerSoftwareMove(lostReply: Boolean, navigateHome: Boolean = false, secondUpdate: Boolean = false, neverHears: Boolean = false) {
        if (neverHears) state.mcpWaitLimitMs = 1_000
        // #775: Update shows only when a newer version is published, so the second update has one to install.
        val pkg = WireJson.decodeFromString<com.scantomake.counterpart.api.McpPackageCopies>(contractFixture("mcp-profile-copies.json").readText())
            .let { if (secondUpdate) it.copy(available = "1.2.50") else it }
        app.pairingStore.save(v2Record(), false)
        val transport = FakeTransport { request, _ ->
            when {
                request.url.endsWith("/healthz") -> json(200, mapOf("status" to "ok", "capabilities" to mapOf("mcpCopies" to true, "mcpUpdates" to true)))
                request.url.endsWith("/mcps") -> HttpReply(200, ("{\"packages\":[" + WireJson.encodeToString(com.scantomake.counterpart.api.McpPackageCopies.serializer(), pkg) + "]}").toByteArray())
                request.url.endsWith("/update") -> if (lostReply) throw TransportException("network") else HttpReply(200, contractFixture("mcp-update-waiting.json").readBytes())
                else -> json(404, mapOf("error" to "not-found"))
            }
        }
        app.pairing = PairingClient(app.pairingStore, transport)
        app.companion = CompanionClient(app.pairing, transport, null, null, app.cacheDir)
        state.projects.value = listOf(project("a", "Existing project", "ready"))
        state.mcpCopies.value = listOf(pkg)
        state.capabilities.value = setOf("mcpCopies", "mcpUpdates")
        state.loaded.value = true
        state.catalog.value = PrinterCatalog(listOf(PrinterDestination(id = "current", name = "Bambu Lab P1S", backend = "bambu-printer-mcp")), "current")
        compose.setContent {
            WithApp {
                var showPrinters by remember { mutableStateOf(false) }
                if (showPrinters) PrintersScreen(back = { showPrinters = false })
                else HomeScreen(open = { _, _ -> }, newProject = {}, printers = { showPrinters = true }, settings = {})
            }
        }
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("Existing project"))
        compose.onNodeWithText("Existing project").assertExists()
        compose.onNodeWithContentDescription("Printers").performClick()
        // #775: one quiet row: the version beside the name, the printer once, and one plain line for its own copy.
        compose.onNodeWithText("1.2.45").assertExists()
        compose.onNodeWithText("No printer uses it yet").assertExists()
        compose.onNodeWithText("Bambu Lab P1S runs your own copy (1.2.25)").assertExists()
        compose.onNodeWithText("Counterpart’s copy", substring = true).assertDoesNotExist()
        compose.onNodeWithContentDescription(USE_COUNTERPARTS).assertExists()
        compose.onNodeWithContentDescription(USE_COUNTERPARTS).performScrollTo().performClick()
        if (lostReply) {
            val error = "Your computer isn't answering. Check it's on and awake, then try again."
            compose.waitUntil(5_000) { compose.onAllNodes(hasText(error)).fetchSemanticsNodes().isNotEmpty() }
            val events = WireJson.parseToJsonElement(contractFixture("mcp-copy-update-events.json").readText()).jsonArray
                .map { requireNotNull(CounterpartEvent.decode(it.jsonObject)) }
            for (event in events) {
                compose.runOnIdle { state.mcpUpdateEvents.value = mapOf(requireNotNull(event.data?.mcpId) to event) }
                compose.onNodeWithText(event.body).assertExists()
                compose.onNodeWithText(error).assertDoesNotExist()
            }
        } else {
            compose.waitUntil(5_000) { compose.onAllNodes(hasText("Updates as soon as Counterpart finishes its work on this printer.")).fetchSemanticsNodes().isNotEmpty() }
        }
        if (neverHears) {
            org.robolectric.Shadows.shadowOf(android.os.Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(state.mcpWaitLimitMs + 500))
            org.junit.Assert.assertEquals("Counterpart didn’t say whether this updated. Try Update again.", AppState.MCP_UNHEARD)
            compose.waitUntil(5_000) { compose.onAllNodes(hasText(AppState.MCP_UNHEARD)).fetchSemanticsNodes().isNotEmpty() }
            compose.onNodeWithText("Updates as soon as Counterpart finishes its work on this printer.").assertDoesNotExist()
            compose.onNodeWithContentDescription(USE_COUNTERPARTS).assertIsEnabled()
        }
        if (secondUpdate) {
            compose.onNodeWithContentDescription("Update mcp-3D-printer-server").performScrollTo().performClick()
            compose.waitUntil(5_000) { transport.calls.count { it.request.url.endsWith("/update") } == 2 }
            val done = WireJson.parseToJsonElement(contractFixture("mcp-copy-update-events.json").readText()).jsonArray
                .map { requireNotNull(CounterpartEvent.decode(it.jsonObject)) }.first { it.type.endsWith("done") }
            compose.runOnIdle { state.mcpUpdateEvents.value = mapOf(requireNotNull(done.data?.mcpId) to done) }
            compose.onNodeWithText(done.body).assertExists()
        }
        if (navigateHome) {
            compose.onNodeWithContentDescription("Back").performClick()
            compose.onNodeWithContentDescription("Printers").assertExists()
            val done = WireJson.parseToJsonElement(contractFixture("mcp-copy-update-events.json").readText()).jsonArray
                .map { requireNotNull(CounterpartEvent.decode(it.jsonObject)) }.first { it.type.endsWith("done") }
            compose.runOnIdle { state.mcpUpdateEvents.value = mapOf(requireNotNull(done.data?.mcpId) to done) }
            compose.onNodeWithContentDescription("Printers").performClick()
            compose.onNodeWithText(done.body).assertExists()
        }
        val moves = transport.calls.filter { it.request.url.endsWith("/update") }
        org.junit.Assert.assertEquals(if (secondUpdate) 2 else 1, moves.size)
        org.junit.Assert.assertTrue(moves.first().request.url.endsWith("/mcp-0000000000000002/update"))
        org.junit.Assert.assertEquals("{\"fresh\":true}", String(moves.first().request.body!!))
        org.junit.Assert.assertEquals(listOf("mcp-0000000000000002"), pkg.moveIds)
        org.junit.Assert.assertEquals("projects:read", CompanionClient.scope("GET", "/v1/printers/mcps"))
    }

    /**
     * Q9, with projects present, Home → Printers has "Keep printer software up to date" once, after the printers and
     * their MCP copies, on as the computer sends it; turning it off sends `general.autoUpdateMcps: false`. A
     * computer that doesn't send the key shows no switch.
     */
    @Test fun keepPrinterSoftwareUpToDateIsInPrintersWithProjectsPresent() {
        val pkg = WireJson.decodeFromString<com.scantomake.counterpart.api.McpPackageCopies>(contractFixture("mcp-profile-copies.json").readText())
        app.pairingStore.save(v2Record(), false)
        val patches = mutableListOf<String>()
        var sendsKey = true
        var on = true
        var reads = 0
        val transport = FakeTransport { request, _ ->
            when {
                request.url.endsWith("/healthz") -> json(200, mapOf("status" to "ok", "capabilities" to mapOf("mcpCopies" to true, "mcpUpdates" to true)))
                request.url.endsWith("/mcps") -> HttpReply(200, ("{\"packages\":[" + contractFixture("mcp-profile-copies.json").readText() + "]}").toByteArray())
                request.url.endsWith("/v1/settings") && request.method == "PATCH" -> {
                    patches += String(request.body!!)
                    on = WireJson.parseToJsonElement(String(request.body!!)).jsonObject["general"]!!.jsonObject["autoUpdateMcps"]!!.jsonPrimitive.content == "true"
                    json(200, mapOf("settings" to mapOf("milestones" to "50", "general" to mapOf("autoUpdateMcps" to on))))
                }
                request.url.endsWith("/v1/settings") -> { reads++; json(200, mapOf("settings" to mapOf("milestones" to "50",
                    "general" to if (sendsKey) mapOf("autoUpdateMcps" to on) else emptyMap<String, Any>()))) }
                else -> json(404, mapOf("error" to "not-found"))
            }
        }
        app.pairing = PairingClient(app.pairingStore, transport)
        app.companion = CompanionClient(app.pairing, transport, null, null, app.cacheDir)
        state.projects.value = listOf(project("a", "Existing project", "ready"))
        state.mcpCopies.value = listOf(pkg)
        state.capabilities.value = setOf("mcpCopies", "mcpUpdates")
        state.loaded.value = true
        state.catalog.value = PrinterCatalog(listOf(PrinterDestination(id = "current", name = "Bambu Lab P1S", backend = "bambu-printer-mcp")), "current")
        var showPrinters by mutableStateOf(false)
        compose.setContent {
            WithApp {
                if (showPrinters) PrintersScreen(back = { showPrinters = false })
                else HomeScreen(open = { _, _ -> }, newProject = {}, printers = { showPrinters = true }, settings = {})
            }
        }
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("Existing project"))
        compose.onNodeWithText("Existing project").assertExists()
        compose.onNodeWithContentDescription("Printers").performClick()
        compose.waitUntil(5_000) { compose.onAllNodes(hasTestTag("auto-update-mcps")).fetchSemanticsNodes().isNotEmpty() }
        compose.onAllNodes(hasTestTag("auto-update-mcps")).assertCountEquals(1)
        compose.onNodeWithText("No printer uses it yet").assertExists()
        val switch = compose.onNodeWithTag("auto-update-mcps")
        switch.performScrollTo().assertIsOn().assertTextContains("Keep printer software up to date")
        compose.onNodeWithText(com.scantomake.counterpart.ui.AUTO_UPDATE_MCPS_WORDS).assertExists()
        switch.performClick()
        compose.waitUntil(5_000) { patches.isNotEmpty() }
        assertEquals("{\"general\":{\"autoUpdateMcps\":false}}", patches.single())
        compose.waitUntil(5_000) { compose.onAllNodes(hasTestTag("auto-update-mcps") and androidx.compose.ui.test.isOff()).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("auto-update-mcps").assertIsOff()
        // An older computer: no switch.
        compose.onNodeWithContentDescription("Back").performClick()
        sendsKey = false
        compose.onNodeWithContentDescription("Printers").performClick()
        compose.onNodeWithText("No printer uses it yet").assertExists()
        compose.waitUntil(5_000) { reads == 2 }
        compose.waitForIdle()
        compose.onAllNodes(hasTestTag("auto-update-mcps")).assertCountEquals(0)
    }

    /**
     * With projects present, Home → Printers → Add a Printer lists what the MCPs found; the found P1S opens filled
     * in, and only the access code is typed before Check and Add, the companion's `printers.check` and
     * `printers.add` as on the Mac.
     */
    @Test fun addAPrinterFillsAFoundPrinterAndAsksOnlyTheAccessCodeWithProjectsPresent() {
        val transport = addPrinterFixture()
        compose.onNodeWithTag("add-printer-found-ssdp:01P00A451601106").performClick()
        compose.onNodeWithTag("add-printer-host").assertTextContains("192.168.1.42")
        compose.onNodeWithTag("add-printer-serial").assertTextContains("01P00A451601106")
        compose.onNodeWithText("On the printer: Settings → Device").assertExists()
        compose.onNodeWithTag("add-printer-add").performScrollTo().assertIsNotEnabled()
        compose.onNodeWithTag("add-printer-secret").performScrollTo().performTextInput("12345678")
        compose.onNodeWithTag("add-printer-check").performScrollTo().assertIsEnabled().performClick()
        compose.waitUntil(5_000) { compose.onAllNodes(hasTestTag("add-printer-connected")).fetchSemanticsNodes().isNotEmpty() }
        // Check went out to the companion (printers.check) with the filled-in form and the typed code.
        val checked = WireJson.parseToJsonElement(String(transport.calls.single { it.request.url.endsWith("/v1/printers/setup/check") }.request.body!!)).jsonObject["printer"]!!.jsonObject
        assertEquals("192.168.1.42", (checked["host"] as JsonPrimitive).content)
        assertEquals("12345678", (checked["secret"] as JsonPrimitive).content)
        compose.onNodeWithTag("add-printer-add").performScrollTo().assertIsEnabled().performClick()
        compose.waitUntil(5_000) { compose.onAllNodes(hasText("Added.")).fetchSemanticsNodes().isNotEmpty() }
        val sent = transport.calls.filter { it.request.url.endsWith("/v1/printers/setup/add") }.single()
        val printer = WireJson.parseToJsonElement(String(sent.request.body!!)).jsonObject["printer"]!!.jsonObject
        assertEquals(mapOf("backend" to "bambu-printer-mcp", "printerType" to "bambu", "host" to "192.168.1.42", "serial" to "01P00A451601106",
            "model" to "p1s", "secret" to "12345678", "name" to "Workshop P1S"), printer.mapValues { (it.value as JsonPrimitive).content })
        assertEquals("projects:write", CompanionClient.scope("POST", "/v1/printers/setup/add"))
        compose.onNodeWithTag("add-printer-done").performClick()
        compose.onNodeWithTag("add-printer").assertExists()
    }

    /** The MCP fetches the key for the person (`obtain`, "Approve in OctoPrint"): the approved key fills the field. */
    @Test fun addAPrinterApprovalFromTheMcpFillsTheKey() {
        val transport = addPrinterFixture()
        compose.onNodeWithTag("add-printer-found-bonjour:octopi.local:80").performClick()
        // OctoPrint's own fields: a port, and no serial number or model.
        compose.onNodeWithTag("add-printer-port").assertTextContains("80")
        org.junit.Assert.assertTrue(compose.onAllNodes(hasTestTag("add-printer-serial")).fetchSemanticsNodes().isEmpty())
        compose.onNodeWithTag("add-printer-add").performScrollTo().assertIsNotEnabled()
        compose.onNodeWithText("Approve in OctoPrint").performScrollTo().performClick()
        compose.waitUntil(5_000) { compose.onAllNodes(hasText("OctoPrint approved Counterpart.")).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("add-printer-add").performScrollTo().assertIsEnabled().performClick()
        compose.waitUntil(5_000) { compose.onAllNodes(hasTestTag("add-printer-added")).fetchSemanticsNodes().isNotEmpty() }
        val obtains = transport.calls.filter { it.request.url.endsWith("/v1/printers/setup/obtain") }
        assertEquals(2, obtains.size)
        val body = WireJson.parseToJsonElement(String(obtains.last().request.body!!)).jsonObject
        assertEquals("0b6b8a52-6f1e-4c5a-9d43-4c1c3f6a2e10", (body["session"] as JsonPrimitive).content)
        val added = WireJson.parseToJsonElement(String(transport.calls.last { it.request.url.endsWith("/setup/add") }.request.body!!)).jsonObject["printer"]!!.jsonObject
        assertEquals("OCTO-KEY-FROM-APPROVAL", (added["secret"] as JsonPrimitive).content)
        // Exactly what OctoPrint's MCP reads: no serial number or model goes with it.
        assertEquals(mapOf("backend" to "mcp-3d-printer-server", "printerType" to "octoprint", "host" to "octopi.local", "port" to "80",
            "secret" to "OCTO-KEY-FROM-APPROVAL", "name" to "OctoPi"), added.mapValues { (it.value as JsonPrimitive).content })
    }

    @Test fun addStatusOnlyPrinterWithProjectsPresent() {
        val transport = addPrinterFixture("printer-setup-status.json")
        compose.onNodeWithTag("add-printer-found-ssdp:32XTEST").performClick()
        compose.onNodeWithTag("add-printer-model").assertTextContains("H3C (status only)")
        compose.onNodeWithTag("add-printer-secret").performScrollTo().performTextInput("12345678")
        compose.onNodeWithTag("add-printer-check").performScrollTo().performClick()
        compose.waitUntil(5_000) { compose.onAllNodes(hasTestTag("add-printer-connected")).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("add-printer-add").performScrollTo().performClick()
        compose.waitUntil(5_000) { compose.onAllNodes(hasText("Added.")).fetchSemanticsNodes().isNotEmpty() }
        for (step in listOf("check", "add")) {
            val sent = transport.calls.single { it.request.url.endsWith("/v1/printers/setup/$step") }
            val values = WireJson.parseToJsonElement(String(sent.request.body!!)).jsonObject["printer"]!!.jsonObject
            assertEquals("h3c", (values["model"] as JsonPrimitive).content)
            assertEquals("32XTEST", (values["serial"] as JsonPrimitive).content)
            assertEquals("Workshop", (values["name"] as JsonPrimitive).content)
        }
        assertEquals("Monitoring", PrinterDestination(id = "monitor", name = "Workshop", state = "monitoring").stateWords)
        val monitor = PrinterDestination(id = "monitor", name = "Workshop", capabilities = PrinterDestination.Capabilities(statusOnly = true))
        for (state in listOf("ready", "busy", "offline", "unknown"))
            org.junit.Assert.assertTrue(monitor.copy(state = state).isMonitoring)
        org.junit.Assert.assertFalse(PrinterDestination(id = "printer", name = "Office", backend = "bambu-printer-mcp").hasCamera)
    }

    /** Home with a project, then Printers → Add a Printer using the companion discovery fixture. */
    private fun addPrinterFixture(file: String = "printer-setup-phone.json"): FakeTransport {
        val answers = WireJson.parseToJsonElement(contractFixture(file).readText()).jsonObject
        fun answer(key: String) = HttpReply(200, answers[key].toString().toByteArray())
        app.pairingStore.save(v2Record(), false)
        val transport = FakeTransport { request, _ ->
            val body = request.body?.let { WireJson.parseToJsonElement(String(it)).jsonObject }
            when {
                request.url.endsWith("/healthz") -> json(200, mapOf("status" to "ok", "capabilities" to mapOf("printerAdd" to true)))
                request.url.endsWith("/v1/printers/setup/discover") -> answer("discover")
                request.url.endsWith("/v1/printers/setup/check") -> answer("check")
                request.url.endsWith("/v1/printers/setup/obtain") -> answer(if (body?.get("session") == null) "obtainPending" else "obtainApproved")
                request.url.endsWith("/v1/printers/setup/add") -> answer("add")
                else -> json(404, mapOf("error" to "not-found"))
            }
        }
        app.pairing = PairingClient(app.pairingStore, transport)
        app.companion = CompanionClient(app.pairing, transport, null, null, app.cacheDir)
        state.projects.value = listOf(project("a", "Existing project", "ready"))
        state.capabilities.value = setOf("printerAdd")
        state.loaded.value = true
        state.catalog.value = PrinterCatalog(listOf(PrinterDestination(id = "current", name = "Bambu Lab P1S", backend = "bambu-printer-mcp")), "current")
        compose.setContent {
            WithApp {
                var showPrinters by remember { mutableStateOf(false) }
                if (showPrinters) PrintersScreen(back = { showPrinters = false })
                else HomeScreen(open = { _, _ -> }, newProject = {}, printers = { showPrinters = true }, settings = {})
            }
        }
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("Existing project"))
        compose.onNodeWithContentDescription("Printers").performClick()
        compose.onNodeWithTag("add-printer").performScrollTo().performClick()
        val first = answers.getValue("discover").jsonObject.getValue("found").jsonArray.first().jsonObject
        val id = (first.getValue("id") as JsonPrimitive).content
        compose.waitUntil(5_000) { compose.onAllNodes(hasTestTag("add-printer-found-$id")).fetchSemanticsNodes().isNotEmpty() }
        return transport
    }

    /** Settings → Printers follow-up: David's two P1S profiles each showed the same Move, ordered by id. */
    @Test fun twoProfilesOfOnePrinterGetMovesThatReadApartInScreenOrderInsideTheirMcpGroup() {
        val packages = printersWithMoves()
        val titles = packages.flatMap { it.moves.map { move -> move.title } }
        org.junit.Assert.assertEquals(2, titles.toSet().size)
        for (pkg in packages) org.junit.Assert.assertEquals(pkg.uses.filter { it.canMove }.map { it.mcpId }, pkg.moveIds)
        val labels = packages.flatMap { it.row().others.map { other -> other.label } }
        org.junit.Assert.assertEquals("two P1S buttons never read the same", 2, labels.toSet().size)
        for (pkg in packages) {
            // #775: each Use Counterpart’s sits in its MCP's group, under that MCP's heading, with its one plain line.
            val group = hasAnyAncestor(hasTestTag("mcp-package-${pkg.`package`}"))
            compose.onNode(hasTestTag("mcp-package-${pkg.`package`}")).performScrollTo()
            val other = pkg.row().others.single()
            compose.onNode(hasText(other.words) and group).assertExists()
            compose.onNode(hasContentDescription(other.label) and group).assertExists()
            compose.onNode(hasText(pkg.label) and isHeading() and group).assertExists()
            compose.onNode(hasText("Up to date") and group).assertExists()
            compose.onNode(hasContentDescription("Update ${pkg.label}") and group).assertDoesNotExist()
        }
        compose.onNodeWithText("Bambu Lab P1S runs an earlier copy (1.1.65)").assertExists()
        compose.onAllNodes(hasText("No printer uses it yet")).assertCountEquals(2)
    }

    /** #357's deferred Codex P2: an update or Move started on another client shows here without a tap on this phone. */
    @Test fun aMoveStartedOnAnotherClientShowsItsProgressAndResult() {
        val packages = printersWithMoves()
        val id = packages[1].moves.single().mcpId
        for (type in listOf("mcp.update.started", "mcp.update.done")) {
            val event = requireNotNull(CounterpartEvent.decode(WireJson.parseToJsonElement(
                "{\"v\":1,\"seq\":${if (type.endsWith("done")) 8 else 7},\"id\":\"$type\",\"at\":\"2026-11-06T00:00:00Z\",\"type\":\"$type\",\"title\":\"t\",\"body\":\"$type on the Mac\",\"notify\":\"none\",\"data\":{\"mcpId\":\"$id\"}}").jsonObject))
            compose.runOnIdle { state.mcpUpdateEvents.value = mapOf(id to event) }
            compose.onNode(hasText("$type on the Mac") and hasAnyAncestor(hasTestTag("mcp-package-mcp-3d-printer-server"))).assertExists()
        }
        org.junit.Assert.assertTrue(state.mcpUpdateAttempts.value.isEmpty())
    }

    @Test fun printerSoftwareCanCheckAgainWithoutInstallingWithProjects() {
        val offline = contractFixture("mcp-printer-software-offline.json").readBytes()
        val answered = contractFixture("mcp-printer-software-update.json").readBytes()
        app.pairingStore.save(v2Record(), false)
        val transport = FakeTransport { request, _ ->
            when {
                request.url.endsWith("/healthz") -> json(200, mapOf("status" to "ok", "capabilities" to mapOf("mcpCopies" to true, "mcpUpdates" to true)))
                request.url.endsWith("/mcps") -> HttpReply(200, offline)
                request.method == "GET" && request.url.endsWith("/mcps?retry=1") -> HttpReply(200, answered)
                else -> json(404, mapOf("error" to "not-found"))
            }
        }
        app.pairing = PairingClient(app.pairingStore, transport)
        app.companion = CompanionClient(app.pairing, transport, null, null, app.cacheDir)
        state.projects.value = listOf(project("a", "Existing project", "ready"))
        state.capabilities.value = setOf("mcpCopies", "mcpUpdates")
        state.loaded.value = true
        state.catalog.value = PrinterCatalog(listOf(PrinterDestination(id = "p1s", name = "Bambu Lab P1S", backend = "bambu-printer-mcp")), "p1s")
        compose.setContent { WithApp { PrintersScreen(back = {}) } }
        val check = hasContentDescription("Check for updates to bambu-printer-mcp")
        val update = hasContentDescription("Update bambu-printer-mcp")
        compose.waitUntil(5_000) { compose.onAllNodes(check).fetchSemanticsNodes().isNotEmpty() }
        compose.onNode(update).assertDoesNotExist()
        compose.onNode(check).performScrollTo().performClick()
        compose.waitUntil(5_000) { compose.onAllNodes(update).fetchSemanticsNodes().isNotEmpty() }
        compose.onNode(check).assertDoesNotExist()
        org.junit.Assert.assertTrue(state.mcpUpdateAttempts.value.isEmpty())
    }

    private fun printersWithMoves(): List<com.scantomake.counterpart.api.McpPackageCopies> {
        val fixture = contractFixture("mcp-printer-moves.json").readText()
        val packages = WireJson.parseToJsonElement(fixture).jsonObject["packages"]!!.jsonArray
            .map { WireJson.decodeFromJsonElement<com.scantomake.counterpart.api.McpPackageCopies>(it) }
        app.pairingStore.save(v2Record(), false)
        val transport = FakeTransport { request, _ ->
            when {
                request.url.endsWith("/healthz") -> json(200, mapOf("status" to "ok", "capabilities" to mapOf("mcpCopies" to true, "mcpUpdates" to true)))
                request.url.endsWith("/mcps") -> HttpReply(200, fixture.toByteArray())
                else -> json(404, mapOf("error" to "not-found"))
            }
        }
        app.pairing = PairingClient(app.pairingStore, transport)
        app.companion = CompanionClient(app.pairing, transport, null, null, app.cacheDir)
        state.projects.value = listOf(project("a", "Existing project", "ready"))
        state.mcpCopies.value = packages
        state.capabilities.value = setOf("mcpCopies", "mcpUpdates")
        state.loaded.value = true
        state.catalog.value = PrinterCatalog(listOf(PrinterDestination(id = "current", name = "Bambu Lab P1S", backend = "bambu-printer-mcp")), "current")
        compose.setContent { WithApp { PrintersScreen(back = {}) } }
        compose.waitUntil(5_000) { compose.onAllNodes(hasTestTag("mcp-package-mcp-3d-printer-server")).fetchSemanticsNodes().isNotEmpty() }
        return packages
    }

    /** Settings has Help and Printers, as on iPhone, Mac and Linux; the print sheet sends people to Settings → Printers. */
    @Test fun settingsReachesPrintersAndHelp() {
        var printers = 0
        compose.setContent {
            WithApp { SettingsScreen(back = {}, pairAgain = {}, openPrinters = { printers++ }) }
        }
        compose.onNodeWithText("Open the Guide").assertExists()
        compose.onNodeWithText("Print the Scan Rig by Kass 3D").assertExists()
        compose.onNodeWithText("Printers and Their MCPs").performScrollTo().performClick()
        compose.runOnIdle { org.junit.Assert.assertEquals(1, printers) }
    }

    /** #799, Settings → Share Diagnostics… is there with projects present, and opens the share sheet with the ZIP. */
    @Test fun settingsSharesDiagnosticsWithProjectsPresent() {
        state.projects.value = listOf(project("a", "Existing project", "ready"))
        state.loaded.value = true
        compose.setContent { WithApp { SettingsScreen(back = {}, pairAgain = {}, openPrinters = {}) } }
        compose.onNodeWithTag("share-diagnostics").performScrollTo().assertIsDisplayed().performClick()
        compose.waitUntil(5_000) { org.robolectric.Shadows.shadowOf(RuntimeEnvironment.getApplication()).peekNextStartedActivity() != null }
        val chooser = org.robolectric.Shadows.shadowOf(RuntimeEnvironment.getApplication()).nextStartedActivity
        assertEquals(android.content.Intent.ACTION_CHOOSER, chooser.action)
        @Suppress("DEPRECATION") val send = chooser.getParcelableExtra<android.content.Intent>(android.content.Intent.EXTRA_INTENT)!!
        assertEquals(android.content.Intent.ACTION_SEND, send.action)
        assertEquals("application/zip", send.type)
        @Suppress("DEPRECATION") val uri = send.getParcelableExtra<android.net.Uri>(android.content.Intent.EXTRA_STREAM)!!
        assertEquals("content", uri.scheme)
        assertTrue(uri.toString(), uri.lastPathSegment!!.matches(Regex("Counterpart Android Diagnostics \\d{4}-\\d{2}-\\d{2}\\.zip")))
        assertTrue(send.flags and android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION != 0)
    }

    /**
     * On-device library, Settings → Keep on this phone offers the three choices, the space it uses and Clear, with
     * projects present, as on the iPhone and iPad.
     */
    @Test fun settingsOffersKeepOnThisPhoneWithProjectsPresent() {
        state.projects.value = listOf(project("a", "Existing project", "ready"))
        state.loaded.value = true
        compose.setContent { WithApp { SettingsScreen(back = {}, pairAgain = {}, openPrinters = {}) } }
        compose.onNodeWithText("Keep on this phone").performScrollTo().assertExists()
        for (choice in listOf("Pictures only", "Pictures and 3D models", "Everything, scans included")) compose.onNodeWithText(choice).assertExists()
        compose.onNodeWithTag("library-usage").assertExists()
        compose.onNodeWithTag("library-clear").assertExists()
    }

    /** #896. Read the companion's fixture, pin a login, return to Automatic, then explicitly test it. */
    @Test fun settingsFollowsTheComputersLoginOrderWithoutTestingOnSave() {
        app.pairingStore.save(v2Record(), false)
        val initial = WireJson.parseToJsonElement(kitFixture("runtime-settings.json").readText()).jsonObject
        val ai = initial.getValue("settings").jsonObject.getValue("ai").jsonObject
        val logins = ai.getValue("logins").jsonArray
        var revision = ai.getValue("revision").jsonPrimitive.content
        val choices = mutableListOf<String>()
        var tested = false
        val transport = FakeTransport { request, _ ->
            if (request.url.endsWith("/v1/settings") || request.url.endsWith("/v1/settings/ai/test")) {
                if (request.method == "PATCH") {
                    val patch = WireJson.parseToJsonElement(String(request.body!!)).jsonObject.getValue("ai").jsonObject
                    assertEquals(revision, patch.getValue("expectedRevision").jsonPrimitive.content)
                    choices += patch.getValue("choice").jsonObject.getValue("kind").jsonPrimitive.content
                    revision = java.util.UUID.randomUUID().toString()
                }
                if (request.method == "POST") {
                    val check = WireJson.parseToJsonElement(String(request.body!!)).jsonObject
                    assertEquals(revision, check.getValue("revision").jsonPrimitive.content)
                    tested = true
                }
                val automatic = choices.lastOrNull() != "antigravity-cli"
                val login = if (choices.isEmpty()) WireJson.parseToJsonElement("""{"kind":"none"}""").jsonObject else logins[if (automatic) 0 else 1].jsonObject
                json(200, mapOf("settings" to mapOf("ai" to mapOf("automatic" to automatic,
                    "logins" to logins, "revision" to revision, "modelLabel" to login["label"],
                    "choice" to mapOf("kind" to login["kind"]), "check" to if (tested) mapOf("state" to "connected") else null))))
            } else json(404, mapOf("error" to "not-found"))
        }
        app.pairing = PairingClient(app.pairingStore, transport)
        app.companion = CompanionClient(app.pairing, transport, null, null, app.cacheDir)
        state.projects.value = listOf(project("a", "Existing project", "ready"))
        state.loaded.value = true
        compose.setContent { WithApp { SettingsScreen(back = {}, pairAgain = {}, openPrinters = {}) } }
        fun waitFor(label: String) = compose.waitUntil(5_000) { compose.onAllNodes(hasText(label)).fetchSemanticsNodes().isNotEmpty() }
        waitFor("Automatic · No login found")
        compose.onNodeWithText("Check for logins").performScrollTo().performClick()
        waitFor("Automatic · GPT-6.3 Astra")
        compose.onNodeWithTag("ai-provider").performScrollTo().performClick()
        compose.onNodeWithTag("login-antigravity-cli").performClick()
        waitFor("Uses your Antigravity plan quota. Credit overages are off.")
        compose.onNodeWithTag("ai-provider").performScrollTo().performClick()
        compose.onNodeWithTag("login-automatic").performClick()
        waitFor("Automatic · GPT-6.3 Astra")
        assertEquals(listOf("automatic", "antigravity-cli", "automatic"), choices)
        assertEquals(false, tested)
        compose.onNodeWithText("Test connection").performScrollTo().performClick()
        waitFor("Connected")
        assertTrue(tested)
    }

    /** Settings shows the code design engine from the computer's settings, and Set Up asks the computer to set it up. */
    @Test fun settingsShowsTheCodeDesignEngineAndSetsItUpOnTheComputer() {
        app.pairingStore.save(v2Record(), false)
        val paths = mutableListOf<String>()
        // As the computer does: once Set Up starts, the row's own read says it is setting up.
        val settingUp = mapOf("state" to "setting-up", "message" to "Setting up… 0 s so far.", "seconds" to 0, "canSetUp" to false)
        var started = false
        val transport = FakeTransport { request, _ ->
            paths += "${request.method} ${request.url.substringAfter("/v1/")}"
            when {
                request.url.endsWith("/v1/settings/cad/setup") -> { started = true; json(200, mapOf("settings" to mapOf("milestones" to "50", "cad" to settingUp))) }
                request.url.endsWith("/v1/settings/cad") -> json(200, mapOf("cad" to if (started) settingUp
                    else mapOf("state" to "not-set-up", "message" to "Not set up yet.", "server" to "bambu-printer-mcp", "canSetUp" to true,
                        "size" to "Set Up downloads about 367 MB and uses about 1.6 GB on this computer.")))
                request.url.endsWith("/v1/settings") -> json(200, mapOf("settings" to mapOf("milestones" to "50")))
                else -> json(404, mapOf("error" to "not-found"))
            }
        }
        app.pairing = PairingClient(app.pairingStore, transport)
        app.companion = CompanionClient(app.pairing, transport, null, null, app.cacheDir)
        state.projects.value = listOf(project("a", "Existing project", "ready"))
        state.loaded.value = true
        compose.setContent { WithApp { SettingsScreen(back = {}, pairAgain = {}, openPrinters = {}) } }
        compose.waitUntil(5_000) { compose.onAllNodes(hasTestTag("code-engine")).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Not set up yet.").assertExists()
        compose.onNodeWithText("Set Up downloads about 367 MB and uses about 1.6 GB on this computer.").assertExists()
        // The card is below the fold on a phone: scroll to it as a person would, then press Set Up.
        compose.onNodeWithText("Set Up").performScrollTo().performClick()
        compose.waitUntil(5_000) { compose.onAllNodes(hasText("Setting up… 0 s so far.")).fetchSemanticsNodes().isNotEmpty() }
        org.junit.Assert.assertTrue(paths.contains("POST settings/cad/setup"))
        compose.onAllNodes(hasText("Take Out")).assertCountEquals(0)
    }

    /** Take Out is offered only when the computer says so, and asks it to remove the engine. */
    @Test fun settingsTakesTheCodeDesignEngineOutOfTheComputer() {
        app.pairingStore.save(v2Record(), false)
        val bodies = mutableListOf<String>()
        val ready = mapOf("state" to "ready", "message" to "Ready. New designs and scan cleanups use it.", "server" to "bambu-printer-mcp", "canSetUp" to true, "canTakeOut" to true)
        val out = mapOf("state" to "not-set-up", "message" to "Taken out. Set it up to design parts and clean up scans again.", "server" to "bambu-printer-mcp", "canSetUp" to true)
        val transport = FakeTransport { request, _ ->
            when {
                request.url.endsWith("/v1/settings/cad/setup") -> { bodies += request.body?.decodeToString().orEmpty(); json(200, mapOf("settings" to mapOf("milestones" to "50", "cad" to out))) }
                request.url.endsWith("/v1/settings/cad") -> json(200, mapOf("cad" to if (bodies.isEmpty()) ready else out))
                request.url.endsWith("/v1/settings") -> json(200, mapOf("settings" to mapOf("milestones" to "50")))
                else -> json(404, mapOf("error" to "not-found"))
            }
        }
        app.pairing = PairingClient(app.pairingStore, transport)
        app.companion = CompanionClient(app.pairing, transport, null, null, app.cacheDir)
        state.loaded.value = true
        compose.setContent { WithApp { SettingsScreen(back = {}, pairAgain = {}, openPrinters = {}) } }
        compose.waitUntil(5_000) { compose.onAllNodes(hasText("Take Out")).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Take Out").performScrollTo().performClick()
        compose.waitUntil(5_000) { compose.onAllNodes(hasText("Taken out. Set it up to design parts and clean up scans again.")).fetchSemanticsNodes().isNotEmpty() }
        org.junit.Assert.assertEquals(listOf("{\"remove\":true}"), bodies)
        compose.onAllNodes(hasText("Take Out")).assertCountEquals(0)
    }

    /** Nov 5, caliper card 1f1c5515: the print sheet says a designer's file prints with its own settings. */
    @Test fun aDesignersFileSaysItPrintsWithItsOwnSettings() {
        // The companion's project for a designer's copy, as packages/contracts/fixtures/designer-own-settings.json has it.
        val designer = requireNotNull(Project.decode(WireJson.parseToJsonElement(contractFixture("designer-own-settings.json").readText()).jsonObject))
        assertEquals(true, designer.current?.ownSettings)
        assertEquals("Prints with the designer’s settings saved in this file.",
            designerSettingsWords(designer, PrintQuality.Standard, PrintStrength.Standard))
        assertEquals("Changes the designer’s settings saved in this file.",
            designerSettingsWords(designer, PrintQuality.Fine, PrintStrength.Standard))
        assertNull(designerSettingsWords(project("p", "Mic mount", "ready"), PrintQuality.Standard, PrintStrength.Standard))
    }

    /**
     * / §8.0 item 7: a multi-colour model's print sheet shows one row per part, each on the printer MCP's proposed
     * spool in its words, with its note (#365, the Android side of #341's rows).
     */
    private val PROJECT = "1f1c5515-0000-4000-8000-000000000365"
    private fun multiColourSheet(model: String = "current/part.stl", mapping: (String) -> FakeTransport) {
        app.pairingStore.save(v2Record(ADDRESSES[0]), false)
        val fake = mapping(PROJECT)
        app.pairing = PairingClient(app.pairingStore, fake)
        app.companion = CompanionClient(app.pairing, fake, null, null, app.cacheDir)
        state.projects.value = listOf(requireNotNull(Project.decode(WireJson.parseToJsonElement(
            """{"id":"$PROJECT","title":"Caliper card","instructions":"A card","state":"ready","createdAtMs":1,"updatedAtMs":2,"current":{"model":"$model"},"printerDestinationId":"p1s"}""").jsonObject)))
        state.catalog.value = PrinterCatalog(listOf(PrinterDestination("p1s", "Bambu Lab P1S", backend = "bambu-printer-mcp")), "p1s")
        compose.setContent { WithApp { PrintSheetScreen(PROJECT, close = {}, printing = {}) } }
    }

    @Test fun aPublishedPlateWithoutAMappingKeepsItsFilamentsAndStillPreviews() {
        lateinit var transport: FakeTransport
        multiColourSheet(model = "current/card.3MF") { id ->
            FakeTransport { request, _ -> when {
                request.url.endsWith("/$id/colour-mapping") -> json(200, mapOf("filaments" to emptyList<Any>(), "trays" to emptyList<Any>()))
                request.url.endsWith("/$id/estimate/cached") -> json(200, mapOf("status" to "miss", "estimate" to null))
                request.url.endsWith("/$id/estimate") -> json(200, mapOf("destinationId" to "p1s", "seconds" to 60))
                else -> json(503, mapOf("error" to "unexpected request"))
            } }.also { transport = it }
        }
        compose.waitUntil(10_000) { transport.paths.any { it.endsWith("/colour-mapping") } }
        compose.waitForIdle()
        assertTrue("0 auto-slices on open", transport.paths.none { it.endsWith("/estimate") })
        tapSlice()
        compose.waitUntil(10_000) { transport.paths.any { it.endsWith("/estimate") } }
        assertTrue(transport.paths.none { it.endsWith("/filaments") })
        compose.onAllNodes(hasText("Filament")).assertCountEquals(0)
        val preview = transport.calls.first { it.request.url.endsWith("/estimate") }.request
        val input = WireJson.parseToJsonElement(String(preview.body!!)).jsonObject
        assertTrue(input.keys.intersect(setOf("filament", "colour", "filaments", "material")).isEmpty())
    }

    @Test fun oneColourSheetEstimatesTheSuggestedTrayThenTheExplicitChoiceWithProjectsPresent() {
        lateinit var transport: FakeTransport
        multiColourSheet { id ->
            FakeTransport { request, _ -> when {
                request.url.endsWith("/$id/filaments") -> HttpReply(200, contractFixture("single-spool-print.json").readBytes())
                request.url.endsWith("/$id/colour-mapping") -> json(200, mapOf("filaments" to emptyList<Any>(), "trays" to emptyList<Any>()))
                request.url.endsWith("/$id/estimate") -> json(200, mapOf("destinationId" to "p1s", "seconds" to 60, "spoolNote" to "The preview uses the selected spool."))
                else -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "unexpected request")))
            } }.also { transport = it }
        }
        fun estimates() = transport.calls.filter { it.request.url.endsWith("/estimate") }.map {
            WireJson.parseToJsonElement(String(it.request.body!!)).jsonObject["filament"]?.jsonObject?.get("filamentId")?.jsonPrimitive?.content
        }
        compose.waitUntil(10_000) { compose.onAllNodesWithTag("spool-chip-2").fetchSemanticsNodes().isNotEmpty() }
        compose.waitForIdle()
        assertTrue("0 auto-slices on open", estimates().isEmpty())
        compose.onNodeWithText("Black PLA is feeding the printer now.", substring = true).assertExists()
        tapSlice()
        compose.waitUntil(10_000) { estimates().size == 1 }
        assertEquals("GFA00", estimates().last())
        compose.onNodeWithTag("spool-chip-2").performScrollTo().performClick()
        compose.waitForIdle()
        assertEquals("0 auto-slices on spool tap", 1, estimates().size)
        tapSlice()
        compose.waitUntil(10_000) { estimates().lastOrNull() == "GFG01" }
        compose.onNodeWithText("The preview uses the selected spool.").assertExists()
        compose.onAllNodes(hasText("Black PLA is feeding the printer now.", substring = true)).assertCountEquals(0)
    }

    @Test fun failedFeedReadWaitsForRetryBeforeUsingThePresetWithProjectsPresent() {
        val reads = java.util.concurrent.atomic.AtomicInteger()
        val estimates = java.util.concurrent.atomic.AtomicInteger()
        multiColourSheet { id ->
            FakeTransport { request, _ -> when {
                request.url.endsWith("/$id/filaments") -> if (reads.incrementAndGet() == 1)
                    json(503, mapOf("error" to mapOf("code" to "unavailable", "message" to "Try reading the spool again.")))
                else json(200, mapOf("filaments" to emptyList<Any>()))
                request.url.endsWith("/$id/colour-mapping") -> json(200, mapOf("filaments" to emptyList<Any>(), "trays" to emptyList<Any>()))
                request.url.endsWith("/$id/estimate") -> {
                    estimates.incrementAndGet()
                    json(200, mapOf("destinationId" to "p1s", "seconds" to 60, "spoolNote" to "Check the loaded spool against the preset."))
                }
                else -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "unexpected request")))
            } }
        }
        compose.waitUntil(10_000) { reads.get() == 1 }
        compose.onNodeWithText("Read Again").performScrollTo().assertExists()
        assertEquals(0, estimates.get())
        compose.onNodeWithText("Read Again").performClick()
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("slice-to-print") and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
        assertEquals(0, estimates.get())
        compose.onNodeWithTag("slice-to-print").performClick()
        compose.waitUntil(10_000) { estimates.get() == 1 }
        compose.onNodeWithText("Check the loaded spool against the preset.").assertExists()
    }

    @Test fun switchingFromABusyMonitorOnlyLoadsSpoolsForTheChosenPrinter() {
        app.pairingStore.save(v2Record(ADDRESSES[0]), false)
        fun card(printer: String) = WireJson.parseToJsonElement(
            """{"id":"$PROJECT","title":"Caliper card","instructions":"A card","state":"ready","createdAtMs":1,"updatedAtMs":2,"printerDestinationId":"$printer"}""").jsonObject
        val fake = FakeTransport { request, _ -> when {
            request.url.endsWith("/v1/objects/$PROJECT/printer") ->
                HttpReply(200, WireJson.encodeToString(JsonElement.serializer(), JsonObject(mapOf("object" to card("office")))).toByteArray())
            request.url.endsWith("/v1/objects/$PROJECT/colour-mapping") -> json(200, mapOf("filaments" to emptyList<Any>(), "trays" to emptyList<Any>()))
            request.url.endsWith("/v1/objects/$PROJECT/filaments") -> json(200, mapOf("filaments" to emptyList<Any>()))
            request.url.endsWith("/v1/objects/$PROJECT/estimate") -> json(200, mapOf("destinationId" to "office", "seconds" to 100))
            else -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "unexpected request")))
        } }
        app.pairing = PairingClient(app.pairingStore, fake)
        app.companion = CompanionClient(app.pairing, fake, null, null, app.cacheDir)
        state.projects.value = listOf(requireNotNull(Project.decode(card("monitor"))))
        state.catalog.value = PrinterCatalog(listOf(
            PrinterDestination("monitor", "Workshop", state = "busy", capabilities = PrinterDestination.Capabilities(statusOnly = true)),
            PrinterDestination("office", "Office", state = "ready")), "monitor")
        compose.setContent { WithApp { PrintSheetScreen(PROJECT, close = {}, printing = {}) } }
        compose.onNodeWithText("This connection shows printer status only.", substring = true).assertExists()
        compose.waitForIdle()
        assertTrue(fake.paths.none { it.contains("/v1/objects/$PROJECT/") })
        compose.onNodeWithText("Office").performScrollTo().performClick()
        compose.waitUntil(10_000) {
            fake.paths.any { it.endsWith("/filaments") } && fake.paths.any { it.endsWith("/colour-mapping") }
        }
        compose.waitForIdle()
        assertTrue("0 auto-slices when switching printers", fake.paths.none { it.endsWith("/estimate") })
        tapSlice()
        compose.waitUntil(10_000) { fake.paths.any { it.endsWith("/estimate") } }
        val operations = fake.paths.filter { it.contains("/v1/objects/$PROJECT/") }.map { it.substringAfterLast('/') }
        assertEquals("printer", operations.first())
        assertTrue(operations.containsAll(listOf("filaments", "colour-mapping", "estimate")))
        org.junit.Assert.assertFalse(operations.contains("print"))
        val selection = fake.calls.single { it.request.url.endsWith("/printer") }
        assertEquals("office", WireJson.parseToJsonElement(String(selection.request.body!!)).jsonObject["destinationId"]!!.jsonPrimitive.content)
        compose.onAllNodes(hasText("This connection shows printer status only.", substring = true)).assertCountEquals(0)
    }

    @Test fun aMultiColourModelShowsEachPartsSpoolAsTheMcpProposesIt() {
        lateinit var transport: FakeTransport
        val tray = { slot: Int, label: String, name: String, colour: String ->
            mapOf("slot" to slot, "colour" to colour, "material" to "PLA", "name" to name, "filamentId" to "GFA00", "destinationId" to "p1s", "label" to label, "feed" to "ams") }
        multiColourSheet(model = "current/parts.3mf") { id -> FakeTransport { request, _ -> when {
            request.url.endsWith("/v1/objects/$id/colour-mapping") -> json(200, mapOf(
                "filaments" to listOf(mapOf("index" to 1, "name" to "body", "colour" to "#000000", "material" to "PLA", "slot" to 0, "verdict" to "same-colour"),
                    mapOf("index" to 2, "name" to "Letters and inscription", "colour" to "#FFFFFF", "material" to "PLA", "slot" to 1, "verdict" to "closest",
                        "note" to "White isn’t loaded. Closest loaded: A2 Sunflower Yellow PLA Basic.")),
                "trays" to listOf(tray(0, "A1", "Black PLA Basic", "#000000"), tray(1, "A2", "Sunflower Yellow PLA Basic", "#FEC600")), "modelVersion" to "v1"))
            request.url.endsWith("/v1/objects/$id/filaments") -> json(503, mapOf("error" to mapOf("code" to "unavailable", "message" to "Single spool unavailable")))
            request.url.endsWith("/v1/objects/$id/estimate") -> json(200, mapOf("destinationId" to "p1s", "seconds" to 60))
            else -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "not here")))
        } }.also { transport = it } }
        compose.waitUntil(5_000) { compose.onAllNodes(hasText("Letters and inscription")).fetchSemanticsNodes().isNotEmpty() }
        compose.waitForIdle()
        assertTrue("0 auto-slices on open", transport.paths.none { it.endsWith("/estimate") })
        tapSlice()
        compose.waitUntil(10_000) { transport.paths.any { it.endsWith("/estimate") } }
        val preview = transport.calls.first { it.request.url.endsWith("/estimate") }.request
        org.junit.Assert.assertTrue(WireJson.parseToJsonElement(String(preview.body!!)).jsonObject.containsKey("filaments"))
        compose.onNodeWithText("Colors").assertExists()
        compose.onAllNodesWithText("body").onFirst().assertExists()
        compose.onNodeWithText("A1 · Black PLA Basic").assertExists()
        compose.onNodeWithContentDescription("Spool for body, A1 · Black PLA Basic").assertExists()
        compose.onNodeWithContentDescription("Spool for Letters and inscription, A2 · Sunflower Yellow PLA Basic").assertExists()
        // Accessibility retains the full name even when maxLines clips the visible label.
        for (text in listOf("Letters and inscription", "A2 · Sunflower Yellow PLA Basic")) {
            val layout = mutableListOf<TextLayoutResult>()
            compose.onAllNodesWithText(text, useUnmergedTree = true).onFirst().performScrollTo().assertIsDisplayed()
                .performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layout) }
            org.junit.Assert.assertFalse("$text was clipped", layout.single().hasVisualOverflow)
        }
        compose.onNodeWithText("White isn’t loaded. Closest loaded: A2 Sunflower Yellow PLA Basic.").assertExists()
        compose.onNodeWithText("A2 · Sunflower Yellow PLA Basic").performScrollTo().performClick()
        compose.onAllNodesWithText("A2 · Sunflower Yellow PLA Basic").assertCountEquals(2)
        compose.onNode(hasText("A1 · Black PLA Basic") and !hasContentDescription("Spool for body, A1 · Black PLA Basic")).performClick()
        compose.onNodeWithContentDescription("Spool for Letters and inscription, A1 · Black PLA Basic").assertExists()
        compose.onNodeWithContentDescription("Spool for body, A1 · Black PLA Basic").assertExists()
    }

    private val mixedFeeds by lazy { parseObject(contractFixture("mixed-feeds.json").readText())!! }
    private val FEED_REFUSAL = "One print feeds from one source: put every color on AMS spools, or every color on the external spool."
    private val prints = java.util.Collections.synchronizedList(mutableListOf<JsonObject>())
    /** Print on a printer whose external spool is loaded by hand; the slices' bodies, as they are asked for, and [prints]. */
    private fun mixedFeedSheet(spools: JsonObject? = null, colours: JsonObject? = null): List<JsonObject> {
        val slices = java.util.Collections.synchronizedList(mutableListOf<JsonObject>())
        multiColourSheet(model = if (colours != null) "current/parts.3mf" else "current/part.stl") { id -> FakeTransport { request, _ -> when {
            request.url.endsWith("/$id/colour-mapping") -> json(200, colours ?: mapOf("filaments" to emptyList<Any>(), "trays" to emptyList<Any>()))
            request.url.endsWith("/$id/filaments") -> json(200, spools!!)
            request.url.endsWith("/$id/estimate") -> { slices.add(WireJson.parseToJsonElement(String(request.body!!)).jsonObject)
                json(200, JsonObject(printerSelection("print", "estimate") + ("destinationId" to JsonPrimitive("p1s")))) }
            request.url.endsWith("/$id/print") -> { prints.add(WireJson.parseToJsonElement(String(request.body!!)).jsonObject)
                json(200, mapOf("object" to mapOf("id" to id, "state" to "printing", "createdAtMs" to 1, "updatedAtMs" to 3))) }
            else -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "not here")))
        } } }
        return slices
    }
    /** Presses Print and gives back what the shown slice was asked with, and what was printed. */
    private fun sliceAndPrint(slices: List<JsonObject>): List<JsonObject> {
        if (compose.onAllNodesWithTag("slice-to-print").fetchSemanticsNodes().isNotEmpty()) tapSlice()
        compose.waitUntil(10_000) { runCatching { printButton().assertIsEnabled() }.isSuccess }
        printButton().performClick()
        compose.waitUntil(10_000) { prints.isNotEmpty() }
        return listOf(slices.last(), prints.single())
    }
    private val HAND_NOTE = JsonPrimitive("Load this spool by hand before you print.")
    private fun printButton() = compose.onNodeWithTag("print-submit")
    private fun sliceButton() = compose.onNodeWithTag("slice-to-print")
    private fun primaryAction() = if (compose.onAllNodesWithTag("print-submit").fetchSemanticsNodes().isNotEmpty()) printButton() else sliceButton()
    /** On screen without scrolling, just above the primary action button. */
    private fun loadingNoteIsBesidePrint() {
        compose.onNodeWithTag("spool-loading-254").assertIsDisplayed().assertTextEquals("External · Red PLA Basic", "Load this spool by hand before you print.")
        assertTrue(compose.onNodeWithTag("spool-loading-254").fetchSemanticsNode().boundsInRoot.bottom <= primaryAction().fetchSemanticsNode().boundsInRoot.top)
    }

    /** The computer says one print here can use both feeds: the sheet doesn't refuse it, and says how to load the external spool. */
    @Test fun spoolsFromTwoFeedsPrintTogetherWhenTheComputerSaysSo() {
        val slices = mixedFeedSheet(colours = mixedFeeds.getValue("colours").jsonObject)
        compose.waitUntil(10_000) { compose.onAllNodesWithTag("spool-loading-254").fetchSemanticsNodes().isNotEmpty() }
        compose.waitForIdle()
        assertTrue("0 auto-slices on open", slices.isEmpty())
        compose.onNodeWithText(FEED_REFUSAL).assertDoesNotExist()
        loadingNoteIsBesidePrint()
        compose.onNodeWithText("#FF0000 isn’t loaded. Closest loaded: External Red PLA Basic.").assertExists()
        tapSlice()
        compose.waitUntil(10_000) { slices.isNotEmpty() }
        assertEquals(listOf(0, 254), slices.last().getValue("filaments").jsonArray.map { it.jsonObject.slot })
        compose.waitUntil(10_000) { runCatching { printButton().assertIsEnabled() }.isSuccess }
        loadingNoteIsBesidePrint()
        for (body in sliceAndPrint(slices)) {
            val (black, external) = body.getValue("filaments").jsonArray.map { it.jsonObject }
            assertEquals(listOf(0, 254), listOf(black.slot, external.slot))
            assertTrue("no key for a spool that is only loaded", "manualFeedNote" !in black)
            assertEquals("the companion checks that the sheet said it", HAND_NOTE, external["manualFeedNote"])
        }
    }

    /** A computer that doesn't say so keeps today's rule, and another spool lifts it. */
    @Test fun spoolsFromTwoFeedsAreStillRefusedWhenTheComputerDoesntSay() {
        val slices = mixedFeedSheet(colours = JsonObject(mixedFeeds.getValue("colours").jsonObject - "mixedFeeds"))
        compose.waitUntil(10_000) { compose.onAllNodes(hasText(FEED_REFUSAL)).fetchSemanticsNodes().isNotEmpty() }
        compose.waitForIdle()
        sliceButton().assertIsNotEnabled()
        assertTrue(slices.isEmpty())
        loadingNoteIsBesidePrint()
        compose.onNodeWithContentDescription("Spool for Letters, External · Red PLA Basic").performScrollTo().performClick()
        compose.onNodeWithText("A2 · White PLA Basic").performClick()
        compose.waitForIdle()
        assertTrue("0 auto-slices on spool change", slices.isEmpty())
        tapSlice()
        compose.waitUntil(10_000) { slices.isNotEmpty() }
        assertEquals(listOf(0, 1), slices.last().getValue("filaments").jsonArray.map { it.jsonObject.slot })
        compose.onNodeWithText(FEED_REFUSAL).assertDoesNotExist()
        compose.onNodeWithTag("spool-loading-254").assertDoesNotExist()
    }

    /** One spool for the whole model: its loading note comes and goes with the choice. */
    @Test fun theChosenSpoolSaysHowToLoadItBesidePrint() {
        val slices = mixedFeedSheet(spools = mixedFeeds.getValue("spools").jsonObject)
        compose.waitUntil(10_000) { compose.onAllNodesWithTag("spool-chip-254").fetchSemanticsNodes().isNotEmpty() }
        compose.waitForIdle()
        assertTrue("0 auto-slices on open", slices.isEmpty())
        compose.onNodeWithTag("spool-loading-254").assertDoesNotExist()
        compose.onNodeWithTag("spool-chip-254").performScrollTo().performClick()
        loadingNoteIsBesidePrint()
        assertTrue("0 auto-slices on spool tap", slices.isEmpty())
        tapSlice()
        compose.waitUntil(10_000) { slices.lastOrNull()?.get("filament")?.jsonObject?.slot == 254 }
        assertEquals(HAND_NOTE, slices.last().getValue("filament").jsonObject["manualFeedNote"])
        compose.onNodeWithTag("spool-chip-0").performScrollTo().performClick()
        compose.onNodeWithTag("spool-loading-254").assertDoesNotExist()
        assertEquals("still 1 slice after switching back", 1, slices.size)
        tapSlice()
        compose.waitUntil(10_000) { slices.lastOrNull()?.get("filament")?.jsonObject?.slot == 0 }
        for (body in sliceAndPrint(slices)) assertTrue("manualFeedNote" !in body.getValue("filament").jsonObject)
    }

    /** The printer's one proposal is a spool loaded by hand: chosen already, it goes back with its note untouched. */
    @Test fun theOneProposedSpoolGoesBackWithItsLoadingNote() {
        val external = mixedFeeds.getValue("spools").jsonObject.getValue("filaments").jsonArray.last().jsonObject
        val slices = mixedFeedSheet(spools = parseObject("""{"filaments":[${JsonObject(external + ("suggested" to JsonPrimitive(true)))}]}""")!!)
        compose.waitUntil(10_000) { compose.onAllNodesWithTag("spool-loading-254").fetchSemanticsNodes().isNotEmpty() }
        compose.waitForIdle()
        assertTrue("0 auto-slices on open", slices.isEmpty())
        loadingNoteIsBesidePrint()
        tapSlice()
        compose.waitUntil(10_000) { slices.isNotEmpty() }
        for (body in sliceAndPrint(slices)) assertEquals(HAND_NOTE, body.getValue("filament").jsonObject["manualFeedNote"])
    }

    @Test fun colourMappingThatFailsHoldsPrintAndSaysWhy() {
        var transport: FakeTransport? = null
        multiColourSheet { id -> FakeTransport { request, _ -> when {
            request.url.endsWith("/v1/objects/$id/colour-mapping") ->
                json(409, mapOf("error" to mapOf("code" to "invalid-state", "message" to "Update bambu-printer-mcp in Settings → Printers so Counterpart can match each colour to a loaded spool. Nothing was sent to the printer.")))
            request.url.endsWith("/v1/objects/$id/filaments") -> json(200, mapOf("filaments" to emptyList<Any>()))
            else -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "not here")))
        } }.also { transport = it } }
        compose.waitUntil(5_000) { compose.onAllNodes(hasText("Try Again")).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Update bambu-printer-mcp in Settings → Printers so Counterpart can match each colour to a loaded spool. Nothing was sent to the printer.").assertExists()
        compose.waitForIdle()
        assertEquals("nothing is sliced while the colours are unread", emptyList<String>(), transport!!.paths.filter { it.endsWith("/estimate") })
    }

    /**
     * The six-plate rig, from the shared fixture the companion's own tests check: plate 1's start timed out
     * ("unconfirmed"), then another plate was chosen ("switched", with `selected` the plate chosen).
     */
    private val sixPlates by lazy { WireJson.parseToJsonElement(contractFixture("six-plate-unconfirmed.json").readText()).jsonObject }
    private fun rig(selected: Int, unconfirmed: Boolean): JsonObject {
        val project = sixPlates[if (unconfirmed) "unconfirmed" else "switched"]!!.jsonObject
        val plates = JsonArray(project["plates"]!!.jsonArray.map { plate ->
            JsonObject(plate.jsonObject + ("selected" to JsonPrimitive(plate.jsonObject["plateIndex"].toString().toInt() == selected))) })
        return JsonObject(project + mapOf("id" to JsonPrimitive(PROJECT), "printerDestinationId" to JsonPrimitive("p1s"), "plates" to plates))
    }

    /**
     * On the project, every plate stays a button after an unconfirmed start; only plate 1 says to check its result.
     */
    @Test fun everyPlateStaysChoosableOnTheProjectAfterAnUnconfirmedStart() {
        val unconfirmed = requireNotNull(Project.decode(rig(0, true)))
        assertEquals(true, unconfirmed.canSelectPlate)
        assertEquals(true, unconfirmed.printNeedsCheck)
        assertEquals(false, requireNotNull(Project.decode(rig(3, false))).printNeedsCheck)
        compose.setContent { WithApp { ProjectPlates(unconfirmed, busy = false, select = {}, print = {}) } }
        assertEquals(5, compose.onAllNodes(hasText("Select")).fetchSemanticsNodes().size)
        compose.onAllNodes(hasText("Select")).assertAll(isEnabled())
        assertEquals(6, compose.onAllNodes(hasText("Print…")).fetchSemanticsNodes().size)
        compose.onAllNodes(hasText("Print…")).assertAll(isEnabled())
        compose.onNodeWithText("Check print result").assertExists()
        // A send cancelled before anything went out reads "unknown" too, but never asks (Codex on #380).
        assertEquals(false, requireNotNull(Project.decode(sixPlates["cancelled"]!!.jsonObject)).printNeedsCheck)
    }

    /** The same rig in Print: its plate row changes the plate, re-reads that plate's colours, and only plate 1 asks for the check. */
    @Test fun everyPlateStaysChoosableInPrintAfterAnUnconfirmedStart() {
        app.pairingStore.save(v2Record(ADDRESSES[0]), false)
        var selected = 0
        val mappingAsks = mutableListOf<Int>()
        val fake = FakeTransport { request, _ -> when {
            request.url.endsWith("/v1/objects/$PROJECT/plate-selection") -> {
                selected = WireJson.parseToJsonElement(String(request.body!!)).jsonObject["plateIndex"].toString().toInt()
                HttpReply(200, WireJson.encodeToString(JsonElement.serializer(), JsonObject(mapOf("object" to rig(selected, false)))).toByteArray())
            }
            request.url.endsWith("/v1/objects/$PROJECT/colour-mapping") -> { synchronized(mappingAsks) { mappingAsks.add(selected) }; json(200, mapOf("filaments" to emptyList<Any>(), "trays" to emptyList<Any>())) }
            request.url.endsWith("/v1/objects/$PROJECT/filaments") -> json(200, mapOf("filaments" to emptyList<Any>()))
            else -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "not here")))
        } }
        app.pairing = PairingClient(app.pairingStore, fake)
        app.companion = CompanionClient(app.pairing, fake, null, null, app.cacheDir)
        state.projects.value = listOf(requireNotNull(Project.decode(rig(0, true))))
        state.catalog.value = PrinterCatalog(listOf(PrinterDestination("p1s", "Bambu Lab P1S", backend = "bambu-printer-mcp")), "p1s")
        compose.setContent { WithApp { PrintSheetScreen(PROJECT, close = {}, printing = {}) } }
        try { compose.waitUntil(5_000) { synchronized(mappingAsks) { mappingAsks.isNotEmpty() } } }
        catch (e: Throwable) { throw AssertionError("asked: ${fake.paths}", e) }
        compose.onNode(hasTestTag("print-sheet-plate-0-0")).assertIsSelected()
        compose.onNodeWithText("The last send of this plate may have reached the printer. I checked: it isn't printing this.").assertExists()
        compose.onNode(hasTestTag("print-sheet-plate-0-3")).assertIsEnabled().performScrollTo().performClick()
        compose.waitUntil(5_000) { compose.onAllNodes(hasTestTag("print-sheet-plate-0-3") and isSelected()).fetchSemanticsNodes().isNotEmpty() }
        compose.waitUntil(5_000) { synchronized(mappingAsks) { 3 in mappingAsks } }
        compose.onNodeWithText("The last send of this plate may have reached the printer. I checked: it isn't printing this.").assertDoesNotExist()
        compose.onNodeWithText("The selected plate changed. Close this sheet and open Print again.").assertDoesNotExist()
    }

    // UX walkthrough Nov 8 (F1, F3, F7): after the print, and the notifications that land there.

    private val CLIP = "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a03"
    private fun finishedClip(status: String? = null): JsonObject = WireJson.parseToJsonElement(
        """{"id":"$CLIP","title":"Cable clip","instructions":"A clip","state":"${if (status == "works") "confirmed" else "printed"}","createdAtMs":1,"updatedAtMs":2,
           "print":{"destinationId":"p1s","live":{"state":"finished","job":{"progress":100,"layer":212,"totalLayers":212},"temps":{"nozzle":{"actual":220,"target":0},"bed":{"actual":55,"target":0}}},
                    "monitor":{"phase":"ended","endState":"done","endedAt":"2026-11-08T10:00:00Z"}}${status?.let { ""","settings":{"status":"$it"}""" } ?: ""}}"""
    ).jsonObject

    private fun companionAnswering(): FakeTransport {
        app.pairingStore.save(v2Record(ADDRESSES[0]), false)
        var status: String? = null
        val fake = FakeTransport { request, _ -> when {
            request.method == "PATCH" && request.url.endsWith("/v1/objects/$CLIP/settings") -> {
                status = WireJson.parseToJsonElement(String(request.body!!)).jsonObject["status"].toString().trim('"')
                HttpReply(200, WireJson.encodeToString(JsonElement.serializer(), JsonObject(mapOf("object" to finishedClip(status)))).toByteArray())
            }
            request.url.endsWith("/v1/objects/$CLIP") || request.url.contains("/v1/objects/$CLIP/") ->
                HttpReply(200, WireJson.encodeToString(JsonElement.serializer(), JsonObject(mapOf("object" to finishedClip(status)))).toByteArray())
            else -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "not here")))
        } }
        app.pairing = PairingClient(app.pairingStore, fake)
        app.companion = CompanionClient(app.pairing, fake, null, null, app.cacheDir)
        return fake
    }

    /** F1: a finished print's Printing screen asks "Did it fit?" and goes on to the project, instead of old temperatures. */
    @Test fun aFinishedPrintAsksDidItFitOnPrintingAndOpensTheProject() {
        val fake = companionAnswering()
        // The answer is kept on the Mac, so the question is asked only of a Mac that can keep it (review S1).
        state.capabilities.value = setOf("projectSettings")
        state.projects.value = listOf(requireNotNull(Project.decode(finishedClip())))
        var opened = 0
        compose.setContent { WithApp { com.scantomake.counterpart.ui.PrintingScreen(CLIP, back = {}, project = { opened++ }) } }
        compose.onNodeWithText("Did it fit?").assertExists()
        compose.onNodeWithText("Nozzle 220 °C", substring = true).assertDoesNotExist()
        compose.onNodeWithText("Stop").assertDoesNotExist()
        compose.onNodeWithText("It Works").performScrollTo().performClick()
        compose.waitUntil(5_000) { fake.calls.any { it.request.method == "PATCH" } }
        val patch = fake.calls.first { it.request.method == "PATCH" }.request
        assertEquals("\"works\"", WireJson.parseToJsonElement(String(patch.body!!)).jsonObject["status"].toString())
        compose.waitUntil(5_000) { compose.onAllNodes(hasText("Did it fit?")).fetchSemanticsNodes().isEmpty() }
        compose.onNode(hasTestTag("open-project")).performScrollTo().performClick()
        assertEquals(1, opened)
    }

    /** F3: the done notification carries It Works and Needs Changes… (with a reply), and It Works asks the Mac. */
    @Test fun theDoneNotificationAnswersDidItFitFromItsButtons() {
        val fake = companionAnswering()
        org.robolectric.Shadows.shadowOf(RuntimeEnvironment.getApplication()).grantPermissions(android.Manifest.permission.POST_NOTIFICATIONS)
        com.scantomake.counterpart.app.Notifications.createChannels(app)
        val done = CounterpartEvent(seq = 7, id = "e7", at = "2026-11-08T10:00:00Z", type = "print.done", projectId = CLIP, printId = "p",
            printerName = "P1S", title = "Cable clip is done", body = "Take it off the plate.", notify = "active", data = null, frame = null)
        com.scantomake.counterpart.app.Notifications.post(app, done)
        val manager = app.getSystemService(android.app.NotificationManager::class.java)
        val posted = org.robolectric.Shadows.shadowOf(manager).allNotifications.single()
        assertEquals(listOf("It Works", "Needs Changes…", "Open Project"), posted.actions.map { it.title.toString() })
        assertEquals("Needs Changes takes words", 1, posted.actions[1].remoteInputs?.size)
        val itWorks = org.robolectric.Shadows.shadowOf(posted.actions[0].actionIntent).savedIntent
        val failure = kotlinx.coroutines.runBlocking { com.scantomake.counterpart.app.NotificationActions.handle(app, itWorks) }
        assertNull(failure)
        val patch = fake.calls.single { it.request.method == "PATCH" }.request
        assertEquals(true, patch.url.endsWith("/v1/objects/$CLIP/settings"))
        assertEquals("\"works\"", WireJson.parseToJsonElement(String(patch.body!!)).jsonObject["status"].toString())
        assertEquals("answered: the notification goes", 0, org.robolectric.Shadows.shadowOf(manager).allNotifications.size)
    }

    /** F3: Needs Changes… sends the words after "After printing: ", as the project page's Ask for changes does. */
    @Test fun needsChangesFromTheNotificationSendsTheWords() {
        val fake = companionAnswering()
        val intent = android.content.Intent().apply {
            putExtra(com.scantomake.counterpart.app.NotificationActions.EXTRA_ACTION, "NEEDS_CHANGES")
            putExtra(com.scantomake.counterpart.app.NotificationActions.EXTRA_TYPE, "print.done")
            putExtra(com.scantomake.counterpart.app.Notifications.EXTRA_PROJECT, CLIP)
        }
        androidx.core.app.RemoteInput.addResultsToIntent(arrayOf(androidx.core.app.RemoteInput.Builder(com.scantomake.counterpart.app.NotificationActions.REPLY).build()),
            intent, android.os.Bundle().apply { putCharSequence(com.scantomake.counterpart.app.NotificationActions.REPLY, "2 mm wider") })
        kotlinx.coroutines.runBlocking { com.scantomake.counterpart.app.NotificationActions.handle(app, intent) }
        assertEquals(listOf("PATCH", "POST"), fake.calls.map { it.request.method })
        assertEquals(true, fake.calls[1].request.url.endsWith("/v1/objects/$CLIP/corrections"))
        assertEquals("\"After printing: 2 mm wider\"", WireJson.parseToJsonElement(String(fake.calls[1].request.body!!)).jsonObject["note"].toString())
    }

    /** F3: each moment's buttons, and a button never acts on another moment (no It Works on a cancelled print). */
    @Test fun eachMomentGetsItsOwnButtons() {
        val actions = com.scantomake.counterpart.app.NotificationActions
        assertEquals(listOf("Open Print", "Pause"), actions.actions("print.milestone").map { it.title })
        assertEquals(listOf("Open Print", "Resume"), actions.actions("print.paused").map { it.title })
        assertEquals(listOf("Try Again", "Open Project"), actions.actions("print.failed").map { it.title })
        assertEquals(listOf("Open Project"), actions.actions("print.cancelled").map { it.title })
        assertEquals(listOf("Print", "Ask for Changes…"), actions.actions("pass.ready").map { it.title })
        assertEquals(listOf("Take a Photo", "Best Guess"), actions.actions("pass.ask").map { it.title })
        assertNull(actions.command("IT_WORKS", "print.cancelled", CLIP))
        assertNull(actions.command("RESUME", "print.failed", CLIP))
        assertNull(actions.command("PAUSE", "print.done", CLIP))
        assertNull("Try Again opens Print; it never prints", actions.command("TRY_AGAIN", "print.failed", CLIP))
        assertEquals("print", actions.screen(com.scantomake.counterpart.app.NotificationActions.Action.TryAgain, "print.failed"))
        assertNull(actions.screen(com.scantomake.counterpart.app.NotificationActions.Action.TryAgain, "pass.failed"))
        assertEquals("printing", actions.screen(null, "print.milestone"))
    }

    /** F7: in the foreground an event shows unless its own project's page or Printing screen is showing. */
    @Test fun inTheForegroundOnlyTheShowingProjectsEventsStayQuiet() {
        state.showing(CLIP, true); state.showing(CLIP, true); state.showing(CLIP, false)
        assertEquals("a push then a pop keeps it", true, CLIP in state.onScreen.value)
        state.showing(CLIP, false)
        assertEquals(false, CLIP in state.onScreen.value)
    }

    /** #908: never show "Update Counterpart" copy when the computer is unreachable; only when /healthz answered without mcpCopies. */
    @Test fun printerSoftwareUpdateCopyAppearsOnlyAfterComputerAnswersWithoutMcpCopies() {
        app.pairingStore.save(v2Record(), false)
        var reachable = false
        val transport = FakeTransport { request, _ ->
            if (!reachable) throw TransportException("unreachable")
            when {
                request.url.endsWith("/healthz") -> json(200, mapOf("status" to "ok", "capabilities" to emptyMap<String, Boolean>()))
                else -> json(404, mapOf("error" to "not-found"))
            }
        }
        app.pairing = PairingClient(app.pairingStore, transport)
        app.companion = CompanionClient(app.pairing, transport, null, null, app.cacheDir)
        state.projects.value = listOf(project("a", "Existing project", "ready"))
        state.loaded.value = true
        state.catalog.value = PrinterCatalog(listOf(PrinterDestination(id = "p1s", name = "Bambu Lab P1S", backend = "bambu-printer-mcp")), "p1s")
        compose.setContent { WithApp { PrintersScreen(back = {}) } }
        compose.waitForIdle()
        val updateCopy = "Update Counterpart on your computer to see its printer software here."
        compose.onNodeWithText(updateCopy).assertDoesNotExist()
        org.junit.Assert.assertFalse(state.capabilitiesLoaded.value)

        reachable = true
        kotlinx.coroutines.runBlocking { state.loadCapabilities() }
        compose.waitUntil(5_000) { compose.onAllNodes(hasText(updateCopy)).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText(updateCopy).assertExists()
    }

    /** #907: an interrupted scan draft sorts ahead of Ready projects on Home and shows uploaded count, offline explanation, and live X-of-Y sending progress on ProjectScreen. */
    @Test fun interruptedUploadSortsAheadOfReadyAndShowsProgressAndOfflineDraftCopy() {
        app.pairingStore.save(v2Record(), false)
        val draftId = "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a99"
        val partialJson = WireJson.parseToJsonElement(
            """{"id":"$draftId","title":"Cable clip","instructions":"Copy cable clip","state":"new","createdAtMs":1,"updatedAtMs":10,"capture":["0001.jpg","0002.jpg","0003.jpg"]}"""
        ).jsonObject
        val partial = requireNotNull(Project.decode(partialJson))
        var reachable = false
        val transport = FakeTransport { request, _ ->
            if (!reachable) throw TransportException("unreachable")
            if (request.url.endsWith("/v1/objects/$draftId")) {
                HttpReply(200, WireJson.encodeToString(JsonElement.serializer(), JsonObject(mapOf("object" to partialJson))).toByteArray())
            } else {
                json(404, mapOf("error" to "not-found"))
            }
        }
        app.pairing = PairingClient(app.pairingStore, transport)
        app.companion = CompanionClient(app.pairing, transport, null, null, app.cacheDir)
        state.projects.value = listOf(project("ready-1", "Ready hook", "ready"), partial)
        state.loaded.value = true
        state.localScans.value = setOf(draftId)
        state.link.value = com.scantomake.counterpart.api.MacLink.NotAnswering
        compose.setContent { WithApp {
            var opened by remember { mutableStateOf<String?>(null) }
            if (opened == null) HomeScreen(open = { id, _ -> opened = id }, newProject = {}, printers = {}, settings = {})
            else com.scantomake.counterpart.ui.ProjectScreen(opened!!, back = { opened = null }, print = {}, printing = {}, scan = {})
        } }
        compose.waitForIdle()
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("Cable clip"))
        val draftBounds = compose.onNodeWithText("Cable clip").fetchSemanticsNode().boundsInRoot
        val readyBounds = compose.onNodeWithText("Ready hook").fetchSemanticsNode().boundsInRoot
        assertTrue("pending-send draft should appear before Ready project in Home grid", draftBounds.top < readyBounds.top || (draftBounds.top == readyBounds.top && draftBounds.left < readyBounds.left))

        compose.onNodeWithText("Cable clip").performClick()
        compose.waitForIdle()
        compose.onNodeWithTag("draft-uploaded-count").performScrollTo().assertTextContains("3 photos already on your computer", substring = true)
        compose.onNodeWithTag("draft-away-note").performScrollTo().assertTextContains("Waiting for your computer to answer", substring = true)
        compose.onNodeWithTag("finish-sending").performScrollTo().assertIsNotEnabled()

        reachable = true
        state.link.value = com.scantomake.counterpart.api.MacLink.Connected
        state.sending.value = setOf(draftId)
        state.setSendCounts(draftId, 53, 105)
        compose.waitForIdle()
        compose.onNodeWithTag("sending-counts").performScrollTo().assertTextEquals("53 of 105")
    }

    @Test fun anotherPhoneSeesOnlyGuidanceForAnInterruptedCapture() {
        val original = parseObject(kitFixture("partial-capture.json").readText())!!
        val declaration = original.getValue("captureDeclared").jsonObject
        val data = JsonObject(original + ("captureDeclared" to JsonObject(declaration + ("canStartIncomplete" to JsonPrimitive(false)))))
        val draft = requireNotNull(Project.decode(data))
        val fake = answerProject(data)
        state.projects.value = listOf(draft)
        state.loaded.value = true
        state.link.value = com.scantomake.counterpart.api.MacLink.Connected
        state.capabilitiesLoaded.value = true
        state.capabilities.value = setOf("allowIncompleteCapture")
        compose.setContent { WithApp {
            com.scantomake.counterpart.ui.ProjectScreen(draft.id, back = {}, print = {}, printing = {}, scan = {})
        } }
        compose.onNodeWithTag("draft-uploaded-count").performScrollTo().assertTextContains("on that phone or your Mac", substring = true)
        compose.onNodeWithTag("start-partial-capture").assertDoesNotExist()
        compose.onNodeWithTag("finish-sending").assertDoesNotExist()
        assertTrue(fake.paths.none { it.endsWith("/start") })
    }

    @Test fun interruptedCaptureNeedsCapabilityAndConfirmationBeforeStarting() {
        val data = parseObject(kitFixture("partial-capture.json").readText())!!
        val draft = requireNotNull(Project.decode(data))
        val fake = answerProject(data)
        state.projects.value = listOf(draft)
        state.loaded.value = true
        state.link.value = com.scantomake.counterpart.api.MacLink.Connected
        state.capabilitiesLoaded.value = true
        state.capabilities.value = emptySet()
        compose.setContent { WithApp {
            com.scantomake.counterpart.ui.ProjectScreen(draft.id, back = {}, print = {}, printing = {}, scan = {})
        } }
        compose.onNodeWithTag("draft-uploaded-count").performScrollTo().assertTextContains("Update Counterpart", substring = true)
        compose.onNodeWithTag("start-partial-capture").assertDoesNotExist()
        state.capabilities.value = setOf("allowIncompleteCapture")
        compose.onNodeWithTag("finish-sending").performScrollTo().assertExists()
        compose.onNodeWithTag("start-partial-capture").performScrollTo().performClick()
        compose.onNodeWithText("The remaining 3 will be skipped", substring = true).assertExists()
        compose.onNodeWithText("Cancel").performClick()
        compose.waitForIdle()
        assertTrue(fake.paths.none { it.endsWith("/start") })
        compose.onNodeWithTag("start-partial-capture").performScrollTo().performClick()
        compose.onNodeWithText("Skip remaining photos and start").performClick()
        compose.waitUntil(5000) { fake.paths.any { it.endsWith("/start") } }
        assertEquals(1, fake.paths.count { it.endsWith("/start") })
    }

    // MARK: H3C-era parity: Filament Library, Print Together, offline printers and late spool replies

    /** A companion whose answers may wait: a spool read that is still out while the person picks another printer. */
    private class SuspendingTransport(val answer: suspend (com.scantomake.counterpart.net.HttpRequest) -> HttpReply) : com.scantomake.counterpart.net.HttpTransport {
        val calls = mutableListOf<com.scantomake.counterpart.net.HttpRequest>()
        override suspend fun send(request: com.scantomake.counterpart.net.HttpRequest, trust: com.scantomake.counterpart.net.TrustPolicy, limit: Int, resourceTimeoutMs: Long): HttpReply {
            synchronized(calls) { calls.add(request) }
            return answer(request)
        }
        val paths: List<String> get() = synchronized(calls) { calls.map { "${it.method} ${it.url.substringAfter(":9077")}" } }
    }

    private fun useCompanion(transport: com.scantomake.counterpart.net.HttpTransport) {
        app.pairingStore.save(v2Record(ADDRESSES[0]), false)
        app.pairing = PairingClient(app.pairingStore, transport)
        app.companion = CompanionClient(app.pairing, transport, null, null, app.cacheDir)
    }

    private fun stl(id: String, title: String, extra: String = "", state: String = "ready", model: String = "current/part.stl", updated: Long = 2) =
        requireNotNull(Project.decode(WireJson.parseToJsonElement(
            """{"id":"$id","title":"$title","instructions":"A part","state":"$state","createdAtMs":1,"updatedAtMs":$updated,"current":{"model":"$model"}$extra}""").jsonObject))

    private fun objectReply(o: Project) = HttpReply(200, WireJson.encodeToString(JsonElement.serializer(), JsonObject(mapOf("object" to o.raw))).toByteArray())

    /** Settings → Printers → Filament Library: the list, search, add, edit and remove, as on the Mac (projects present). */
    @Test fun theFilamentLibraryListsSearchesAddsEditsAndRemovesSparesWithProjectsPresent() {
        val library = mutableListOf(
            mapOf("id" to "0d8f8e2a-5b7c-4f3e-9a1d-2c3b4a5d6e7f", "material" to "PLA Wood", "colour" to "#7C4F35", "name" to "Walnut"),
            mapOf("id" to "1d8f8e2a-5b7c-4f3e-9a1d-2c3b4a5d6e7f", "material" to "PETG", "colour" to "#000000"))
        val sent = mutableListOf<String>()
        var made = 0
        val transport = FakeTransport { request, _ ->
            val path = request.url.substringAfter(":9077")
            when {
                path == "/healthz" -> json(200, mapOf("status" to "ok", "capabilities" to mapOf("filamentLibrary" to true)))
                path == "/v1/filaments" && request.method == "GET" -> json(200, mapOf("spools" to library.toList()))
                path == "/v1/filaments" && request.method == "POST" -> {
                    val body = WireJson.parseToJsonElement(String(request.body!!)).jsonObject
                    sent += "POST ${String(request.body!!)}"
                    val spool = body.mapValues { it.value.jsonPrimitive.content }.toMutableMap()
                    val existing = library.indexOfFirst { it["id"] == spool["id"] }
                    if (existing >= 0) library[existing] = spool
                    else { spool["id"] = "2d8f8e2a-5b7c-4f3e-9a1d-2c3b4a5d6e7${made++}"; library += spool }
                    json(200, mapOf("spools" to library.toList()))
                }
                path.startsWith("/v1/filaments/") && request.method == "DELETE" -> {
                    sent += "DELETE $path"
                    library.removeAll { it["id"] == path.substringAfterLast('/') }
                    json(200, mapOf("spools" to library.toList()))
                }
                else -> json(404, mapOf("error" to "not-found"))
            }
        }
        useCompanion(transport)
        state.projects.value = listOf(project("a", "Existing project", "ready"))
        state.loaded.value = true
        state.capabilities.value = setOf("filamentLibrary")
        state.capabilitiesLoaded.value = true
        state.catalog.value = PrinterCatalog(listOf(PrinterDestination("h3c", "H3C", backend = "bambu-printer-mcp", state = "ready")), "h3c")
        compose.setContent { WithApp { PrintersScreen(back = {}) } }
        compose.waitUntil(5_000) { compose.onAllNodesWithTag("filament-library").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("filament-library").performScrollTo().performClick()
        compose.waitUntil(5_000) { compose.onAllNodes(hasText("Walnut")).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText(com.scantomake.counterpart.ui.FILAMENT_LIBRARY_LINE).assertExists()
        compose.onNodeWithText("PLA Wood · #7C4F35").assertExists()
        compose.onNodeWithText("#000000").assertExists()

        // Search: by material, colour or name.
        compose.onNodeWithTag("filament-library-search").performTextInput("petg")
        compose.waitForIdle()
        compose.onAllNodes(hasText("Walnut")).assertCountEquals(0)
        compose.onNodeWithText("PETG").assertExists()
        compose.onNodeWithTag("filament-library-search").performTextClearance()
        compose.onNodeWithTag("filament-library-search").performTextInput("7c4f")
        compose.waitForIdle()
        compose.onNodeWithText("Walnut").assertExists()
        compose.onAllNodes(hasText("PETG")).assertCountEquals(0)
        compose.onNodeWithTag("filament-library-search").performTextClearance()

        // Add a spool: checked before Save, sent trimmed with an upper-case hex.
        compose.onNodeWithTag("add-spare-filament").performClick()
        compose.onNodeWithText("Add Profile").assertExists()
        compose.onNodeWithTag("save-spare-filament").assertIsNotEnabled()
        compose.onNodeWithTag("spare-material").performTextInput("PLA Silk ")
        compose.onNodeWithTag("spare-colour").performTextClearance()
        compose.onNodeWithTag("spare-colour").performTextInput("#c0c0c0")
        compose.onNodeWithTag("spare-name").performTextInput("Silver")
        compose.onNodeWithTag("save-spare-filament").assertIsEnabled().performClick()
        compose.waitUntil(5_000) { compose.onAllNodes(hasText("Silver")).fetchSemanticsNodes().isNotEmpty() }
        assertEquals("""POST {"material":"PLA Silk","colour":"#C0C0C0","name":"Silver","opacity":"opaque","source":"manual"}""", sent.last())

        // Edit it: its id goes with the change.
        compose.onNode(hasContentDescription("Edit Silver")).performScrollTo().performClick()
        compose.onNodeWithText("Edit Profile").assertExists()
        compose.onNodeWithTag("spare-name").performTextClearance()
        compose.onNodeWithTag("spare-name").performTextInput("Bright Silver")
        compose.onNodeWithTag("save-spare-filament").performClick()
        compose.waitUntil(5_000) { compose.onAllNodes(hasText("Bright Silver")).fetchSemanticsNodes().isNotEmpty() }
        assertTrue(sent.last(), sent.last().contains("\"id\":\"2d8f8e2a-5b7c-4f3e-9a1d-2c3b4a5d6e70\"") && sent.last().contains("\"name\":\"Bright Silver\""))

        // Remove it, after confirming.
        compose.onNode(hasContentDescription("Remove Bright Silver")).performScrollTo().performClick()
        compose.onNodeWithText("Remove this profile?").assertExists()
        compose.onNodeWithText("Bright Silver (#C0C0C0) will be removed from the library. Your printer settings stay the same.").assertExists()
        compose.onNodeWithTag("confirm-remove-spare-filament").performClick()
        compose.waitUntil(5_000) { compose.onAllNodes(hasText("Bright Silver")).fetchSemanticsNodes().isEmpty() }
        assertEquals("DELETE /v1/filaments/2d8f8e2a-5b7c-4f3e-9a1d-2c3b4a5d6e70", sent.last())

        // Another device changed the library (`settings.changed`): it is read again.
        library += mapOf("id" to "3d8f8e2a-5b7c-4f3e-9a1d-2c3b4a5d6e7f", "material" to "ASA", "colour" to "#FFFFFF", "name" to "Garage white")
        state.settingsChanges.value = state.settingsChanges.value + 1
        compose.waitUntil(5_000) { compose.onAllNodes(hasText("Garage white")).fetchSemanticsNodes().isNotEmpty() }
    }

    /** A save whose reply was lost is never sent again by itself: the library is read before another change. */
    @Test fun aFilamentSaveWithALostReplyAsksToReloadInsteadOfSendingAgainWithProjectsPresent() {
        var posts = 0
        val transport = FakeTransport { request, _ ->
            val path = request.url.substringAfter(":9077")
            when {
                path == "/v1/filaments" && request.method == "GET" -> json(200, mapOf("spools" to emptyList<Any>()))
                path == "/v1/filaments" && request.method == "POST" -> { posts++; throw TransportException("timeout") }
                else -> json(404, mapOf("error" to "not-found"))
            }
        }
        useCompanion(transport)
        state.projects.value = listOf(project("a", "Existing project", "ready"))
        state.loaded.value = true
        state.capabilities.value = setOf("filamentLibrary")
        state.capabilitiesLoaded.value = true
        state.catalog.value = PrinterCatalog(emptyList(), "")
        compose.setContent { WithApp { PrintersScreen(back = {}) } }
        compose.waitUntil(5_000) { compose.onAllNodesWithTag("filament-library").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("filament-library").performScrollTo().performClick()
        compose.waitUntil(5_000) { compose.onAllNodes(hasText("No saved profiles yet")).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("add-spare-filament").performClick()
        compose.onNodeWithTag("spare-material").performTextInput("PLA")
        compose.onNodeWithTag("save-spare-filament").performClick()
        compose.waitUntil(5_000) { compose.onAllNodes(hasText(com.scantomake.counterpart.ui.FILAMENT_LIBRARY_UNCONFIRMED)).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("reload-filament-library").assertExists()
        compose.onAllNodesWithTag("add-spare-filament").assertCountEquals(0)
        assertEquals(1, posts)
        compose.onNodeWithTag("reload-filament-library").performClick()
        compose.waitUntil(5_000) { compose.onAllNodes(hasText("No saved profiles yet")).fetchSemanticsNodes().isNotEmpty() }
        assertEquals(1, posts)
    }

    /** Library shows actual loaded printer slots (including duplicate physical slots & blocked slots), labels unique saved matches, scopes to one printer, and handles offline/empty/stale states without writing to the printer. */
    @Test fun theFilamentLibraryShowsLoadedSlotsDuplicatePhysicalSpoolsMatchesAndPrinterStates() {
        val printerReads = mutableListOf<String>()
        var slotWrites = 0
        var h3cReads = 0
        val saved = listOf(
            mapOf("id" to "saved-matte-black", "material" to "PLA Matte", "colour" to "#111111", "name" to "Matte Charcoal", "filamentId" to "GFA01"),
            mapOf("id" to "saved-petg", "material" to "PETG", "colour" to "#00AA88", "name" to "Workshop Green"),
        )
        val transport = FakeTransport { request, _ ->
            val path = request.url.substringAfter(":9077")
            when {
                path == "/v1/filaments" && request.method == "GET" -> json(200, mapOf("spools" to saved))
                path == "/v1/objects/printers/h3c/filaments" -> {
                    printerReads += path
                    h3cReads++
                    if (h3cReads == 1) {
                        json(200, mapOf(
                            "filaments" to listOf(
                                mapOf("slot" to 2, "destinationId" to "h3c", "label" to "AMS-3H 2", "name" to "PLA Matte Black", "material" to "PLA Matte", "colour" to "#111111", "filamentId" to "GFA01", "feed" to "ams", "libraryFilamentId" to "saved-matte-black"),
                                mapOf("slot" to 4, "destinationId" to "h3c", "label" to "AMS-3H 4", "name" to "PLA Matte Ivory", "material" to "PLA Matte", "colour" to "#EEEEEE", "filamentId" to "GFA01", "feed" to "ams"),
                            ),
                            "unavailable" to listOf(
                                mapOf("slot" to 8, "destinationId" to "h3c", "label" to "AMS-3H 8", "feed" to "ams", "material" to "TPU 75A", "colour" to "#FF5500", "name" to "TPU 75A Orange", "reason" to "Needs 2.85 mm toolhead"),
                            ),
                        ))
                    } else {
                        throw TransportException("printer busy")
                    }
                }
                path == "/v1/objects/printers/empty/filaments" -> {
                    printerReads += path
                    json(200, mapOf("filaments" to emptyList<Any>(), "unavailable" to emptyList<Any>()))
                }
                path.endsWith("/slot") -> {
                    slotWrites++
                    json(200, mapOf("status" to "applied"))
                }
                else -> json(404, mapOf("error" to "not-found"))
            }
        }
        useCompanion(transport)
        state.capabilities.value = setOf("filamentLibrary")
        state.capabilitiesLoaded.value = true
        state.catalog.value = PrinterCatalog(listOf(
            PrinterDestination("h3c", "H3C", backend = "bambu-printer-mcp", state = "ready"),
            PrinterDestination("empty", "Empty Printer", backend = "bambu-printer-mcp", state = "ready"),
            PrinterDestination("off", "Offline Printer", backend = "bambu-printer-mcp", state = "offline"),
        ), "h3c")
        compose.setContent { WithApp { com.scantomake.counterpart.ui.FilamentLibraryScreen(back = {}) } }
        compose.waitUntil(5_000) { compose.onAllNodesWithTag("loaded-slot-h3c-ams-2").fetchSemanticsNodes().isNotEmpty() }

        // Scoped strictly to default printer (never queried empty or offline printers, never wrote to printer)
        assertEquals(listOf("/v1/objects/printers/h3c/filaments"), printerReads)
        assertEquals(0, slotWrites)

        // Independent duplicate physical slots (same GFA01, slots 2 & 4) and blocked slot 8 all render
        compose.onNodeWithTag("loaded-slot-h3c-ams-2").assertExists()
        compose.onNodeWithTag("loaded-slot-h3c-ams-4").assertExists()
        compose.onNodeWithTag("unavailable-spool-8").assertExists()
        compose.onNodeWithText("Loaded in AMS-3H 2", substring = true).assertExists()
        compose.onNodeWithText("Workshop Green").assertExists()

        // Failed refresh keeps prior slots and marks them stale
        compose.onNodeWithTag("reload-loaded-spools").performClick()
        compose.waitUntil(5_000) { compose.onAllNodesWithTag("loaded-spools-stale").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("loaded-slot-h3c-ams-2").assertExists()

        // Switch to empty printer -> empty state
        compose.onNodeWithTag("library-printer-empty").performClick()
        compose.waitUntil(5_000) { compose.onAllNodes(hasText("No spools reported on Empty Printer.")).fetchSemanticsNodes().isNotEmpty() }

        // Switch to offline printer -> offline notice without blocking saved profiles
        compose.onNodeWithTag("library-printer-off").performClick()
        compose.waitUntil(5_000) { compose.onAllNodesWithTag("loaded-spools-offline").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Workshop Green").assertExists()
    }

    /** An older computer without the library says to update it; the library isn't offered. */
    @Test fun anOlderComputerWithoutTheFilamentLibrarySaysToUpdateWithProjectsPresent() {
        useCompanion(FakeTransport { request, _ ->
            if (request.url.endsWith("/healthz")) json(200, mapOf("status" to "ok", "capabilities" to emptyMap<String, Any>())) else json(404, mapOf("error" to "not-found")) })
        state.projects.value = listOf(project("a", "Existing project", "ready"))
        state.loaded.value = true
        state.capabilitiesLoaded.value = true
        state.catalog.value = PrinterCatalog(emptyList(), "")
        compose.setContent { WithApp { PrintersScreen(back = {}) } }
        compose.onNodeWithText("Update Counterpart on your computer to keep a filament library here.").performScrollTo().assertExists()
        compose.onAllNodesWithTag("filament-library").assertCountEquals(0)
    }

    private val T_CLIP = "a0000000-0000-4000-8000-000000000001"
    private val T_HOOK = "b0000000-0000-4000-8000-000000000002"
    private val T_CARD = "c0000000-0000-4000-8000-000000000003"
    private val T_PLATE = "d0000000-0000-4000-8000-000000000004"

    @Test fun homePrintTogetherSwitchesPrintersWithAnOfflineDefault() {
        val first = PrinterDestination("one", "Studio", state = "offline", capabilities = PrinterDestination.Capabilities(plateLayout = true))
        state.projects.value = listOf(stl(T_CLIP, "Cable clip"), stl(T_HOOK, "Wall hook"))
        state.loaded.value = true
        state.capabilities.value = setOf("makePlate")
        state.catalog.value = PrinterCatalog(listOf(first, first.copy(id = "two", name = "Desk", state = "ready"),
            first.copy(id = "three", name = "Garage", state = "ready")), first.id)
        home()
        compose.onNodeWithTag("home-print-together").performClick()
        compose.onNodeWithTag("plate-summary").assertTextEquals("0 selected · 0 colors")
        compose.onNodeWithText("Printer · Desk").performClick()
        compose.onNodeWithText("Studio · Offline").assertIsNotEnabled()
        compose.onNodeWithText("Garage · Ready").performClick()
        compose.onNodeWithText("Printer · Garage").assertExists()
        compose.onNodeWithTag("plate-project-$T_CLIP").performScrollTo().performClick()
        compose.onNodeWithTag("plate-project-$T_HOOK").performScrollTo().performClick()
        compose.onNodeWithTag("create-plate").assertIsEnabled()
    }

    @Test fun libraryPickerFiltersLiveSpoolsAndReestimatesWithProjectsPresent() {
        val estimates = java.util.concurrent.CopyOnWriteArrayList<JsonObject>()
        useCompanion(SuspendingTransport { request ->
            when (request.url.substringAfter(":9077")) {
                "/v1/filaments" -> json(200, mapOf("spools" to listOf(
                    mapOf("id" to T_HOOK, "name" to "Teal", "material" to "PETG", "colour" to "#77EDD780"),
                    mapOf("id" to T_CARD, "name" to "Silk", "material" to "PLA", "colour" to "#000000"))))
                "/v1/objects/$T_CLIP/filaments" -> json(200, mapOf("filaments" to listOf(mapOf("slot" to 32,
                    "name" to "Blue PETG", "material" to "PETG", "colour" to "#77EDD780", "suggested" to true,
                    "destinationId" to "live", "filamentId" to "P"))))
                "/v1/objects/$T_CLIP/colour-mapping" -> json(200, emptyMap<String, Any>())
                "/v1/objects/$T_CLIP/estimate" -> {
                    estimates.add(WireJson.parseToJsonElement(String(request.body!!)).jsonObject)
                    json(200, mapOf("destinationId" to "live", "seconds" to 600))
                }
                else -> json(404, mapOf("error" to "not-found"))
            }
        })
        state.capabilities.value = setOf("filamentLibrary")
        state.projects.value = listOf(stl(T_CLIP, "Clip"), stl(T_HOOK, "Hook"))
        state.catalog.value = PrinterCatalog(listOf(PrinterDestination("live", "Desk", state = "ready",
            capabilities = PrinterDestination.Capabilities(filaments = "ams", customFilaments = true))), "live")
        compose.setContent { WithApp { PrintSheetScreen(T_CLIP, close = {}, printing = {}) } }
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("slice-to-print") and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
        assertEquals(0, estimates.size)
        compose.onNodeWithTag("slice-to-print").performClick()
        compose.waitUntil(10_000) { estimates.size == 1 }
        compose.onNodeWithText("Printer default").performScrollTo().performClick()
        compose.onAllNodesWithText("Silk · PLA").assertCountEquals(0)
        compose.onNodeWithText("Teal · PETG").performClick()
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("slice-to-print") and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
        assertEquals(1, estimates.size)
        compose.onNodeWithTag("slice-to-print").performClick()
        compose.waitUntil(10_000) { estimates.size == 2 }
        assertEquals(T_HOOK, estimates.last().getValue("libraryFilamentId").jsonPrimitive.content)
    }

    private fun printTogether(plate: suspend (com.scantomake.counterpart.net.HttpRequest) -> HttpReply): SuspendingTransport {
        val transport = SuspendingTransport { request ->
            val path = request.url.substringAfter(":9077")
            when {
                path == "/v1/objects/plate" -> plate(request)
                path.endsWith("/filaments") -> json(200, mapOf("filaments" to listOf(mapOf("slot" to 0, "colour" to "#141414", "material" to "PLA", "name" to "Black PLA Basic",
                    "filamentId" to "GFA00", "destinationId" to "h3c", "label" to "Dock 1 · 0.4 mm Standard", "suggested" to true))))
                path.endsWith("/colour-mapping") -> json(200, mapOf("filaments" to emptyList<Any>(), "trays" to emptyList<Any>()))
                path.endsWith("/estimate") -> json(200, mapOf("destinationId" to "h3c", "seconds" to 600))
                else -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "unexpected request")))
            }
        }
        useCompanion(transport)
        state.projects.value = listOf(
            stl(T_CLIP, "Cable clip", ",\"printerDestinationId\":\"h3c\""), stl(T_HOOK, "Wall hook", state = "printed"),
            stl(T_CARD, "Caliper card", state = "confirmed"), stl("e0000000-0000-4000-8000-000000000005", "Designer plate", model = "current/plate.3mf"))
        state.loaded.value = true
        state.capabilities.value = setOf("makePlate")
        state.catalog.value = PrinterCatalog(listOf(PrinterDestination("h3c", "H3C", backend = "bambu-printer-mcp", state = "ready",
            capabilities = PrinterDestination.Capabilities(filaments = "ams", plateLayout = true, plateFilamentLimit = 2))), "h3c")
        compose.setContent { WithApp { PrintSheetScreen(T_CLIP, close = {}, printing = {}) } }
        compose.waitUntil(5_000) { compose.onAllNodesWithTag("print-together").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("print-together").performClick()
        compose.waitUntil(5_000) { compose.onAllNodesWithTag("print-together-screen").fetchSemanticsNodes().isNotEmpty() }
        return transport
    }

    /** Print Together from a finished STL project: pick projects, find one, share a spool under the printer's limit, create the plate. */
    @Test fun printTogetherPicksProjectsSharesASpoolAndOpensTheNewPlateWithProjectsPresent() {
        var body: String? = null
        val transport = printTogether { request ->
            body = String(request.body!!)
            HttpReply(201, """{"object":{"id":"$T_PLATE","title":"Cable clip + Wall hook + Caliper card","state":"ready","createdAtMs":5,"updatedAtMs":6,
                "printerDestinationId":"h3c","current":{"model":"current/plate.3mf","renders":[],"arrangedPlate":true}}}""".toByteArray())
        }
        compose.onNodeWithText("Arrange 2–64 finished STL or 3MF models on one plate for H3C, including repeated copies. The original projects stay unchanged.").assertExists()
        // Both finished STL and 3MF projects are offered.
        compose.onAllNodesWithTag("plate-project-e0000000-0000-4000-8000-000000000005").assertCountEquals(1)
        compose.onNodeWithTag("plate-summary").assertTextEquals("1 selected · 1 color")
        compose.onNodeWithTag("create-plate").assertIsNotEnabled()
        // Find a project by its title.
        compose.onNodeWithTag("plate-search").performTextInput("hook")
        compose.waitForIdle()
        compose.onAllNodesWithTag("plate-project-$T_CARD").assertCountEquals(0)
        compose.onNodeWithTag("plate-project-$T_HOOK").performClick()
        compose.onNodeWithTag("plate-search").performTextClearance()
        compose.onNodeWithTag("plate-project-$T_CARD").performScrollTo().performClick()
        compose.onNodeWithTag("plate-summary").assertTextEquals("3 selected · 3 colors")
        // Three spools on a two-spool plate: said in orange before Create Plate is offered.
        compose.onNodeWithTag("plate-spool-limit").assertTextEquals("⚠ This printer supports up to 2 colors on one plate. Share a spool or choose fewer projects.")
        compose.onNodeWithTag("create-plate").assertIsNotEnabled()
        // The caliper card shares the hook's spool.
        compose.onNodeWithTag("plate-colour-$T_CARD").performScrollTo().performClick()
        compose.onNodeWithText("Share with Wall hook").performClick()
        compose.onNodeWithTag("plate-summary").assertTextEquals("3 selected · 2 colors")
        compose.onAllNodesWithTag("plate-spool-limit").assertCountEquals(0)
        compose.onNodeWithTag("create-plate").assertIsEnabled().performClick()
        compose.waitUntil(10_000) { compose.onAllNodesWithTag("plate-created").fetchSemanticsNodes().isNotEmpty() }
        assertEquals("""{"destinationId":"h3c","items":[{"id":"$T_CLIP","updatedAtMs":2,"filament":1},{"id":"$T_HOOK","updatedAtMs":2,"filament":2},{"id":"$T_CARD","updatedAtMs":2,"filament":2}]}""", body)
        // The new plate's own sheet: its own spools and preview, the originals unchanged.
        compose.onNodeWithText("Print Cable clip + Wall hook + Caliper card").assertExists()
        // A 3MF carries its colour groups: the plate reads its colours (one row per group), not a single spool.
        compose.waitUntil(10_000) { transport.paths.any { it.contains("/v1/objects/$T_PLATE/colour-mapping") } }
        assertTrue(state.projects.value.any { it.id == T_PLATE })
        assertEquals(1, transport.paths.count { it == "POST /v1/objects/plate" })
    }

    /** A plate whose reply was lost is never asked for again: the person checks the project list first. */
    @Test fun aPlateWithALostReplyIsNotSentAgainWithProjectsPresent() {
        val transport = printTogether { throw TransportException("timeout") }
        compose.onNodeWithTag("plate-project-$T_HOOK").performClick()
        compose.onNodeWithTag("plate-colour-$T_HOOK").performClick()
        compose.onNodeWithText("Share with Cable clip").performClick()
        compose.onNodeWithTag("create-plate").performClick()
        compose.waitUntil(10_000) { compose.onAllNodes(hasText("⚠ " + com.scantomake.counterpart.ui.PLATE_UNCONFIRMED)).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("create-plate").assertIsNotEnabled()
        compose.onNodeWithText("Close").assertExists()
        assertEquals(1, transport.paths.count { it == "POST /v1/objects/plate" })
    }

    /** Print Together waits for a computer that has it and a printer whose MCP can arrange a plate. */
    @Test fun printTogetherIsOfferedOnlyWhenTheComputerAndPrinterCanWithProjectsPresent() {
        useCompanion(FakeTransport { _, _ -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "unexpected request"))) })
        state.projects.value = listOf(stl(T_CLIP, "Cable clip", ",\"printerDestinationId\":\"p1s\""), stl(T_HOOK, "Wall hook"))
        state.loaded.value = true
        state.capabilities.value = setOf("makePlate")
        state.catalog.value = PrinterCatalog(listOf(PrinterDestination("p1s", "P1S", state = "ready")), "p1s")
        compose.setContent { WithApp { PrintSheetScreen(T_CLIP, close = {}, printing = {}) } }
        compose.waitForIdle()
        compose.onAllNodesWithTag("print-together").assertCountEquals(0)
    }

    @Test fun printAdvisoryFollowsTheSelectedPrinterWithoutChangingReadiness() {
        val wire = contractFixture("print-advisory.json").readText()
        val catalog = WireJson.decodeFromString<PrinterCatalog>(wire)
        val printer = catalog.resolved("previous")!!
        assertTrue(printer.canPreparePrint)
        assertEquals("Ready", printer.stateWords)
        assertEquals("authorization-control-active", printer.printAdvisory?.code)
        assertEquals(null, catalog.resolved("other")?.printAdvisory)
        val transport = SuspendingTransport { json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "unavailable"))) }
        useCompanion(transport)
        state.projects.value = listOf(stl(PROJECT, "Caliper card"))
        state.loaded.value = true
        state.catalog.value = catalog
        compose.setContent { WithApp { PrintSheetScreen(PROJECT, close = {}, printing = {}) } }
        compose.onNodeWithTag("print-advisory").assertTextEquals(requireNotNull(printer.printAdvisory).message)
        state.catalog.value = catalog.copy(defaultDestinationId = "other")
        compose.onAllNodesWithTag("print-advisory").assertCountEquals(0)
    }

    /** A pinned offline printer stays chosen and says so; nothing is read there. Another printer is told to the computer first. */
    @Test fun aPinnedOfflinePrinterSaysSoAndReadsNothingUntilAnotherIsChosenWithProjectsPresent() {
        val transport = SuspendingTransport { request ->
            val path = request.url.substringAfter(":9077")
            when {
                path == "/v1/objects/$PROJECT/printer" -> objectReply(stl(PROJECT, "Caliper card", ",\"printerDestinationId\":\"h3c\""))
                path.endsWith("/filaments") -> json(200, mapOf("filaments" to listOf(
                    mapOf("slot" to 1, "colour" to "#F4B400", "material" to "PLA", "name" to "Sunflower Yellow PLA Basic", "filamentId" to "GFA01",
                        "destinationId" to "h3c", "label" to "Dock 2 · 0.2 mm High Flow"),
                    mapOf("slot" to 5, "colour" to "#141414", "material" to "PLA", "name" to "Black PLA Basic", "filamentId" to "GFA00",
                        "destinationId" to "h3c", "label" to "Dock 6 · 0.6 mm Standard"))))
                path.endsWith("/colour-mapping") -> json(200, mapOf("filaments" to emptyList<Any>(), "trays" to emptyList<Any>()))
                path.endsWith("/estimate") -> json(200, mapOf("destinationId" to "h3c", "seconds" to 600))
                else -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "unexpected request")))
            }
        }
        useCompanion(transport)
        state.projects.value = listOf(stl(PROJECT, "Caliper card", ",\"printerDestinationId\":\"p1s\""), stl(T_CLIP, "Cable clip"))
        state.loaded.value = true
        state.catalog.value = PrinterCatalog(listOf(PrinterDestination("p1s", "P1S", state = "offline"), PrinterDestination("h3c", "H3C", state = "ready")), "p1s")
        compose.setContent { WithApp { PrintSheetScreen(PROJECT, close = {}, printing = {}) } }
        compose.onNodeWithTag("print-printer-offline").assertTextEquals("P1S is offline. Choose another printer or wait for it to reconnect.")
        compose.waitForIdle()
        assertTrue(transport.paths.toString(), transport.paths.none { it.contains("/v1/objects/$PROJECT/") })
        compose.onNodeWithTag("slice-to-print").assertIsNotEnabled()
        // An offline card can't be chosen; the live H3C can.
        compose.onNodeWithTag("print-destination-p1s").assertIsNotEnabled()
        compose.onNodeWithTag("print-destination-h3c").performScrollTo().performClick()
        compose.waitUntil(10_000) { compose.onAllNodesWithTag("spool-chip-1").fetchSemanticsNodes().isNotEmpty() }
        val operations = transport.paths.filter { it.contains("/v1/objects/$PROJECT/") }
        assertEquals("POST /v1/objects/$PROJECT/printer", operations.first())
        compose.onAllNodesWithTag("print-printer-offline").assertCountEquals(0)
        // Each dock's full label (nozzle diameter and flow) is shown in the wide header when selected while chips stay concise.
        compose.onNodeWithTag("spool-chip-1").performScrollTo().performClick()
        compose.onNodeWithTag("selected-spool-header").performScrollTo().assertTextContains("Dock 2 · 0.2 mm High Flow", substring = true)
        compose.onNodeWithTag("spool-chip-5").performScrollTo().performClick()
        compose.onNodeWithTag("selected-spool-header").performScrollTo().assertTextContains("Dock 6 · 0.6 mm Standard", substring = true)
    }

    /** An unpinned project whose default printer is offline shows that printer offline: never another printer the computer wouldn't use. */
    @Test fun anUnpinnedProjectOnAnOfflineDefaultWaitsForItOrAChoiceWithProjectsPresent() {
        val transport = SuspendingTransport { json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "unexpected request"))) }
        useCompanion(transport)
        state.projects.value = listOf(stl(PROJECT, "Caliper card"), stl(T_CLIP, "Cable clip"))
        state.loaded.value = true
        state.catalog.value = PrinterCatalog(listOf(PrinterDestination("p1s", "P1S", state = "offline"), PrinterDestination("h3c", "H3C", state = "ready")), "p1s")
        compose.setContent { WithApp { PrintSheetScreen(PROJECT, close = {}, printing = {}) } }
        compose.onNodeWithTag("print-printer-offline").assertTextEquals("P1S is offline. Choose another printer or wait for it to reconnect.")
        compose.waitForIdle()
        assertTrue(transport.paths.toString(), transport.paths.none { it.contains("/v1/objects/$PROJECT/") })
        // It reconnects: its spools are read then.
        state.catalog.value = PrinterCatalog(listOf(PrinterDestination("p1s", "P1S", state = "ready"), PrinterDestination("h3c", "H3C", state = "ready")), "p1s")
        compose.waitUntil(10_000) { transport.paths.any { it.contains("/v1/objects/$PROJECT/") } }
        compose.onAllNodesWithTag("print-printer-offline").assertCountEquals(0)
    }

    /** A P1S spool read still out when the person picks the live H3C: its late error never lands on the H3C's spools. */
    @Test fun aLateSpoolErrorFromThePreviousPrinterNeverReplacesTheChosenPrintersSpoolsWithProjectsPresent() {
        val p1sRead = kotlinx.coroutines.CompletableDeferred<Unit>()
        val reads = java.util.concurrent.atomic.AtomicInteger()
        val transport = SuspendingTransport { request ->
            val path = request.url.substringAfter(":9077")
            when {
                path == "/v1/objects/$PROJECT/printer" -> objectReply(stl(PROJECT, "Caliper card", ",\"printerDestinationId\":\"h3c\""))
                path.endsWith("/filaments") -> if (reads.incrementAndGet() == 1) {
                    // The P1S's reply arrives only after the person has moved on, whatever happened to its request.
                    kotlinx.coroutines.withContext(kotlinx.coroutines.NonCancellable) { p1sRead.await() }
                    json(503, mapOf("error" to mapOf("code" to "unavailable", "message" to "P1S did not answer")))
                } else json(200, mapOf("filaments" to listOf(mapOf("slot" to 1, "colour" to "#F4B400", "material" to "PLA", "name" to "Sunflower Yellow PLA Basic",
                    "filamentId" to "GFA01", "destinationId" to "h3c", "label" to "Dock 2 · 0.2 mm High Flow", "suggested" to true))))
                path.endsWith("/colour-mapping") -> json(200, mapOf("filaments" to emptyList<Any>(), "trays" to emptyList<Any>()))
                path.endsWith("/estimate") -> json(200, mapOf("destinationId" to "h3c", "seconds" to 600))
                else -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "unexpected request")))
            }
        }
        useCompanion(transport)
        state.projects.value = listOf(stl(PROJECT, "Caliper card", ",\"printerDestinationId\":\"p1s\""), stl(T_CLIP, "Cable clip"))
        state.loaded.value = true
        state.catalog.value = PrinterCatalog(listOf(PrinterDestination("p1s", "P1S", state = "ready"), PrinterDestination("h3c", "H3C", state = "ready")), "p1s")
        compose.setContent { WithApp { PrintSheetScreen(PROJECT, close = {}, printing = {}) } }
        compose.waitUntil(10_000) { reads.get() == 1 }
        compose.onNodeWithTag("print-destination-h3c").performScrollTo().performClick()
        compose.waitUntil(10_000) { compose.onAllNodes(hasText("Dock 2 · 0.2 mm High Flow")).fetchSemanticsNodes().isNotEmpty() }
        p1sRead.complete(Unit)
        compose.waitForIdle()
        assertTrue("0 auto-slices before user taps Slice to Print", transport.paths.none { it.endsWith("/estimate") })
        tapSlice()
        compose.waitUntil(10_000) { transport.paths.any { it.endsWith("/estimate") } }
        compose.onNodeWithTag("selected-spool-header").assertTextContains("Dock 2 · 0.2 mm High Flow", substring = true)
        compose.onAllNodes(hasText("The printer isn't answering right now.", substring = true)).assertCountEquals(0)
        compose.onAllNodes(hasText("Read Again")).assertCountEquals(0)
    }

    // MARK: Default printer (#913).

    /** A computer with two printers that keeps its default, as `GET` and `POST …/default` answer it. */
    private inner class DefaultPrinterComputer(var default: String = P1S, val capable: Boolean = true) {
        var beforeSaving: suspend () -> Unit = {}
        /** What the computer answers a save with instead, after (true) or without keeping it. */
        var refusal: (() -> HttpReply)? = null
        var keepsRefused = false
        var printers = printerSelection("defaultPrinter", "before").rows("destinations")
        val capabilities: Map<String, Any> get() = if (capable) printerSelection("defaultPrinter", "health", "capabilities") else emptyMap()
        private fun list() = mapOf("defaultDestinationId" to default, "destinations" to printers)
        val catalog get() = WireJson.decodeFromJsonElement<PrinterCatalog>(com.scantomake.counterpart.core.toJson(list()))
        /** What the project endpoints answer, by path (the print sheet's tests). */
        var project: suspend (String, com.scantomake.counterpart.net.HttpRequest) -> HttpReply? = { _, _ -> null }
        val transport = SuspendingTransport { request ->
            val path = request.url.substringAfter(":9077")
            when {
                path == "/healthz" -> json(200, mapOf("status" to "ok", "capabilities" to capabilities))
                path == "/v1/objects/printers" -> json(200, list())
                path.startsWith("/v1/objects/printers/") && path.endsWith("/default") -> {
                    beforeSaving()
                    val refused = refusal
                    if (refused == null || keepsRefused) default = path.removePrefix("/v1/objects/printers/").removeSuffix("/default")
                    refused?.invoke() ?: json(200, list())
                }
                else -> project(path, request) ?: json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "unexpected request")))
            }
        }
        val saves: List<String> get() = transport.paths.filter { it.endsWith("/default") }
        fun connect() {
            useCompanion(transport)
            state.loaded.value = true
            state.capabilities.value = capabilities.keys
            state.capabilitiesLoaded.value = true
            state.catalog.value = catalog
        }
    }

    private fun waitForDefault(printer: String) = compose.waitUntil(5_000) {
        compose.onAllNodes(hasTestTag("default-printer") and androidx.compose.ui.test.hasAnyAncestor(hasTestTag("printer-card-$printer"))).fetchSemanticsNodes().size == 1
    }

    @Test fun defaultPrinterMenuChangesPrinterFromFullRow() {
        val computer = DefaultPrinterComputer()
        computer.connect()
        compose.setContent { WithApp { PrintersScreen(back = {}) } }
        waitForDefault(P1S)
        compose.onNodeWithTag("default-printer-menu").performClick()
        val other = requireNotNull(computer.catalog.destination(H3C))
        compose.onNodeWithText("${other.name} · ${other.stateWords}").performClick()
        waitForDefault(H3C)
        assertEquals(listOf("POST /v1/objects/printers/$H3C/default"), computer.saves)
    }

    /** Home → Printers → Make Default: it waits, moves the badge when the computer has it, and is still there after a reload. */
    @Test fun thePrintersScreenMakesAnotherPrinterTheDefaultWithProjectsPresent() {
        val computer = DefaultPrinterComputer()
        val saving = kotlinx.coroutines.CompletableDeferred<Unit>()
        computer.beforeSaving = { saving.await() }
        computer.printers += JsonObject(computer.printers[1] + mapOf("id" to JsonPrimitive("a1"), "name" to JsonPrimitive("A1"), "state" to JsonPrimitive("offline")))
        computer.connect()
        state.projects.value = listOf(project("a", "Existing project", "ready"))
        compose.setContent {
            WithApp {
                var showPrinters by remember { mutableStateOf(false) }
                if (showPrinters) PrintersScreen(back = { showPrinters = false })
                else HomeScreen(open = { _, _ -> }, newProject = {}, printers = { showPrinters = true }, settings = {})
            }
        }
        compose.onNodeWithContentDescription("Printers", substring = true).performClick()
        waitForDefault(P1S)
        compose.onNodeWithText("Projects print here unless you choose another printer for them.").assertExists()
        compose.onAllNodesWithTag("make-default-$P1S").assertCountEquals(0)

        // While the computer saves it: the old default stays marked, and nothing else can be chosen.
        compose.onNodeWithContentDescription("Make H3C the default printer").performScrollTo().assertIsEnabled().performClick()
        compose.onNodeWithTag("make-default-$H3C").assertIsNotEnabled().assertTextEquals("Saving…")
        compose.onNodeWithTag("make-default-a1").assertIsNotEnabled()
        waitForDefault(P1S)
        saving.complete(Unit)
        waitForDefault(H3C)
        assertEquals(listOf("POST /v1/objects/printers/$H3C/default"), computer.saves)
        compose.onNodeWithTag("make-default-$P1S").assertTextEquals("Make Default").assertIsEnabled()

        // Leaving and coming back reads the computer's list again: the choice is still there.
        val reads = computer.transport.paths.count { it == "GET /v1/objects/printers" }
        compose.onNodeWithContentDescription("Back").performClick()
        compose.onNodeWithContentDescription("Printers", substring = true).performClick()
        compose.waitUntil(5_000) { computer.transport.paths.count { it == "GET /v1/objects/printers" } > reads }
        waitForDefault(H3C)

        // An offline printer can be the default too, and the first one can have it back.
        compose.onNodeWithTag("make-default-a1").performScrollTo().performClick()
        waitForDefault("a1")
        compose.onNodeWithTag("make-default-$P1S").performScrollTo().performClick()
        waitForDefault(P1S)
        assertEquals(listOf(H3C, "a1", P1S), computer.saves.map { it.removeSuffix("/default").substringAfterLast('/') })
    }

    /** A connection that only shows status can't print, so it is never offered or sent; the others still are. */
    @Test fun aStatusOnlyPrinterIsNeverOfferedAsTheDefaultWithProjectsPresent() {
        val computer = DefaultPrinterComputer()
        val watched = printerSelection("defaultPrinter", "statusOnly", "destination")
        val id = watched.getValue("id").jsonPrimitive.content
        computer.printers += watched
        computer.refusal = { printerSelection("defaultPrinter", "statusOnly", "refused").reply() }
        computer.connect()
        state.projects.value = listOf(project("a", "Existing project", "ready"))
        compose.setContent { WithApp { PrintersScreen(back = {}) } }
        waitForDefault(P1S)
        compose.onNodeWithTag("printer-card-$id").performScrollTo().assertExists()
        compose.onAllNodesWithTag("make-default-$id").assertCountEquals(0)
        compose.onNodeWithTag("make-default-$H3C").assertIsEnabled()

        // The computer finds out that the H3C only shows status as its button is pressed: nothing is sent for it.
        val press = compose.onNodeWithTag("make-default-$H3C").fetchSemanticsNode().config[androidx.compose.ui.semantics.SemanticsActions.OnClick].action!!
        computer.printers = computer.printers.map { if (it["id"] == JsonPrimitive(H3C)) JsonObject(it + ("capabilities" to watched.getValue("capabilities"))) else it }
        compose.runOnUiThread { state.catalog.value = computer.catalog; press() }
        compose.waitForIdle()
        compose.onAllNodesWithTag("make-default-$H3C").assertCountEquals(0)
        assertEquals(emptyList<String>(), computer.saves)
    }

    /** A refused save says why on that printer, keeps the old default and can be tried again. */
    @Test fun aDefaultTheComputerCouldntSaveSaysWhyAndCanBeTriedAgainWithProjectsPresent() {
        val computer = DefaultPrinterComputer()
        val refusal = printerSelection("defaultPrinter", "notSaved")
        val words = refusal.sentence
        computer.refusal = { refusal.reply() }
        computer.connect()
        state.projects.value = listOf(project("a", "Existing project", "ready"))
        compose.setContent { WithApp { PrintersScreen(back = {}) } }
        compose.onNodeWithTag("make-default-$H3C").performScrollTo().performClick()
        compose.waitUntil(5_000) { compose.onAllNodes(hasText(words) and androidx.compose.ui.test.hasAnyAncestor(hasTestTag("printer-card-$H3C"))).fetchSemanticsNodes().size == 1 }
        waitForDefault(P1S)
        computer.refusal = null
        compose.onNodeWithTag("make-default-$H3C").assertIsEnabled().performClick()
        waitForDefault(H3C)
        compose.onAllNodes(hasText(words)).assertCountEquals(0)
    }

    /** The save arrived but its answer didn't: the list is read again, and shows the default the computer has. */
    @Test fun aDefaultWhoseAnswerWasLostShowsWhatTheComputerHasWithProjectsPresent() {
        val computer = DefaultPrinterComputer()
        computer.refusal = { throw TransportException("timeout") }
        computer.keepsRefused = true
        computer.connect()
        state.projects.value = listOf(project("a", "Existing project", "ready"))
        compose.setContent { WithApp { PrintersScreen(back = {}) } }
        compose.onNodeWithTag("make-default-$H3C").performScrollTo().performClick()
        waitForDefault(H3C)
        compose.waitForIdle()
        compose.onAllNodes(hasText(com.scantomake.counterpart.api.CompanionException.unreachable.message)).assertCountEquals(0)
        assertEquals("sent once", 1, computer.saves.size)
    }

    /** The printer was removed on the computer meanwhile: its card goes, and the reason is still said. */
    @Test fun aDefaultForAPrinterThatWasRemovedSaysSoWithProjectsPresent() {
        val computer = DefaultPrinterComputer()
        val refusal = printerSelection("defaultPrinter", "gone")
        val words = refusal.sentence
        computer.refusal = { computer.printers = computer.printers.take(1); refusal.reply() }
        computer.connect()
        state.projects.value = listOf(project("a", "Existing project", "ready"))
        compose.setContent { WithApp { PrintersScreen(back = {}) } }
        compose.onNodeWithTag("make-default-$H3C").performScrollTo().performClick()
        compose.waitUntil(5_000) { compose.onAllNodesWithTag("printer-card-$H3C").fetchSemanticsNodes().isEmpty() }
        compose.onNodeWithText(words).assertExists()
        waitForDefault(P1S)
    }

    /** An older computer keeps the default itself: the badge stays, and the screen says how to change it from here. */
    @Test fun anOlderComputersDefaultIsShownWithoutAButtonWithProjectsPresent() {
        val computer = DefaultPrinterComputer(capable = false)
        computer.connect()
        state.projects.value = listOf(project("a", "Existing project", "ready"))
        compose.setContent { WithApp { PrintersScreen(back = {}) } }
        waitForDefault(P1S)
        compose.onAllNodesWithTag("make-default-$H3C").assertCountEquals(0)
        compose.onNodeWithText("Update Counterpart on your computer to change the default printer here.").assertExists()
    }

    private fun printing(computer: DefaultPrinterComputer, pinned: String? = null, print: (com.scantomake.counterpart.net.HttpRequest) -> HttpReply = { objectReply(stl(PROJECT, "Caliper card", state = "printing")) }) {
        var pin = pinned
        fun card() = stl(PROJECT, "Caliper card", pin?.let { ",\"printerDestinationId\":\"$it\"" } ?: "")
        computer.project = { path, request ->
            val on = pin ?: computer.default
            when (path) {
                "/v1/objects/$PROJECT/printer" -> { pin = WireJson.parseToJsonElement(String(request.body!!)).jsonObject["destinationId"]!!.jsonPrimitive.content; objectReply(card()) }
                "/v1/objects/$PROJECT/filaments" -> json(200, mapOf("filaments" to listOf(printerSelection("spools", "omitted").rows("filaments")[0] + mapOf("name" to "Black on $on", "destinationId" to on))))
                "/v1/objects/$PROJECT/colour-mapping" -> json(200, mapOf("filaments" to emptyList<Any>(), "trays" to emptyList<Any>()))
                // The computer names the printer it sliced for.
                "/v1/objects/$PROJECT/estimate" -> json(200, printerSelection("print", "estimate") + ("destinationId" to "sliced-on-$on"))
                "/v1/objects/$PROJECT/print" -> print(request)
                else -> null
            }
        }
        computer.connect()
        state.projects.value = listOf(card(), stl(T_CLIP, "Cable clip"))
        compose.setContent { WithApp { PrintSheetScreen(PROJECT, close = {}, printing = {}) } }
    }

    private fun tapSlice() {
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("slice-to-print") and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("slice-to-print").performClick()
    }
    private fun waitForPreview(computer: DefaultPrinterComputer, count: Int = 1) {
        tapSlice()
        compose.waitUntil(10_000) { computer.transport.paths.count { it.endsWith("/estimate") } >= count }
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("print-submit") and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
    }
    private fun pressPrint() = compose.onNodeWithTag("print-submit").performClick()
    private fun DefaultPrinterComputer.pins() = transport.paths.filter { it == "POST /v1/objects/$PROJECT/printer" }
    private fun DefaultPrinterComputer.printed(): JsonObject {
        compose.waitUntil(5_000) { transport.paths.any { it.endsWith("/$PROJECT/print") } }
        return WireJson.parseToJsonElement(String(synchronized(transport.calls) { transport.calls.last { it.url.endsWith("/$PROJECT/print") } }.body!!)).jsonObject
    }

    /** Opening Print on a project without its own printer previews on the default and pins nothing; Print names the printer
     *  the computer said it sliced for. */
    @Test fun openingPrintNeverPinsTheDefaultAndPrintNamesThePreviewsPrinterWithProjectsPresent() {
        val computer = DefaultPrinterComputer()
        printing(computer)
        waitForPreview(computer)
        compose.onNodeWithTag("selected-spool-header").assertTextContains("Black on $P1S", substring = true)
        pressPrint()
        assertEquals("sliced-on-$P1S", computer.printed()["expectedDestinationId"]!!.jsonPrimitive.content)
        assertEquals(emptyList<String>(), computer.pins())
    }

    /** An older computer refuses keys it doesn't know: it is never sent one. */
    @Test fun anOlderComputerIsNotSentTheExpectedPrinterWithProjectsPresent() {
        val computer = DefaultPrinterComputer(capable = false)
        printing(computer)
        waitForPreview(computer)
        pressPrint()
        assertNull(computer.printed()["expectedDestinationId"])
        assertEquals(emptyList<String>(), computer.pins())
    }

    /** The default moves while Print is open: a project without its own printer follows it, spools and preview included. A
     *  printer picked in the sheet is then the project's own. */
    @Test fun printFollowsANewDefaultUntilAPrinterIsPickedWithProjectsPresent() {
        val computer = DefaultPrinterComputer()
        printing(computer)
        waitForPreview(computer)
        computer.default = H3C
        state.catalog.value = computer.catalog
        compose.waitUntil(10_000) { compose.onAllNodes(hasText("Black on $H3C", substring = true)).fetchSemanticsNodes().isNotEmpty() }
        waitForPreview(computer, 2)
        // The printer already in use isn't a new choice.
        compose.onNodeWithTag("print-destination-$H3C").performScrollTo().performClick()
        compose.waitForIdle()
        assertEquals(emptyList<String>(), computer.pins())
        compose.onNodeWithTag("print-destination-$P1S").performScrollTo().performClick()
        compose.waitUntil(10_000) { compose.onAllNodes(hasText("Black on $P1S", substring = true)).fetchSemanticsNodes().isNotEmpty() }
        waitForPreview(computer, 3)
        assertEquals(1, computer.pins().size)
        pressPrint()
        assertEquals("sliced-on-$P1S", computer.printed()["expectedDestinationId"]!!.jsonPrimitive.content)
    }

    /** A project with its own printer stays on it when the default moves. */
    @Test fun aProjectWithItsOwnPrinterKeepsItWhenTheDefaultMovesWithProjectsPresent() {
        val computer = DefaultPrinterComputer()
        printing(computer, pinned = P1S)
        waitForPreview(computer)
        computer.default = H3C
        state.catalog.value = computer.catalog
        compose.waitForIdle()
        pressPrint()
        assertEquals("sliced-on-$P1S", computer.printed()["expectedDestinationId"]!!.jsonPrimitive.content)
        assertEquals(emptyList<String>(), computer.pins())
        assertEquals(1, computer.transport.paths.count { it.endsWith("/estimate") })
    }

    /** The default moved and this phone hadn't heard: the computer refuses, the sheet says why and previews on the new one. */
    @Test fun aPrintRefusedBecauseTheDefaultMovedShowsWhyAndTheNewPrinterWithProjectsPresent() {
        val computer = DefaultPrinterComputer()
        val refusal = printerSelection("print", "printerChanged")
        val words = refusal.sentence
        printing(computer) { refusal.reply() }
        waitForPreview(computer)
        computer.default = H3C
        pressPrint()
        compose.waitUntil(5_000) { compose.onAllNodes(hasText(words)).fetchSemanticsNodes().isNotEmpty() }
        assertEquals("sliced-on-$P1S", computer.printed()["expectedDestinationId"]!!.jsonPrimitive.content)
        compose.waitUntil(10_000) { compose.onAllNodes(hasText("Black on $H3C", substring = true)).fetchSemanticsNodes().isNotEmpty() }
        waitForPreview(computer, 2)
        compose.onNodeWithText(words).assertExists()
        assertEquals(emptyList<String>(), computer.pins())
    }

    // MARK: Loaded spools that can't be used (#912).

    /** The H3C's nine docks, answering with a case of the shared `spools` (or, for a model in two colours, `colours`). */
    private inner class NineDocks(var answer: JsonObject, val parts: Boolean = false) {
        var answers = true
        /** The printer the project is on; the P1S always has two spools, one suggested. */
        var on = H3C
        val estimates = mutableListOf<JsonObject>()
        val transport = SuspendingTransport { request ->
            when (request.url.substringAfter(":9077")) {
                "/v1/objects/$PROJECT/printer" -> { on = WireJson.parseToJsonElement(String(request.body!!)).jsonObject["destinationId"]!!.jsonPrimitive.content; objectReply(card()) }
                "/v1/objects/$PROJECT/filaments" -> if (!answers) json(503, mapOf("error" to mapOf("code" to "unavailable", "message" to "x", "sentence" to "The H3C did not answer.")))
                    else json(200, if (on == P1S) printerSelection("spools", "omitted") else if (parts) printerSelection("spools", "recovered") else answer)
                "/v1/objects/$PROJECT/colour-mapping" -> json(200, if (parts) answer else mapOf("filaments" to emptyList<Any>(), "trays" to emptyList<Any>()))
                "/v1/objects/$PROJECT/estimate" -> { synchronized(estimates) { estimates.add(WireJson.parseToJsonElement(String(request.body!!)).jsonObject) }
                    json(200, printerSelection("print", "estimate")) }
                else -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "unexpected request")))
            }
        }
        private fun card() = stl(PROJECT, "Caliper card", ",\"printerDestinationId\":\"$on\"", model = if (parts) "current/parts.3mf" else "current/part.stl")
        fun openPrint(): NineDocks {
            useCompanion(transport)
            state.projects.value = listOf(card(), stl(T_CLIP, "Cable clip"))
            state.loaded.value = true
            state.catalog.value = WireJson.decodeFromJsonElement<PrinterCatalog>(printerSelection("defaultPrinter", "saved"))
            compose.setContent { WithApp { PrintSheetScreen(PROJECT, close = {}, printing = {}) } }
            return this
        }
        fun sliced(): Int = synchronized(estimates) { estimates.size }
    }
    private val JsonObject.slot: Int get() = getValue("slot").jsonPrimitive.content.toInt()
    /** The same spools with none of them suggested, so the person has to choose. */
    private fun JsonObject.unsuggested() = JsonObject(this + ("filaments" to JsonArray(rows("filaments").map { JsonObject(it - "suggested" - "suggestion") })))
    private fun waitForText(text: String) = compose.waitUntil(10_000) { compose.onAllNodes(hasText(text)).fetchSemanticsNodes().isNotEmpty() }
    private fun blockedRows() = compose.onAllNodes(androidx.compose.ui.test.SemanticsMatcher("a blocked spool") {
        it.config.getOrElse(androidx.compose.ui.semantics.SemanticsProperties.TestTag) { "" }.startsWith("unavailable-spool-") })
    private fun printIsHeld(docks: NineDocks) {
        compose.waitForIdle()
        compose.onNodeWithTag("slice-to-print").assertIsNotEnabled()
        assertEquals("nothing is sliced without a spool", 0, docks.sliced())
    }
    /** Compact spool chips show short slot + material captions; contentDescription retains the full title. */
    private fun pressDock(dock: Int) {
        compose.onNodeWithText("Choose a spool to see the preview.").performScrollTo()
        compose.onNodeWithText("Filament").performScrollTo()
        compose.onNodeWithContentDescription("AMS-3H $dock · ", substring = true).performScrollTo().performClick()
    }
    /** Each blocked spool says what the computer sent, no more, and pressing it chooses nothing. Dock 5's spool has no name, material, colour or id. */
    private fun allAreBlocked(rows: List<JsonObject>, dots: Boolean = true) {
        blockedRows().assertCountEquals(rows.size)
        assertEquals("one row the printer knows nothing about", 1, rows.count { "name" !in it })
        for (row in rows) {
            val node = compose.onNodeWithTag("unavailable-spool-${row.slot}")
            node.performScrollTo().assertIsNotEnabled()
            fun word(key: String) = row[key]?.jsonPrimitive?.content
            assertEquals(listOf(listOfNotNull(word("label"), word("name")).joinToString(" · "), word("reason")),
                node.fetchSemanticsNode().config[androidx.compose.ui.semantics.SemanticsProperties.Text].map { it.text })
            compose.onAllNodesWithTag("unavailable-colour-${row.slot}", useUnmergedTree = true).assertCountEquals(if (dots && "colour" in row) 1 else 0)
            node.performClick()
        }
    }

    @Test fun externalFeedIsSeparateFromAllNineDocksWithProjectsPresent() {
        val rack = printerSelection("spools", "recovered").unsuggested()
        val external = JsonObject(rack.rows("filaments").first() + mapOf("label" to JsonPrimitive("8-Ext"),
            "slot" to JsonPrimitive(248), "feed" to JsonPrimitive("external"), "opacity" to JsonPrimitive("clear"),
            "colour" to JsonPrimitive("#00000000")))
        val docks = NineDocks(JsonObject(rack + ("filaments" to JsonArray(listOf(external) + rack.rows("filaments"))))).openPrint()
        waitForText("Choose a spool to see the preview.")
        for (dock in 1..9) compose.onNodeWithContentDescription("AMS-3H $dock · ", substring = true).assertExists()
        compose.onNodeWithText("External spool").performScrollTo().assertExists()
        compose.onNodeWithTag("spool-chip-248").performScrollTo().performClick()
        assertEquals(0, docks.sliced())
        tapSlice()
        compose.waitUntil(10_000) { docks.sliced() == 1 }
        assertEquals(248, docks.estimates.last().getValue("filament").jsonObject.slot)
    }

    /** Every one of nine spools can be chosen, the ninth too. The computer sends no blocked list, as an older one does. */
    @Test fun allNineLoadedSpoolsCanBeChosenWithProjectsPresent() {
        val docks = NineDocks(JsonObject(printerSelection("spools", "recovered").unsuggested() - "unavailable")).openPrint()
        waitForText("Choose a spool to see the preview.")
        for (dock in 1..9) compose.onNodeWithContentDescription("AMS-3H $dock · ", substring = true).assertExists()
        blockedRows().assertCountEquals(0)
        compose.onAllNodes(hasText("Read Again")).assertCountEquals(0)
        printIsHeld(docks)
        pressDock(9)
        assertEquals(0, docks.sliced())
        tapSlice()
        compose.waitUntil(10_000) { docks.sliced() == 1 }
        assertEquals(36, docks.estimates.last()["filament"]!!.jsonObject.slot)
    }

    /** Four usable and five blocked: all nine show, only the four can be chosen. */
    @Test fun fourUsableAndFiveBlockedSpoolsAllShowWithProjectsPresent() {
        val docks = NineDocks(printerSelection("spools", "mixed").unsuggested()).openPrint()
        waitForText("Choose a spool to see the preview.")
        for (dock in listOf(1, 4, 6, 8)) compose.onNodeWithContentDescription("AMS-3H $dock · ", substring = true).assertExists()
        assertEquals(5, docks.answer.rows("unavailable").size)
        allAreBlocked(docks.answer.rows("unavailable"))
        printIsHeld(docks)
        pressDock(4)
        assertEquals(0, docks.sliced())
        tapSlice()
        compose.waitUntil(10_000) { docks.sliced() == 1 }
        assertEquals(31, docks.estimates.last()["filament"]!!.jsonObject.slot)
        blockedRows().assertCountEquals(5)
    }

    /** All nine blocked: each still shows with its reason, Print waits, and Read Again finds them once they are checked. */
    @Test fun nineBlockedSpoolsHoldPrintUntilTheyRecoverWithProjectsPresent() {
        val blocked = printerSelection("spools", "blocked")
        val docks = NineDocks(blocked).openPrint()
        compose.waitUntil(10_000) { compose.onAllNodesWithTag("spool-problem").fetchSemanticsNodes().size == 1 }
        compose.onNodeWithTag("spool-problem").assertTextEquals(blocked.getValue("problem").jsonPrimitive.content)
        assertEquals(9, blocked.rows("unavailable").size)
        allAreBlocked(blocked.rows("unavailable"))
        compose.onAllNodes(hasText("No loaded spools were reported.")).assertCountEquals(0)
        printIsHeld(docks)
        // The computer's words are optional.
        docks.answer = JsonObject(blocked - "problem")
        compose.onNodeWithText("Read Again").performScrollTo().performClick()
        waitForText(com.scantomake.counterpart.ui.NO_USABLE_SPOOL)
        printIsHeld(docks)

        docks.answer = printerSelection("spools", "recovered")
        compose.onNodeWithText("Read Again").performScrollTo().performClick()
        tapSlice()
        compose.waitUntil(10_000) { docks.sliced() == 1 }
        assertEquals("the suggested one", 28, docks.estimates.last()["filament"]!!.jsonObject.slot)
        blockedRows().assertCountEquals(0)
        compose.onAllNodesWithTag("spool-problem").assertCountEquals(0)
    }

    /** The chosen spool is blocked when the spools are read again, and nothing blocked follows to another printer. */
    @Test fun aSpoolThatBecomesBlockedIsUnchosenAndAnotherPrinterStartsCleanWithProjectsPresent() {
        val mixed = printerSelection("spools", "mixed").unsuggested()
        val docks = NineDocks(mixed).openPrint()
        waitForText("Choose a spool to see the preview.")
        pressDock(4)
        tapSlice()
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("print-submit") and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
        docks.answer = JsonObject(mapOf("filaments" to JsonArray(mixed.rows("filaments").filter { it.slot != 31 }),
            "unavailable" to JsonArray(mixed.rows("unavailable") + printerSelection("spools", "blocked").rows("unavailable").single { it.slot == 31 })))
        compose.onNodeWithText("Read Again").performScrollTo().performClick()
        compose.waitUntil(10_000) { blockedRows().fetchSemanticsNodes().size == 6 }
        compose.onNodeWithText("Choose a spool to see the preview.").assertExists()
        compose.onNodeWithTag("slice-to-print").assertIsNotEnabled()
        assertEquals(1, docks.sliced())
        // A read that fails keeps nothing from the one before.
        docks.answers = false
        compose.onNodeWithText("Read Again").performScrollTo().performClick()
        waitForText("The H3C did not answer.")
        blockedRows().assertCountEquals(0)
        compose.onAllNodes(hasContentDescription("AMS-3H 1", substring = true)).assertCountEquals(0)
        docks.answers = true

        compose.onNodeWithTag("print-destination-$P1S").performScrollTo().performClick()
        compose.waitUntil(10_000) { compose.onAllNodes(hasContentDescription("A1", substring = true)).fetchSemanticsNodes().isNotEmpty() }
        blockedRows().assertCountEquals(0)
        tapSlice()
        compose.waitUntil(10_000) { docks.sliced() == 2 }
        assertEquals(P1S, docks.estimates.last()["filament"]!!.jsonObject["destinationId"]!!.jsonPrimitive.content)
    }

    /** A multi-colour model's spool list holds all nine too: the five blocked ones are in it, disabled, with their reasons. */
    @Test fun aPartsSpoolListHoldsTheBlockedSpoolsWithProjectsPresent() {
        val docks = NineDocks(printerSelection("colours", "mixed"), parts = true).openPrint()
        tapSlice()
        compose.waitUntil(10_000) { docks.sliced() == 1 }
        blockedRows().assertCountEquals(0)
        compose.onNodeWithContentDescription("Spool for body, AMS-3H 1 · Spool 1").performScrollTo().performClick()
        allAreBlocked(docks.answer.rows("unavailable"), dots = false)
        compose.waitForIdle()
        compose.onNodeWithContentDescription("Spool for body, AMS-3H 1 · Spool 1").assertExists()
        compose.onNodeWithText("AMS-3H 4 · Spool 4").performScrollTo().performClick()
        tapSlice()
        compose.waitUntil(10_000) { docks.sliced() == 2 }
        assertEquals(listOf(31, 33), docks.estimates.last()["filaments"]!!.jsonArray.map { it.jsonObject.slot })
    }

    /** Every spool blocked for a multi-colour model: they stand under its parts with the reasons, and recover together. */
    @Test fun aMultiColourModelWithEverySpoolBlockedHoldsPrintUntilTheyRecoverWithProjectsPresent() {
        val blocked = printerSelection("colours", "blocked")
        val docks = NineDocks(blocked, parts = true).openPrint()
        compose.waitUntil(10_000) { compose.onAllNodesWithTag("spool-problem").fetchSemanticsNodes().size == 1 }
        compose.onNodeWithTag("spool-problem").assertTextEquals(blocked.getValue("problem").jsonPrimitive.content)
        compose.onNodeWithContentDescription("Spool for body, No usable spool").assertIsNotEnabled()
        allAreBlocked(blocked.rows("unavailable"))
        printIsHeld(docks)
        docks.answer = JsonObject(blocked - "problem")
        compose.onNodeWithText("Read Again").performScrollTo().performClick()
        waitForText(com.scantomake.counterpart.ui.NO_USABLE_SPOOL)
        printIsHeld(docks)
        docks.answer = printerSelection("colours", "recovered")
        compose.onNodeWithText("Read Again").performScrollTo().performClick()
        tapSlice()
        compose.waitUntil(10_000) { docks.sliced() == 1 }
        compose.onNodeWithContentDescription("Spool for letters, AMS-3H 5 · Spool 5").assertExists()
        blockedRows().assertCountEquals(0)
        compose.onAllNodesWithTag("spool-problem").assertCountEquals(0)
    }

    private fun waitForRefusal(words: String) {
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("spool-problem") and hasText(words)).fetchSemanticsNodes().size == 1 }
    }

    /** The computer refuses the model with spools still on offer. No choice lifts that: Print waits until a read without it. */
    @Test fun aRefusedMultiColourModelHoldsPrintWhateverIsChosenWithProjectsPresent() {
        val refused = printerSelection("colours", "refused")
        val words = refused.getValue("problem").jsonPrimitive.content
        val docks = NineDocks(refused, parts = true).openPrint()
        waitForRefusal(words)
        compose.onNodeWithContentDescription("Spool for letters, Choose a spool").performScrollTo().performClick()
        compose.onNodeWithText("AMS-3H 4 · Spool 4").performScrollTo().performClick()
        // Every part has a spool now.
        compose.onNodeWithContentDescription("Spool for body, AMS-3H 1 · Spool 1").assertExists()
        compose.onNodeWithContentDescription("Spool for letters, AMS-3H 4 · Spool 4").assertExists()
        compose.mainClock.advanceTimeBy(2_000)
        waitForRefusal(words)
        printIsHeld(docks)

        // Without the refusal the second part only needs a spool, and gets one.
        docks.answer = JsonObject(refused - "problem")
        compose.onNodeWithText("Read Again").performScrollTo().performClick()
        compose.waitUntil(10_000) { compose.onAllNodesWithTag("spool-problem").fetchSemanticsNodes().isEmpty() }
        compose.waitUntil(10_000) { compose.onAllNodes(hasContentDescription("Spool for letters, Choose a spool")).fetchSemanticsNodes().size == 1 }
        printIsHeld(docks)
        compose.onNodeWithContentDescription("Spool for letters, Choose a spool").performScrollTo().performClick()
        compose.onNodeWithText("AMS-3H 4 · Spool 4").performScrollTo().performClick()
        tapSlice()
        compose.waitUntil(10_000) { docks.sliced() == 1 }
        assertEquals(listOf(28, 31), docks.estimates.last()["filaments"]!!.jsonArray.map { it.jsonObject.slot })
    }

    /** The same for one colour, with a spool suggested and another picked. */
    @Test fun aRefusedModelInOneColourHoldsPrintWhateverIsChosenWithProjectsPresent() {
        val mixed = printerSelection("spools", "mixed")
        val problem = printerSelection("spools", "blocked").getValue("problem")
        val docks = NineDocks(JsonObject(mixed + ("problem" to problem))).openPrint()
        waitForRefusal(problem.jsonPrimitive.content)
        compose.onNodeWithText("Filament").performScrollTo()
        compose.onNodeWithContentDescription("AMS-3H 4 · ", substring = true).performScrollTo().performClick()
        compose.mainClock.advanceTimeBy(2_000)
        waitForRefusal(problem.jsonPrimitive.content)
        compose.onAllNodes(hasText("Choose a spool to see the preview.")).assertCountEquals(0)
        printIsHeld(docks)
        docks.answer = mixed
        compose.onNodeWithText("Read Again").performScrollTo().performClick()
        tapSlice()
        compose.waitUntil(10_000) { docks.sliced() == 1 }
        compose.onAllNodesWithTag("spool-problem").assertCountEquals(0)
    }

    // MARK: Two designs that are the same plate of the same file (Forester phone holder, Dec 23)

    /** Every reply has the same path, plate, times and slice bytes: only the design tells them apart. */
    private inner class DesignComputer(var design: String?, var slicedAs: String? = design, val parts: Boolean = false, var extra: String = "") {
        var beforeSlicing: suspend () -> Unit = {}
        /** The version of the model its part spools are for: another file, or another design, has another. */
        var version: String? = null
        val transport = SuspendingTransport { request ->
            when (request.url.substringAfter(":9077")) {
                "/v1/objects/$PROJECT" -> objectReply(card())
                "/v1/objects/$PROJECT/filaments" -> json(200, printerSelection("spools", "recovered"))
                "/v1/objects/$PROJECT/colour-mapping" -> json(200, if (parts) printerSelection("colours", "recovered") + ("modelVersion" to (version ?: "spools-for-$design"))
                    else mapOf("filaments" to emptyList<Any>(), "trays" to emptyList<Any>()))
                "/v1/objects/$PROJECT/estimate" -> { beforeSlicing(); json(200, printerSelection("print", "estimate") + listOfNotNull(slicedAs?.let { "designId" to it })) }
                "/v1/objects/$PROJECT/print" -> objectReply(stl(PROJECT, "Phone holder", state = "printing"))
                else -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "unexpected request")))
            }
        }
        fun card(): Project {
            val raw = stl(PROJECT, "Phone holder", ",\"printerDestinationId\":\"$H3C\"$extra", model = if (parts) "current/parts.3mf" else "current/part.stl").raw
            return requireNotNull(Project.decode(JsonObject(raw + ("current" to JsonObject(raw["current"]!!.jsonObject + listOfNotNull(design?.let { "designId" to JsonPrimitive(it) }))))))
        }
        fun openPrint(): DesignComputer {
            useCompanion(transport)
            state.projects.value = listOf(card(), stl(T_CLIP, "Cable clip"))
            state.loaded.value = true
            state.catalog.value = WireJson.decodeFromJsonElement<PrinterCatalog>(printerSelection("defaultPrinter", "saved"))
            compose.setContent { WithApp { PrintSheetScreen(PROJECT, close = {}, printing = {}) } }
            return this
        }
        /** The computer's page shows [next] now, and this phone hears it. */
        fun become(next: String) { design = next; slicedAs = next; compose.runOnUiThread { state.show(card()) }; compose.waitForIdle() }
        fun asked(what: String) = transport.paths.count { it.endsWith("/$PROJECT/$what") }
        fun sent(what: String): List<JsonObject> = synchronized(transport.calls) { transport.calls.filter { it.url.endsWith("/$PROJECT/$what") } }
            .map { WireJson.parseToJsonElement(String(it.body!!)).jsonObject }
        fun waitForPreview(count: Int) {
            tapSlice()
            compose.waitUntil(10_000) { asked("estimate") == count }
            compose.waitUntil(10_000) { compose.onAllNodes(printButton and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
        }
        fun chooseDock5() {
            compose.onNodeWithText("What will print").performScrollTo()
            compose.onNodeWithContentDescription("AMS-3H 5 · ", substring = true).performScrollTo().performClick()
        }
        fun print(): JsonObject {
            compose.onNode(printButton).performClick()
            compose.waitUntil(5_000) { asked("print") == 1 }
            return sent("print").single()
        }
    }
    private val printButton = hasTestTag("print-submit")

    @Test fun anotherDesignOfTheSamePlateIsPreviewedAgainWithNewRevisionsSuggestedSpoolWithProjectsPresent() {
        val computer = DesignComputer("one").openPrint()
        computer.waitForPreview(1)
        computer.chooseDock5()
        computer.waitForPreview(2)
        val held = kotlinx.coroutines.CompletableDeferred<Unit>()
        computer.beforeSlicing = { held.await() }
        computer.become("two")
        compose.waitUntil(10_000) { computer.asked("filaments") == 2 }
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("slice-to-print") and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("slice-to-print").performClick()
        compose.waitUntil(10_000) { computer.asked("estimate") == 3 }
        compose.onNodeWithTag("slice-to-print").assertIsNotEnabled()
        held.complete(Unit)
        compose.waitUntil(10_000) { compose.onAllNodes(printButton and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
        assertEquals("a new design revision re-reads filaments for its own suggested spool", 2, computer.asked("filaments"))
        assertEquals(28, computer.sent("estimate").last()["filament"]!!.jsonObject.slot)
        assertTrue(computer.sent("estimate").none { "designId" in it })
        val print = computer.print()
        assertEquals("two", print["designId"]!!.jsonPrimitive.content)
        assertEquals(printerSelection("print", "estimate")["sliceSha256"], print["sliceSha256"])
        assertEquals(28, print["filament"]!!.jsonObject.slot)
    }

    /** The computer refuses part spools chosen for the design before: they are proposed again, with the new design's version. */
    @Test fun anotherDesignOfTheSameFileAsksForItsPartsSpoolsAgainWithProjectsPresent() {
        val computer = DesignComputer("one", parts = true).openPrint()
        computer.waitForPreview(1)
        assertEquals("spools-for-one", computer.sent("estimate").last()["filamentsModelVersion"]!!.jsonPrimitive.content)
        computer.become("two")
        compose.waitUntil(10_000) { computer.asked("colour-mapping") == 2 }
        computer.waitForPreview(2)
        assertEquals("spools-for-two", computer.sent("estimate").last()["filamentsModelVersion"]!!.jsonPrimitive.content)
        val print = computer.print()
        assertEquals("spools-for-two", print["filamentsModelVersion"]!!.jsonPrimitive.content)
        assertEquals("two", print["designId"]!!.jsonPrimitive.content)
    }

    /** A pass that changed nothing keeps the design, and so the spools picked for its parts; another file or design starts over. */
    @Test fun aPassThatKeptTheDesignKeepsItsPartsSpoolsWithProjectsPresent() {
        val computer = DesignComputer("one", parts = true).openPrint()
        computer.waitForPreview(1)
        val proposed = computer.sent("estimate").last()["filaments"]!!.jsonArray.map { it.jsonObject.slot }
        compose.onNodeWithContentDescription("Spool for body, AMS-3H 1 · Spool 1").performScrollTo().performClick()
        compose.onNodeWithText("AMS-3H 4 · Spool 4").performScrollTo().performClick()
        computer.waitForPreview(2)
        val picked = computer.sent("estimate").last()["filaments"]!!.jsonArray.map { it.jsonObject.slot }
        assertEquals(31, picked.first())
        computer.extra += ",\"passes\":[{\"startedAtMs\":3,\"endedAtMs\":4,\"status\":\"unchanged\"}]"
        computer.become("one")
        compose.waitUntil(10_000) { computer.asked("colour-mapping") == 2 }
        computer.waitForPreview(3)
        assertEquals(picked, computer.sent("estimate").last()["filaments"]!!.jsonArray.map { it.jsonObject.slot })
        // The same design from a file written again: its parts may not be the ones these were picked for.
        computer.version = "written-again"
        computer.extra = computer.extra.replace("\"endedAtMs\":4", "\"endedAtMs\":5")
        computer.become("one")
        compose.waitUntil(10_000) { computer.asked("colour-mapping") == 3 }
        computer.waitForPreview(4)
        assertEquals("written-again", computer.sent("estimate").last()["filamentsModelVersion"]!!.jsonPrimitive.content)
        assertEquals(proposed, computer.sent("estimate").last()["filaments"]!!.jsonArray.map { it.jsonObject.slot })
        computer.version = null
        computer.become("two")
        compose.waitUntil(10_000) { computer.asked("colour-mapping") == 4 }
        computer.waitForPreview(5)
        assertEquals("spools-for-two", computer.sent("estimate").last()["filamentsModelVersion"]!!.jsonPrimitive.content)
        assertEquals(proposed, computer.sent("estimate").last()["filaments"]!!.jsonArray.map { it.jsonObject.slot })
    }

    @Test fun namingTheDesignPrintIsOpenOnReadsNothingAgainWithProjectsPresent() {
        val computer = DesignComputer(null, slicedAs = "one").openPrint()
        computer.waitForPreview(1)
        computer.chooseDock5()
        computer.waitForPreview(2)
        val before = computer.transport.paths
        computer.become("one")
        compose.mainClock.advanceTimeBy(2_000)
        compose.waitForIdle()
        assertEquals(before, computer.transport.paths)
        val print = computer.print()
        assertEquals("one", print["designId"]!!.jsonPrimitive.content)
        assertEquals(32, print["filament"]!!.jsonObject.slot)
    }

    @Test fun cachedEstimateReopensOnChangedDesignWithLighterSpoolAndReadAgainAndPrintsWithoutSlicing() {
        val previewJson = parseObject(contractFixture("print-estimate-preview.json").readBytes())!!
        val cachedSha = previewJson["sliceSha256"]!!.jsonPrimitive.content
        var spoolReads = 0
        val cachedEstimatePayload = JsonObject(
            previewJson + mapOf(
                "destinationId" to JsonPrimitive(H3C),
                "designId" to JsonPrimitive("revision-two"),
                "seconds" to JsonPrimitive(3180),
                "grams" to JsonPrimitive(28),
                "layers" to JsonPrimitive(222),
                "wallLoops" to JsonPrimitive(4),
                "layerHeightMm" to JsonPrimitive(0.2),
            ),
        )
        val lighterSpool = mapOf(
            "slot" to 5,
            "colour" to "#E8E8E8",
            "material" to "PLA",
            "name" to "Light PLA",
            "filamentId" to "GFA00",
            "destinationId" to H3C,
            "label" to "AMS-3H 5 · 0.4 mm Standard",
            "suggested" to true,
        )
        val transport = SuspendingTransport { request ->
            when (request.url.substringAfter(":9077")) {
                "/v1/objects/$PROJECT/filaments" -> {
                    spoolReads++
                    json(
                        200,
                        mapOf(
                            "filaments" to listOf(lighterSpool),
                            "notice" to if (spoolReads == 1) "Spool is lighter than earlier run; tap Read Again to refresh." else null,
                        ),
                    )
                }
                "/v1/objects/$PROJECT/colour-mapping" -> json(200, mapOf("filaments" to emptyList<Any>(), "trays" to emptyList<Any>()))
                "/v1/objects/$PROJECT/estimate/cached" -> json(200, mapOf("status" to "hit", "estimate" to cachedEstimatePayload))
                "/v1/objects/$PROJECT/estimate" -> error("cached hit must not call POST /estimate")
                "/v1/objects/$PROJECT/print" -> objectReply(stl(PROJECT, "Phone holder", state = "printing"))
                else -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "unexpected request")))
            }
        }
        useCompanion(transport)
        val raw = stl(PROJECT, "Phone holder", ",\"printerDestinationId\":\"$H3C\"", model = "current/part.stl").raw
        val revised = requireNotNull(
            Project.decode(JsonObject(raw + ("current" to JsonObject(raw["current"]!!.jsonObject + ("designId" to JsonPrimitive("revision-two")))))),
        )
        state.projects.value = listOf(revised, stl(T_CLIP, "Cable clip"))
        state.loaded.value = true
        state.catalog.value = WireJson.decodeFromJsonElement<PrinterCatalog>(printerSelection("defaultPrinter", "saved"))
        compose.setContent { WithApp { PrintSheetScreen(PROJECT, close = {}, printing = {}) } }

        // Verified cached hit immediately populates estimate metrics and enables Print with 0 POST /estimate calls.
        compose.waitUntil(10_000) { compose.onAllNodes(printButton and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("222 layers", substring = true).assertExists()
        assertEquals(1, transport.paths.count { it.endsWith("/$PROJECT/estimate/cached") })
        assertEquals(0, transport.paths.count { it.endsWith("/$PROJECT/estimate") })

        // Tapping Read Again refreshes spools and re-verifies /estimate/cached without slicing.
        compose.onNodeWithText("Read Again").performScrollTo().performClick()
        compose.waitUntil(10_000) { transport.paths.count { it.endsWith("/$PROJECT/estimate/cached") } >= 2 }
        compose.waitUntil(10_000) { compose.onAllNodes(printButton and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
        assertEquals(0, transport.paths.count { it.endsWith("/$PROJECT/estimate") })

        // Print sends the exact cached sliceSha256 and designId with 0 POST /estimate calls.
        compose.onNode(printButton).performClick()
        compose.waitUntil(5_000) { transport.paths.any { it.endsWith("/$PROJECT/print") } }
        val printBody = WireJson.parseToJsonElement(
            String(synchronized(transport.calls) { transport.calls.single { it.url.endsWith("/$PROJECT/print") } }.body!!),
        ).jsonObject
        assertEquals(cachedSha, printBody["sliceSha256"]!!.jsonPrimitive.content)
        assertEquals("revision-two", printBody["designId"]!!.jsonPrimitive.content)
        assertEquals(5, printBody["filament"]!!.jsonObject.slot)
        assertEquals(0, transport.paths.count { it.endsWith("/$PROJECT/estimate") })
    }

    @Test fun cachedEstimateIgnoresWrongPrinterStaleDesignUnverifiedPreviewAndMiss() {
        val previewJson = parseObject(contractFixture("print-estimate-preview.json").readBytes())!!
        val spool = mapOf(
            "slot" to 5,
            "colour" to "#E8E8E8",
            "material" to "PLA",
            "name" to "Light PLA",
            "filamentId" to "GFA00",
            "destinationId" to H3C,
            "label" to "AMS-3H 5 · 0.4 mm Standard",
            "suggested" to true,
        )
        val cases = listOf(
            "wrong-printer" to mapOf(
                "status" to "hit",
                "estimate" to JsonObject(previewJson + mapOf("destinationId" to JsonPrimitive("other-printer"), "designId" to JsonPrimitive("revision-two"))),
            ),
            "stale-design" to mapOf(
                "status" to "hit",
                "estimate" to JsonObject(previewJson + mapOf("destinationId" to JsonPrimitive(H3C), "designId" to JsonPrimitive("revision-one"))),
            ),
            "unverified-preview" to mapOf(
                "status" to "hit",
                "estimate" to JsonObject(previewJson - "preview" + mapOf("destinationId" to JsonPrimitive(H3C), "designId" to JsonPrimitive("revision-two"))),
            ),
            "miss" to mapOf("status" to "miss", "estimate" to null),
        )
        val raw = stl(PROJECT, "Phone holder", ",\"printerDestinationId\":\"$H3C\"", model = "current/part.stl").raw
        val revised = requireNotNull(
            Project.decode(JsonObject(raw + ("current" to JsonObject(raw["current"]!!.jsonObject + ("designId" to JsonPrimitive("revision-two")))))),
        )
        var currentCase = 0
        val transport = SuspendingTransport { request ->
            when (request.url.substringAfter(":9077")) {
                "/v1/objects/$PROJECT" -> objectReply(revised)
                "/v1/objects/$PROJECT/filaments" -> json(200, mapOf("filaments" to listOf(spool), "notice" to "Check spool."))
                "/v1/objects/$PROJECT/colour-mapping" -> json(200, mapOf("filaments" to emptyList<Any>(), "trays" to emptyList<Any>()))
                "/v1/objects/$PROJECT/estimate/cached" -> json(200, cases[currentCase].second)
                "/v1/objects/$PROJECT/estimate" -> error("idle sheet must not auto-slice on ${cases[currentCase].first}")
                else -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "unexpected request")))
            }
        }
        useCompanion(transport)
        state.projects.value = listOf(revised, stl(T_CLIP, "Cable clip"))
        state.loaded.value = true
        state.catalog.value = WireJson.decodeFromJsonElement<PrinterCatalog>(printerSelection("defaultPrinter", "saved"))
        compose.setContent { WithApp { PrintSheetScreen(PROJECT, close = {}, printing = {}) } }

        for (index in cases.indices) {
            currentCase = index
            if (index > 0) {
                compose.onNodeWithText("Read Again").performScrollTo().performClick()
            }
            val expectedCalls = index + 1
            compose.waitUntil(10_000) { transport.paths.count { it.endsWith("/$PROJECT/estimate/cached") } >= expectedCalls }
            compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("slice-to-print") and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
            compose.onAllNodes(printButton).assertCountEquals(0)
            assertEquals("0 auto-slices for ${cases[index].first}", 0, transport.paths.count { it.endsWith("/$PROJECT/estimate") })
        }
    }

    @Test fun manualSliceWhileCheckingCacheClearsSpinnerAndShowsAuthoritativeWarningAfterLateLookup() {
        val previewJson = parseObject(contractFixture("print-estimate-preview.json").readBytes())!!
        val releaseLookup = kotlinx.coroutines.CompletableDeferred<Unit>()
        val spool = mapOf(
            "slot" to 5,
            "colour" to "#E8E8E8",
            "material" to "PLA",
            "name" to "Light PLA",
            "filamentId" to "GFA00",
            "destinationId" to H3C,
            "label" to "AMS-3H 5 · 0.4 mm Standard",
            "suggested" to true,
        )
        val warnedEstimate = JsonObject(
            previewJson + mapOf(
                "destinationId" to JsonPrimitive(H3C),
                "designId" to JsonPrimitive("revision-two"),
                "seconds" to JsonPrimitive(3180),
                "grams" to JsonPrimitive(28),
                "layers" to JsonPrimitive(222),
                "slicerWarning" to JsonPrimitive("Large overhang on plate 1; add supports."),
                "processNote" to JsonPrimitive("4 walls · 0.20 mm"),
            ),
        )
        val transport = SuspendingTransport { request ->
            when (request.url.substringAfter(":9077")) {
                "/v1/objects/$PROJECT/filaments" -> json(200, mapOf("filaments" to listOf(spool)))
                "/v1/objects/$PROJECT/colour-mapping" -> json(200, mapOf("filaments" to emptyList<Any>(), "trays" to emptyList<Any>()))
                "/v1/objects/$PROJECT/estimate/cached" -> {
                    releaseLookup.await()
                    json(200, mapOf("status" to "miss", "estimate" to null))
                }
                "/v1/objects/$PROJECT/estimate" -> json(200, warnedEstimate)
                else -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "unexpected request")))
            }
        }
        useCompanion(transport)
        val raw = stl(PROJECT, "Phone holder", ",\"printerDestinationId\":\"$H3C\"", model = "current/part.stl").raw
        val revised = requireNotNull(
            Project.decode(JsonObject(raw + ("current" to JsonObject(raw["current"]!!.jsonObject + ("designId" to JsonPrimitive("revision-two")))))),
        )
        state.projects.value = listOf(revised, stl(T_CLIP, "Cable clip"))
        state.loaded.value = true
        state.catalog.value = WireJson.decodeFromJsonElement<PrinterCatalog>(printerSelection("defaultPrinter", "saved"))
        compose.setContent { WithApp { PrintSheetScreen(PROJECT, close = {}, printing = {}) } }

        // Lookup is held in flight: spinner shows "Checking for an existing slice…" and manual Slice is still clickable.
        compose.waitUntil(10_000) { compose.onAllNodesWithText("Checking for an existing slice…", substring = true).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("slice-to-print").performClick()

        // Manual slice completes and wins: Print enables, spinner clears, authoritative warning & metrics appear.
        compose.waitUntil(10_000) { compose.onAllNodes(printButton and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
        releaseLookup.complete(Unit)
        compose.waitForIdle()

        compose.onAllNodesWithText("Checking for an existing slice…", substring = true).assertCountEquals(0)
        compose.onNodeWithText("Large overhang on plate 1; add supports.").assertExists()
        compose.onNodeWithText("222 layers", substring = true).assertExists()
        assertEquals(1, transport.paths.count { it.endsWith("/$PROJECT/estimate") })
    }

    @Test fun reconnectingAfterChangingSettingWhileAwayChecksCacheWithoutReSlicingSettledResult() {
        val previewJson = parseObject(contractFixture("print-estimate-preview.json").readBytes())!!
        val spool = mapOf(
            "slot" to 5,
            "colour" to "#E8E8E8",
            "material" to "PLA",
            "name" to "Light PLA",
            "filamentId" to "GFA00",
            "destinationId" to H3C,
            "label" to "AMS-3H 5 · 0.4 mm Standard",
            "suggested" to true,
        )
        val cachedRequests = mutableListOf<JsonObject>()
        val transport = SuspendingTransport { request ->
            when (request.url.substringAfter(":9077")) {
                "/v1/objects/$PROJECT/filaments" -> json(200, mapOf("filaments" to listOf(spool)))
                "/v1/objects/$PROJECT/colour-mapping" -> json(200, mapOf("filaments" to emptyList<Any>(), "trays" to emptyList<Any>()))
                "/v1/objects/$PROJECT/estimate/cached" -> {
                    val body = WireJson.parseToJsonElement(String(request.body!!)).jsonObject
                    synchronized(cachedRequests) { cachedRequests.add(body) }
                    val strength = body["strength"]?.jsonPrimitive?.content ?: "standard"
                    val walls = if (strength == "strong") 4 else 2
                    val hit = JsonObject(
                        previewJson + mapOf(
                            "destinationId" to JsonPrimitive(H3C),
                            "designId" to JsonPrimitive("revision-two"),
                            "seconds" to JsonPrimitive(if (strength == "strong") 4200 else 3180),
                            "grams" to JsonPrimitive(if (strength == "strong") 36 else 28),
                            "layers" to JsonPrimitive(222),
                            "wallLoops" to JsonPrimitive(walls),
                        ),
                    )
                    json(200, mapOf("status" to "hit", "estimate" to hit))
                }
                "/v1/objects/$PROJECT/estimate" -> error("cached hits must not trigger POST /estimate")
                else -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "unexpected request")))
            }
        }
        useCompanion(transport)
        val raw = stl(PROJECT, "Phone holder", ",\"printerDestinationId\":\"$H3C\"", model = "current/part.stl").raw
        val revised = requireNotNull(
            Project.decode(JsonObject(raw + ("current" to JsonObject(raw["current"]!!.jsonObject + ("designId" to JsonPrimitive("revision-two")))))),
        )
        state.projects.value = listOf(revised, stl(T_CLIP, "Cable clip"))
        state.loaded.value = true
        state.catalog.value = WireJson.decodeFromJsonElement<PrinterCatalog>(
            JsonObject(
                printerSelection("defaultPrinter", "saved") + (
                    "destinations" to JsonArray(
                        printerSelection("defaultPrinter", "saved")["destinations"]!!.jsonArray.map { d ->
                            val obj = d.jsonObject
                            JsonObject(
                                obj + (
                                    "capabilities" to JsonObject(
                                        (obj["capabilities"]?.jsonObject ?: JsonObject(emptyMap())) + mapOf(
                                            "strength" to JsonPrimitive(true),
                                        ),
                                    )
                                ),
                            )
                        },
                    )
                ),
            ),
        )
        compose.setContent { WithApp { PrintSheetScreen(PROJECT, close = {}, printing = {}) } }

        // Initial cached hit settles for Standard (2 walls).
        compose.waitUntil(10_000) { compose.onAllNodes(printButton and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("2 walls", substring = true).assertExists()
        assertEquals(1, transport.paths.count { it.endsWith("/$PROJECT/estimate/cached") })

        // Brief away flicker with no setting change: must NOT trigger redundant lookup or slice.
        compose.runOnUiThread { state.link.value = com.scantomake.counterpart.api.MacLink.NotAnswering }
        compose.waitForIdle()
        compose.runOnUiThread { state.link.value = com.scantomake.counterpart.api.MacLink.Connected }
        compose.waitForIdle()
        assertEquals(1, transport.paths.count { it.endsWith("/$PROJECT/estimate/cached") })
        assertEquals(0, transport.paths.count { it.endsWith("/$PROJECT/estimate") })

        // Go away, change Strength to Strong while away: nothing sent while away.
        compose.runOnUiThread { state.link.value = com.scantomake.counterpart.api.MacLink.NotAnswering }
        compose.waitForIdle()
        compose.onNodeWithText("Strong").performScrollTo().performClick()
        compose.waitForIdle()
        assertEquals(1, transport.paths.count { it.endsWith("/$PROJECT/estimate/cached") })
        assertEquals(0, transport.paths.count { it.endsWith("/$PROJECT/estimate") })

        // Reconnect: immediately checks /estimate/cached for Strong and restores 4-wall hit with 0 POST /estimate.
        compose.runOnUiThread { state.link.value = com.scantomake.counterpart.api.MacLink.Connected }
        compose.waitUntil(10_000) { transport.paths.count { it.endsWith("/$PROJECT/estimate/cached") } >= 2 }
        compose.waitUntil(10_000) { compose.onAllNodes(printButton and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("4 walls", substring = true).assertExists()
        assertEquals("strong", synchronized(cachedRequests) { cachedRequests.last() }["strength"]?.jsonPrimitive?.content)
        assertEquals(0, transport.paths.count { it.endsWith("/$PROJECT/estimate") })
    }

    @Test fun singleSpoolUpdatedRevisionSameFileAdoptsNewSpoolAndRecipeWithoutSendingEarlierRecipe() {
        val previewJson = parseObject(contractFixture("print-estimate-preview.json").readBytes())!!
        val shaRev1 = "1".repeat(64)
        val shaRev2 = "2".repeat(64)
        fun previewFor(sha: String) = JsonObject(
            previewJson["preview"]!!.jsonObject + ("sha256" to JsonPrimitive(sha)),
        )
        fun spoolMap(slot: Int, colour: String, name: String, label: String, suggested: Boolean) = mapOf(
            "slot" to slot,
            "colour" to colour,
            "material" to "PLA",
            "name" to name,
            "filamentId" to "GFA00",
            "destinationId" to H3C,
            "label" to label,
            "suggested" to suggested,
        )
        var revision = "rev-1"
        val cachedAfterRev2 = mutableListOf<JsonObject>()
        var filamentReads = 0
        val transport = SuspendingTransport { request ->
            when (request.url.substringAfter(":9077")) {
                "/v1/objects/$PROJECT/filaments" -> {
                    filamentReads++
                    val isRev2 = revision == "rev-2"
                    json(
                        200,
                        mapOf(
                            "filaments" to listOf(
                                spoolMap(1, "#222222", "Dark PLA", "AMS-3H 1 · 0.4 mm Standard", suggested = !isRev2),
                                spoolMap(5, "#E8E8E8", "Light PLA", "AMS-3H 5 · 0.4 mm Standard", suggested = isRev2),
                            ),
                            "notice" to "Verify loaded spool.",
                            "resume" to if (isRev2) {
                                mapOf("quality" to "standard", "strength" to "standard", "copies" to 1)
                            } else {
                                mapOf("quality" to "fine", "strength" to "strong", "copies" to 1)
                            },
                        ),
                    )
                }
                "/v1/objects/$PROJECT/colour-mapping" -> json(200, mapOf("filaments" to emptyList<Any>(), "trays" to emptyList<Any>()))
                "/v1/objects/$PROJECT/estimate/cached" -> {
                    val body = WireJson.parseToJsonElement(String(request.body!!)).jsonObject
                    if (revision == "rev-2") synchronized(cachedAfterRev2) { cachedAfterRev2.add(body) }
                    val slot = body["filament"]?.jsonObject?.slot
                    val hit = when {
                        revision == "rev-1" && slot == 1 -> JsonObject(
                            previewJson + mapOf(
                                "destinationId" to JsonPrimitive(H3C),
                                "designId" to JsonPrimitive("rev-1"),
                                "sliceSha256" to JsonPrimitive(shaRev1),
                                "preview" to previewFor(shaRev1),
                                "wallLoops" to JsonPrimitive(4),
                            ),
                        )
                        revision == "rev-2" && slot == 5 -> JsonObject(
                            previewJson + mapOf(
                                "destinationId" to JsonPrimitive(H3C),
                                "designId" to JsonPrimitive("rev-2"),
                                "sliceSha256" to JsonPrimitive(shaRev2),
                                "preview" to previewFor(shaRev2),
                                "wallLoops" to JsonPrimitive(2),
                            ),
                        )
                        else -> null
                    }
                    json(200, if (hit != null) mapOf("status" to "hit", "estimate" to hit) else mapOf("status" to "miss", "estimate" to null))
                }
                "/v1/objects/$PROJECT/estimate" -> error("verified cached hits must not call POST /estimate")
                "/v1/objects/$PROJECT/print" -> objectReply(stl(PROJECT, "Phone holder", state = "printing"))
                else -> json(404, mapOf("error" to mapOf("code" to "not-found", "message" to "unexpected request")))
            }
        }
        useCompanion(transport)
        fun projectFor(designId: String): Project {
            val raw = stl(PROJECT, "Phone holder", ",\"printerDestinationId\":\"$H3C\"", model = "current/part.stl").raw
            return requireNotNull(
                Project.decode(
                    JsonObject(
                        raw + ("current" to JsonObject(
                            raw["current"]!!.jsonObject + mapOf(
                                "designId" to JsonPrimitive(designId),
                                "material" to JsonPrimitive("PLA"),
                            ),
                        )),
                    ),
                ),
            )
        }
        state.projects.value = listOf(projectFor("rev-1"), stl(T_CLIP, "Cable clip"))
        state.loaded.value = true
        state.catalog.value = WireJson.decodeFromJsonElement<PrinterCatalog>(
            JsonObject(
                printerSelection("defaultPrinter", "saved") + (
                    "destinations" to JsonArray(
                        printerSelection("defaultPrinter", "saved")["destinations"]!!.jsonArray.map { d ->
                            val obj = d.jsonObject
                            JsonObject(
                                obj + (
                                    "capabilities" to JsonObject(
                                        (obj["capabilities"]?.jsonObject ?: JsonObject(emptyMap())) + mapOf(
                                            "quality" to JsonPrimitive(true),
                                            "strength" to JsonPrimitive(true),
                                        ),
                                    )
                                ),
                            )
                        },
                    )
                ),
            ),
        )
        compose.setContent { WithApp { PrintSheetScreen(PROJECT, close = {}, printing = {}) } }

        // Initial rev-1 loads slot 1 (Dark PLA) with fine/strong resume and hits cache; user also explicitly taps slot 1.
        compose.waitUntil(10_000) { compose.onAllNodes(printButton and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("spool-chip-1").performScrollTo().performClick()
        compose.waitForIdle()
        assertEquals(1, filamentReads)

        // Update in place to rev-2 (same model path, same PLA material; slot 1 still physically in AMS).
        revision = "rev-2"
        compose.runOnUiThread { state.show(projectFor("rev-2")) }
        compose.waitUntil(10_000) { filamentReads >= 2 }
        compose.waitUntil(10_000) { synchronized(cachedAfterRev2) { cachedAfterRev2.isNotEmpty() } }
        compose.waitUntil(10_000) { compose.onAllNodes(printButton and isEnabled()).fetchSemanticsNodes().isNotEmpty() }

        // Never momentarily sent rev-1's slot 1 or rev-1's fine/strong recipe after switching to rev-2.
        val rev2Calls = synchronized(cachedAfterRev2) { cachedAfterRev2.toList() }
        assertTrue("rev-2 never sent earlier slot 1: $rev2Calls", rev2Calls.all { it["filament"]?.jsonObject?.slot == 5 })
        assertTrue("rev-2 adopted new standard/standard recipe: $rev2Calls",
            rev2Calls.all { it["quality"]?.jsonPrimitive?.content == "standard" && it["strength"]?.jsonPrimitive?.content == "standard" })

        // Print sends rev-2's exact sliceSha256, designId, and lighter spool slot 5 with 0 POST /estimate.
        compose.onNode(printButton).performClick()
        compose.waitUntil(5_000) { transport.paths.any { it.endsWith("/$PROJECT/print") } }
        val printBody = WireJson.parseToJsonElement(
            String(synchronized(transport.calls) { transport.calls.single { it.url.endsWith("/$PROJECT/print") } }.body!!),
        ).jsonObject
        assertEquals(shaRev2, printBody["sliceSha256"]!!.jsonPrimitive.content)
        assertEquals("rev-2", printBody["designId"]!!.jsonPrimitive.content)
        assertEquals(5, printBody["filament"]!!.jsonObject.slot)
        assertEquals(0, transport.paths.count { it.endsWith("/$PROJECT/estimate") })
    }

    /** The computer sliced a design this phone hasn't heard of: the sheet reads the project, then previews that design. */
    @Test fun aSliceOfANewerDesignBringsTheProjectUpToDateWithProjectsPresent() {
        val computer = DesignComputer("one").openPrint()
        computer.design = "two"
        computer.slicedAs = "two"
        tapSlice()
        compose.waitUntil(10_000) { state.projects.value.first { it.id == PROJECT }.current?.designId == "two" }
        computer.waitForPreview(2)
        assertEquals("two", state.projects.value.first { it.id == PROJECT }.current?.designId)
        assertEquals("two", computer.print()["designId"]!!.jsonPrimitive.content)
    }

    @Test fun aMismatchedDesignStaysBlockedAfterOneReloadWithProjectsPresent() {
        val computer = DesignComputer("one", slicedAs = "from-the-slice").openPrint()
        tapSlice()
        compose.waitUntil(10_000) {
            compose.onAllNodesWithText("The model changed. Reopen Print and review it.").fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithTag("slice-to-print").assertIsNotEnabled()
        assertEquals(0, computer.asked("print"))
        assertEquals("read once, not over and over", 1, computer.transport.paths.count { it == "GET /v1/objects/$PROJECT" })
    }

    @Test fun anOlderComputerIsNotSentADesignWithProjectsPresent() {
        val computer = DesignComputer(null).openPrint()
        computer.waitForPreview(1)
        assertNull(computer.print()["designId"])
    }

    /** "I checked" was about the design it was ticked for. */
    @Test fun iCheckedStartsOverForAnotherDesignOfTheSamePlateWithProjectsPresent() {
        val computer = DesignComputer("one", extra = ",\"print\":{\"bundleId\":\"b\",\"uncertain\":true}").openPrint()
        val box = androidx.compose.ui.test.isToggleable()
        tapSlice()
        compose.waitUntil(10_000) { computer.asked("estimate") == 1 }
        compose.onNode(printButton).assertIsNotEnabled()
        compose.onNode(box).performScrollTo().performClick()
        compose.waitUntil(10_000) { compose.onAllNodes(printButton and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
        computer.become("two")
        compose.onNode(box).performScrollTo().assertIsOff()
        tapSlice()
        compose.waitUntil(10_000) { computer.asked("estimate") == 2 }
        compose.onNode(printButton).assertIsNotEnabled()
        compose.onNode(box).performScrollTo().performClick()
        compose.waitUntil(10_000) { compose.onAllNodes(printButton and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
        assertEquals("two", computer.print()["designId"]!!.jsonPrimitive.content)
    }

    @Test fun printSheetNeverAutoSlicesShowsConciseChipsFullHeaderCopiesDefaultAndRetainsPreviewOnColorSwap() {
        val estimates = mutableListOf<JsonObject>()
        val h3cSpools = listOf(
            mapOf("slot" to 28, "colour" to "#111111", "material" to "PLA", "name" to "Black PLA Basic", "filamentId" to "GFA00",
                "destinationId" to H3C, "label" to "AMS-3H 1 · 0.4 mm Standard", "feed" to "ams", "suggested" to true),
            mapOf("slot" to 34, "colour" to "#FF88CC80", "material" to "PETG", "name" to "Translucent Pink PETG", "filamentId" to "GFG02",
                "destinationId" to H3C, "label" to "AMS-3H 7 · 0.4 mm High Flow", "feed" to "ams", "opacity" to "translucent"),
            mapOf("slot" to 248, "colour" to "#00000000", "material" to "PETG", "name" to "Clear PETG", "filamentId" to "GFG00",
                "destinationId" to H3C, "label" to "8-Ext", "feed" to "external", "opacity" to "clear"),
        )
        val transport = SuspendingTransport { request ->
            when (request.url.substringAfter(":9077")) {
                "/v1/objects/$PROJECT/filaments" -> json(200, mapOf("filaments" to h3cSpools))
                "/v1/objects/$PROJECT/colour-mapping" -> json(200, mapOf("filaments" to emptyList<Any>(), "trays" to emptyList<Any>()))
                "/v1/objects/$PROJECT/estimate" -> {
                    synchronized(estimates) { estimates.add(WireJson.parseToJsonElement(String(request.body!!)).jsonObject) }
                    json(200, printerSelection("print", "estimate") + ("destinationId" to H3C))
                }
                else -> json(404, mapOf("error" to "not-found"))
            }
        }
        useCompanion(transport)
        state.capabilities.value = setOf("printCopies")
        state.projects.value = listOf(stl(PROJECT, "Bracket", ",\"printerDestinationId\":\"$H3C\""))
        state.catalog.value = PrinterCatalog(listOf(PrinterDestination(H3C, "H3C", backend = "bambu-printer-mcp", state = "ready",
            capabilities = PrinterDestination.Capabilities(filaments = "ams", quality = true, strength = true, copies = true))), H3C)
        compose.setContent { WithApp { PrintSheetScreen(PROJECT, close = {}, printing = {}) } }
        compose.waitUntil(10_000) { compose.onAllNodesWithTag("spool-chip-28").fetchSemanticsNodes().isNotEmpty() }
        compose.mainClock.advanceTimeBy(1_500)
        compose.waitForIdle()
        assertEquals("0 auto-slices on open", 0, synchronized(estimates) { estimates.size })

        // Copies defaults to 1, never "Printer setting" or "From printer profile".
        compose.onNodeWithTag("copies-value").performScrollTo().assertTextEquals("1")
        compose.onAllNodesWithText("Printer setting").assertCountEquals(0)
        compose.onAllNodesWithText("From printer profile").assertCountEquals(0)

        // Concise chip captions under circles ("1 · PLA", "7 · PETG", "8-Ext · PETG"), full nozzle label in wide header.
        compose.onNodeWithTag("selected-spool-header").performScrollTo().assertTextContains("AMS-3H 1 · 0.4 mm Standard", substring = true)
        compose.onNodeWithText("1 · PLA").assertExists()
        compose.onNodeWithText("7 · PETG").assertExists()
        compose.onNodeWithText("8-Ext · PETG").assertExists()

        // Tapping through spools triggers 0 estimates while updating header and live preview colours immediately.
        compose.onNodeWithTag("spool-chip-34").performScrollTo().performClick()
        compose.onNodeWithTag("selected-spool-header").performScrollTo().assertTextContains("AMS-3H 7 · 0.4 mm High Flow", substring = true)
        compose.onNodeWithTag("spool-chip-248").performScrollTo().performClick()
        compose.onNodeWithTag("live-preview-colours").performScrollTo().assertTextContains("clear", substring = true)
        compose.mainClock.advanceTimeBy(1_500)
        compose.waitForIdle()
        assertEquals("0 auto-slices after tapping colors", 0, synchronized(estimates) { estimates.size })

        // Explicit Slice to Print runs 1 estimate and switches primary action to Print on H3C.
        tapSlice()
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("print-submit") and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
        assertEquals(1, synchronized(estimates) { estimates.size })
        compose.onNodeWithTag("print-submit").assertTextContains("Print on H3C", substring = true)

        // Tapping another spool afterwards retains the preview with live tint and switches back to Slice to Print with 0 auto-slices.
        compose.onNodeWithTag("spool-chip-34").performScrollTo().performClick()
        compose.onNodeWithTag("slice-to-print").assertIsEnabled()
        compose.onAllNodesWithTag("live-preview-tint").onFirst().assertExists()
        compose.mainClock.advanceTimeBy(1_500)
        compose.waitForIdle()
        assertEquals("still 1 estimate until Slice to Print is tapped again", 1, synchronized(estimates) { estimates.size })
    }

    @Test fun activePassShowsCancelPassDisplaysCancelledStatusAndAllowsDeleting() {
        val pid = "a1b2c3d4-0000-4000-8000-000000000010"
        val runningJson = """{"id":"$pid","title":"Clip","instructions":"A clip","state":"touching-up","createdAtMs":1,"updatedAtMs":2,
            "current":{"model":"current/part.stl","renders":[]},
            "passes":[{"startedAtMs":1,"stages":[{"id":"working","words":"Designing it","startedAtMs":1}]}]}"""
        val cancelledJson = """{"id":"$pid","title":"Clip","instructions":"A clip","state":"ready","createdAtMs":1,"updatedAtMs":3,
            "current":{"model":"current/part.stl","renders":[]},
            "passes":[{"startedAtMs":1,"endedAtMs":2,"status":"cancelled","words":"Cancelled"}]}"""
        val seen = mutableListOf<String>()
        val transport = FakeTransport { req, _ ->
            val path = req.url.substringAfter(":9077")
            seen += "${req.method} $path"
            when {
                req.method == "POST" && path == "/v1/objects/$pid/cancel-pass" -> HttpReply(200, """{"object":$cancelledJson}""".toByteArray())
                req.method == "DELETE" && path == "/v1/objects/$pid" -> HttpReply(200, """{"deleted":true}""".toByteArray())
                req.method == "GET" && path == "/v1/objects/$pid" -> HttpReply(200, """{"object":$runningJson}""".toByteArray())
                else -> json(404, mapOf("error" to "not-found"))
            }
        }
        useCompanion(transport)
        state.link.value = com.scantomake.counterpart.api.MacLink.Connected
        val running = requireNotNull(Project.decode(WireJson.parseToJsonElement(runningJson).jsonObject))
        state.projects.value = listOf(running)
        var wentBack = false
        compose.setContent { WithApp { com.scantomake.counterpart.ui.ProjectScreen(pid, back = { wentBack = true }, print = {}, printing = {}, scan = {}) } }
        compose.waitUntil(5_000) { compose.onAllNodesWithTag("cancel-pass").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("cancel-pass").performScrollTo().assertIsEnabled().performClick()
        compose.onNodeWithText("Cancel this pass?").assertIsDisplayed()
        compose.onNodeWithTag("confirm-cancel-pass").performClick()
        compose.waitUntil(5_000) { compose.onAllNodesWithTag("pass-cancelled").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("pass-cancelled").assertTextContains("Cancelled", substring = true)
        assertTrue("POST /v1/objects/$pid/cancel-pass" in seen)

        // Put back into active touching-up state and verify Delete Project works without being blocked.
        state.projects.value = listOf(running)
        compose.waitUntil(5_000) { compose.onAllNodesWithTag("cancel-pass").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithContentDescription("More").performClick()
        compose.onNodeWithText("Delete Project").assertIsEnabled().performClick()
        compose.onNodeWithText("This stops the active pass", substring = true).assertIsDisplayed()
        compose.onNodeWithText("Delete").performClick()
        compose.waitUntil(5_000) { wentBack }
        assertTrue("DELETE /v1/objects/$pid" in seen)
    }

    @Test fun printTogetherScreenAllowsThreeMfAndRepeatedCopies() {
        val threeMfId = "e0000000-0000-4000-8000-000000000055"
        val plateId = "f0000000-0000-4000-8000-000000000066"
        val threeMf = requireNotNull(Project.decode(WireJson.parseToJsonElement(
            """{"id":"$threeMfId","title":"Bracket","state":"ready","createdAtMs":1,"updatedAtMs":9,
               "current":{"model":"current/bracket.3mf","renders":[]}}"""
        ).jsonObject))
        val h3c = PrinterDestination("h3c", "H3C", state = "ready", capabilities = PrinterDestination.Capabilities(plateLayout = true, plateFilamentLimit = 4))
        var sentBody: String? = null
        val transport = FakeTransport { req, _ ->
            sentBody = req.body?.decodeToString()
            HttpReply(201, """{"object":{"id":"$plateId","title":"Bracket plate","state":"ready","createdAtMs":10,"updatedAtMs":10,
                "current":{"model":"current/plate.3mf","renders":[]}}}""".toByteArray())
        }
        useCompanion(transport)
        state.catalog.value = PrinterCatalog(listOf(h3c), h3c.id)
        state.projects.value = listOf(threeMf)
        var created: Project? = null
        val start = com.scantomake.counterpart.api.PlatePlan.start(threeMf, h3c, listOf(threeMf))
        compose.setContent { WithApp { com.scantomake.counterpart.ui.PrintTogetherScreen(start) { created = it } } }
        compose.onNodeWithTag("create-plate").assertIsNotEnabled()
        compose.onNodeWithTag("plate-inc-$threeMfId").performScrollTo().performClick()
        compose.onNodeWithTag("plate-count-$threeMfId", useUnmergedTree = true).assertTextEquals("2×")
        compose.onNodeWithTag("plate-summary").assertTextEquals("2 selected · 2 colors")
        compose.onNodeWithTag("create-plate").assertIsEnabled().performClick()
        compose.waitUntil(5_000) { created != null }
        assertEquals(plateId, created?.id)
        assertEquals(
            """{"destinationId":"h3c","items":[{"id":"$threeMfId","updatedAtMs":9,"filament":1},{"id":"$threeMfId","updatedAtMs":9,"filament":2}]}""",
            sentBody,
        )
    }

    private fun asciiTriangleStl(): ByteArray = """
        solid tri
        facet normal 0 0 1
          outer loop
            vertex 0 0 0
            vertex 10 0 0
            vertex 0 10 0
          endloop
        endfacet
        endsolid tri
    """.trimIndent().toByteArray()

    @Test fun printSheetSendsExplicitCopiesOneOnEstimateAndPrintAndRendersInstant3dColorPreviewBeforeSlicing() {
        val estimates = mutableListOf<JsonObject>()
        val prints = mutableListOf<JsonObject>()
        val stlBytes = asciiTriangleStl()
        val h3cSpools = listOf(
            mapOf("slot" to 28, "colour" to "#22AA44", "material" to "PLA", "name" to "Green PLA", "filamentId" to "GFA00",
                "destinationId" to H3C, "label" to "AMS-3H 1 · 0.4 mm Standard", "feed" to "ams", "suggested" to true),
            mapOf("slot" to 34, "colour" to "#FF44AA80", "material" to "PETG", "name" to "Translucent Pink PETG", "filamentId" to "GFG02",
                "destinationId" to H3C, "label" to "AMS-3H 7 · 0.4 mm High Flow", "feed" to "ams", "opacity" to "translucent"),
            mapOf("slot" to 248, "colour" to "#00000000", "material" to "PETG", "name" to "Clear PETG", "filamentId" to "GFG00",
                "destinationId" to H3C, "label" to "8-Ext", "feed" to "external", "opacity" to "clear"),
        )
        val transport = SuspendingTransport { request ->
            when (request.url.substringAfter(":9077")) {
                "/v1/objects/$PROJECT/model.stl" -> HttpReply(200, stlBytes)
                "/v1/objects/$PROJECT/filaments" -> json(200, mapOf("filaments" to h3cSpools))
                "/v1/objects/$PROJECT/colour-mapping" -> json(200, mapOf("filaments" to emptyList<Any>(), "trays" to emptyList<Any>()))
                "/v1/objects/$PROJECT/estimate" -> {
                    synchronized(estimates) { estimates.add(WireJson.parseToJsonElement(String(request.body!!)).jsonObject) }
                    json(200, printerSelection("print", "estimate") + ("destinationId" to H3C))
                }
                "/v1/objects/$PROJECT/print" -> {
                    synchronized(prints) { prints.add(WireJson.parseToJsonElement(String(request.body!!)).jsonObject) }
                    objectReply(stl(PROJECT, "Bracket", state = "printing"))
                }
                else -> json(404, mapOf("error" to "not-found"))
            }
        }
        useCompanion(transport)
        state.capabilities.value = setOf("printCopies")
        state.projects.value = listOf(stl(PROJECT, "Bracket", ",\"printerDestinationId\":\"$H3C\""))
        state.catalog.value = PrinterCatalog(listOf(PrinterDestination(H3C, "H3C", backend = "bambu-printer-mcp", state = "ready",
            capabilities = PrinterDestination.Capabilities(filaments = "ams", quality = true, strength = true, copies = true))), H3C)
        compose.setContent { WithApp { PrintSheetScreen(PROJECT, close = {}, printing = {}) } }

        // Instant 3D Color Preview loads local STL mesh and tints immediately with 0 estimates!
        compose.waitUntil(10_000) { compose.onAllNodesWithTag("print-3d-mesh").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("print-color-preview").assert(hasStateDescription("#22AA44·opaque"))
        assertEquals("0 auto-slices on open with 3D preview", 0, synchronized(estimates) { estimates.size })

        // Switching to translucent pink and clear updates the 3D mesh tint instantaneously with 0 slices.
        compose.onNodeWithTag("spool-chip-34").performScrollTo().performClick()
        compose.onNodeWithTag("print-color-preview").assert(hasStateDescription("#FF44AA·translucent"))
        compose.onNodeWithTag("spool-chip-248").performScrollTo().performClick()
        compose.onNodeWithTag("print-color-preview").assert(hasStateDescription("#DCE6F2·clear"))
        assertEquals("still 0 slices after live 3D color swaps", 0, synchronized(estimates) { estimates.size })

        // Explicit Slice to Print & Print BOTH send copies = 1 explicitly even though Copies was untouched at 1.
        tapSlice()
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("print-submit") and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
        assertEquals(JsonPrimitive(1), synchronized(estimates) { estimates.single()["copies"] })

        compose.onNodeWithTag("print-submit").performClick()
        compose.waitUntil(10_000) { synchronized(prints) { prints.isNotEmpty() } }
        assertEquals(JsonPrimitive(1), synchronized(prints) { prints.single()["copies"] })
    }

    @Test fun scannedSlotPresetPickerRequestsTheSlotsPrinterCatalog() {
        val target = "workshop-secondary"
        val transport = FakeTransport { _, _ -> json(200, mapOf("presets" to emptyList<Any>())) }
        useCompanion(transport)
        val scan = CompanionClient.PhotoScan(com.scantomake.counterpart.api.SpareFilamentForm(material = "PLA"),
            emptyList(), "high")
        compose.setContent { WithApp {
            com.scantomake.counterpart.ui.ScannedSlotEditor(scan, 0, cancel = {}, destinationId = target) {}
        } }
        compose.onNodeWithText("Start from Slicer Preset").performClick()
        compose.waitUntil(5_000) { transport.paths.isNotEmpty() }
        assertEquals(listOf("/v1/filaments/presets?destinationId=$target"), transport.paths.map { it.substringAfter(":9077") })
    }

    @Test fun printerSettingsSurfacesMismatchUnconfirmedAndThrownSlotDeclarationErrors() {
        val spoolId = "b30336b0-0000-4000-a000-000000000099"
        val printer = PrinterDestination(H3C, "H3C", backend = "bambu-printer-mcp", state = "ready",
            capabilities = PrinterDestination.Capabilities(filaments = "ams"))
        var slotReply: HttpReply = HttpReply(200, """{"result":{"status":"mismatch","message":"Printer reported PLA instead of PETG."},"spools":{"filaments":[]}}""".toByteArray())
        val transport = FakeTransport { request, _ ->
            val path = request.url.substringAfter(":9077")
            when {
                path == "/v1/objects/printers/$H3C/route" -> HttpReply(200, """{"route":null}""".toByteArray())
                path == "/v1/objects/printers/$H3C/filaments" -> HttpReply(200, """{"filaments":[]}""".toByteArray())
                path == "/v1/filaments" -> HttpReply(200, """{"spools":[{"id":"$spoolId","material":"PETG","colour":"#1188CC","name":"Blue PETG"}]}""".toByteArray())
                path == "/v1/objects/printers/$H3C/slot" -> slotReply
                else -> json(404, mapOf("error" to "not-found"))
            }
        }
        useCompanion(transport)
        state.capabilities.value = setOf("filamentLibrary")
        compose.setContent { WithApp { com.scantomake.counterpart.ui.PrinterSettingsControls(printer, state) } }

        compose.onNodeWithText("Show Loaded Spools").performClick()
        compose.waitUntil(5_000) { compose.onAllNodesWithText("Assign Non-RFID Spool").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Assign Non-RFID Spool").performClick()
        compose.waitUntil(5_000) { compose.onAllNodesWithText("External spool").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("External spool").performClick()
        compose.onNodeWithText("Choose a profile").performClick()
        compose.onNodeWithText("Blue PETG", substring = true).performClick()

        // Mismatch result surfaces message as an error, never "Slot updated."
        compose.onNodeWithText("Assign to Slot").performClick()
        compose.waitUntil(5_000) { compose.onAllNodesWithTag("slot-error").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("slot-error").assertTextEquals("Printer reported PLA instead of PETG.")
        compose.onAllNodesWithTag("slot-status").assertCountEquals(0)

        // Thrown companion error (HTTP 409) surfaces message as an error, never swallowed.
        slotReply = json(409, mapOf("error" to mapOf("code" to "conflict", "message" to "Slot write was unconfirmed by printer.")))
        compose.onNodeWithText("Assign to Slot").performClick()
        compose.waitUntil(5_000) { compose.onAllNodes(hasTestTag("slot-error") and hasText("Slot write was unconfirmed by printer.")).fetchSemanticsNodes().isNotEmpty() }
        compose.onAllNodesWithTag("slot-status").assertCountEquals(0)

        // Confirmed "applied" status shows "Slot updated." and clears error.
        slotReply = HttpReply(200, """{"result":{"status":"applied"},"spools":{"filaments":[]}}""".toByteArray())
        compose.onNodeWithText("Assign to Slot").performClick()
        compose.waitUntil(5_000) { compose.onAllNodesWithTag("slot-status").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("slot-status").assertTextEquals("Slot updated.")
        compose.onAllNodesWithTag("slot-error").assertCountEquals(0)
    }

    @Test fun printConfirmationCardShowsResumeWhenPausedCountdownTimerAndExpiredLock() {
        val pid = "e1000000-0000-4000-8000-000000000001"
        val futureMs = System.currentTimeMillis() + 60_000
        val pausedJson = """{"id":"$pid","title":"Bracket","state":"printing","createdAtMs":1,"updatedAtMs":2,
            "print":{"live":{"state":"paused","problems":[]}},
            "printConfirmation":{"id":"c-pause","message":"Are magnets in place?","expiresAtMs":$futureMs,"supported":true,
              "fields":[
                {"name":"checked","title":"Magnets seated","type":"boolean","default":true},
                {"name":"speed","title":"Speed","type":"string","enum":["a","b"],"enumNames":["Slow","Fast"],"default":"b"}
              ]}}"""
        val paused = requireNotNull(Project.decode(WireJson.parseToJsonElement(pausedJson).jsonObject))
        var sentBody: String? = null
        useCompanion(FakeTransport { req, _ ->
            if (req.method == "POST") sentBody = req.body?.decodeToString()
            HttpReply(200, """{"object":$pausedJson}""".toByteArray())
        })
        state.link.value = com.scantomake.counterpart.api.MacLink.Connected
        state.projects.value = listOf(paused)
        compose.setContent { WithApp { com.scantomake.counterpart.ui.ProjectScreen(pid, back = {}, print = {}, printing = {}, scan = {}) } }
        compose.onNodeWithTag("print-confirmation-timer").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("Resume").performScrollTo().assertIsEnabled()
        compose.onNodeWithText("Cancel Resume").performScrollTo().assertIsEnabled()
        // Boolean switches intentionally start unchecked (initialValue=false); enum default ("b") is respected.
        compose.onNodeWithText("Resume").performClick()
        compose.waitUntil(5_000) { sentBody != null }
        assertTrue("expected checked=false in $sentBody", sentBody!!.contains("\"checked\":false"))
        assertTrue("expected speed=b in $sentBody", sentBody!!.contains("\"speed\":\"b\""))

        // Expired confirmation locks action buttons and shows expired message.
        val expiredJson = """{"id":"$pid","title":"Bracket","state":"printing","createdAtMs":1,"updatedAtMs":3,
            "print":{"live":{"state":"paused","problems":[]}},
            "printConfirmation":{"id":"c-exp","message":"Expired prompt","expiresAtMs":1,"supported":true,"fields":[]}}"""
        state.projects.value = listOf(requireNotNull(Project.decode(WireJson.parseToJsonElement(expiredJson).jsonObject)))
        compose.waitUntil(5_000) { compose.onAllNodesWithTag("print-confirmation-expired").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Resume").assertIsNotEnabled()
        compose.onNodeWithText("Cancel Resume").assertIsNotEnabled()
    }

    @Test fun projectScreenGuardsSendChangesWhenAwaySupportsRenameAndPrefillsNeedsChanges() {
        val pid = "e2000000-0000-4000-8000-000000000002"
        val printedJson = """{"id":"$pid","title":"Mount","state":"printed","createdAtMs":1,"updatedAtMs":2,
            "current":{"model":"current/mount.stl","renders":[]},
            "print":{"monitor":{"phase":"done","endState":"done","endedAt":"2026-01-01T00:00:00Z"}},
            "settings":{"status":"printed"}}"""
        val seen = mutableListOf<Pair<String, String?>>()
        useCompanion(FakeTransport { req, _ ->
            val path = req.url.substringAfter(":9077")
            seen += "${req.method} $path" to req.body?.decodeToString()
            HttpReply(200, """{"object":$printedJson}""".toByteArray())
        })
        state.link.value = com.scantomake.counterpart.api.MacLink.Connected
        state.capabilities.value = setOf("projectSettings", "projectRename")
        state.projects.value = listOf(requireNotNull(Project.decode(WireJson.parseToJsonElement(printedJson).jsonObject)))
        compose.setContent { WithApp { com.scantomake.counterpart.ui.ProjectScreen(pid, back = {}, print = {}, printing = {}, scan = {}) } }

        // Needs Changes prefills "After printing: " into the change composer.
        compose.onNodeWithText("Needs Changes").performScrollTo().performClick()
        compose.waitUntil(5_000) { compose.onAllNodesWithText("After printing: ", substring = true).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Send Changes").performScrollTo().assertIsEnabled()

        // When Mac is away, Send Changes is disabled.
        state.link.value = com.scantomake.counterpart.api.MacLink.NotAnswering
        compose.waitForIdle()
        compose.onNodeWithText("Send Changes").assertIsNotEnabled()

        // Rename dialog sends PATCH /v1/objects/$pid/settings with new title.
        state.link.value = com.scantomake.counterpart.api.MacLink.Connected
        compose.onNodeWithContentDescription("More").performClick()
        compose.onNodeWithText("Rename Project…").performClick()
        compose.onNodeWithTag("rename-project-field").performTextClearance()
        compose.onNodeWithTag("rename-project-field").performTextInput("Wall Hook")
        compose.onNodeWithTag("confirm-rename-project").performClick()
        compose.waitUntil(5_000) { seen.any { it.first == "PATCH /v1/objects/$pid/settings" && it.second?.contains("Wall Hook") == true } }
    }

    @Test fun filamentLibraryGatesPresetsTracksSolidColourAcrossClearAndHidesOpaqueBadge() {
        val opaqueSpool = mapOf("id" to "s1", "material" to "PLA", "colour" to "#112233", "name" to "Navy PLA", "opacity" to "opaque")
        val translucentSpool = mapOf("id" to "s2", "material" to "PETG", "colour" to "#1188CC80", "name" to "Sea Glass", "opacity" to "translucent")
        useCompanion(FakeTransport { req, _ ->
            val path = req.url.substringAfter(":9077")
            when {
                path == "/v1/filaments" -> json(200, mapOf("spools" to listOf(opaqueSpool, translucentSpool)))
                path.startsWith("/v1/filaments/presets") -> json(200, mapOf("presets" to emptyList<Any>()))
                else -> json(404, mapOf("error" to "not-found"))
            }
        })
        state.capabilities.value = setOf("filamentLibrary")
        compose.setContent { WithApp { com.scantomake.counterpart.ui.FilamentLibraryScreen(back = {}) } }
        compose.waitUntil(5_000) { compose.onAllNodesWithText("Navy PLA").fetchSemanticsNodes().isNotEmpty() }

        // Opaque badge is hidden on opaque spools while Translucent badge still renders.
        compose.onAllNodesWithText("Opaque").assertCountEquals(0)
        compose.onNodeWithText("Translucent").assertExists()

        // Without filamentPresets capability, Import from Slicer is hidden.
        compose.onAllNodesWithText("Import from Slicer").assertCountEquals(0)

        // Switching Opaque -> Clear -> Opaque remembers solid colour instead of snapping to #000000.
        compose.onNodeWithContentDescription("Edit Navy PLA").performClick()
        compose.onNodeWithText("Clear").performScrollTo().performClick()
        compose.onNodeWithText("#00000000").assertExists()
        compose.onNodeWithText("Opaque").performScrollTo().performClick()
        compose.onNodeWithText("#112233").assertExists()
    }

    @Test fun addPrinterScreenLookAgainRefreshesDiscoveryAndSettingsShowsVersionName() {
        var discoverCalls = 0
        useCompanion(FakeTransport { req, _ ->
            val path = req.url.substringAfter(":9077")
            when {
                path == "/v1/printers/setup/options" -> json(200, mapOf("types" to emptyList<Any>()))
                path == "/v1/printers/setup/discover" -> {
                    discoverCalls++
                    json(200, mapOf("found" to emptyList<Any>()))
                }
                else -> json(200, emptyMap<String, Any>())
            }
        })
        compose.setContent { WithApp { com.scantomake.counterpart.ui.AddPrinterScreen(back = {}, added = {}) } }
        compose.waitUntil(5_000) { discoverCalls >= 1 }
        compose.onNodeWithTag("add-printer-look-again").performScrollTo().assertIsEnabled().performClick()
        compose.waitUntil(5_000) { discoverCalls >= 2 }
    }

    @Test fun settingsShowsBuildConfigVersionAndMilestoneSaveErrors() {
        useCompanion(FakeTransport { req, _ ->
            val path = req.url.substringAfter(":9077")
            when {
                req.method == "PATCH" && path == "/v1/settings" -> json(409, mapOf("error" to mapOf("code" to "conflict", "message" to "Could not save milestones.")))
                else -> json(200, mapOf("settings" to mapOf("milestones" to "off", "ai" to mapOf("configured" to true))))
            }
        })
        state.link.value = com.scantomake.counterpart.api.MacLink.Connected
        compose.setContent { WithApp { com.scantomake.counterpart.ui.SettingsScreen(back = {}, pairAgain = {}, openPrinters = {}) } }
        compose.onNodeWithText("Counterpart for Android ${BuildConfig.VERSION_NAME}", substring = true).performScrollTo().assertExists()
        compose.onNodeWithText("Halfway").performScrollTo().performClick()
        compose.waitUntil(5_000) { compose.onAllNodesWithText("Could not save milestones.").fetchSemanticsNodes().isNotEmpty() }
    }
}
