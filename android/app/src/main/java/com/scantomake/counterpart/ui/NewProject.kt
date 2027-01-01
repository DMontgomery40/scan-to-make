package com.scantomake.counterpart.ui

import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.heightIn
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.ui.draw.rotate
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.scantomake.counterpart.MainActivity
import com.scantomake.counterpart.api.CompanionException
import com.scantomake.counterpart.api.ModelPreference
import com.scantomake.counterpart.api.PrinterCatalog
import com.scantomake.counterpart.api.PrinterDestination
import com.scantomake.counterpart.api.Project
import com.scantomake.counterpart.api.ProjectFit
import com.scantomake.counterpart.api.PublishedModelLink
import com.scantomake.counterpart.api.ProjectWords
import com.scantomake.counterpart.api.ScanLineage
import com.scantomake.counterpart.app.AppState
import com.scantomake.counterpart.app.Counterpart
import com.scantomake.counterpart.app.Media
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

/**
 * New: say what you need, show it, and send. The text is kept whatever you do; a scan returns here attached; Send
 * creates the project at once and the files follow while the project shows Sending.
 */
@Composable
fun NewProjectScreen(job: String?, close: () -> Unit, started: (String) -> Unit, scan: (String) -> Unit, seed: String? = null) {
    val context = LocalContext.current
    val app = Counterpart.instance
    val state = AppState.of(context)
    val known by state.projects.collectAsState()
    val catalog by state.catalog.collectAsState()
    // A kept scan (design §3.3): the page's ("Make something else from this scan"), or one chosen below.
    var picked by remember { mutableStateOf(seed) }
    var reasoningEffort by remember { mutableStateOf<String?>(null) }
    val prefs = app.prefs
    val scope = rememberCoroutineScope()
    val macName by state.macName.collectAsState()
    var text by remember { mutableStateOf(MainActivity.sharedText?.also { MainActivity.sharedText = null } ?: prefs.getString("CounterpartNewDraft", "") ?: "") }
    // Kept across the trip to the scan screen (Navigation disposes this screen meanwhile).
    var photoPaths by androidx.compose.runtime.saveable.rememberSaveable { mutableStateOf(listOf<String>()) }
    val photos = remember { mutableStateListOf<File>().apply { addAll(photoPaths.map(::File).filter { it.exists() }) } }
    LaunchedEffect(photos.size) { photoPaths = photos.map { it.path } }
    var working by remember { mutableStateOf<String?>(null) }
    var problem by remember { mutableStateOf<String?>(null) }
    var draftId by remember { mutableStateOf(prefs.getString("CounterpartNewDraftId", "") ?: "") }
    var scanned by remember { mutableStateOf(false) }
    var scanUse by remember { mutableStateOf(job) }
    var selectedPrinterId by androidx.compose.runtime.saveable.rememberSaveable { mutableStateOf<String?>(null) }
    var explicitPrinterPicked by androidx.compose.runtime.saveable.rememberSaveable { mutableStateOf(false) }
    val sizes = remember { FitSizes("lookup") }
    var pickingPhotos by remember { mutableStateOf(false) }
    // The draft is kept while New holds a kept scan instead: everything it remembers sits above this, so choosing a
    // scan and then Remove brings back its words and photos as they were.
    known.firstOrNull { it.id == picked }?.let { source ->
        SeededNewProject(source, close = { if (seed != null) close() else picked = null }, removable = seed == null, started = started)
        return
    }
    val link = PublishedModelLink.find(text)

    LaunchedEffect(Unit) { if (catalog == null) state.loadPrinters() }
    LaunchedEffect(text) { prefs.edit().putString("CounterpartNewDraft", text).apply() }
    LaunchedEffect(draftId) {
        scanned = draftId.isNotEmpty() && Media.captureFinished(context, draftId)
        if (draftId.isNotEmpty() && !explicitPrinterPicked) {
            val cached = known.firstOrNull { it.id == draftId && it.state == Project.State.New }?.printerDestinationId
            if (!cached.isNullOrBlank()) {
                selectedPrinterId = cached
            } else {
                val saved = try { app.companion.get(draftId) } catch (_: Exception) { null }
                if (saved?.state == Project.State.New && !saved.printerDestinationId.isNullOrBlank() && !explicitPrinterPicked) {
                    selectedPrinterId = saved.printerDestinationId
                }
            }
        }
    }

    val existingDraftPrinter = remember(draftId, known) {
        draftId.takeIf { it.isNotEmpty() }?.let { id ->
            known.firstOrNull { it.id == id && it.state == Project.State.New }?.printerDestinationId
        }
    }
    val displayedPrinterId = if (explicitPrinterPicked) selectedPrinterId else (selectedPrinterId ?: existingDraftPrinter)
    val defaultDestinationId = remember(catalog) {
        catalog?.let { c -> c.resolved(null)?.id ?: c.destinations.firstOrNull()?.id }
    }
    val explicitListedDestinationId = remember(catalog, selectedPrinterId, explicitPrinterPicked) {
        if (!explicitPrinterPicked) null
        else selectedPrinterId?.let { id -> catalog?.destinations?.firstOrNull { it.id == id }?.id }
    }

    suspend fun supportsTargetPrinterOnCreate(): Boolean {
        if ("targetPrinterOnCreate" in state.capabilities.value) return true
        if (!state.capabilitiesLoaded.value) state.loadCapabilities()
        return "targetPrinterOnCreate" in state.capabilities.value
    }

    val capturePhoto = rememberCameraCapture(
        onError = { problem = it },
        onCaptured = { if (photos.size < 24) photos.add(it) else it.delete() },
    )
    val pick = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(24)) { uris: List<Uri> ->
        if (uris.isEmpty()) return@rememberLauncherForActivityResult
        val remaining = (24 - photos.size).coerceAtLeast(0)
        if (remaining == 0) return@rememberLauncherForActivityResult
        pickingPhotos = true
        scope.launch {
            try {
                val kept = withContext(Dispatchers.IO) { uris.take(remaining).mapNotNull { Media.keep(context, it) } }
                photos.addAll(kept.take((24 - photos.size).coerceAtLeast(0)))
            } finally {
                pickingPhotos = false
            }
        }
    }

    fun chosenKind(): String? = com.scantomake.counterpart.api.chosenNewKind(scanUse, job)
    fun kind(): String? = chosenKind()

    /** For a fit made from a scan: how its exact size is settled, sent as fields beside the request. The computer
     *  turns them into its worker's brief; nothing is appended to the person's words. */
    fun fitChoice(): ProjectFit? {
        if (!scanned || scanUse != "fit" || text.isBlank()) return null
        return sizes.fit()
    }
    /** A computer that doesn't take the fields would design without them, so it is asked to update instead. */
    suspend fun requireFitFields(fit: ProjectFit?) {
        if (fit == null) return
        state.loadCapabilities()
        if (!state.capabilitiesLoaded.value) throw CompanionException.unreachable
        if ("fitFields" !in state.capabilities.value) throw CompanionException("needs-update", "Update Counterpart on your computer so it knows how this part's size is settled.")
    }

    /** The draft this screen made, kept so coming back finishes the same one rather than making another. */
    suspend fun draft(): Project {
        if (draftId.isNotEmpty()) {
            try {
                var saved = app.companion.get(draftId)
                if (saved.state == Project.State.New) {
                    val wanted = text.trim(); val wantedKind = chosenKind(); val fit = fitChoice()
                    // The fit choice isn't read back, so a fit draft is always sent again with it.
                    if ((wanted.isNotBlank() && saved.instructions != wanted) || (wantedKind != null && saved.kind != wantedKind) || wantedKind == "fit") {
                        requireFitFields(fit)
                        val updated = app.companion.updateDraft(saved.id, wanted.ifBlank { saved.instructions ?: "" }, wantedKind, fit)
                        if (wantedKind != null && updated.kind != wantedKind) throw CompanionException("needs-update", "Update Counterpart on your computer so a scan can become a fit instead of a copy.")
                        saved = updated
                    }
                    // Never overwrite an existing draft's printer unless the user explicitly changed it in the picker.
                    val targetDest = explicitListedDestinationId
                    if (explicitPrinterPicked && targetDest != null && saved.printerDestinationId != targetDest) {
                        saved = app.companion.selectPrinter(saved.id, targetDest)
                    }
                    return saved
                }
            } catch (e: CompanionException) { if (e.code != "not-found") throw e }
        }
        val explicitDest = explicitListedDestinationId?.takeIf { (catalog?.destinations?.size ?: 0) > 1 }
        val sendOnCreate = explicitDest != null && supportsTargetPrinterOnCreate()
        val selectAfterCreate = explicitDest != null && !sendOnCreate && explicitDest != defaultDestinationId
        val createDestinationId = if (sendOnCreate) explicitDest else null
        var created = if (link != null) {
            state.loadCapabilities()
            if (!state.capabilitiesLoaded.value) throw CompanionException.unreachable
            if ("publishedModels" !in state.capabilities.value) throw CompanionException("published-models-unavailable", "Update Counterpart on your computer to get the designer’s file.")
            app.companion.create(text, "published", link, destinationId = createDestinationId)
        } else { val fit = fitChoice(); requireFitFields(fit); app.companion.create(text.trim(), kind(), fit = fit, destinationId = createDestinationId) }
        // Retain the draft immediately so a failed or timed-out selectPrinter retries on this same draft.
        draftId = created.id
        prefs.edit().putString("CounterpartNewDraftId", created.id).apply()
        state.show(created)
        if (selectAfterCreate) {
            created = app.companion.selectPrinter(created.id, explicitDest!!)
            state.show(created)
        }
        return created
    }

    fun run(kind: String, body: suspend () -> Unit) {
        if (working != null) return
        working = kind; problem = null
        scope.launch {
            try { body() } catch (e: CompanionException) { if (e.code != "cancelled") problem = e.message } catch (e: Exception) { problem = CompanionException.unreachable.message }
            finally { working = null }
        }
    }

    // Continue on a fit takes you to the words it still needs.
    val describeFocus = remember { FocusRequester() }
    // Send on a fit still missing its measurement goes to the fields and says so there (review F4).
    val measureFocus = remember { FocusRequester() }
    var measureAsked by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxSize().background(Color.Black).statusBarsPadding().navigationBarsPadding().imePadding()) {
        Row(Modifier.fillMaxWidth().padding(4.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = close, enabled = working != "make") { Icon(CIcons.Close, "Close") }
            Text("New Project", Modifier.weight(1f), fontWeight = FontWeight.SemiBold, fontSize = 17.sp)
        }
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(20.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
            // After a scan the screen opens on its question, first and whole (U5): nothing half-hidden above it.
            if (scanned) {
                // The scan being decided about, beside its question (lead, Nov 10): one of its own frames, else the scan symbol.
                // Small, so all three answers still fit on a phone.
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    val frames = remember(draftId, scanned) { Media.captureFrames(context, draftId) }
                    val picture = remember(frames) { frames.getOrNull(frames.size / 3)?.let { ImageCache.decode(it, 168) } }
                    Box(Modifier.size(56.dp).clip(RoundedCornerShape(14.dp)).background(Palette.card).testTag("scan-use-scan")
                        .semantics { contentDescription = "Your scan" }, contentAlignment = Alignment.Center) {
                        if (picture != null) androidx.compose.foundation.Image(picture, null, Modifier.size(56.dp), contentScale = androidx.compose.ui.layout.ContentScale.Crop)
                        else Icon(CIcons.Cube, null, tint = Palette.filament)
                    }
                    Text("What should this scan become?", fontWeight = FontWeight.SemiBold, fontSize = 17.sp, modifier = Modifier.testTag("scan-use"))
                }
                ScanUseChoice("Copy this object", "Clean up the scan and print the same thing.", scanUse == "copy", "scan-use-copy") { scanUse = "copy" }
                ScanUseChoice("Make something that fits this", "A holder, mount, case or adapter. The scan is what it must fit, not the print.", scanUse == "fit", "scan-use-fit") { scanUse = "fit" }
                ScanUseChoice("Just save this scan", "Keep its shape with this project and decide later.", scanUse == "later", "scan-use-later") { scanUse = "later" }
                if (scanUse == "fit") GlassCard(Modifier.fillMaxWidth()) { Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    FitSizeChoice(sizes, measureAsked, measureFocus, enabled = working == null)
                    SecondaryButton("Add a caliper photo", Modifier.fillMaxWidth().testTag("fit-caliper-photo"), enabled = working == null && !pickingPhotos && photos.size < 24, icon = CIcons.Camera) {
                        capturePhoto()
                    }
                } }
                if (scanUse == "later") Text("Nothing is sent or printed yet. This screen keeps the scan, so you can choose here later.", color = Palette.secondary, fontSize = 13.sp)
            }
            Text("What do you need?", fontWeight = FontWeight.SemiBold, fontSize = 17.sp)
            OutlinedTextField(text, { text = it }, Modifier.fillMaxWidth().focusRequester(describeFocus).testTag("describe"), minLines = 3, maxLines = 6,
                placeholder = { Text(if (job == "copy") "Copy this. Close up the bottom." else "A hook for my stroller handle…") })
            TargetPrinterPicker(
                catalog = catalog,
                selectedDestinationId = displayedPrinterId,
                enabled = working == null,
                onSelect = {
                    selectedPrinterId = it
                    explicitPrinterPicked = true
                },
            )
            if (scanUse != "later") {
                ReasoningEffortPicker(
                    selected = reasoningEffort,
                    enabled = working == null,
                    tag = "new-reasoning-effort",
                    onSelect = { reasoningEffort = it },
                )
            }
            Text("Describe it, scan it, or both. Your computer can look up published sizes, like a phone or a mic. Paste a MakerWorld or Printables link to print a published model.",
                color = Palette.secondary, fontSize = 13.sp)
            if (link != null) GlassCard(Modifier.fillMaxWidth()) {
                Column {
                    Row(verticalAlignment = Alignment.CenterVertically) { Icon(CIcons.Link, null, tint = Palette.filament); Text("  " + (Uri.parse(link).host ?: "Published model"), fontWeight = FontWeight.SemiBold) }
                    Text("Your computer will get the designer’s file and keep its credit.", color = Palette.secondary, fontSize = 13.sp)
                }
            }
            Text("Show it", fontWeight = FontWeight.SemiBold, fontSize = 17.sp)
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                SourceTile(CIcons.Cube, "Scan it", "Walk around it. First version.", Palette.filament, Modifier.weight(1f), enabled = working == null && link == null) {
                    run("scan") { val d = draft(); scan(d.id) }
                }
                SourceTile(CIcons.Camera, "Take photos", if (photos.size < 24) "A few angles is plenty." else "24 photos is the most.", Color(0xFFBF5AF2), Modifier.weight(1f),
                    enabled = working == null && !pickingPhotos && photos.size < 24) {
                    capturePhoto()
                }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                SourceTile(CIcons.Photo, "From Photos", "Pick what you have.", Palette.okGreen, Modifier.weight(1f), enabled = working == null && !pickingPhotos && photos.size < 24) {
                    pick.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                }
                Spacer(Modifier.weight(1f))
            }
            if (!scanned) ExistingScans(known) { picked = it }
            // The scan sits beside its question (above); Added is what else you attach.
            if (photos.isNotEmpty()) {
                Text("Added", fontWeight = FontWeight.SemiBold, fontSize = 17.sp)
                Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    photos.toList().forEach { f ->
                        Box {
                            val bmp = remember(f) { ImageCache.decode(f, 300) }
                            if (bmp != null) androidx.compose.foundation.Image(bmp, null, Modifier.size(72.dp).clip(RoundedCornerShape(12.dp)),
                                contentScale = androidx.compose.ui.layout.ContentScale.Crop)
                            Icon(CIcons.Close, "Remove", Modifier.align(Alignment.TopEnd).size(22.dp).clip(RoundedCornerShape(11.dp)).background(Color.Black.copy(alpha = 0.6f))
                                .clickable(enabled = working == null) { photos.remove(f); f.delete() }.padding(3.dp))
                        }
                    }
                }
            }
            problem?.let { Text(it, color = Palette.failed) }
        }
        val missing = when {
            scanned && scanUse == null -> "Choose whether to copy it, make something that fits it, or save the scan."
            scanned && scanUse == "fit" && text.isBlank() -> "Say what it should hold, mount or adapt to."
            scanned && scanUse == "fit" && sizes.missing -> "Enter at least one measurement in millimetres."
            !scanned && text.isBlank() -> "Describe what to make, or add a scan."
            else -> null
        }
        // After a scan the button is greyed out and says what to do until a use is chosen, then names that use's
        // action: an instruction never looks like the action (U5).
        val describeFirst = scanned && scanUse == "fit" && text.isBlank()
        val sendLabel = when {
            working == "make" -> if (scanUse == "later") "Saving…" else "Sending…"
            scanned && scanUse == null -> "Choose what this scan becomes"
            scanned && scanUse == "copy" -> "Copy this object"
            describeFirst -> "Continue"
            scanned && scanUse == "later" -> "Save this scan"
            else -> "Send to ${macName ?: "your computer"}"
        }
        // Upload only when it sends: not while it asks for a choice or words, and not for saving.
        val sendIcon = if (scanned && (scanUse == null || scanUse == "later" || describeFirst)) null else CIcons.Upload
        PrimaryButton(sendLabel, Modifier.fillMaxWidth().padding(20.dp, 8.dp).testTag("send"),
            enabled = working == null && !pickingPhotos && !(scanned && scanUse == null), icon = sendIcon) {
            if (describeFirst) { describeFocus.requestFocus(); return@PrimaryButton }
            if (scanned && scanUse == "fit" && sizes.missing) {
                measureAsked = true; measureFocus.requestFocus(); return@PrimaryButton
            }
            if (missing != null) { problem = missing; return@PrimaryButton }
            if (scanned && scanUse == "later") { close(); return@PrimaryButton }
            run("make") {
                val d = draft()
                val chosen = photos.toList()
                val effort = reasoningEffort
                prefs.edit().remove("CounterpartNewDraft").remove("CounterpartNewDraftId").apply()
                state.sendInBackground(d.id) {
                    state.show(Media.sendProject(context, app.uploader, app.companion, d.id, chosen, reasoningEffort = effort) { arrived, total ->
                        state.setSendCounts(d.id, arrived, total)
                    })
                }
                started(d.id)
            }
        }
    }
}

/** How a fit's exact size is settled: the maker's published size you confirm, your own measurements, or the scan. */
class FitSizes(initial: String) {
    var source by mutableStateOf(initial)
    var longest by mutableStateOf("")
    var middle by mutableStateOf("")
    var shortest by mutableStateOf("")

    /** Measurements typed, by the edge named: blank sides are simply unknown. */
    fun values(): List<Pair<String, Double>> = listOf("longest" to longest, "middle" to middle, "shortest" to shortest).mapNotNull { (edge, value) ->
        value.trim().replace(',', '.').toDoubleOrNull()?.takeIf { it > 0 && it <= 10_000 }?.let { edge to it }
    }
    /** "I measured" with no measurement, or one that isn't a size: there is nothing to send yet. */
    val missing: Boolean get() {
        if (source != "measured") return false
        val typed = listOf(longest, middle, shortest).count { it.isNotBlank() }
        return typed == 0 || values().size != typed
    }
    fun fit(): ProjectFit? = ProjectFit.of(source, values().map { ProjectFit.Size(it.first, "${it.first} side", it.second) })
}

/** Exact size, for a fit (New after a scan, and New holding a kept scan): Look up, I measured, Use scan. */
@Composable
fun FitSizeChoice(sizes: FitSizes, asked: Boolean, focus: FocusRequester, enabled: Boolean) {
    Text("Exact size", fontWeight = FontWeight.SemiBold)
    val options = listOf("lookup" to "Look up", "measured" to "I measured", "scan" to "Use scan")
    Segmented(
        options = options.map { it.second },
        selected = options.indexOfFirst { it.first == sizes.source }.coerceAtLeast(0),
        enabled = enabled,
        tags = options.map { "fit-size-${it.first}" },
    ) { sizes.source = options[it].first }
    when (sizes.source) {
        "measured" -> {
            // What's missing sits above the fields (X86, as on iOS): focusing Longest brings only the field
            // into view above the keyboard, so a line below it stayed under the keyboard.
            if (asked && sizes.missing) Text("Enter at least one measurement in millimetres.", color = Palette.failed, fontSize = 13.sp,
                modifier = Modifier.testTag("fit-size-missing"))
            Text("Measure the outside of the real thing. Leave a side blank if you don't know it.", color = Palette.secondary, fontSize = 13.sp)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(sizes.longest, { sizes.longest = it }, Modifier.weight(1f).focusRequester(focus).testTag("fit-size-longest"), label = { Text("Longest mm") }, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal), singleLine = true)
                OutlinedTextField(sizes.middle, { sizes.middle = it }, Modifier.weight(1f).testTag("fit-size-middle"), label = { Text("Middle mm") }, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal), singleLine = true)
                OutlinedTextField(sizes.shortest, { sizes.shortest = it }, Modifier.weight(1f).testTag("fit-size-shortest"), label = { Text("Shortest mm") }, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal), singleLine = true)
            }
        }
        "scan" -> Text("Uses the scan's size as an estimate. Best for loose holders; your computer says the clearance it allowed.", color = Palette.secondary, fontSize = 13.sp,
            modifier = Modifier.testTag("fit-size-scan-line"))
        else -> Text("Your computer identifies it, finds the maker's published size, and asks “I found this exact size — is that right?” before designing to it.", color = Palette.secondary, fontSize = 13.sp)
    }
}

/** New holding a scan the computer already has: the question first, the scan named, then the words (design §3.3). */
@Composable
private fun SeededNewProject(source: Project, close: () -> Unit, removable: Boolean, started: (String) -> Unit) {
    val context = LocalContext.current
    val app = Counterpart.instance
    val state = AppState.of(context)
    val catalog by state.catalog.collectAsState()
    val scope = rememberCoroutineScope()
    var use by remember { mutableStateOf<String?>(null) }
    var words by remember { mutableStateOf("") }
    var selectedPrinterId by androidx.compose.runtime.saveable.rememberSaveable { mutableStateOf<String?>(null) }
    var explicitPrinterPicked by androidx.compose.runtime.saveable.rememberSaveable { mutableStateOf(false) }
    var seedReasoningEffort by remember { mutableStateOf<String?>(null) }
    var extraPhotos by remember { mutableStateOf(listOf<File>()) }
    var pickingPhotos by remember { mutableStateOf(false) }
    var createdSeed by remember(source.id) { mutableStateOf<Project?>(null) }
    var working by remember { mutableStateOf(false) }
    var problem by remember { mutableStateOf<String?>(null) }
    val locked = createdSeed != null
    val pickPhotos = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(24)) { uris ->
        if (uris.isEmpty()) return@rememberLauncherForActivityResult
        pickingPhotos = true
        scope.launch {
            try {
                val files = withContext(Dispatchers.IO) { uris.mapNotNull { Media.keep(context, it) } }
                extraPhotos = (extraPhotos + files).take(24)
            } finally {
                pickingPhotos = false
            }
        }
    }
    val capturePhoto = rememberCameraCapture(
        onError = { problem = it },
        onCaptured = { extraPhotos = (extraPhotos + it).take(24) },
    )
    LaunchedEffect(Unit) { if (catalog == null) state.loadPrinters() }
    val defaultDestinationId = remember(catalog) {
        catalog?.let { c -> c.resolved(null)?.id ?: c.destinations.firstOrNull()?.id }
    }
    val explicitListedDestinationId = remember(catalog, selectedPrinterId, explicitPrinterPicked) {
        if (!explicitPrinterPicked) null
        else selectedPrinterId?.let { id -> catalog?.destinations?.firstOrNull { it.id == id }?.id }
    }
    suspend fun hasCapability(name: String): Boolean {
        if (name in state.capabilities.value) return true
        if (!state.capabilitiesLoaded.value) state.loadCapabilities()
        return name in state.capabilities.value
    }
    // A kept scan's checked sizes go with it, so a fit made from it starts on the scan's size (the companion's own
    // make-from-scan case); Look up and I measured stay a tap away, as in New after a scan.
    val sizes = remember { FitSizes("scan") }
    val measureFocus = remember { FocusRequester() }
    var measureAsked by remember { mutableStateOf(false) }
    val ready = use != null && !(use == "fit" && words.isBlank())
    Column(Modifier.fillMaxSize().background(Color.Black).statusBarsPadding().navigationBarsPadding().imePadding()) {
        Row(Modifier.fillMaxWidth().padding(4.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = close, enabled = !working) { Icon(CIcons.Close, "Close") }
            Text("New Project", Modifier.weight(1f), fontWeight = FontWeight.SemiBold, fontSize = 17.sp)
        }
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(20.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                ProjectImage(source, source.pictures["scan"] ?: source.picture, Modifier.size(56.dp).clip(RoundedCornerShape(14.dp)).testTag("scan-use-scan"))
                Column(Modifier.weight(1f)) {
                    Text("What should this scan become?", fontWeight = FontWeight.SemiBold, fontSize = 17.sp, modifier = Modifier.testTag("scan-use"))
                    Text("${ProjectWords.title(source)} · ${ScanLineage.scannedLine(source)}", color = Palette.secondary, fontSize = 13.sp, modifier = Modifier.testTag("scan-use-source"))
                }
                if (removable && !locked) TextButton(close) { Text("Remove") }
            }
            ScanUseChoice(ScanLineage.COPY_CHOICE, "Clean up the scan and print the same thing.", use == "copy", "scan-use-copy") { if (!locked) use = "copy" }
            ScanUseChoice(ScanLineage.FIT_CHOICE, "A holder, mount, case or adapter. The scan is what it must fit, not the print.", use == "fit", "scan-use-fit") { if (!locked) use = "fit" }
            Text("Your computer copies this scan, its photos and its checked sizes into a new project. The project it came from stays as it is.", color = Palette.secondary, fontSize = 13.sp)
            if (use == "fit") GlassCard(Modifier.fillMaxWidth()) { Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                FitSizeChoice(sizes, measureAsked, measureFocus, enabled = !working && !locked)
            } }
            Text("What do you need?", fontWeight = FontWeight.SemiBold)
            OutlinedTextField(words, { words = it }, Modifier.fillMaxWidth().testTag("describe"), enabled = !working && !locked, minLines = 3,
                placeholder = { Text(if (use == "copy") "Copy this. Close up the bottom." else "A belt case for it…") })
            Text("Add photos", fontWeight = FontWeight.SemiBold)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                SecondaryButton("Choose Photos", Modifier.weight(1f).testTag("seed-choose-photos"), enabled = !working && !pickingPhotos && !locked && extraPhotos.size < 24, icon = CIcons.Photo) {
                    pickPhotos.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                }
                SecondaryButton("Take Photo", Modifier.weight(1f).testTag("seed-take-photo"), enabled = !working && !pickingPhotos && !locked && extraPhotos.size < 24, icon = CIcons.Camera) {
                    capturePhoto()
                }
            }
            if (extraPhotos.isNotEmpty()) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(if (extraPhotos.size == 1) "1 extra photo" else "${extraPhotos.size} extra photos", color = Palette.secondary, fontSize = 13.sp, modifier = Modifier.weight(1f))
                    TextButton(onClick = { extraPhotos = emptyList() }, enabled = !working && !locked) { Text("Clear") }
                }
            }
            TargetPrinterPicker(
                catalog = catalog,
                selectedDestinationId = selectedPrinterId,
                enabled = !working && !locked,
                onSelect = {
                    selectedPrinterId = it
                    explicitPrinterPicked = true
                },
            )
            ReasoningEffortPicker(
                selected = seedReasoningEffort,
                enabled = !working && !locked,
                tag = "seed-reasoning-effort",
                onSelect = { seedReasoningEffort = it },
            )
            problem?.let { Text(it, color = Palette.failed, fontSize = 14.sp) }
        }
        PrimaryButton(when { use == null -> "Choose what this scan becomes"; use == "fit" && words.isBlank() -> "Say what it should fit"; use == "copy" -> ScanLineage.COPY_CHOICE; else -> "Send" },
            Modifier.fillMaxWidth().padding(20.dp, 8.dp).testTag("send"), enabled = ready && !working && !pickingPhotos) {
            // "I measured" with nothing measured would send no size at all: it goes to the fields and says so there.
            if (use == "fit" && sizes.missing) { measureAsked = true; measureFocus.requestFocus(); return@PrimaryButton }
            working = true; problem = null
            scope.launch {
                try {
                    val explicitDest = explicitListedDestinationId?.takeIf { (catalog?.destinations?.size ?: 0) > 1 }
                    val destinationToSend = if (explicitDest != null) {
                        if (hasCapability("targetPrinterOnCreate")) explicitDest
                        else if (explicitDest != defaultDestinationId) {
                            throw CompanionException("needs-update", "Update Counterpart on your computer to choose a target printer when making something from an existing scan.")
                        } else null
                    } else null
                    val sendPhotos = extraPhotos
                    val deferred = createdSeed != null || sendPhotos.isNotEmpty()
                    if (sendPhotos.isNotEmpty() && !hasCapability("makeFromScanPhotos")) {
                        throw CompanionException("needs-update", "Update Counterpart on your computer to attach extra photos when making something from an existing scan.")
                    }
                    var made = if (createdSeed != null) {
                        app.companion.get(createdSeed!!.id).also {
                            state.show(it)
                            createdSeed = it
                        }
                    } else {
                        app.companion.makeFromScan(source.id, use!!, words, if (use == "fit") sizes.fit() else null, destinationId = destinationToSend, deferStart = deferred, reasoningEffort = if (deferred) null else seedReasoningEffort).also {
                            state.show(it)
                            if (deferred) createdSeed = it
                        }
                    }
                    if (sendPhotos.isNotEmpty()) {
                        Media.sendPhotos(app.uploader, made.id, sendPhotos, forMessage = false)
                        extraPhotos = emptyList()
                    }
                    val needsStart = made.state == Project.State.New ||
                        ((made.state == Project.State.TouchingUp || made.state == Project.State.Failed) && made.scan == null)
                    if (deferred && needsStart) {
                        made = app.companion.start(made.id, reasoningEffort = seedReasoningEffort)
                        state.show(made)
                    }
                    createdSeed = null
                    started(made.id)
                } catch (e: CompanionException) {
                    problem = if (e.code == "not-found") "Update Counterpart on your computer to make something else from a scan you already have." else e.message
                } catch (e: Exception) { problem = CompanionException.unreachable.message }
                finally { working = false }
            }
        }
    }
}

/** New → "Use a scan you already have" (design §3.3): the scans the computer keeps, by picture and name. */
@Composable
fun ExistingScans(projects: List<Project>, pick: (String) -> Unit) {
    val scans = ScanLineage.scans(projects)
    if (scans.isEmpty()) return
    Text(ScanLineage.USE_EXISTING, fontWeight = FontWeight.SemiBold, fontSize = 17.sp)
    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).testTag("use-existing-scan"), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        scans.forEach { project ->
            Column(Modifier.width(128.dp).clickable(role = Role.Button) { pick(project.id) }.testTag("existing-scan-${project.id}"), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                ProjectImage(project, project.pictures["scan"] ?: project.picture, Modifier.size(128.dp, 96.dp).clip(RoundedCornerShape(16.dp)))
                Text(ProjectWords.title(project), fontWeight = FontWeight.SemiBold, fontSize = 14.sp, maxLines = 2)
                Text(ScanLineage.scannedLine(project), color = Palette.secondary, fontSize = 12.sp)
            }
        }
    }
}

@Composable
fun ReasoningEffortPicker(selected: String?, enabled: Boolean, tag: String, onSelect: (String?) -> Unit) {
    var picking by remember { mutableStateOf(false) }
    val label = ModelPreference.EFFORTS.firstOrNull { it.value == selected }?.label ?: "Default"
    SecondaryButton("Reasoning level: $label", Modifier.fillMaxWidth().testTag(tag), enabled = enabled) { picking = true }
    if (picking) AlertDialog(
        onDismissRequest = { picking = false },
        title = { Text("Reasoning level") },
        text = { Column(Modifier.verticalScroll(rememberScrollState())) {
            for (option in ModelPreference.EFFORTS) TextButton(
                modifier = Modifier.testTag("$tag-${option.value ?: "default"}"),
                onClick = { picking = false; onSelect(option.value) },
            ) { Text(option.label) }
        } },
        confirmButton = { TextButton(onClick = { picking = false }) { Text("Cancel") } },
    )
}

@Composable
fun ScanUseChoice(title: String, detail: String, selected: Boolean, tag: String, onClick: () -> Unit) {
    Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(18.dp)).background(Palette.glass).clickable(onClick = onClick).padding(14.dp).testTag(tag),
        verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(title, fontWeight = FontWeight.SemiBold)
            Text(detail, color = Palette.secondary, fontSize = 12.sp)
        }
        if (selected) Icon(CIcons.Check, null, tint = Palette.filament)
    }
}

@Composable
fun SourceTile(icon: ImageVector, title: String, detail: String, tint: Color, modifier: Modifier = Modifier, enabled: Boolean = true, onClick: () -> Unit) {
    Column(modifier.alpha(if (enabled) 1f else 0.45f).clip(RoundedCornerShape(22.dp)).background(Palette.glass).clickable(enabled = enabled, onClick = onClick).padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Icon(icon, null, tint = tint, modifier = Modifier.size(26.dp))
        Spacer(Modifier.height(4.dp))
        Text(title, fontWeight = FontWeight.SemiBold)
        Text(detail, color = Palette.secondary, fontSize = 12.sp)
    }
}

/**
 * Target printer selector shown when more than one printer is configured, or when a project points to a removed
 * printer that can be repaired to a configured one. With zero or one valid printer, the app omits the picker.
 */
@Composable
fun TargetPrinterPicker(
    catalog: PrinterCatalog?,
    selectedDestinationId: String?,
    enabled: Boolean,
    onSelect: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val destinations = catalog?.destinations.orEmpty()
    val missingSaved = !selectedDestinationId.isNullOrBlank() && catalog?.resolved(selectedDestinationId) == null
    if (destinations.isEmpty() || (destinations.size == 1 && !missingSaved)) return
    val current = if (missingSaved) null else (catalog?.resolved(selectedDestinationId) ?: destinations.first())
    var expanded by remember { mutableStateOf(false) }
    val subtitle = { d: PrinterDestination ->
        listOfNotNull(d.model?.takeIf { it.isNotBlank() && !d.name.contains(it, ignoreCase = true) }, d.stateWords.takeIf { it != "Not checked yet" })
            .joinToString(" · ")
    }
    Box(modifier.fillMaxWidth()) {
        Row(
            Modifier.fillMaxWidth().alpha(if (enabled) 1f else 0.5f).clip(RoundedCornerShape(14.dp)).background(Palette.card)
                .clickable(enabled = enabled, role = Role.Button) { expanded = true }
                .heightIn(min = 52.dp).padding(horizontal = 12.dp, vertical = 8.dp)
                .testTag("target-printer-picker")
                .semantics { contentDescription = "Target printer: ${current?.name ?: "Unavailable printer"}" },
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Icon(CIcons.Printer, null, tint = if (missingSaved) Palette.needsYou else Palette.filament)
            Column(Modifier.weight(1f)) {
                Text("Target printer", fontSize = 12.sp, color = Palette.secondary)
                if (current != null) {
                    Text(current.name, fontWeight = FontWeight.SemiBold, fontSize = 14.sp)
                    subtitle(current).takeIf { it.isNotEmpty() }?.let {
                        Text(it, fontSize = 12.sp, color = Palette.secondary)
                    }
                } else {
                    Text(
                        "Unavailable printer",
                        fontWeight = FontWeight.SemiBold,
                        fontSize = 14.sp,
                        color = Palette.needsYou,
                        modifier = Modifier.testTag("target-printer-unavailable"),
                    )
                    Text("Choose a printer", fontSize = 12.sp, color = Palette.secondary)
                }
            }
            Icon(CIcons.Chevron, null, Modifier.size(18.dp).rotate(90f), tint = Palette.secondary)
        }
        DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
            destinations.forEach { d ->
                val chosen = current != null && d.id == current.id
                DropdownMenuItem(
                    text = {
                        Column {
                            Text(d.name, fontWeight = if (chosen) FontWeight.SemiBold else FontWeight.Normal)
                            subtitle(d).takeIf { it.isNotEmpty() }?.let {
                                Text(it, fontSize = 12.sp, color = Palette.secondary)
                            }
                        }
                    },
                    trailingIcon = if (chosen) ({ Icon(CIcons.Check, null, tint = Palette.filament) }) else null,
                    modifier = Modifier.testTag("target-printer-option-${d.id}"),
                    onClick = {
                        expanded = false
                        if (d.id != current?.id) onSelect(d.id)
                    },
                )
            }
        }
    }
}
