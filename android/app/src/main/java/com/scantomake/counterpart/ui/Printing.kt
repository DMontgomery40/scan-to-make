package com.scantomake.counterpart.ui

import androidx.compose.ui.platform.testTag
import com.scantomake.counterpart.api.ProjectStatus
import androidx.compose.runtime.DisposableEffect
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.key
import androidx.compose.ui.draw.alpha
import com.scantomake.counterpart.api.PlatePlan
import com.scantomake.counterpart.api.PrintReadGuard
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.scantomake.counterpart.api.CompanionClient
import com.scantomake.counterpart.api.CompanionException
import com.scantomake.counterpart.api.FilamentOpacity
import com.scantomake.counterpart.api.Format
import com.scantomake.counterpart.api.Iso
import com.scantomake.counterpart.api.PrintChoice
import com.scantomake.counterpart.api.ColourMapping
import com.scantomake.counterpart.api.loadedByHand
import com.scantomake.counterpart.api.PrintColour
import com.scantomake.counterpart.api.PrintDesign
import com.scantomake.counterpart.api.PrintQuality
import com.scantomake.counterpart.api.PrintPauses
import com.scantomake.counterpart.api.PrintPreview
import com.scantomake.counterpart.api.PrintPreviewMode
import com.scantomake.counterpart.api.PrintInsertPlan
import com.scantomake.counterpart.api.PrintStrength
import com.scantomake.counterpart.api.SpareFilament
import com.scantomake.counterpart.api.StageTint
import com.scantomake.counterpart.api.PrinterFilament
import com.scantomake.counterpart.api.Project
import com.scantomake.counterpart.api.ProjectAction
import com.scantomake.counterpart.api.ProjectGallery
import com.scantomake.counterpart.api.ProjectWords
import com.scantomake.counterpart.api.SliceEstimate
import com.scantomake.counterpart.api.UnavailableSpool
import com.scantomake.counterpart.app.AppState
import com.scantomake.counterpart.app.Counterpart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch

/** Under Quality and Strength for a designer's file (its printer's MCP says it carries its own settings, Nov 5). */
fun designerSettingsWords(project: Project, quality: PrintQuality, strength: PrintStrength): String? =
    if (project.current?.ownSettings != true) null
    else if (quality == PrintQuality.Standard && strength == PrintStrength.Standard) "Prints with the designer’s settings saved in this file."
    else "Changes the designer’s settings saved in this file."

/**
 * The print sheet: printer, quality, strength, filament, estimate, Print. [printing] is told which project went to
 * the printer: Print Together opens the plate it made in a fresh sheet of its own (its own preview, model and spool
 * choices), as on the Mac.
 */
@Composable
fun PrintSheetScreen(id: String, close: () -> Unit, printing: (String) -> Unit) {
    var made by remember(id) { mutableStateOf<String?>(null) }
    val shown = made ?: id
    key(shown) {
        PrintSheet(shown, createdPlate = made != null, close = close, printing = { printing(shown) }, madePlate = { made = it })
    }
}

@Composable
private fun PrintSheet(id: String, createdPlate: Boolean, close: () -> Unit, printing: () -> Unit, madePlate: (String) -> Unit) {
    val app = Counterpart.instance
    val state = AppState.of(LocalContext.current)
    val scope = rememberCoroutineScope()
    val projects by state.projects.collectAsState()
    val catalog by state.catalog.collectAsState()
    val capabilities by state.capabilities.collectAsState()
    val sending by state.sending.collectAsState()
    val project = projects.firstOrNull { it.id == id } ?: return
    // Print Together's choices while it is open (`makePlate`, the printer's `plateLayout`).
    var together by remember { mutableStateOf<PlatePlan?>(null) }
    // The plate this sheet prints: the one it opened on, or one chosen in it. Another device changing it is caught
    // here and by the server at dispatch.
    var expectedPlate by remember(id) { mutableStateOf(project.selectedPlate?.id) }
    var choosingPlate by remember { mutableStateOf(false) }
    val plateChanged = !choosingPlate && project.selectedPlate?.id != expectedPlate
    // The printer picked in this sheet, until the project has it. Opening the sheet picks nothing: a project without a
    // printer of its own is never given one here, and keeps following the computer's default (#913).
    var picked by remember { mutableStateOf<String?>(null) }
    val destinationId = picked ?: project.printerDestinationId ?: catalog?.defaultDestinationId?.takeIf { it.isNotBlank() }
    val currentMaterial = remember(project.raw) {
        (project.raw["current"] as? kotlinx.serialization.json.JsonObject)?.get("material")
            ?.let { (it as? kotlinx.serialization.json.JsonPrimitive)?.takeIf { p -> p.isString }?.content }
    }
    val initialStart = remember(id) { project.printSheetStart() }
    val designs = remember { PrintDesign() }
    val designChanges = designs.changes(project.current?.designId, project.current?.model)
    // The last spool suggested or picked for this revision, kept through a reread or a failed one. A different known
    // design revision starts fresh so its own suggested spool and verified recipe win over the previous revision's.
    var chosenSpool by remember(destinationId, project.selectedPlate?.id, project.current?.model, designChanges) { mutableStateOf<PrinterFilament?>(null) }
    val resumeContextKey = remember(id, destinationId, expectedPlate, project.current?.model, designChanges) {
        "$id|${destinationId.orEmpty()}|${expectedPlate.orEmpty()}|${project.current?.model.orEmpty()}|$designChanges"
    }
    var resumeAppliedFor by remember(resumeContextKey) { mutableStateOf<String?>(null) }
    var qualityPicked by remember(resumeContextKey) { mutableStateOf(false) }
    var strengthPicked by remember(resumeContextKey) { mutableStateOf(false) }
    var copiesPicked by remember(resumeContextKey) { mutableStateOf(false) }
    var pausesPicked by remember(resumeContextKey) { mutableStateOf(false) }
    var profilePicked by remember(resumeContextKey) { mutableStateOf(false) }
    var profilesPicked by remember(resumeContextKey) { mutableStateOf(emptySet<Int>()) }
    var quality by remember(id) {
        mutableStateOf(PrintQuality.entries.firstOrNull { it.wire == initialStart.quality } ?: PrintQuality.Standard)
    }
    var strength by remember(id) {
        mutableStateOf(PrintStrength.entries.firstOrNull { it.wire == initialStart.strength } ?: PrintStrength.Standard)
    }
    var copies by remember(id) { mutableStateOf((initialStart.copies ?: 1).coerceIn(1, 64)) }
    var manualStopsOpen by remember(id) { mutableStateOf(false) }
    var pauseText by remember(id) {
        mutableStateOf(project.print?.settings?.pauseBeforeLayers.orEmpty().distinct().sorted().joinToString(", "))
    }
    LaunchedEffect(project.current?.ownSettings) {
        if (project.current?.ownSettings == true && resumeAppliedFor == null) {
            if (!qualityPicked) quality = PrintQuality.Standard
            if (!strengthPicked) strength = PrintStrength.Standard
        }
    }
    var filaments by remember(destinationId, project.selectedPlate?.id, project.current?.model, currentMaterial, designChanges) {
        mutableStateOf<List<PrinterFilament>?>(null)
    }
    val colour = chosenSpool?.let { chosen -> filaments?.firstOrNull(chosen::isSameSpool) }?.let { PrintColour.Tray(it) }
    // Loaded spools that can't print now, each with the computer's reason, its words when none suits (#912),
    // and any non-blocking notice (such as a missing required material when other spools are loaded).
    var unavailable by remember { mutableStateOf<List<UnavailableSpool>>(emptyList()) }
    var spoolProblem by remember { mutableStateOf<String?>(null) }
    var spoolNotice by remember { mutableStateOf<String?>(null) }
    // A multi-colour model: each part's spool, as the printer MCP proposes it.
    var mapping by remember { mutableStateOf<ColourMapping?>(null) }
    // The last spool proposed or picked for each part, kept as `chosenSpool` is, and what they were for: a pass that
    // kept the design and its file reads the spools again, and they stand where they are still loaded.
    var partChoices by remember { mutableStateOf<Map<Int, PrinterFilament>>(emptyMap()) }
    var partChoicesFor by remember { mutableStateOf<List<Any?>?>(null) }
    val mappingSlots = mapping?.slots(partChoices).orEmpty()
    // Until the mapping answers, nothing slices: an estimate without its per-part spools would print one colour.
    var mappingLoaded by remember { mutableStateOf(false) }
    // Why the colours couldn't be read (the companion's own words, such as "Update bambu-printer-mcp…"); Try Again asks again.
    var mappingProblem by remember { mutableStateOf<String?>(null) }
    var mappingAttempt by remember { mutableStateOf(0) }
    var feedAttempt by remember { mutableStateOf(0) }
    var feedProblem by remember { mutableStateOf<String?>(null) }
    var received by remember { mutableStateOf<SliceEstimate?>(null) }
    // Retained preview for the same printer, plate and design: tapping spools updates live colors immediately
    // without blanking the preview, while Print stays strictly bound to `received` for the latest choices.
    var lastPreview by remember(id, destinationId, project.selectedPlate?.id, project.current?.model, project.mediaVersion) {
        mutableStateOf<SliceEstimate?>(null)
    }
    var previewMode by remember(id, destinationId, project.selectedPlate?.id, project.current?.model, project.mediaVersion) {
        mutableStateOf(PrintPreviewMode.Color)
    }
    var estimateJob by remember { mutableStateOf<kotlinx.coroutines.Job?>(null) }
    var userPickedSpool by remember(destinationId, project.selectedPlate?.id, project.current?.model, currentMaterial, designChanges) {
        mutableStateOf(false)
    }
    LaunchedEffect(designChanges) { lastPreview = null; previewMode = PrintPreviewMode.Color }
    val estimate = received?.takeUnless { designs.known != null && it.designId != null && it.designId != designs.known }
    val retainedPreview = lastPreview?.takeUnless { designs.known != null && it.designId != null && it.designId != designs.known }
    val wrongDesign = received != null && estimate == null
    var estimating by remember { mutableStateOf(false) }
    var checkingCache by remember { mutableStateOf(false) }
    var working by remember { mutableStateOf(false) }
    var problem by remember { mutableStateOf<String?>(null) }
    var selectingPrinter by remember { mutableStateOf(false) }
    var printerProblem by remember { mutableStateOf<String?>(null) }
    var sliceRefusal by remember { mutableStateOf<String?>(null) }
    val uncertain = project.printNeedsCheck
    val destination = catalog?.resolved(destinationId)
    val monitoring = destination?.isMonitoring == true
    // A saved offline printer stays selected: nothing is read, sliced or printed there until it reconnects or the
    // person chooses another printer (which the computer is told about first).
    val offline = destination?.isOffline == true && !monitoring
    val published = project.preservesPublishedFilaments
    val canPrepare = destination != null && destination.canPreparePrint
    val offersTogether = "makePlate" in capabilities && destination?.offersPlateLayout == true && PlatePlan.canUse(project)
    // Nothing goes to a computer that isn't answering (X100): Print waits, and the sheet says why.
    val printAway = state.link.collectAsState().value == com.scantomake.counterpart.api.MacLink.NotAnswering
    val offersQuality = !project.slicedOriginal && destination?.capabilities?.quality == true
    val offersStrength = !project.slicedOriginal && destination?.capabilities?.strength == true
    val offersCopies = !project.slicedOriginal && "printCopies" in capabilities && destination?.capabilities?.copies == true
    val offersPauses = !project.slicedOriginal && destination?.capabilities?.layerPauses == true
    val selectedQuality = if (offersQuality) quality else PrintQuality.Standard
    val selectedStrength = if (offersStrength) strength else PrintStrength.Standard
    val selectedCopies = PrintPreview.effectiveCopies(project.slicedOriginal, offersCopies, copies)
    val pauseLayers = if (offersPauses) PrintPauses.parse(pauseText, estimate?.layers) else emptyList()
    // Every choice Print makes: the estimate slices exactly these, and Print sends that file. Pauses are checked
    // against the layer count only at Print, so a new count never re-slices.
    val estimatePauses = if (offersPauses) PrintPauses.parse(pauseText, null) else emptyList()
    val partSpools = mapping?.spools(mappingSlots)
    val mixedFeeds = mapping?.mixesFeeds(mappingSlots) == true
    val singleSpool = colour.takeUnless { published || mapping != null }
    val offersProfiles = canPrepare && !project.slicedOriginal && destination?.capabilities?.customFilaments == true &&
        "filamentLibrary" in capabilities
    val changes by state.settingsChanges.collectAsState()
    var library by remember(destinationId, offersProfiles) { mutableStateOf<List<SpareFilament>>(emptyList()) }
    var libraryLoaded by remember(destinationId, offersProfiles) { mutableStateOf(false) }
    var libraryError by remember(destinationId) { mutableStateOf<String?>(null) }
    var libraryAttempt by remember { mutableStateOf(0) }
    LaunchedEffect(offersProfiles, destinationId, changes, libraryAttempt) {
        if (!offersProfiles) { libraryLoaded = false; return@LaunchedEffect }
        libraryError = null
        try { library = app.companion.spareFilaments(); libraryLoaded = true }
        catch (e: kotlinx.coroutines.CancellationException) { throw e }
        catch (_: Exception) { libraryError = "Couldn’t read the Filament Library."; libraryLoaded = true }
    }
    val liveAms = destination?.capabilities?.filaments == "ams"
    val tray = (singleSpool as? PrintColour.Tray)?.filament
    var profile by remember(destinationId, expectedPlate, offersProfiles, designChanges) { mutableStateOf<String?>(null) }
    var profiles by remember(destinationId, expectedPlate, offersProfiles, designChanges) { mutableStateOf(emptyMap<Int, String>()) }

    fun applyResume(
        resume: com.scantomake.counterpart.api.PrintResume?,
        multiPartIndices: List<Int>? = null,
    ) {
        if (resume == null || project.slicedOriginal || resumeAppliedFor == resumeContextKey) return
        resumeAppliedFor = resumeContextKey
        if (!qualityPicked && offersQuality) {
            PrintQuality.entries.firstOrNull { it.wire == resume.quality }?.let { quality = it }
        }
        if (!strengthPicked && offersStrength) {
            PrintStrength.entries.firstOrNull { it.wire == resume.strength }?.let { strength = it }
        }
        if (!copiesPicked && offersCopies) {
            resume.copies?.takeIf { it in 1..64 }?.let { copies = it }
        }
        if (!pausesPicked && offersPauses) {
            pauseText = (resume.pauseBeforeLayers ?: emptyList()).filter { it >= 2 }.distinct().sorted().joinToString(", ")
        }
        if (offersProfiles) {
            if (multiPartIndices == null) {
                val id = resume.libraryFilamentId?.trim()?.takeIf { it.isNotEmpty() }
                if (!profilePicked && id != null) profile = id
            } else if (resume.libraryFilamentIds != null) {
                val next = profiles.toMutableMap()
                multiPartIndices.forEachIndexed { pos, partIndex ->
                    if (partIndex in profilesPicked) return@forEachIndexed
                    val id = resume.libraryFilamentIds.getOrNull(pos)?.trim()?.takeIf { it.isNotEmpty() }
                    if (id != null) next[partIndex] = id else next.remove(partIndex)
                }
                profiles = next
            }
        }
    }

    // If a resumed profile no longer exists or is incompatible once the library finishes loading, clear it cleanly.
    LaunchedEffect(libraryLoaded, library, tray, partSpools, offersProfiles, liveAms) {
        if (!offersProfiles || !libraryLoaded) return@LaunchedEffect
        val cur = profile
        if (cur != null && !profilePicked) {
            val ok = library.any { it.id == cur && it.compatibleWith(tray?.material.takeIf { liveAms }, tray?.compatibleLibraryIds.takeIf { liveAms }) }
            if (!ok) profile = null
        }
        val map = mapping
        if (map != null && profiles.isNotEmpty()) {
            val cleaned = profiles.filter { (partIdx, id) ->
                if (partIdx in profilesPicked) return@filter true
                val pos = map.filaments.indexOfFirst { it.index == partIdx }
                val loaded = partSpools?.getOrNull(pos)
                library.any { it.id == id && it.compatibleWith(loaded?.material.takeIf { liveAms }, loaded?.compatibleLibraryIds.takeIf { liveAms }) }
            }
            if (cleaned.size != profiles.size) profiles = cleaned
        }
    }
    val singleProfile = profile.takeIf { mapping == null && !published }
    val partProfiles = mapping?.filaments?.map { profiles[it.index] }
    val selectedProfiles = (partProfiles ?: listOf(singleProfile)).mapIndexedNotNull { index, id ->
        id?.let {
            val loaded = if (mapping == null) tray else partSpools?.getOrNull(index)
            library.find { item -> item.id == id && item.compatibleWith(loaded?.material.takeIf { liveAms }, loaded?.compatibleLibraryIds.takeIf { liveAms }) }
        }
    }
    val missingProfile = selectedProfiles.size != (partProfiles ?: listOf(singleProfile)).count { it != null }
    val estimateChoice = PrintChoice(singleSpool, selectedQuality, selectedStrength, copies = selectedCopies,
        pauseBeforeLayers = estimatePauses ?: emptyList(), spools = partSpools, modelVersion = mapping?.modelVersion,
        libraryFilamentId = singleProfile, libraryFilamentIds = partProfiles, overrideDefaults = true)
    val loadedByHand = (mapping?.chosen(mappingSlots) ?: listOf(singleSpool?.filament)).loadedByHand()
    // A multi-colour model slices only with a spool for every part, from one feed unless the computer says they can mix.
    // Spools that can't be used never fall back to printing without a choice.
    val spoolNeeded = !published && mapping == null && colour == null && (!filaments.isNullOrEmpty() || destination?.capabilities?.filaments == "ams" ||
        unavailable.isNotEmpty())
    // The computer sends this only when no choice here can lift it (#912): nothing is sliced or printed until the spools
    // are read again without it, whatever is chosen meanwhile.
    val spoolRefusal = (if (mapping != null) mapping?.problem else spoolProblem.takeUnless { published })?.takeIf { it.isNotBlank() }
    val feedNote = colour?.filament?.suggestion ?: estimate?.spoolNote?.takeUnless { estimating }
    val readyToSlice = !missingProfile && !spoolNeeded && spoolRefusal == null && canPrepare && destinationId != null && !selectingPrinter && printerProblem == null && (published || mapping != null || filaments != null) && estimatePauses != null &&
        mappingLoaded && (mapping == null || (partSpools != null && !mixedFeeds))
    // The estimate on screen: Print takes the slice, its design and its printer from this one object.
    val sliced = estimate?.takeIf { it.shownSlice != null && !estimating }
    // Every spool's full label (an H3C's dock, nozzle diameter and flow) is part of what is sliced: another dock or flow
    // with the same colour slices again.
    val spoolLabels = (partSpools ?: listOfNotNull(singleSpool?.filament)).joinToString("|") { "${it.slot}:${it.label.orEmpty()}" }
    // Each read is answered only for the printer, plate and model it was asked for: a late reply (or error) for a printer
    // the person left never lands on the one now shown.
    val spoolReads = remember { PrintReadGuard() }
    val mappingReads = remember { PrintReadGuard() }
    val estimateReads = remember { PrintReadGuard() }
    val plateId = project.selectedPlate?.id
    // "I checked" is about the send, the plate and the design on screen when it was ticked: any other starts unticked.
    var checked by remember(uncertain, project.printCheckId, plateId, designChanges) { mutableStateOf(false) }

    // A list returns cached status while the companion reads readiness and route guidance in the background.
    LaunchedEffect(Unit) { while (true) { state.loadPrinters(); delay(10_000) } }
    LaunchedEffect(project.printerDestinationId) { picked = null }
    // The plate, declared material and design revision too: each can carry its own suggested spool and verified recipe.
    LaunchedEffect(destinationId, plateId, project.current?.model, currentMaterial, designChanges, canPrepare, feedAttempt) {
        val read = spoolReads.start(destinationId, plateId, project.mediaVersion)
        val target = destination?.id
        feedProblem = null; filaments = null; unavailable = emptyList(); spoolProblem = null; spoolNotice = null; selectingPrinter = canPrepare; printerProblem = null
        if (!canPrepare) { spoolReads.cancel(); return@LaunchedEffect }
        var selected = false
        try {
            picked?.takeIf { it != project.printerDestinationId }?.let { state.show(app.companion.selectPrinter(id, it)) }
            selected = true
        } catch (e: kotlinx.coroutines.CancellationException) { throw e }
        catch (e: Exception) { if (spoolReads.isCurrent(read)) printerProblem = e.message ?: "The printer couldn't be selected." }
        finally { if (spoolReads.isCurrent(read)) selectingPrinter = false }
        if (!selected || !spoolReads.isCurrent(read) || published) return@LaunchedEffect
        try {
            val loaded = app.companion.filaments(id)
            if (!spoolReads.isCurrent(read)) return@LaunchedEffect
            val list = loaded.filaments.filter { it.destinationId == target }
            filaments = list
            unavailable = loaded.unavailable.filter { it.destinationId == target }
            spoolProblem = loaded.problem?.takeIf { it.isNotBlank() }
            spoolNotice = loaded.notice?.takeIf { it.isNotBlank() }
            val autoSuggested = list.singleOrNull { it.suggested == true }
            if (spoolNotice != null && autoSuggested == null) {
                if (!userPickedSpool) chosenSpool = null
            } else if (!userPickedSpool || chosenSpool == null) {
                chosenSpool = autoSuggested
            }
            applyResume(loaded.resume)
        } catch (e: kotlinx.coroutines.CancellationException) { throw e }
        catch (e: CompanionException) { if (spoolReads.isCurrent(read)) feedProblem = e.message }
        catch (_: Exception) { if (spoolReads.isCurrent(read)) feedProblem = "Couldn’t read the printer’s filament. Check the connection, then try again." }
    }
    // The colours, once the printer is chosen: until they answer, nothing slices or prints. A failure stays a failure
    // (the companion's own words, or the connection) with Try Again: a multi-colour model never prints its colours unseen.
    // A redesign can keep the model's path and plate, and the computer refuses spools chosen for the design before it.
    LaunchedEffect(destinationId, canPrepare, mappingAttempt, selectingPrinter || printerProblem != null, plateId, project.current?.model, project.mediaVersion, designChanges) {
        val read = mappingReads.start(destinationId, plateId, project.mediaVersion)
        mapping = null; mappingLoaded = false; mappingProblem = null
        if (!canPrepare || destinationId == null || selectingPrinter || printerProblem != null) { mappingReads.cancel(); return@LaunchedEffect }
        try {
            val loaded = app.companion.colourMapping(id)
            if (!mappingReads.isCurrent(read)) return@LaunchedEffect
            // A published file has no other spool choice: the computer's word that nothing suits it holds Print too.
            if (loaded.filaments.isNotEmpty() || (published && !loaded.problem.isNullOrBlank())) {
                // Chosen for this very version of the model: they stand over the proposal, also where the spool was replaced.
                // An explicit Read Again (mappingAttempt) starts fresh from the printer's proposal.
                val chosenFor = listOf(destinationId, plateId, designChanges, loaded.modelVersion ?: project.mediaVersion, mappingAttempt)
                partChoices = loaded.proposedSpools + if (partChoicesFor == chosenFor) partChoices else emptyMap()
                partChoicesFor = chosenFor
                mapping = loaded
                applyResume(loaded.resume, multiPartIndices = loaded.filaments.map { it.index })
            } else if (loaded.resume != null) {
                applyResume(loaded.resume)
            }
            mappingLoaded = true
        } catch (e: kotlinx.coroutines.CancellationException) { throw e }
        catch (e: CompanionException) { if (mappingReads.isCurrent(read)) mappingProblem = e.message }
        catch (_: Exception) { if (mappingReads.isCurrent(read)) mappingProblem = "Couldn’t read this model’s colors. Check the connection, then try again." }
    }
    // Local 3D mesh(es) for instant client-side Color Preview before slicing (zero auto-slices).
    val plateParts = remember(project.current?.parts, project.plates, project.raw) { PrintPreview.activePlateParts(project) }
    val singleMeshPath = remember(project.current?.model, project.current?.mergedMesh, project.kind) {
        if (plateParts.isEmpty()) ProjectGallery.partMesh(project) else null
    }
    val meshLoadKey = remember(id, project.mediaVersion, designChanges, plateParts, singleMeshPath) {
        "$id/${project.mediaVersion}/$designChanges/${if (plateParts.isNotEmpty()) plateParts.joinToString("|") { it.mesh } else singleMeshPath.orEmpty()}"
    }
    var localMeshes by remember(meshLoadKey) { mutableStateOf<List<StlMesh>?>(null) }
    val canLoadMesh = canPrepare && !selectingPrinter
    var localMeshLoading by remember(meshLoadKey) { mutableStateOf(false) }
    LaunchedEffect(meshLoadKey, canLoadMesh) {
        if (!canLoadMesh) {
            localMeshLoading = false
            return@LaunchedEffect
        }
        if (localMeshes != null) {
            localMeshLoading = false
            return@LaunchedEffect
        }
        val paths = if (plateParts.isNotEmpty()) plateParts.map { it.mesh } else listOfNotNull(singleMeshPath)
        if (paths.isEmpty()) {
            localMeshes = null
            localMeshLoading = false
            return@LaunchedEffect
        }
        localMeshLoading = true
        val budget = maxOf(2_000, StlParser.MAX_RENDERED_TRIANGLES / paths.size)
        val loaded = try {
            coroutineScope {
                paths.map { path ->
                    async(Dispatchers.IO) {
                        val file = app.companion.download(project, path, revalidate = plateParts.isNotEmpty())
                        StlParser.parse(file.readBytes(), budget) ?: throw IllegalStateException("unparseable STL")
                    }
                }.awaitAll()
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            null
        }
        localMeshes = loaded
        localMeshLoading = false
    }

    val estimateRequestKey = remember(
        estimateChoice.estimateBody(destinationId).toString(),
        selectedProfiles,
        spoolLabels,
        readyToSlice,
        project.mediaVersion,
        plateId,
        designChanges,
        feedAttempt,
        mappingAttempt,
    ) {
        listOf(
            estimateChoice.estimateBody(destinationId).toString(),
            selectedProfiles,
            spoolLabels,
            readyToSlice,
            project.mediaVersion,
            plateId,
            designChanges,
            feedAttempt,
            mappingAttempt,
        )
    }
    var settledEstimateKey by remember { mutableStateOf<Any?>(null) }

    fun sliceNow() {
        if (!readyToSlice || estimating || working || printAway || choosingPlate || !canPrepare || plateChanged || pauseLayers == null) return
        val read = estimateReads.start(destinationId, plateId, project.mediaVersion)
        val key = estimateRequestKey
        estimateJob?.cancel()
        received = null; settledEstimateKey = null; sliceRefusal = null; checkingCache = false; estimating = true
        val choice = estimateChoice
        val dest = destinationId
        estimateJob = scope.launch {
            try {
                val answer = app.companion.estimate(id, dest, choice)
                // Sliced from a design this sheet hasn't heard of: read the project first, so what it says about the design
                // is about this one too. If that is another design here as well, this read ends and the next one slices it.
                val design = designs.known
                if (estimateReads.isCurrent(read) && design != null && answer.designId != null && answer.designId != design) state.reload(id)
                if (estimateReads.isCurrent(read)) {
                    received = answer
                    settledEstimateKey = key
                    if (answer.shownSlice != null && (design == null || answer.designId == null || answer.designId == design)) {
                        lastPreview = answer
                        previewMode = PrintPreviewMode.Sliced
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: CompanionException) {
                if (estimateReads.isCurrent(read)) sliceRefusal = e.message
            } catch (_: Exception) {
                if (estimateReads.isCurrent(read)) sliceRefusal = CompanionException.unreachable.message
            } finally {
                if (estimateReads.isCurrent(read)) estimating = false
            }
        }
    }

    // Never auto-slice an unsliced model on open or when tapping spools/settings: invalidate the current slice
    // (keeping `lastPreview` visible with live colors), then check for an already-sliced/cached artifact.
    // Re-checking on reconnect (`printAway`) recovers settings changed while away without re-slicing a settled result.
    LaunchedEffect(estimateRequestKey, printAway) {
        val sameSettled = settledEstimateKey == estimateRequestKey && received != null
        if (!sameSettled) {
            estimateJob?.cancel()
            estimateJob = null
            estimateReads.cancel()
            received = null
            settledEstimateKey = null
            sliceRefusal = null
            estimating = false
            checkingCache = false
            if (localMeshes != null) previewMode = PrintPreviewMode.Color
        } else if (estimating || checkingCache) {
            estimateJob?.cancel()
            estimateJob = null
            estimateReads.cancel()
            estimating = false
            checkingCache = false
        }
        if (!readyToSlice || working || printAway || choosingPlate || !canPrepare || plateChanged || pauseLayers == null) return@LaunchedEffect
        if (sameSettled) return@LaunchedEffect
        val choice = estimateChoice
        val dest = destinationId
        val key = estimateRequestKey
        if (project.slicedOriginal) {
            // Already-sliced 3MF: inspect/reuse immediately (0 slice_stl calls) without forcing "Slice to Print".
            val read = estimateReads.start(dest, plateId, project.mediaVersion)
            estimating = true
            try {
                val answer = app.companion.estimate(id, dest, choice)
                val design = designs.known
                if (estimateReads.isCurrent(read) && design != null && answer.designId != null && answer.designId != design) state.reload(id)
                if (estimateReads.isCurrent(read)) {
                    received = answer
                    settledEstimateKey = key
                    if (answer.shownSlice != null && (design == null || answer.designId == null || answer.designId == design)) {
                        lastPreview = answer
                        previewMode = PrintPreviewMode.Sliced
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: CompanionException) {
                if (estimateReads.isCurrent(read)) sliceRefusal = e.message
            } catch (_: Exception) {
                if (estimateReads.isCurrent(read)) sliceRefusal = CompanionException.unreachable.message
            } finally {
                if (estimateReads.isCurrent(read)) estimating = false
            }
            return@LaunchedEffect
        }
        val read = estimateReads.start(dest, plateId, project.mediaVersion)
        checkingCache = true
        try {
            var result: CompanionClient.CachedEstimateResult = CompanionClient.CachedEstimateResult.Miss
            for (attempt in 0..1) {
                try {
                    result = app.companion.cachedEstimate(id, dest, choice)
                    break
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    if (attempt == 0 && estimateReads.isCurrent(read)) {
                        delay(1_500)
                        continue
                    }
                    result = CompanionClient.CachedEstimateResult.Miss
                }
            }
            if (!estimateReads.isCurrent(read)) return@LaunchedEffect
            when (result) {
                is CompanionClient.CachedEstimateResult.Hit -> {
                    val answer = result.estimate
                    if (dest != null && answer.destinationId.isNotBlank() && answer.destinationId != dest) return@LaunchedEffect
                    val design = designs.known
                    if (design != null && answer.designId != null && answer.designId != design) {
                        state.reload(id)
                        return@LaunchedEffect
                    }
                    if (answer.shownSlice == null) return@LaunchedEffect
                    received = answer
                    settledEstimateKey = key
                    lastPreview = answer
                }
                CompanionClient.CachedEstimateResult.Running -> {
                    checkingCache = false
                    sliceNow()
                    return@LaunchedEffect
                }
                CompanionClient.CachedEstimateResult.Miss -> Unit
            }
        } finally {
            if (estimateReads.isCurrent(read)) checkingCache = false
        }
    }

    together?.let { plan ->
        PrintTogetherScreen(plan) { made -> together = null; if (made != null) madePlate(made.id) }
        return
    }

    Column(Modifier.fillMaxSize().background(Color.Black).statusBarsPadding().navigationBarsPadding()) {
        Row(Modifier.fillMaxWidth().padding(4.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = close) { Icon(CIcons.Close, "Close") }
            Text("Print ${ProjectWords.title(project)}", Modifier.weight(1f), fontWeight = FontWeight.SemiBold, fontSize = 17.sp, maxLines = 1)
            if (offersTogether) TextButton(onClick = {
                together = PlatePlan.start(project, destination, state.projects.value, busy = sending)
            }, Modifier.testTag("print-together"), enabled = !working && id !in sending) { Text("Print Together…") }
        }
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) printOptions@{
            if (createdPlate) Text("Plate created. Choose the spools under Colors and check the preview before printing.",
                Modifier.testTag("plate-created"), color = Palette.secondary)
            SectionTitle("Printer")
            if ((project.plates?.size ?: 0) > 1) PrintSheetPlates(project, busy = working || choosingPlate) { plate ->
                choosingPlate = true; problem = null
                scope.launch {
                    try {
                        val next = app.companion.selectPlate(id, plate.fileIndex, plate.plateIndex)
                        expectedPlate = next.selectedPlate?.id
                        designs.chose(next.current?.model)
                        state.show(next)
                    } catch (e: CompanionException) { problem = e.message } catch (e: Exception) { problem = CompanionException.unreachable.message } finally { choosingPlate = false }
                }
            } else project.selectedPlate?.let { Text(it.name, fontWeight = FontWeight.SemiBold) }
            if (plateChanged) Text("The selected plate changed. Close this sheet and open Print again.", color = Palette.needsYou)
            catalog?.destinations?.forEach { d ->
                val selected = d.id == destination?.id
                // Offline printers are dimmed and can't be chosen; a saved one stays selected and says why.
                Row(Modifier.fillMaxWidth().testTag("print-destination-${d.id}").alpha(if (d.isOffline) 0.5f else 1f).clip(RoundedCornerShape(16.dp)).background(Palette.card)
                    .border(2.dp, if (selected) Palette.filament else Color.Transparent, RoundedCornerShape(16.dp)).clickable(enabled = !working && d.canPreparePrint) { if (!selected) picked = d.id }.padding(14.dp),
                    verticalAlignment = Alignment.CenterVertically) {
                    Icon(CIcons.Printer, null, tint = if (selected) Palette.filament else Palette.secondary); Spacer(Modifier.width(10.dp))
                    Column(Modifier.weight(1f)) { Text(d.name, fontWeight = FontWeight.Medium); Text(d.stateWords, color = Palette.secondary, fontSize = 12.sp) }
                }
            } ?: Text("Reading your printers…", color = Palette.secondary)
            destination?.printAdvisory?.let { advisory ->
                Row(
                    Modifier.fillMaxWidth()
                        .clip(RoundedCornerShape(16.dp))
                        .background(Palette.needsYou.copy(alpha = 0.14f))
                        .border(1.dp, Palette.needsYou.copy(alpha = 0.32f), RoundedCornerShape(16.dp))
                        .padding(14.dp),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Icon(CIcons.Info, null, tint = Palette.needsYou)
                    Text(advisory.message, Modifier.testTag("print-advisory"), fontSize = 14.sp)
                }
            }
            if (destination == null && catalog?.destinations?.isNotEmpty() == true)
                Text("Choose a printer to preview this project. Its previous printer is unavailable.", color = Palette.secondary)
            if (monitoring) {
                Text("This connection shows printer status only. Choose another printer to preview or print this model.", color = Palette.secondary)
                return@printOptions
            }
            if (offline) {
                Text("${destination?.name} is offline. Choose another printer or wait for it to reconnect.", Modifier.testTag("print-printer-offline"), color = Palette.needsYou)
                return@printOptions
            }

            val liveColours = remember(mapping, mappingSlots, tray, singleProfile, profiles, library) {
                if (mapping != null) {
                    mapping!!.filaments.mapNotNull { part ->
                        val chosen = mapping!!.trays.firstOrNull { it.slot == mappingSlots[part.index] }
                        val override = profiles[part.index]?.let { pid -> library.find { it.id == pid } }
                        when {
                            override != null -> LivePreviewSwatch(part.name ?: "Part ${part.index}", override.colour, override.resolvedOpacity)
                            chosen != null -> LivePreviewSwatch(part.name ?: "Part ${part.index}", chosen.colour, chosen.resolvedOpacity)
                            else -> null
                        }
                    }
                } else {
                    val override = singleProfile?.let { pid -> library.find { it.id == pid } }
                    when {
                        override != null -> listOf(LivePreviewSwatch(override.title, override.colour, override.resolvedOpacity))
                        tray != null -> listOf(LivePreviewSwatch(tray.title, tray.colour, tray.resolvedOpacity))
                        else -> emptyList()
                    }
                }
            }
            val liveTints = remember(plateParts, mapping, mappingSlots, tray, singleProfile, profiles, library) {
                if (plateParts.isNotEmpty()) {
                    val chosenByIndex = buildMap<Int, Pair<String, FilamentOpacity>> {
                        mapping?.filaments?.forEach { part ->
                            val chosen = mapping!!.trays.firstOrNull { it.slot == mappingSlots[part.index] }
                            val override = profiles[part.index]?.let { pid -> library.find { it.id == pid } }
                            when {
                                override != null -> put(part.index, override.colour to override.resolvedOpacity)
                                chosen != null -> put(part.index, chosen.colour to chosen.resolvedOpacity)
                            }
                        }
                    }
                    PrintPreview.resolvePartTints(plateParts, mapping?.filaments.orEmpty(), chosenByIndex)
                } else {
                    val override = singleProfile?.let { pid -> library.find { it.id == pid } }
                    listOf(PrintPreview.singleTint(tray, override))
                }
            }
            estimate?.insertPlan?.let { PrintAssemblyGuide(it) }
            SectionTitle("What will print")
            WhatWillPrint(
                estimate = estimate,
                retainedPreview = retainedPreview,
                estimating = estimating,
                liveColours = liveColours,
                liveTints = liveTints,
                localMeshes = localMeshes,
                localMeshLoading = localMeshLoading,
                previewMode = previewMode,
                onPreviewModeChange = { previewMode = it },
                mcp = destination?.backend,
            )
            GlassCard(Modifier.fillMaxWidth()) {
                if (estimating) Row(verticalAlignment = Alignment.CenterVertically) { CircularProgressIndicator(Modifier.size(18.dp), color = Palette.filament, strokeWidth = 2.dp); Text(if (project.slicedOriginal) "  Checking sliced file…" else "  Slicing to show you…", color = Palette.secondary) }
                else if (checkingCache) Row(verticalAlignment = Alignment.CenterVertically) { CircularProgressIndicator(Modifier.size(18.dp), color = Palette.filament, strokeWidth = 2.dp); Text("  Checking for an existing slice…", color = Palette.secondary) }
                else estimate?.let { e ->
                    Column {
                        Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                            Format.duration(e.seconds)?.let { Text("⏱ $it") }; Format.grams(e.grams)?.let { Text("⚖ $it") }; e.layers?.let { Text("$it layers") }
                        }
                        e.processNote?.let { Text(it, color = Palette.secondary, fontSize = 13.sp) }
                        e.slicerWarning?.let { Text(it, color = Palette.needsYou, fontSize = 13.sp) }
                    }
                } ?: Text("Tap Slice to Print for time, weight and sliced preview.", color = Palette.secondary)
            }

            val parts = mapping
            if (parts != null) {
                SectionTitle("Colors")
                val nothingUsable = parts.trays.isEmpty()
                val nothingSuits = spoolRefusal ?: NO_USABLE_SPOOL.takeIf { nothingUsable && parts.unavailable.isNotEmpty() }
                nothingSuits?.let {
                    Text(it, Modifier.testTag("spool-problem"), color = Palette.needsYou)
                    ReadSpoolsAgain(enabled = !working) { mappingAttempt++ }
                }
                parts.filaments.forEach { part ->
                    var open by remember(part.index) { mutableStateOf(false) }
                    val chosen = parts.trays.firstOrNull { it.slot == mappingSlots[part.index] }
                    val partName = part.name ?: "Part ${part.index}"
                    val spool = chosen?.title ?: if (nothingUsable) "No usable spool" else "Choose a spool"
                    Column(Modifier.fillMaxWidth().padding(vertical = 4.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            // A faint ring, so a black part or spool still shows on the dark sheet (emulator check, #365).
                            FilamentSwatch(part.colour, 22)
                            Text(partName, Modifier.weight(1f))
                        }
                        // The part and its spool each get their own line. Both names can wrap.
                        Box(Modifier.padding(start = 32.dp, top = 4.dp)) {
                            Row(
                                Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(Palette.card)
                                    .clickable(enabled = !working && !nothingUsable, role = Role.Button) { open = true }
                                    .semantics { contentDescription = "Spool for $partName, $spool" }
                                    .heightIn(min = 48.dp).padding(horizontal = 10.dp, vertical = 6.dp),
                                horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically,
                            ) {
                                chosen?.let { FilamentSwatch(it.colour, 18, it.resolvedOpacity) }
                                Text(spool, Modifier.weight(1f), fontSize = 14.sp)
                                Icon(CIcons.Chevron, null, Modifier.size(18.dp).rotate(90f), tint = Palette.secondary)
                            }
                            androidx.compose.material3.DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
                                SpoolSections(parts.trays, parts.unavailable, menu = true) { option ->
                                    androidx.compose.material3.DropdownMenuItem(text = { Text(option.title) },
                                        leadingIcon = { FilamentSwatch(option.colour, 20, option.resolvedOpacity) },
                                        onClick = {
                                            if (option.slot != chosen?.slot) {
                                                profilesPicked = profilesPicked + part.index
                                                profiles = profiles - part.index
                                            }
                                            partChoices = partChoices + (part.index to option)
                                            open = false
                                        })
                                }
                            }
                        }
                        if (offersProfiles && chosen != null) ProfilePicker(library, profiles[part.index],
                            chosen.material.takeIf { liveAms }, !working, approved = chosen.compatibleLibraryIds.takeIf { liveAms }) { next ->
                            profilesPicked = profilesPicked + part.index
                            profiles = if (next == null) profiles - part.index else profiles + (part.index to next)
                        }
                        parts.note(part, mappingSlots)?.let { Text(it, color = Palette.secondary, fontSize = 12.sp, modifier = Modifier.padding(start = 32.dp)) }
                    }
                }
                // Nothing to open a list for: what is loaded, and why it can't be used, stands here instead.
                if (nothingUsable) SpoolSections(emptyList(), parts.unavailable) {}
                if (parts.unavailable.isNotEmpty() && nothingSuits == null) ReadSpoolsAgain(enabled = !working) { mappingAttempt++ }
                if (mixedFeeds) Text("One print feeds from one source: put every color on AMS spools, or every color on the external spool.",
                    color = Palette.needsYou, fontSize = 12.sp)
            }
            mappingProblem?.let { words ->
                SectionTitle("Colors")
                Text(words, color = Palette.failed, fontSize = 13.sp)
                Text("Try Again", color = Palette.filament, modifier = Modifier.clickable(enabled = !working) { mappingAttempt++ }.padding(vertical = 6.dp))
            }
            if (!published && parts == null) SectionTitle("Filament")
            val list = filaments
            if (!published && parts == null) when {
                feedProblem != null || (list != null && list.isEmpty() && (spoolNeeded || spoolRefusal != null)) -> {
                    Text(feedProblem ?: spoolRefusal ?: if (unavailable.isEmpty()) "No loaded spools were reported." else NO_USABLE_SPOOL,
                        Modifier.testTag("spool-problem"), color = Palette.needsYou)
                    ReadSpoolsAgain(enabled = !working) { feedAttempt++ }
                }
                list == null -> Text("Asking the printer what's loaded…", color = Palette.secondary)
                list.isEmpty() -> if (feedNote == null) Text("Check the loaded spool against the slicer’s preset before printing.", color = Palette.secondary)
                else -> Unit
            }

            if (!published && parts == null) {
                spoolNotice?.let { notice ->
                    GlassCard(Modifier.fillMaxWidth().testTag("spool-notice"), padding = 12.dp, tint = Palette.needsYou) {
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Icon(CIcons.Warning, null, tint = Palette.needsYou, modifier = Modifier.size(18.dp))
                                Text(notice, color = Palette.needsYou, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                            }
                            ReadSpoolsAgain(enabled = !working) {
                                userPickedSpool = false
                                feedAttempt++
                            }
                        }
                    }
                }
                tray?.let { selected ->
                    GlassCard(Modifier.fillMaxWidth().testTag("selected-spool-header").semantics(mergeDescendants = true) {}, padding = 10.dp) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            FilamentSwatch(selected.colour, 28, selected.resolvedOpacity, selected = true)
                            Column(Modifier.weight(1f)) {
                                Text(selected.slotLabel, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                                Text(if (selected.label != null) selected.name else selected.material, fontSize = 13.sp, color = Palette.secondary)
                            }
                        }
                    }
                }
                SpoolChipGrid(list.orEmpty(), unavailable, selectedSlot = tray?.slot, enabled = !working) {
                    if (chosenSpool?.isSameSpool(it) != true) {
                        profilePicked = true
                        profile = null
                    }
                    userPickedSpool = true
                    chosenSpool = it
                }
                if (offersProfiles && (!liveAms || tray != null)) {
                    ProfilePicker(library, singleProfile, tray?.material.takeIf { liveAms }, !working, approved = tray?.compatibleLibraryIds.takeIf { liveAms }) {
                        profilePicked = true
                        profile = it
                    }
                }
                if (!list.isNullOrEmpty()) {
                    if (spoolRefusal != null) Text(spoolRefusal, Modifier.testTag("spool-problem"), color = Palette.needsYou)
                    else if (spoolNeeded) Text(
                        if (spoolNotice != null) "Load the required material and tap Read Again, or choose a spool above to override."
                        else "Choose a spool to see the preview.",
                        color = Palette.secondary,
                    )
                }
                feedNote?.let {
                    Text(it, color = Palette.secondary, fontSize = 13.sp)
                }
                if ((unavailable.isNotEmpty() || spoolRefusal != null) && !list.isNullOrEmpty()) ReadSpoolsAgain(enabled = !working) { feedAttempt++ }
            }

            if (missingProfile) Text("A profile is no longer available for this spool. Choose another profile or use the printer default.", color = Palette.needsYou)
            if (offersProfiles) libraryError?.let {
                Text(it, color = Palette.needsYou)
                TextButton({ libraryAttempt++ }) { Text("Reload Library") }
            }

            if (project.slicedOriginal) Text("Uses the quality, strength, copies and pauses saved in this sliced file. Import an editable 3MF to change them.", color = Palette.secondary)
            if (offersQuality) {
                SectionTitle("Quality")
                Segmented(PrintQuality.entries.map { it.title }, PrintQuality.entries.indexOf(quality), enabled = !working) {
                    quality = PrintQuality.entries[it]
                    qualityPicked = true
                }
            }
            if (offersStrength) {
                SectionTitle("Strength")
                Segmented(PrintStrength.entries.map { it.title }, PrintStrength.entries.indexOf(strength), enabled = !working) {
                    strength = PrintStrength.entries[it]
                    strengthPicked = true
                }
            }
            // A designer's file (its printer's MCP says it carries its own settings): Standard sends nothing.
            if (offersQuality || offersStrength) designerSettingsWords(project, quality, strength)?.let { Text(it, color = Palette.secondary, fontSize = 13.sp) }
            estimate?.ownSettingsUpdate?.let { Text(it, color = Palette.secondary, fontSize = 13.sp) }
            if (offersQuality || offersStrength) estimate?.let { e ->
                // The slice's own settings, as the printer MCP reported them.
                val parts = listOfNotNull(e.layerHeightMm?.let { String.format(java.util.Locale.US, "%.2f mm layers", it) },
                    e.wallLoops?.let { "$it walls" }, e.infillPercent?.let { String.format(java.util.Locale.US, "%.0f%% default infill", it) })
                if (parts.isNotEmpty()) Text(parts.joinToString(" · "), color = Palette.secondary, fontSize = 12.sp)
            }
            if (offersCopies) {
                SectionTitle("Copies")
                Row(verticalAlignment = Alignment.CenterVertically) {
                    TextButton(onClick = { copiesPicked = true; copies-- }, enabled = copies > 1 && !working) { Text("−", fontSize = 22.sp) }
                    Text("$copies", modifier = Modifier.weight(1f).testTag("copies-value"))
                    TextButton(onClick = { copiesPicked = true; copies++ }, enabled = copies < 64 && !working) { Text("+", fontSize = 22.sp) }
                }
            }
            if (offersPauses) {
                TextButton(onClick = { manualStopsOpen = !manualStopsOpen }) {
                    Text(if (pauseText.isBlank()) "Advanced" else "Advanced · manual stops")
                }
            }
            if (offersPauses && (manualStopsOpen || pauseLayers == null)) {
                SectionTitle("Manual layer stops")
                OutlinedTextField(value = pauseText, onValueChange = { if (it.length <= 160) { pausesPicked = true; pauseText = it } },
                    modifier = Modifier.fillMaxWidth(), label = { Text("Before layers") }, placeholder = { Text("2, 15, 30") },
                    singleLine = true, enabled = !working, isError = pauseLayers == null)
                Text("Use this for extra stops before a layer. Automatic pauses are already included.", color = Palette.secondary, fontSize = 12.sp)
                if (pauseLayers == null) Text(estimate?.layers?.let { "Enter up to 16 layers, from 2 to $it, separated by commas." }
                    ?: "Enter up to 16 whole layer numbers from 2 to 100000, separated by commas.", color = Palette.failed, fontSize = 12.sp)
            }
            // #788: a draft prints, but the sheet says what wasn't checked before anything is sent.
            if (project.current?.draft != null) Text("⚠ " + Project.Draft.PRINT_NOTE, Modifier.testTag("print-draft-note"), color = Palette.needsYou, fontSize = 14.sp)
            if (uncertain) Row(verticalAlignment = Alignment.CenterVertically) {
                Checkbox(checked, { checked = it })
                Text("The last send of this plate may have reached the printer. I checked: it isn't printing this.", fontSize = 14.sp)
            }
            if (printAway) Text(com.scantomake.counterpart.api.KnownProjects.awayLine(state.heard.value[id]), color = Palette.secondary, fontSize = 14.sp)
            problem?.let { Text(it, color = Palette.failed) }
            printerProblem?.let { Text(it, color = Palette.failed) }
            sliceRefusal?.let { Text(it, color = Palette.failed) }
            if (wrongDesign) Text("The model changed. Reopen Print and review it.", color = Palette.failed)
        }
        // Beside Print, never under the scroll: what to load by hand is read before anything is sent.
        loadedByHand.forEach { spool ->
            Column(Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 10.dp).testTag("spool-loading-${spool.slot}").semantics(mergeDescendants = true) {}) {
                Text(spool.title, color = Palette.needsYou, fontWeight = FontWeight.SemiBold, fontSize = 14.sp)
                Text(spool.manualFeedNote.orEmpty(), color = Palette.needsYou, fontSize = 14.sp)
            }
        }
        if (sliced != null) {
            PrimaryButton(
                if (working) "Sending to the printer…" else "Print on ${destination?.name ?: "printer"}",
                Modifier.fillMaxWidth().padding(16.dp).testTag("print-submit"),
                enabled = readyToSlice && !working && !printAway && !choosingPlate && canPrepare && !plateChanged &&
                    pauseLayers != null && sliceRefusal == null && (!uncertain || checked),
                icon = CIcons.Printer,
            ) {
                working = true; problem = null
                // Everything as it is on screen at this press, the checked send too: what the project says later never replaces it.
                val confirmed = uncertain && checked
                val choice = estimateChoice.copy(checked = confirmed,
                    pauseBeforeLayers = pauseLayers ?: emptyList(), sliceSha256 = sliced.shownSlice,
                    designId = sliced.designId, printCheckId = project.printCheckId.takeIf { confirmed })
                val plate = expectedPlate
                // The printer this preview was sliced for, as the computer named it: if the default moved since, it refuses.
                val printer = sliced.destinationId.takeIf { it.isNotBlank() && "defaultPrinter" in capabilities }
                scope.launch {
                    try {
                        state.show(app.companion.print(id, choice, plate, expectedDestinationId = printer))
                        printing()
                    } catch (e: CompanionException) {
                        problem = e.message
                        // Refused because the default moved: show the printer the computer uses now, and preview it there.
                        if ("defaultPrinter" in capabilities) state.scope.launch { state.loadPrinters() }
                    } catch (e: Exception) { problem = CompanionException.unreachable.message } finally { working = false }
                }
            }
        } else {
            PrimaryButton(
                if (estimating) {
                    if (project.slicedOriginal) "Checking sliced file…" else "Slicing…"
                } else if (checkingCache) {
                    "Checking…"
                } else {
                    if (project.slicedOriginal) "Check Sliced File" else "Slice to Print"
                },
                Modifier.fillMaxWidth().padding(16.dp).testTag("slice-to-print"),
                enabled = readyToSlice && !estimating && !working && !printAway && !choosingPlate && canPrepare && !plateChanged &&
                    pauseLayers != null && !wrongDesign,
                icon = CIcons.Printer,
            ) { sliceNow() }
        }
    }
}

private data class LivePreviewSwatch(val label: String, val colour: String, val opacity: FilamentOpacity)

/** Compact circle chips with concise short slot + material captions (e.g. "1 · PLA", "7 · PETG"), never truncating
 *  long H3C nozzle labels; full details stay in the wide header above. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SpoolChipGrid(
    trays: List<PrinterFilament>,
    blocked: List<UnavailableSpool>,
    selectedSlot: Int?,
    enabled: Boolean,
    select: (PrinterFilament) -> Unit,
) {
    for (external in listOf(false, true)) {
        val available = trays.filter { it.isExternal == external }
        val unavailable = blocked.filter { it.isExternal == external }
        if (external && (available.isNotEmpty() || unavailable.isNotEmpty())) SectionTitle("External spool")
        if (available.isNotEmpty()) {
            FlowRow(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                available.forEach { f ->
                    val selected = selectedSlot == f.slot
                    Column(
                        Modifier.width(78.dp).clip(RoundedCornerShape(12.dp))
                            .background(if (selected) Palette.card else Color.Transparent)
                            .border(1.dp, if (selected) Palette.filament else Color.Transparent, RoundedCornerShape(12.dp))
                            .clickable(enabled = enabled, role = Role.Button) { select(f) }
                            .semantics { contentDescription = f.title }
                            .testTag("spool-chip-${f.slot}")
                            .padding(horizontal = 4.dp, vertical = 6.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        FilamentSwatch(f.colour, 36, f.resolvedOpacity, selected)
                        Text(
                            f.shortChipCaption,
                            fontSize = 11.sp,
                            color = if (selected) Color.White else Palette.secondary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            textAlign = TextAlign.Center,
                        )
                    }
                }
            }
        }
        unavailable.forEach { UnavailableSpoolRow(it, dot = true) }
    }
}

/** Dark stage background (#22242B) matching the project gallery and other platforms. */
private val PRINT_PREVIEW_STAGE = floatArrayOf(0x22 / 255f, 0x24 / 255f, 0x2B / 255f)

/**
 * Two-mode Print Sheet preview:
 * - Color Preview (default before slicing): renders the actual local 3D STL or multi-part 3MF meshes tinted
 *   instantaneously with the chosen spool color(s) & opacity — zero slicing required. Gracefully falls back to
 *   retained preview / swatch card if the local STL hasn't loaded or fails to parse.
 * - Sliced Preview: the printer MCP's pictures of the exact sliced G-code file Print sends.
 */
@Composable
private fun WhatWillPrint(
    estimate: SliceEstimate?,
    retainedPreview: SliceEstimate?,
    estimating: Boolean,
    liveColours: List<LivePreviewSwatch>,
    liveTints: List<StageTint>,
    localMeshes: List<StlMesh>?,
    localMeshLoading: Boolean,
    previewMode: PrintPreviewMode,
    onPreviewModeChange: (PrintPreviewMode) -> Unit,
    mcp: String?,
) {
    val active = estimate?.takeIf { it.shownSlice != null }
    val shown = active ?: retainedPreview?.takeIf { it.shownSlice != null }
    val preview = shown?.preview
    val pendingTint = active == null && liveColours.isNotEmpty()
    val pictures = remember(preview?.sha256) {
        preview?.views?.map { view ->
            view to runCatching { android.util.Base64.decode(view.png, android.util.Base64.DEFAULT) }.getOrNull()
                ?.let { android.graphics.BitmapFactory.decodeByteArray(it, 0, it.size)?.asImageBitmap() }
        }.orEmpty()
    }
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Box(Modifier.testTag("print-preview-mode")) {
            Segmented(
                PrintPreviewMode.entries.map { it.title },
                PrintPreviewMode.entries.indexOf(previewMode),
                enabled = true,
            ) { onPreviewModeChange(PrintPreviewMode.entries[it]) }
        }
        if (liveColours.isNotEmpty()) {
            Column(
                Modifier.fillMaxWidth().testTag("live-preview-colours").semantics(mergeDescendants = true) {},
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                liveColours.forEach { swatch ->
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        FilamentSwatch(swatch.colour, 16, swatch.opacity)
                        Text(
                            if (swatch.opacity == FilamentOpacity.OPAQUE) swatch.label else "${swatch.label} (${swatch.opacity.wire})",
                            Modifier.weight(1f),
                            color = Palette.secondary,
                            fontSize = 12.sp,
                        )
                    }
                }
            }
        }
        if (previewMode == PrintPreviewMode.Color) {
            val tintToken = liveTints.joinToString(",") { it.token }
            if (!localMeshes.isNullOrEmpty()) {
                val meshKey = localMeshes.joinToString(",") { System.identityHashCode(it).toString() }
                Box(
                    Modifier.fillMaxWidth().height(220.dp).clip(RoundedCornerShape(16.dp))
                        .background(Color(0xFF22242B))
                        .testTag("print-color-preview")
                        .semantics {
                            contentDescription = "3D color preview"
                            stateDescription = tintToken
                        }
                ) {
                    key(meshKey) {
                        val initialRgba = remember(meshKey) { liveTints.map { it.toRgba() } }
                        AndroidView(
                            factory = { ctx ->
                                MeshSurfaceView(ctx, PRINT_PREVIEW_STAGE).also { view ->
                                    view.showParts(localMeshes.mapIndexed { i, mesh ->
                                        mesh to (initialRgba.getOrNull(i) ?: floatArrayOf(0.58f, 0.58f, 0.60f, 1f))
                                    })
                                }
                            },
                            update = { view ->
                                view.updateColours(liveTints.map { it.toRgba() })
                            },
                            modifier = Modifier.fillMaxSize().testTag("print-3d-mesh"),
                        )
                    }
                }
                Text(
                    when {
                        estimating -> "Slicing it to show you…"
                        active == null -> "Drag to orbit, pinch to zoom. Tap Slice to Print to verify the sliced file."
                        else -> "Instant 3D color preview. Switch to Sliced Preview to inspect the G-code."
                    },
                    color = Palette.secondary,
                    fontSize = 11.sp,
                )
            } else if (preview != null) {
                // Graceful fallback when local STL is unavailable/unparseable: keep retained preview visible with live tint.
                val primary = liveColours.firstOrNull()
                val previewAlpha = when {
                    !pendingTint || primary == null -> 1f
                    primary.opacity == FilamentOpacity.CLEAR -> 0.45f
                    primary.opacity == FilamentOpacity.TRANSLUCENT -> 0.72f
                    else -> 1f
                }
                pictures.forEach { (view, image) ->
                    image?.let {
                        Box(
                            Modifier.fillMaxWidth().aspectRatio(view.width.toFloat() / view.height.coerceAtLeast(1))
                                .clip(RoundedCornerShape(14.dp)).background(Color.White).testTag("print-preview-image")
                        ) {
                            Image(it, view.label, Modifier.fillMaxSize().alpha(previewAlpha), contentScale = ContentScale.Fit)
                            if (pendingTint && primary != null) {
                                Box(
                                    Modifier.fillMaxSize()
                                        .background(hexColor(primary.colour).copy(alpha = if (primary.opacity == FilamentOpacity.CLEAR) 0.08f else 0.16f))
                                        .testTag("live-preview-tint")
                                )
                            }
                        }
                    }
                    Text(view.label, color = Palette.secondary, fontSize = 12.sp)
                }
                Text(
                    when {
                        estimating -> "Slicing it to show you…"
                        active == null -> "Tap Slice to Print to update the slice for your new choices."
                        else -> "Drawn from the sliced file Print sends."
                    },
                    color = Palette.secondary,
                    fontSize = 11.sp,
                )
            } else if (localMeshLoading) {
                Text("Loading 3D preview…", color = Palette.secondary)
            } else if (estimating) {
                Text("Slicing it to show you…", color = Palette.secondary)
            } else {
                Text("Choose your filament and settings, then tap Slice to Print.", color = Palette.secondary)
            }
        } else {
            when {
                preview != null -> {
                    val primary = liveColours.firstOrNull()
                    val previewAlpha = when {
                        !pendingTint || primary == null -> 1f
                        primary.opacity == FilamentOpacity.CLEAR -> 0.45f
                        primary.opacity == FilamentOpacity.TRANSLUCENT -> 0.72f
                        else -> 1f
                    }
                    pictures.forEach { (view, image) ->
                        image?.let {
                            Box(
                                Modifier.fillMaxWidth().aspectRatio(view.width.toFloat() / view.height.coerceAtLeast(1))
                                    .clip(RoundedCornerShape(14.dp)).background(Color.White).testTag("print-preview-image")
                            ) {
                                Image(it, view.label, Modifier.fillMaxSize().alpha(previewAlpha), contentScale = ContentScale.Fit)
                                if (pendingTint && primary != null) {
                                    Box(
                                        Modifier.fillMaxSize()
                                            .background(hexColor(primary.colour).copy(alpha = if (primary.opacity == FilamentOpacity.CLEAR) 0.08f else 0.16f))
                                            .testTag("live-preview-tint")
                                    )
                                }
                            }
                        }
                        Text(view.label, color = Palette.secondary, fontSize = 12.sp)
                    }
                    Text(
                        when {
                            estimating -> "Slicing it to show you…"
                            active == null -> "Tap Slice to Print to update the slice for your new choices."
                            else -> "Drawn from the sliced file Print sends."
                        },
                        color = Palette.secondary,
                        fontSize = 11.sp,
                    )
                }
                estimating -> Text("Slicing it to show you…", color = Palette.secondary)
                estimate != null -> Text("Update ${mcp?.takeIf { it.isNotBlank() } ?: "your printer service"} in Settings → Printers so Counterpart can show you what will print.",
                    color = Palette.needsYou)
                else -> Text("Choose your filament and settings, then tap Slice to Print.", color = Palette.secondary)
            }
        }
    }
}

@Composable
fun Segmented(options: List<String>, selected: Int, enabled: Boolean = true, tags: List<String> = emptyList(), choose: (Int) -> Unit) {
    Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp)).background(Palette.card).padding(3.dp)) {
        options.forEachIndexed { i, o ->
            Box(
                Modifier.weight(1f)
                    .then(tags.getOrNull(i)?.let { Modifier.testTag(it) } ?: Modifier)
                    .clip(RoundedCornerShape(11.dp))
                    .background(if (i == selected) Palette.filament else Color.Transparent)
                    .clickable(enabled = enabled) { choose(i) }
                    .padding(vertical = 10.dp),
                contentAlignment = Alignment.Center,
            ) { Text(o, color = if (i == selected) Color.Black else Color.White, fontWeight = FontWeight.Medium) }
        }
    }
}

/** Every loaded spool is one the printer can't use now, and the computer sent no words of its own. */
const val NO_USABLE_SPOOL = "None of the loaded spools can be used right now."

@Composable
private fun ReadSpoolsAgain(enabled: Boolean, read: () -> Unit) =
    Text("Read Again", color = Palette.filament, modifier = Modifier.clickable(enabled = enabled, role = Role.Button, onClick = read).padding(8.dp))

fun hexColor(hex: String?): Color {
    val digits = (hex ?: "").removePrefix("#")
    val v = digits.take(6).toLongOrNull(16) ?: return Color.Gray
    return Color(0xFF000000 or v)
}

/** The Printing screen: the printer's camera, progress, time left, and Pause, Resume, Stop. */
@Composable
fun PrintingScreen(id: String, back: () -> Unit, project: () -> Unit) {
    val app = Counterpart.instance
    val state = AppState.of(LocalContext.current)
    val scope = rememberCoroutineScope()
    val projects by state.projects.collectAsState()
    val catalog by state.catalog.collectAsState()
    val p = projects.firstOrNull { it.id == id }
    val printEnded = p?.printEnded == true
    val followPrint = p != null && !printEnded
    var frame by remember { mutableStateOf<CompanionClient.CameraFrame?>(null) }
    var image by remember { mutableStateOf<ImageBitmap?>(null) }
    var cameraProblem by remember { mutableStateOf<String?>(null) }
    var working by remember { mutableStateOf(false) }
    var problem by remember { mutableStateOf<String?>(null) }
    var confirmStop by remember { mutableStateOf(false) }
    var now by remember { mutableStateOf(System.currentTimeMillis()) }
    // The computer isn't answering (X100, AppState.link): this is the phone's copy, said once, with its time; nothing counts on.
    val link by state.link.collectAsState()
    val heard by state.heard.collectAsState()
    val away = link == com.scantomake.counterpart.api.MacLink.NotAnswering
    val asOf = heard[id]?.let { com.scantomake.counterpart.api.KnownProjects.whenText(it, System.currentTimeMillis(), java.time.ZoneId.systemDefault(), java.util.Locale.getDefault()) } ?: "earlier"

    LaunchedEffect(id, followPrint) {
        if (!followPrint) return@LaunchedEffect
        // Ending the print cancels this effect, including an outstanding camera request.
        while (true) {
            try {
                val next = app.companion.camera(projectId = id, fullScreen = true, previous = frame)
                currentCoroutineContext().ensureActive()
                if (next !== frame) { frame = next; image = ImageCache.decode(next.jpeg) }
                cameraProblem = null
            } catch (e: CancellationException) { throw e
            } catch (e: CompanionException) {
                cameraProblem = e.message
                if (e.code == "no-camera" || e.isUnsupported) break
            } catch (_: Exception) {}
            now = System.currentTimeMillis()
            delay(3_000)
        }
    }
    LaunchedEffect(id, followPrint) {
        // Refresh once on entry; active prints retain the fallback alongside the shared event stream.
        do { state.reload(id); if (followPrint) delay(10_000) } while (followPrint)
    }
    LaunchedEffect(id, printEnded) { if (printEnded) confirmStop = false }
    DisposableEffect(id) { state.showing(id, true); onDispose { state.showing(id, false) } }

    /** "Did it fit?" answered here, as on the project. Needs Changes goes on to the project to say what. */
    fun answer(status: ProjectStatus, then: () -> Unit = {}) {
        if (working) return
        working = true; problem = null
        scope.launch {
            try { app.companion.setStatus(id, status)?.let(state::show) ?: state.reload(id); then() }
            catch (e: CancellationException) { throw e }
            catch (e: CompanionException) { problem = e.message }
            catch (e: Exception) { problem = CompanionException.unreachable.message }
            finally { working = false }
        }
    }

    fun control(action: CompanionClient.PrintControl) {
        val latest = state.projects.value.firstOrNull { it.id == id } ?: return
        if (working || latest.printEnded) return
        working = true; problem = null
        scope.launch {
            try { state.show(app.companion.control(id, action)) }
            catch (e: CancellationException) { throw e }
            catch (e: CompanionException) { problem = e.message }
            catch (e: Exception) { problem = CompanionException.unreachable.message }
            finally { working = false }
        }
    }

    Column(Modifier.fillMaxSize().background(Color.Black).statusBarsPadding().navigationBarsPadding()) {
        Row(Modifier.fillMaxWidth().padding(4.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = back) { Icon(CIcons.Back, "Back") }
            Text(p?.let { ProjectWords.title(it) } ?: "Printing", Modifier.weight(1f), fontWeight = FontWeight.SemiBold, fontSize = 17.sp, maxLines = 1)
            TextButton(onClick = project) { Text("Project") }
        }
        if (p == null) return@Column
        val words = state.words(p)
        val live = p.print?.live
        val job = live?.job
        val printer = state.printerName(p) ?: "your printer"
        // By id or alias (review S6): a print dispatched under an alias keeps its Pause and Stop.
        val destination = catalog?.resolved(p.print?.destinationId ?: p.printerDestinationId)
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            if (away) Text(com.scantomake.counterpart.api.KnownProjects.awayLine(heard[id]), Modifier.testTag("printing-away"), color = Palette.secondary, fontSize = 14.sp)
            Box(Modifier.fillMaxWidth().aspectRatio(16f / 10f).clip(RoundedCornerShape(24.dp)).stage(), contentAlignment = Alignment.Center) {
                image?.let { Image(it, "Camera photo from $printer", Modifier.fillMaxSize(), contentScale = ContentScale.Crop) }
                    ?: Text(if (printEnded) "No camera photo saved for this print." else cameraProblem ?: "Asking $printer for a photo…", color = Palette.secondary)
                frame?.capturedAtMs?.let { Text(if (printEnded) "Last camera photo from $printer" else "$printer · ${Format.ago(it, now)}", Modifier.align(Alignment.BottomStart).padding(10.dp)
                    .clip(RoundedCornerShape(50)).background(Color.Black.copy(alpha = 0.55f)).padding(8.dp, 4.dp), fontSize = 12.sp) }
            }
            StatusCapsule(words.phase, if (!printEnded && live?.state == "paused") "Paused" else null)
            p.print?.insertPlan?.let { PrintAssemblyGuide(it, live?.state == "paused", live?.job?.layer) }
            Text(words.line, fontSize = 17.sp)
            job?.progress?.let { LinearProgressIndicator({ (it / 100).toFloat() }, Modifier.fillMaxWidth().height(8.dp), color = Palette.okGreen) }
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                InfoTile(if (away) "Done $asOf" else "Done", Format.percent(job?.progress) ?: "–", CIcons.Printer, Modifier.weight(1f))
                if (!printEnded) InfoTile(if (away) "Left $asOf" else "Left", Format.duration(job?.remainingSec) ?: "–", CIcons.Clock, Modifier.weight(1f))
                InfoTile("Layer", job?.layer?.let { l -> job.totalLayers?.let { "$l of $it" } ?: "$l" } ?: "–", CIcons.Layers, Modifier.weight(1f))
            }
            if (!printEnded && !away) Iso.parse(live?.endsAt)?.let { Text("Ends about ${Format.clock(it)}", color = Palette.secondary) }
            if (!printEnded) live?.activeFilament?.takeIf { it.displayText.isNotEmpty() }?.let { spool ->
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    spool.color?.let { FilamentSwatch(it, 16, FilamentOpacity.infer(it, spool.displayText)) }
                    Text(spool.displayText, color = Palette.secondary, fontSize = 14.sp)
                }
            }
            if (!printEnded) live?.temps?.let { t ->
                Text(listOfNotNull(t.nozzle?.let { "Nozzle ${Format.temperature(it.actual)}" }, t.bed?.let { "Bed ${Format.temperature(it.actual)}" }, if (away) asOf else null).joinToString(" · "), color = Palette.secondary, fontSize = 13.sp)
            }
            live?.problems?.forEach { Text("${it.code}\n${it.message}", color = Palette.needsYou, fontSize = 13.sp) }
            // A finished print's next step: "Did it fit?" and the project (Print Again, changes, files), not old temperatures.
            if (printEnded) {
                if (ProjectAction.ItWorks in words.actions) DidItFitCard(p, enabled = !working && !away,
                    itWorks = { answer(ProjectStatus.Works) }, needsChanges = { answer(ProjectStatus.NeedsChanges, project) })
                PrimaryButton("Open Project", Modifier.fillMaxWidth().testTag("open-project"), icon = CIcons.Cube, onClick = project)
            }
            if (!printEnded && !away) p.printConfirmation?.let {
                PrintConfirmationCard(p, it) { body ->
                    scope.launch {
                        problem = null
                        try { state.show(app.companion.answerPrintConfirmation(id, body)) }
                        catch (e: CancellationException) { throw e }
                        catch (e: CompanionException) { problem = e.message }
                        catch (_: Exception) { problem = CompanionException.unreachable.message }
                    }
                }
            }
            problem?.let { Text(it, color = Palette.failed) }
        }
        if (!printEnded) Row(Modifier.fillMaxWidth().padding(16.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            if (live?.state == "paused") {
                PrimaryButton("Resume", Modifier.weight(1f), enabled = !working && !away && destination?.canResume != false, icon = CIcons.Play) { control(CompanionClient.PrintControl.Resume) }
            } else {
                SecondaryButton("Pause", Modifier.weight(1f), enabled = !working && !away && destination?.canPause != false, icon = CIcons.Pause) { control(CompanionClient.PrintControl.Pause) }
            }
            SecondaryButton("Stop", Modifier.weight(1f), enabled = !working && !away && destination?.canCancel != false, icon = CIcons.Stop, color = Palette.failed) { confirmStop = true }
        }
    }
    if (confirmStop && !printEnded) AlertDialog(onDismissRequest = { confirmStop = false }, title = { Text("Stop the print?") },
        text = { Text("The printer stops now. You can't resume it.") },
        confirmButton = { TextButton({ confirmStop = false; control(CompanionClient.PrintControl.Cancel) }) { Text("Stop Print", color = Palette.failed) } },
        dismissButton = { TextButton({ confirmStop = false }) { Text("Keep Printing") } })
}

@Composable
internal fun ProfilePicker(library: List<SpareFilament>, selected: String?, material: String?, enabled: Boolean,
                           defaultLabel: String = "Printer default", approved: List<String>? = null, choose: (String?) -> Unit) {
    var open by remember { mutableStateOf(false) }
    val options = library.filter { it.compatibleWith(material, approved) }
    val current = options.find { it.id == selected }
    Box {
        Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(Palette.card)
            .clickable(enabled = enabled, role = Role.Button) { open = true }.heightIn(min = 48.dp).padding(10.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            current?.let { FilamentSwatch(it.colour, 24, it.resolvedOpacity) }
            Column(Modifier.weight(1f)) {
                Text("Filament Library", fontSize = 12.sp, color = Palette.secondary)
                Text(current?.title ?: if (selected == null) defaultLabel else "Unavailable")
            }
            Icon(CIcons.Chevron, null, Modifier.size(18.dp).rotate(90f), tint = Palette.secondary)
        }
        androidx.compose.material3.DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            androidx.compose.material3.DropdownMenuItem(text = { Text(defaultLabel) }, onClick = { choose(null); open = false })
            if (options.isEmpty()) Text("No matching profiles", Modifier.padding(12.dp), color = Palette.secondary)
            options.forEach { item ->
                androidx.compose.material3.DropdownMenuItem(
                    leadingIcon = { FilamentSwatch(item.colour, 24, item.resolvedOpacity) },
                    text = { Text(listOfNotNull(item.title, item.material.takeIf { item.name != null }, item.vendor,
                        item.settings?.summary?.ifEmpty { null }).joinToString(" · ")) },
                    onClick = { choose(item.id); open = false })
            }
        }
    }
}


@Composable
internal fun PrintAssemblyGuide(plan: PrintInsertPlan, paused: Boolean = false, layer: Int? = null) {
    var expanded by remember(plan) { mutableStateOf(paused) }
    LaunchedEffect(paused) { if (paused) expanded = true }
    Column(modifier = Modifier.fillMaxWidth().testTag("insert-plan")) {
        Column(modifier = Modifier.fillMaxWidth().clickable(role = Role.Button) { expanded = !expanded }
            .padding(vertical = 12.dp)) {
            Text(plan.title, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            val upcoming = plan.steps.firstOrNull { (it.layer ?: -1) >= (layer ?: 0) }
            Text(if (expanded) "Hide instructions" else (upcoming?.title ?: "Assembly instructions"),
                color = Palette.secondary, fontSize = 13.sp)
        }
        if (expanded) plan.steps.forEach { step ->
            Text(step.title, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 8.dp))
            step.mapPng?.let { png ->
                val bitmap = remember(png) {
                    runCatching {
                        val b = android.util.Base64.decode(png, android.util.Base64.DEFAULT)
                        android.graphics.BitmapFactory.decodeByteArray(b, 0, b.size)?.asImageBitmap()
                    }.getOrNull()
                }
                if (bitmap != null) {
                    Image(bitmap, null, Modifier.fillMaxWidth().aspectRatio(bitmap.width.toFloat() / bitmap.height), contentScale = ContentScale.Fit)
                    Text("From above · +Y at top · N or S faces up", color = Palette.secondary, fontSize = 13.sp)
                }
            }
            Text(step.detail, fontSize = 14.sp, modifier = Modifier.padding(top = 4.dp, bottom = 8.dp))
        }
    }
}
