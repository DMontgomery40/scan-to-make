package com.scantomake.counterpart.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.scantomake.counterpart.api.CompanionException
import com.scantomake.counterpart.api.MaterialLabReply
import com.scantomake.counterpart.api.buildLabSetupPayload
import com.scantomake.counterpart.api.initialLabSetup
import com.scantomake.counterpart.api.labAskRequest
import com.scantomake.counterpart.api.labFeedsRequest
import com.scantomake.counterpart.api.labLinkRequest
import com.scantomake.counterpart.api.labRecordRequest
import com.scantomake.counterpart.api.labRenewRequest
import com.scantomake.counterpart.api.labUnlinkRequest
import com.scantomake.counterpart.api.matchingLabSpecimens
import com.scantomake.counterpart.app.Counterpart
import com.scantomake.counterpart.core.jsonOf
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

@Composable
private fun LabPicker(title: String, options: List<Pair<String, String>>, value: String?, enabled: Boolean, choose: (String) -> Unit) {
    var open by remember { mutableStateOf(false) }
    Column {
        Text(title, color = Palette.secondary, fontSize = 13.sp)
        OutlinedButton({ open = true }, Modifier.fillMaxWidth(), enabled = enabled && options.isNotEmpty()) {
            Text(options.firstOrNull { it.first == value }?.second ?: "Choose…")
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            options.forEach { (id, label) ->
                DropdownMenuItem(text = { Text(label) }, onClick = { open = false; choose(id) })
            }
        }
    }
}

private data class AskedContext(
    val question: String,
    val destinationId: String,
    val printerToken: String,
    val token: String?,
)

@Composable
internal fun MaterialLabScreen(initialDestinationId: String? = null, back: () -> Unit) {
    val scope = rememberCoroutineScope()
    var lab by remember { mutableStateOf<MaterialLabReply?>(null) }
    var token by remember { mutableStateOf<String?>(null) }
    var second by remember { mutableStateOf<String?>(null) }
    var testId by remember { mutableStateOf<String?>(null) }
    var question by remember { mutableStateOf("") }
    var asked by remember { mutableStateOf<AskedContext?>(null) }
    var clarification by remember { mutableStateOf("") }
    var openCalculation by remember { mutableStateOf<Int?>(null) }
    var showTools by remember { mutableStateOf(false) }
    var toolName by remember { mutableStateOf("") }
    var diameter by remember { mutableStateOf("") }
    var availability by remember { mutableStateOf("spare") }
    val toolSize = diameter.replace(',', '.').toDoubleOrNull()
    var source by remember { mutableStateOf("") }
    var conditions by remember { mutableStateOf("") }
    var readings by remember { mutableStateOf("") }
    var setup by remember { mutableStateOf<Map<String, String>>(emptyMap()) }
    var showSetup by remember { mutableStateOf(false) }
    var selectedProjectId by remember { mutableStateOf<String?>(null) }
    var loadedFeeds by remember { mutableStateOf<List<MaterialLabReply.Feed>?>(null) }
    var confirmRenew by remember { mutableStateOf(false) }
    var removing by remember { mutableStateOf<String?>(null) }
    var expanded by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var problem by remember { mutableStateOf<String?>(null) }
    var message by remember { mutableStateOf<String?>(null) }
    val test = lab?.tests?.find { it.id == testId }
    val spool = lab?.spools?.find { it.token == token }
    val activeAnswer = lab?.answer?.takeIf {
        val ctx = asked
        ctx != null && ctx.question.isNotBlank() && ctx.question == question &&
            ctx.destinationId == lab?.destinationId && ctx.printerToken == lab?.printerToken &&
            ctx.token == token
    }
    val matchingSpecimens = matchingLabSpecimens(lab?.specimens.orEmpty(), token, test, second)
    val selectedSpecimen = matchingSpecimens.find { it.projectId == selectedProjectId }
    fun clearEntry(nextTest: MaterialLabReply.Specimen? = test) {
        readings = ""; conditions = ""; selectedProjectId = null
        setup = initialLabSetup(nextTest)
        problem = null; message = null
    }
    fun request(
        action: String,
        destination: String? = lab?.destinationId ?: initialDestinationId,
        enabled: Boolean? = null,
        id: String? = null,
        reply: String? = null,
        feedToken: String? = null,
    ) {
        if (busy) return
        val dest = destination ?: lab?.destinationId
        val printer = lab?.printerToken
        val args = when (action) {
            "ask" -> {
                if (dest == null || printer == null || question.isBlank()) return
                val trimmedReply = reply?.trim()?.takeIf { it.isNotEmpty() }
                val followUpText = if (trimmedReply != null) activeAnswer?.followUp else null
                val priorHistory = if (trimmedReply != null && !followUpText.isNullOrEmpty()) {
                    activeAnswer?.history.orEmpty()
                } else emptyList()
                labAskRequest(
                    destinationId = dest,
                    printerToken = printer,
                    question = question,
                    token = token,
                    followUp = followUpText,
                    reply = trimmedReply,
                    history = priorHistory,
                )
            }
            "feeds" -> {
                if (dest == null || printer == null) return
                labFeedsRequest(dest, printer)
            }
            "link" -> {
                val t = token ?: return
                val f = feedToken ?: return
                if (dest == null || printer == null) return
                labLinkRequest(dest, printer, t, f)
            }
            "unlink" -> {
                val t = token ?: return
                if (dest == null || printer == null) return
                labUnlinkRequest(dest, printer, t)
            }
            "renew" -> {
                val t = token ?: return
                if (dest == null || printer == null) return
                labRenewRequest(dest, printer, t)
            }
            "record" -> {
                val t = token ?: return
                val tid = testId ?: return
                if (dest == null) return
                labRecordRequest(
                    destinationId = dest,
                    token = t,
                    testId = tid,
                    partnerToken = second.takeIf { test?.paired == true },
                    source = source,
                    conditions = conditions,
                    readings = readings,
                    setup = buildLabSetupPayload(test, setup),
                    projectId = selectedSpecimen?.projectId,
                )
            }
            else -> {
                val select = action == "project"
                jsonOf(
                    "printerToken" to printer.takeIf { action == "addTool" || action == "removeTool" },
                    "label" to toolName.trim().takeIf { action == "addTool" },
                    "diameterMm" to toolSize.takeIf { action == "addTool" },
                    "availability" to availability.takeIf { action == "addTool" },
                    "action" to action, "destinationId" to destination, "enabled" to enabled, "id" to id,
                    "token" to token.takeIf { select },
                    "partnerToken" to second.takeIf { select && test?.paired == true },
                    "test" to testId.takeIf { select },
                )
            }
        }
        busy = true; problem = null; message = null
        scope.launch {
            try {
                val previous = lab
                val result = Counterpart.instance.companion.materialLab(args)
                val printerChanged = result.destinationId != previous?.destinationId || result.printerToken != previous?.printerToken
                if (action == "addTool" || result.printerToken != previous?.printerToken) {
                    toolName = ""; diameter = ""; availability = "spare"
                }
                val firstLoad = previous == null
                lab = result
                openCalculation = null; clarification = ""

                val previousToken = token
                var selectionChanged = printerChanged
                val resolvedToken = if (result.spools.any { it.token == token }) token else result.spools.firstOrNull()?.token
                if (resolvedToken != token) {
                    token = resolvedToken
                    second = result.spools.firstOrNull { it.token != token }?.token
                    selectionChanged = true
                } else {
                    val resolvedSecond = if (result.spools.any { it.token == second && it.token != token }) second
                        else result.spools.firstOrNull { it.token != token }?.token
                    if (resolvedSecond != second) {
                        second = resolvedSecond
                        if (result.tests.find { it.id == testId }?.paired == true) selectionChanged = true
                    }
                }
                val resolvedTestId = if (result.tests.any { it.id == testId }) testId else result.tests.firstOrNull()?.id
                if (resolvedTestId != testId) {
                    testId = resolvedTestId
                    selectionChanged = true
                }
                asked = if (action == "ask" && !printerChanged && token == previousToken && question.isNotBlank() &&
                    result.destinationId != null && result.printerToken != null
                ) {
                    AskedContext(question, result.destinationId, result.printerToken, token)
                } else null
                val resolvedTest = result.tests.find { it.id == testId }
                val nextSpecimens = matchingLabSpecimens(result.specimens, token, resolvedTest, second)

                if (action == "feeds" && !selectionChanged) {
                    loadedFeeds = result.feeds ?: emptyList()
                } else if (selectionChanged || action == "link" || action == "unlink" || action == "renew" || (action == "enable" && !result.enabled)) {
                    loadedFeeds = null
                    confirmRenew = false
                }

                if (selectionChanged || firstLoad) {
                    clearEntry(resolvedTest)
                } else if (selectedProjectId != null && nextSpecimens.none { it.projectId == selectedProjectId }) {
                    selectedProjectId = null
                    setup = initialLabSetup(resolvedTest)
                }

                when (action) {
                    "record" -> {
                        readings = ""
                        selectedProjectId = null
                        setup = initialLabSetup(resolvedTest)
                        message = result.records.firstOrNull()?.summary ?: "Measurements saved."
                    }
                    "link" -> message = "Loaded spool linked."
                    "unlink" -> message = "Loaded spool unlinked."
                    "renew" -> message = "Started a new spool. Earlier readings stay in history."
                }
                result.projectTitle?.let { message = it + " is ready in Projects." }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                problem = if (e is CompanionException && !e.isUnreachable) e.message
                    else if (action == "list") CompanionException.unreachable.message
                    else "Couldn’t confirm the change. Reload and check Projects and saved measurements before trying again."
            } finally { busy = false }
        }
    }

    LaunchedEffect(Unit) { request("list", destination = initialDestinationId) }
    BackHandler { if (!busy) back() }
    Column(Modifier.fillMaxSize().background(Color.Black).statusBarsPadding().navigationBarsPadding().imePadding().testTag("material-lab-screen")) {
        Row(Modifier.fillMaxWidth().padding(4.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(back, enabled = !busy) { Icon(CIcons.Back, "Back to Filament Library") }
            Text("Material Lab", Modifier.weight(1f).semantics { heading() }, fontWeight = FontWeight.SemiBold, fontSize = 17.sp)
            if (busy) CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
            else TextButton({ request("list") }) { Text("Reload") }
        }
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            val state = lab
            if (state != null) {
                LabPicker("Printer", state.destinations.map { it.id to it.name }, state.destinationId, !busy) {
                    asked = null; clarification = ""; request("list", it)
                }
                if (state.spools.isEmpty()) Text("Add a spool in Filament Library to see estimates and create tests.")
                else LabPicker("Filament", state.spools.map { it.token to it.label }, token, !busy) { choice ->
                    asked = null; clarification = ""; token = choice; second = state.spools.firstOrNull { it.token != token }?.token
                    loadedFeeds = null; confirmRenew = false; clearEntry(test)
                }
                spool?.estimate?.let {
                    GlassCard(Modifier.fillMaxWidth()) { Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        SectionTitle("Best available estimate")
                        Text(it)
                    } }
                }
                if (state.printerToken != null) {
                    SectionTitle("Engineering question")
                    OutlinedTextField(question, { question = it.take(5000); asked = null; clarification = "" }, Modifier.fillMaxWidth(), enabled = !busy,
                        label = { Text("Describe the part, load or finish") }, minLines = 2, maxLines = 6)
                    Text("Compare an existing design or check a material with your chosen AI. No project or test print required.")
                    Button({ request("ask") }, enabled = !busy && question.isNotBlank()) { Text("Ask about this setup") }
                    activeAnswer?.let { result ->
                        Text(result.answer)
                        if (result.assumptions.isNotEmpty()) Text(result.assumptions)
                        if (result.calculations.isEmpty()) Text("Model reply without a recorded calculation")
                        result.calculations.forEachIndexed { i, row ->
                            TextButton({ openCalculation = if (openCalculation == i) null else i }) { Text(row.title) }
                            if (openCalculation == i) SelectionContainer { Text(row.detail) }
                        }
                        if (result.followUp.isNotEmpty()) {
                            Text(result.followUp)
                            result.choices.forEach { choice ->
                                OutlinedButton({ request("ask", reply = choice) }, enabled = !busy) { Text(choice) }
                            }
                            OutlinedTextField(clarification, { clarification = it.take(1200) }, Modifier.fillMaxWidth(),
                                label = { Text("Your own answer") }, enabled = !busy)
                            Button({ request("ask", reply = clarification) }, enabled = !busy && clarification.isNotBlank()) {
                                Text("Continue")
                            }
                        }
                    }
                    TextButton({ showTools = !showTools }) {
                        Text(if (showTools) "Hide nozzles and toolheads" else "Nozzles and toolheads")
                    }
                    if (showTools) {
                        Text("Add what this printer can’t report. A spare is considered only when a swap could help.", color = Palette.secondary)
                        state.tools.forEach { item ->
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Text(listOfNotNull(item.label, item.diameterMm?.let { "$it mm" }, item.availability)
                                    .joinToString(" · "), Modifier.weight(1f))
                                TextButton({ request("removeTool", id = item.id) }, enabled = !busy) { Text("Remove") }
                            }
                        }
                        OutlinedTextField(toolName, { toolName = it.take(96) }, Modifier.fillMaxWidth(), enabled = !busy,
                            singleLine = true, label = { Text("Tool name, type or dock") })
                        OutlinedTextField(diameter, { diameter = it }, Modifier.fillMaxWidth(), enabled = !busy,
                            singleLine = true, label = { Text("Diameter in mm (optional)") })
                        LabPicker("Availability", listOf("spare" to "Spare", "installed" to "Installed"), availability, !busy) { availability = it }
                        SecondaryButton("Add tool", Modifier.fillMaxWidth(), enabled = !busy && toolName.isNotBlank()
                            && (diameter.isEmpty() || (toolSize != null && toolSize in 0.01..10.0))) { request("addTool") }
                    }
                }
                state.notice?.let { Text(it, color = Palette.needsYou) }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    SectionTitle("Engineering measurements", Modifier.weight(1f))
                    Switch(state.enabled, { request("enable", enabled = it) }, enabled = !busy)
                }
                Text(if (state.enabled) "Saved readings apply only to matching printers, spools and conditions. Turning this off keeps the history."
                    else "Measurements are optional. Turn on to create test projects and save readings.", color = Palette.secondary)
                if (state.enabled && spool != null && state.destinationId != null && state.printerToken != null) {
                    spool.linkedFeed?.takeIf { it.isNotBlank() }?.let { linked ->
                        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Text("Linked to recorded feed · $linked", Modifier.weight(1f))
                                TextButton({ request("unlink") }, enabled = !busy) { Text("Unlink") }
                            }
                            Text("Tagged rolls follow this feed. For manual links, relink after swapping rolls or restarting the companion. An identical replacement can’t be detected.", color = Palette.secondary, fontSize = 13.sp)
                        }
                    }
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton({ request("feeds") }, Modifier.weight(1f), enabled = !busy) { Text("Link loaded spool") }
                        OutlinedButton({ confirmRenew = true }, Modifier.weight(1f), enabled = !busy) { Text("Start new spool") }
                    }
                    loadedFeeds?.let { feeds ->
                        if (feeds.isEmpty()) {
                            Text("No identified spools on this printer. Measurements stay with the library spool.", color = Palette.secondary)
                        } else {
                            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                Text("Choose a loaded spool to link", color = Palette.secondary, fontSize = 13.sp)
                                feeds.forEach { feed ->
                                    OutlinedButton({ request("link", feedToken = feed.feedToken) }, Modifier.fillMaxWidth(), enabled = !busy) {
                                        Text(feed.label)
                                    }
                                }
                                TextButton({ loadedFeeds = null }, enabled = !busy) { Text("Cancel") }
                            }
                        }
                    }
                }
                if (state.enabled && test != null && spool != null) {
                    LabPicker("What to measure", state.tests.map { it.id to (it.title + if (it.precision) " · Advanced" else "") }, testId, !busy) { nextId ->
                        testId = nextId
                        clearEntry(state.tests.find { it.id == nextId })
                    }
                    if (test.paired) {
                        val other = state.spools.filter { it.token != token }
                        if (other.isEmpty()) Text("Add a second spool in Filament Library.")
                        else LabPicker("Second filament", other.map { it.token to it.label }, second, !busy) { second = it; clearEntry(test) }
                    }
                    val ready = !busy && state.destinationId != null && (!test.paired || state.spools.any { it.token == second && it.token != token })
                    SectionTitle(test.instrument)
                    Text(test.instructions)
                    SecondaryButton("Create Test Project", Modifier.fillMaxWidth(), enabled = ready) { request("project") }
                    Text("Review and print it in Projects, or use a matching specimen.", color = Palette.secondary)
                    if (matchingSpecimens.isNotEmpty()) {
                        val specimenOptions = listOf("" to "Other matching specimen") +
                            matchingSpecimens.map { it.projectId to (it.title + " · " + it.createdAt.take(10)) }
                        LabPicker(
                            "Test specimen project",
                            specimenOptions,
                            selectedSpecimen?.projectId ?: "",
                            !busy,
                        ) { choice ->
                            selectedProjectId = choice.ifEmpty { null }
                            val picked = matchingSpecimens.find { it.projectId == choice }
                            setup = initialLabSetup(test, picked?.setup)
                        }
                        Text("Recent projects are optional and do not prove a print finished.", color = Palette.secondary, fontSize = 13.sp)
                    }
                    if (test.setupFields.isNotEmpty()) {
                        TextButton({ showSetup = !showSetup }) {
                            Text(if (showSetup) "Hide match future designs" else "Match future designs")
                        }
                        if (showSetup) {
                            Text(
                                "Complete setup lets matching designs reuse this reading automatically. Partial logs stay in history for reference.",
                                color = Palette.secondary,
                            )
                            test.setupFields.forEach { field ->
                                val current = setup[field.id].orEmpty()
                                val options = field.options
                                if (!options.isNullOrEmpty()) {
                                    val choices = if (current.isNotEmpty() && current !in options) listOf(current) + options else options
                                    LabPicker(
                                        field.label,
                                        listOf("" to "Not set") + choices.map { it to it },
                                        current,
                                        !busy,
                                    ) { picked ->
                                        setup = if (picked.isEmpty()) setup - field.id else setup + (field.id to picked)
                                    }
                                } else {
                                    OutlinedTextField(
                                        value = current,
                                        onValueChange = { v -> setup = setup + (field.id to v.take(128)) },
                                        modifier = Modifier.fillMaxWidth(),
                                        enabled = !busy,
                                        singleLine = true,
                                        label = { Text(field.label) },
                                        placeholder = field.example?.let { ex -> { Text(ex) } },
                                        keyboardOptions = if (field.numeric) KeyboardOptions(keyboardType = KeyboardType.Decimal) else KeyboardOptions.Default,
                                    )
                                }
                            }
                        }
                    }
                    OutlinedTextField(source, { source = it.take(128) }, Modifier.fillMaxWidth(), enabled = !busy, singleLine = true,
                        label = { Text("Instrument and resolution") })
                    OutlinedTextField(conditions, { conditions = it.take(240) }, Modifier.fillMaxWidth(), enabled = !busy, singleLine = true,
                        label = { Text("Conditions") }, placeholder = { Text("Lot, nozzle, profile, axis, temperature and dwell") })
                    Text(test.columns.joinToString(", "), fontWeight = FontWeight.SemiBold)
                    Text("Enter at least " + test.minRows + " rows. Use decimal points, commas between columns and one reading per line.", color = Palette.secondary)
                    OutlinedTextField(readings, { readings = it.take(8192) }, Modifier.fillMaxWidth(), enabled = !busy, minLines = 4, maxLines = 12,
                        label = { Text("Readings") })
                    PrimaryButton("Save Measurements", Modifier.fillMaxWidth(), ready && source.isNotBlank() && conditions.isNotBlank()
                        && readings.lineSequence().count { it.isNotBlank() } in test.minRows..128) { request("record") }
                }
            }
            problem?.let { Text(it, color = Palette.failed) }
            message?.let { Text(it, color = Palette.okGreen) }
            if (state != null && state.records.isNotEmpty()) {
                SectionTitle("Saved measurements")
                state.records.forEach { r ->
                    GlassCard(Modifier.fillMaxWidth()) {
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            TextButton({ expanded = if (expanded == r.id) null else r.id }) {
                                Text(r.title + " · " + r.spool + if (!r.active) " · Inactive" else "")
                            }
                            if (expanded == r.id) {
                                Text(r.summary)
                                r.reusable?.let { reusable ->
                                    Text(if (reusable) "Reusable in matching designs" else "History only", color = Palette.secondary)
                                }
                                Text(listOfNotNull(r.printer, r.partner, r.recordedAt.take(10), r.count.toString() + " rows").joinToString(" · "), color = Palette.secondary)
                                Text(r.source + " · " + r.conditions)
                                r.setup?.takeIf { it.isNotEmpty() }?.let { savedSetup ->
                                    val labels = state.tests.find { it.id == r.test || it.title == r.title }?.setupFields
                                        ?.associate { it.id to it.label }.orEmpty()
                                    savedSetup.forEach { (k, v) ->
                                        Text((labels[k] ?: k) + " · " + v, color = Palette.secondary)
                                    }
                                }
                                SelectionContainer { Text(r.readings) }
                                TextButton({ removing = r.id }, enabled = !busy) { Text("Remove measurement…", color = Palette.failed) }
                            }
                        }
                    }
                }
            }
        }
    }
    if (confirmRenew) {
        AlertDialog(
            onDismissRequest = { confirmRenew = false },
            title = { Text("Start a new spool?") },
            text = { Text("This removes any linked loaded spool and retires earlier measurements from automatic reuse while keeping them in history.") },
            confirmButton = {
                TextButton({ confirmRenew = false; request("renew") }) { Text("Start new spool", color = Palette.failed) }
            },
            dismissButton = { TextButton({ confirmRenew = false }) { Text("Cancel") } },
        )
    }
    removing?.let { id ->
        AlertDialog(onDismissRequest = { removing = null }, title = { Text("Remove this measurement?") },
            text = { Text("The raw readings and result will be deleted from your computer.") },
            confirmButton = { TextButton({ removing = null; request("remove", id = id) }) { Text("Remove", color = Palette.failed) } },
            dismissButton = { TextButton({ removing = null }) { Text("Cancel") } })
    }
}
