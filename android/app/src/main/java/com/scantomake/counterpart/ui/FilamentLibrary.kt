package com.scantomake.counterpart.ui

import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.saveable.rememberSaveable
import com.scantomake.counterpart.api.CompanionClient
import com.scantomake.counterpart.app.Media
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.drawscope.Stroke
import com.scantomake.counterpart.api.FilamentOpacity
import com.scantomake.counterpart.api.FilamentPreset
import com.scantomake.counterpart.api.FilamentPresetsCatalog
import com.scantomake.counterpart.api.FilamentSlicerSettings
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.scantomake.counterpart.api.CompanionException
import com.scantomake.counterpart.api.LoadedSpools
import com.scantomake.counterpart.api.PrinterDestination
import com.scantomake.counterpart.api.PrinterFilament
import com.scantomake.counterpart.api.SpareFilament
import com.scantomake.counterpart.api.SpareFilamentForm
import com.scantomake.counterpart.api.UnavailableSpool
import com.scantomake.counterpart.app.AppState
import com.scantomake.counterpart.app.Counterpart
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/** What Settings → Printers says about the library on every layout (the Mac's sheet, word for word). */
const val FILAMENT_LIBRARY_LINE = "Save slicer settings for each spool. Load the matching filament before choosing its profile for a print."
const val FILAMENT_LIBRARY_UNCONFIRMED = "Counterpart couldn’t confirm the change. Reload the library to check your saved profiles."

/** A few common spool colours to start from; the hex field takes any other. */
private val SWATCHES = listOf("#FFFFFF", "#000000", "#808080", "#C12E1F", "#F4B400", "#2E7D32", "#1E5BB8", "#7C4F35")

private data class LiveLibraryInventory(
    val destinationId: String? = null,
    val filaments: List<PrinterFilament> = emptyList(),
    val unavailable: List<UnavailableSpool> = emptyList(),
    val problem: String? = null,
    val notice: String? = null,
    val loading: Boolean = false,
    val stale: Boolean = false,
    val error: String? = null,
    val loadedOnce: Boolean = false,
) {
    val hasAnySlots: Boolean get() = filaments.isNotEmpty() || unavailable.isNotEmpty()
}

private fun slotCaption(label: String?, slot: Int): String =
    label?.trim()?.takeIf { it.isNotEmpty() } ?: "Slot $slot"

private fun matchesLibraryQuery(values: List<String?>, query: String): Boolean {
    val needle = query.trim()
    if (needle.isEmpty()) return true
    return values.any { it?.contains(needle, ignoreCase = true) == true }
}

private fun chooseScopedPrinter(
    destinations: List<PrinterDestination>,
    selectedId: String?,
    defaultId: String?,
): PrinterDestination? {
    if (destinations.isEmpty()) return null
    if (selectedId != null) {
        destinations.firstOrNull { it.id == selectedId }?.let { return it }
    }
    if (defaultId != null) {
        destinations.firstOrNull { it.id == defaultId }?.let { return it }
    }
    return destinations.firstOrNull { it.state != "offline" } ?: destinations.first()
}

/**
 * Settings → Printers → Filament Library (docs/protocols/settings.md): shows the scoped printer's
 * live loaded slots alongside the computer's saved profiles, labeling unique loaded matches via
 * [PrinterFilament.libraryFilamentId]. A save whose reply was lost is never sent again by itself:
 * the list is read again before another change.
 */
@Composable
fun FilamentLibraryScreen(isTab: Boolean = false, back: () -> Unit) {
    var lab by remember { mutableStateOf(false) }
    val client = Counterpart.instance.companion
    val state = AppState.of(LocalContext.current)
    val scope = rememberCoroutineScope()
    val changes by state.settingsChanges.collectAsState()
    val capabilities by state.capabilities.collectAsState()
    val capabilitiesLoaded by state.capabilitiesLoaded.collectAsState()
    val catalog by state.catalog.collectAsState()
    val offersPresets = "filamentPresets" in capabilities
    val destinations = catalog?.destinations.orEmpty()
    val defaultPrinterId = catalog?.resolved(null)?.id
    var selectedPrinterId by remember { mutableStateOf<String?>(null) }
    val scopedPrinter = remember(destinations, selectedPrinterId, defaultPrinterId) {
        chooseScopedPrinter(destinations, selectedPrinterId, defaultPrinterId)
    }
    val scopedPrinterId = scopedPrinter?.id
    if (isTab && capabilitiesLoaded && "filamentLibrary" !in capabilities) {
        Column(Modifier.fillMaxSize().background(Color.Black).statusBarsPadding().padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text("Materials", fontWeight = FontWeight.Bold, fontSize = 22.sp, modifier = Modifier.semantics { heading() })
            Text(
                "Update Counterpart on your computer to manage saved filament profiles and Material Lab here.",
                color = Palette.secondary,
                fontSize = 14.sp,
            )
        }
        return
    }
    if (lab) {
        MaterialLabScreen(initialDestinationId = scopedPrinterId ?: defaultPrinterId) { lab = false }
        return
    }
    val scopedOffline = scopedPrinter?.state == "offline"
    val presetPrinter = remember(catalog, scopedPrinterId) {
        val able = catalog?.destinations.orEmpty().filter { it.capabilities?.filamentPresets == true }
        (able.firstOrNull { it.id == scopedPrinterId }
            ?: able.firstOrNull { it.id == defaultPrinterId }
            ?: able.firstOrNull())?.id
    }
    var scan by remember { mutableStateOf<CompanionClient.PhotoScan?>(null) }
    var scanning by remember { mutableStateOf(false) }
    var spools by remember { mutableStateOf<List<SpareFilament>?>(null) }
    var live by remember { mutableStateOf(LiveLibraryInventory()) }
    var liveReload by remember { mutableStateOf(0) }
    val liveReqSeq = remember { intArrayOf(0) }
    var form by remember { mutableStateOf<SpareFilamentForm?>(null) }
    LaunchedEffect(form == null) { if (form == null) scan = null }
    var imported by remember { mutableStateOf<String?>(null) }
    var invalidFields by remember { mutableStateOf(emptySet<String>()) }
    var removing by remember { mutableStateOf<SpareFilament?>(null) }
    var busy by remember { mutableStateOf(false) }
    var reading by remember { mutableStateOf(false) }
    var problem by remember { mutableStateOf<String?>(null) }
    var search by remember { mutableStateOf("") }
    var reload by remember { mutableStateOf(0) }
    var loadedChanges by remember { mutableStateOf(-1) }
    var loadedReload by remember { mutableStateOf(-1) }

    // On opening, on Reload, and whenever the computer says its settings changed (another device edited the library).
    LaunchedEffect(changes, reload, busy, form != null, removing != null) {
        if (busy || form != null || removing != null) return@LaunchedEffect
        if (loadedChanges == changes && loadedReload == reload) return@LaunchedEffect
        loadedChanges = changes
        loadedReload = reload
        reading = true
        try { spools = client.spareFilaments(); if (form == null) problem = null }
        catch (e: CancellationException) { throw e }
        catch (e: CompanionException) { if (spools == null) problem = e.message }
        catch (_: Exception) { if (spools == null) problem = CompanionException.unreachable.message }
        finally { reading = false }
    }

    // Live loaded slots for ONLY the scoped printer; never queries the entire farm or blocks saved profiles.
    LaunchedEffect(scopedPrinterId, scopedOffline, changes, reload, liveReload) {
        val reqId = ++liveReqSeq[0]
        if (scopedPrinterId == null) {
            live = LiveLibraryInventory()
            return@LaunchedEffect
        }
        if (scopedOffline) {
            live = if (live.destinationId == scopedPrinterId) {
                live.copy(loading = false, error = null, stale = live.loadedOnce)
            } else {
                LiveLibraryInventory(destinationId = scopedPrinterId)
            }
            return@LaunchedEffect
        }
        live = if (live.destinationId == scopedPrinterId) {
            live.copy(loading = true, error = null)
        } else {
            LiveLibraryInventory(destinationId = scopedPrinterId, loading = true)
        }
        try {
            val result: LoadedSpools = client.printerFilaments(scopedPrinterId)
            if (reqId != liveReqSeq[0]) return@LaunchedEffect
            live = LiveLibraryInventory(
                destinationId = scopedPrinterId,
                filaments = result.filaments,
                unavailable = result.unavailable,
                problem = result.problem,
                notice = result.notice,
                loading = false,
                stale = false,
                error = null,
                loadedOnce = true,
            )
        } catch (e: CancellationException) {
            throw e
        } catch (e: CompanionException) {
            if (reqId != liveReqSeq[0]) return@LaunchedEffect
            live = if (live.destinationId == scopedPrinterId && live.loadedOnce) {
                live.copy(loading = false, stale = true, error = e.message)
            } else {
                LiveLibraryInventory(destinationId = scopedPrinterId, loading = false, error = e.message)
            }
        } catch (_: Exception) {
            if (reqId != liveReqSeq[0]) return@LaunchedEffect
            val msg = CompanionException.unreachable.message
            live = if (live.destinationId == scopedPrinterId && live.loadedOnce) {
                live.copy(loading = false, stale = true, error = msg)
            } else {
                LiveLibraryInventory(destinationId = scopedPrinterId, loading = false, error = msg)
            }
        }
    }

    fun change(operation: suspend () -> List<SpareFilament>, saving: Boolean) {
        if (busy) return
        busy = true; problem = null; imported = null
        scope.launch {
            try {
                spools = operation()
                form = null
                if (saving) search = ""
                if (scopedPrinterId != null) liveReload++
            } catch (e: CancellationException) { throw e
            } catch (e: CompanionException) {
                if (e.isUnreachable) {
                    // A lost reply can follow a change that was made: read the library before offering another.
                    form = null; spools = null; problem = FILAMENT_LIBRARY_UNCONFIRMED
                } else problem = e.message
            } catch (_: Exception) {
                form = null; spools = null; problem = FILAMENT_LIBRARY_UNCONFIRMED
            } finally { busy = false }
        }
    }

    val savedById = remember(spools) { spools.orEmpty().associateBy { it.id } }
    val loadedByLibraryId = remember(scopedPrinterId, scopedOffline, live.destinationId, live.filaments, live.unavailable) {
        if (scopedPrinterId == null || scopedOffline || live.destinationId != scopedPrinterId) {
            emptyMap()
        } else {
            val map = linkedMapOf<String, MutableList<String>>()
            for (f in live.filaments) {
                val id = f.libraryFilamentId?.trim()?.takeIf { it.isNotEmpty() } ?: continue
                map.getOrPut(id) { mutableListOf() }.add(slotCaption(f.label, f.slot))
            }
            for (u in live.unavailable) {
                val id = u.libraryFilamentId?.trim()?.takeIf { it.isNotEmpty() } ?: continue
                map.getOrPut(id) { mutableListOf() }.add(slotCaption(u.label, u.slot))
            }
            map.mapValues { it.value.toList() }
        }
    }

    if (!isTab || form != null) {
        BackHandler { if (form != null && !busy) { form = null; problem = null } else if (!busy) back() }
    }

    Column(
        Modifier.fillMaxSize().background(Color.Black).statusBarsPadding()
            .then(if (isTab) Modifier else Modifier.navigationBarsPadding())
            .testTag("filament-library-screen")
    ) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = if (isTab && form == null) 16.dp else 4.dp, vertical = if (isTab && form == null) 12.dp else 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (!isTab || form != null) {
                IconButton(onClick = { if (form != null) { form = null; problem = null } else back() }, enabled = !busy) { Icon(CIcons.Back, "Back") }
            }
            val editing = form
            Text(
                when {
                    editing == null -> if (isTab) "Materials" else "Filament Library"
                    editing.id == null -> "Add Profile"
                    else -> "Edit Profile"
                },
                Modifier.weight(1f).semantics { heading() },
                fontWeight = if (isTab && editing == null) FontWeight.Bold else FontWeight.SemiBold,
                fontSize = if (isTab && editing == null) 22.sp else 17.sp,
            )
            if (busy || reading) CircularProgressIndicator(Modifier.size(18.dp).padding(end = 4.dp), color = Palette.filament, strokeWidth = 2.dp)
        }
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(FILAMENT_LIBRARY_LINE, color = Palette.secondary, fontSize = 14.sp)
            val editing = form
            val list = spools
            if ("filamentPhotoScan" in capabilities && list != null && editing?.id == null) {
                SpoolPhotoPicker("Scan Spool Photo", presetPrinter, !busy && list.size < SpareFilamentForm.LIBRARY_LIMIT,
                    { scanning = it; busy = it }) {
                    scan = it; form = it.draft; invalidFields = emptySet(); problem = null
                }
                if (editing != null) scan?.warnings?.forEach { Text(it, color = Palette.secondary) }
            }
            if (editing == null && "materialLab" in capabilities) {
                SecondaryButton("Material Lab", Modifier.fillMaxWidth().testTag("material-lab"), enabled = !busy) { lab = true }
            }
            if (offersPresets && editing == null && list != null) {
                SecondaryButton("Import from Slicer", Modifier.fillMaxWidth().testTag("import-slicer-filaments"), enabled = !busy) {
                    change({
                        val result = client.importFilamentPresets(destinationId = presetPrinter)
                        imported = "Imported ${result.imported} user preset${if (result.imported == 1) "" else "s"}."
                        result.spools
                    }, saving = true)
                }
                imported?.let { Text(it, color = Palette.filament) }
            }
            if (editing != null) {
                androidx.compose.runtime.key(scan) {
                    SpareEditor(editing, list?.size ?: 0, !busy, { form = it }, invalidFields,
                        offersPresets = offersPresets, destinationId = presetPrinter) { invalidFields = it }
                }
            } else {
                if (list != null || scopedPrinter != null) {
                    OutlinedTextField(search, { search = it.take(80) }, Modifier.fillMaxWidth().testTag("filament-library-search"),
                        label = { Text("Find a material, color or name") }, singleLine = true, leadingIcon = { Icon(CIcons.Search, null) })
                }
                if (scopedPrinter != null) {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                        SectionTitle("Loaded on ${scopedPrinter.name}")
                        if (!scopedOffline) {
                            TextButton(
                                onClick = { liveReload++ },
                                enabled = !live.loading,
                                modifier = Modifier.testTag("reload-loaded-spools"),
                            ) { Text(if (live.loading) "Reading…" else "Read Again") }
                        }
                    }
                    if (destinations.size > 1) {
                        Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            destinations.forEach { dest ->
                                val active = dest.id == scopedPrinter.id
                                val caption = if (dest.state == "offline") "${dest.name} (Offline)" else dest.name
                                TextButton(
                                    onClick = { selectedPrinterId = dest.id },
                                    modifier = Modifier.testTag("library-printer-${dest.id}"),
                                ) {
                                    Text(
                                        caption,
                                        color = if (active) Palette.filament else Palette.secondary,
                                        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                                    )
                                }
                            }
                        }
                    }
                    when {
                        scopedOffline -> Text(
                            "${scopedPrinter.name} is offline. Saved profiles are still available below.",
                            color = Palette.secondary,
                            fontSize = 13.sp,
                            modifier = Modifier.testTag("loaded-spools-offline"),
                        )
                        else -> {
                            if (live.stale) {
                                Text(
                                    "Couldn’t refresh ${scopedPrinter.name} — showing last read.",
                                    color = Palette.needsYou,
                                    fontSize = 13.sp,
                                    modifier = Modifier.testTag("loaded-spools-stale"),
                                )
                            }
                            if (live.error != null && !live.stale) {
                                Text("Couldn’t read ${scopedPrinter.name}: ${live.error}", color = Palette.needsYou, fontSize = 13.sp)
                            }
                            live.problem?.let { Text(it, color = Palette.needsYou, fontSize = 13.sp) }
                            live.notice?.let { Text(it, color = Palette.secondary, fontSize = 13.sp) }
                            val filteredLoaded = live.filaments.filter { f ->
                                val linked = f.libraryFilamentId?.let { savedById[it] }
                                matchesLibraryQuery(listOf(f.label, f.name, f.material, f.colour, f.filamentId, f.feed, linked?.name, linked?.vendor), search)
                            }
                            val filteredBlocked = live.unavailable.filter { u ->
                                val linked = u.libraryFilamentId?.let { savedById[it] }
                                matchesLibraryQuery(listOf(u.label, u.name, u.material, u.colour, u.filamentId, u.feed, u.reason, linked?.name), search)
                            }
                            when {
                                live.loading && !live.hasAnySlots -> Text("Reading loaded spools…", color = Palette.secondary, fontSize = 13.sp)
                                !live.hasAnySlots -> if (live.error == null) Text("No spools reported on ${scopedPrinter.name}.", color = Palette.secondary, fontSize = 13.sp)
                                filteredLoaded.isEmpty() && filteredBlocked.isEmpty() -> Text("No matching loaded spools.", color = Palette.secondary, fontSize = 13.sp)
                                else -> {
                                    SpoolSections(filteredLoaded, filteredBlocked) { spool ->
                                        val linked = spool.libraryFilamentId?.let { savedById[it] }
                                        androidx.compose.runtime.key("loaded-${spool.destinationId}-${spool.feed ?: "ams"}-${spool.slot}") {
                                            LoadedSlotRow(spool, linked)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                SectionTitle("Saved Profiles")
                when {
                    list == null -> if (!reading && !busy) SecondaryButton("Reload Library", Modifier.fillMaxWidth().testTag("reload-filament-library"), icon = CIcons.Refresh) { problem = null; reload++ }
                        else Text("Reading your filament library…", color = Palette.secondary)
                    list.isEmpty() -> GlassCard(Modifier.fillMaxWidth()) {
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Text("No saved profiles yet", fontWeight = FontWeight.SemiBold)
                            Text("Add the material and color from a spool’s label.", color = Palette.secondary, fontSize = 13.sp)
                        }
                    }
                    else -> {
                        val shown = list.filter { spool ->
                            spool.matches(search) || matchesLibraryQuery(loadedByLibraryId[spool.id].orEmpty(), search)
                        }
                        if (shown.isEmpty()) Text("No matching saved profiles.", color = Palette.secondary)
                        shown.forEach { spool ->
                            SpareRow(
                                spool,
                                loadedIn = loadedByLibraryId[spool.id].orEmpty(),
                                enabled = !busy,
                                edit = { problem = null; invalidFields = emptySet(); form = SpareFilamentForm.editing(spool) },
                                remove = { removing = spool },
                            )
                        }
                        if (list.size >= SpareFilamentForm.LIBRARY_LIMIT) Text("The library holds ${SpareFilamentForm.LIBRARY_LIMIT} profiles. Remove one to add another.",
                            color = Palette.secondary, fontSize = 12.sp)
                    }
                }
            }
            problem?.let { Text(it, Modifier.testTag("filament-library-problem"), color = Palette.needsYou, fontSize = 14.sp) }
        }
        val editing = form
        val list = spools
        Row(Modifier.fillMaxWidth().padding(16.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            if (editing != null) {
                SecondaryButton("Cancel", Modifier.weight(1f), enabled = !busy) { form = null; problem = null }
                PrimaryButton(if (scanning) "Reading…" else if (busy) "Saving…" else "Save", Modifier.weight(1f).testTag("save-spare-filament"),
                    enabled = !busy && invalidFields.isEmpty() && editing.problem(list?.size ?: 0) == null) { change({ client.saveSpareFilament(editing) }, saving = true) }
            } else if (list != null) {
                PrimaryButton("Add Spool…", Modifier.fillMaxWidth().testTag("add-spare-filament"), icon = CIcons.Add,
                    enabled = !busy && list.size < SpareFilamentForm.LIBRARY_LIMIT) { problem = null; invalidFields = emptySet(); form = SpareFilamentForm() }
            }
        }
    }

    removing?.let { spool ->
        AlertDialog(onDismissRequest = { removing = null }, title = { Text("Remove this profile?") },
            text = { Text("${spool.title} (${spool.colour}) will be removed from the library. Your printer settings stay the same.") },
            confirmButton = { TextButton({ removing = null; change({ client.removeSpareFilament(spool.id) }, saving = false) },
                Modifier.testTag("confirm-remove-spare-filament")) { Text("Remove", color = Palette.failed) } },
            dismissButton = { TextButton({ removing = null }) { Text("Cancel") } })
    }
}

@Composable
private fun LoadedSlotRow(spool: PrinterFilament, linked: SpareFilament?) {
    GlassCard(Modifier.fillMaxWidth().testTag("loaded-slot-${spool.destinationId}-${spool.feed ?: "ams"}-${spool.slot}"), padding = 12.dp) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            FilamentSwatch(spool.colour, 28, spool.resolvedOpacity)
            Column(Modifier.weight(1f)) {
                Text(spool.title, fontWeight = FontWeight.SemiBold, maxLines = 2)
                Text("${spool.material} · ${spool.colour}", color = Palette.secondary, fontSize = 12.sp)
                linked?.let {
                    Text("Saved: ${it.title}", color = Palette.filament, fontSize = 12.sp)
                }
            }
        }
    }
}

@Composable
private fun SpareRow(spool: SpareFilament, loadedIn: List<String> = emptyList(), enabled: Boolean, edit: () -> Unit, remove: () -> Unit) {
    GlassCard(Modifier.fillMaxWidth().testTag("spare-filament-${spool.id}"), padding = 12.dp) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            FilamentSwatch(spool.colour, 32, spool.resolvedOpacity)
            Column(Modifier.weight(1f)) {
                val badge = listOfNotNull(
                    if (loadedIn.isNotEmpty()) "Loaded in ${loadedIn.joinToString(", ")}" else null,
                    spool.vendor?.takeIf { it.isNotBlank() },
                    spool.resolvedOpacity.title.takeIf { spool.resolvedOpacity != FilamentOpacity.OPAQUE },
                ).joinToString(" · ")
                if (badge.isNotEmpty()) Text(badge, color = Palette.filament, fontSize = 12.sp)
                Text(spool.title, fontWeight = FontWeight.SemiBold, maxLines = 2)
                Text(if (spool.name == null) spool.colour else "${spool.material} · ${spool.colour}", color = Palette.secondary, fontSize = 12.sp)
                spool.settings?.summary?.takeIf { it.isNotEmpty() }?.let { Text(it, fontSize = 12.sp) }
            }
            TextButton(onClick = edit, enabled = enabled, modifier = Modifier.semantics { contentDescription = "Edit ${spool.title}" }) { Text("Edit") }
            IconButton(onClick = remove, enabled = enabled) { Icon(CIcons.Trash, "Remove ${spool.title}", tint = Palette.failed) }
        }
    }
}

@Composable
internal fun FilamentSwatch(hex: String?, diameter: Int, opacity: FilamentOpacity = FilamentOpacity.infer(hex),
                           selected: Boolean = false, modifier: Modifier = Modifier) {
    val ring = if (selected) Palette.filament else Color.White.copy(alpha = 0.45f)
    Canvas(modifier.size(diameter.dp).clip(CircleShape).semantics { contentDescription = "${opacity.title} ${hex.orEmpty()}" }) {
        if (opacity == FilamentOpacity.OPAQUE) drawCircle(hexColor(hex))
        else {
            val step = size.width / 6
            for (i in 0..5) for (j in 0..5) {
                drawRect(if ((i + j) % 2 == 0) Color(0xFF60646B) else Color(0xFF9398A0),
                    Offset(i * step, j * step), Size(step + 1, step + 1))
            }
            if (opacity == FilamentOpacity.TRANSLUCENT) drawCircle(hexColor(hex).copy(alpha = 0.61f))
            else drawCircle(Color.White.copy(alpha = 0.8f), size.width * 0.39f, style = Stroke(1.5.dp.toPx()))
            drawCircle(Color.White.copy(alpha = 0.7f), size.width * 0.09f, Offset(size.width * 0.33f, size.height * 0.3f))
        }
        val width = (if (selected) 3 else 1).dp.toPx()
        drawCircle(ring, (size.width - width) / 2, style = Stroke(width))
    }
}

@Composable
private fun PresetPicker(close: () -> Unit, choose: (FilamentPreset) -> Unit, destinationId: String? = null,
                         fallback: (String, FilamentSlicerSettings) -> Unit) {
    var catalog by remember(destinationId) { mutableStateOf<FilamentPresetsCatalog?>(null) }
    var query by remember { mutableStateOf("") }
    var error by remember(destinationId) { mutableStateOf<String?>(null) }
    LaunchedEffect(destinationId) {
        try { catalog = Counterpart.instance.companion.filamentPresets(destinationId = destinationId) }
        catch (e: CancellationException) { throw e }
        catch (_: Exception) { error = "Couldn’t load presets. Check your computer’s connection and try again." }
    }
    AlertDialog(onDismissRequest = close, title = { Text("Start from Slicer Preset") }, text = {
        Column {
            OutlinedTextField(query, { query = it }, label = { Text("Search presets") }, singleLine = true)
            val data = catalog
            if (data == null) Text(error ?: "Reading presets…")
            else {
                val results = data.presets.filter { "${it.displayName} ${it.vendor} ${it.material} ${it.id}".contains(query.trim(), true) }
                val defaults = data.fallbackDefaults.filterKeys { it.contains(query.trim(), true) }
                LazyColumn {
                    for (source in listOf("user", "system")) {
                        val matches = results.filter { it.source == source }
                        if (matches.isNotEmpty()) item { SectionTitle(if (source == "user") "User Presets" else "System Presets") }
                        items(matches) { preset ->
                            Row(Modifier.fillMaxWidth().clickable { choose(preset) }.padding(vertical = 10.dp),
                                horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                                FilamentSwatch(preset.defaultColour, 24, preset.defaultOpacity)
                                Column(Modifier.weight(1f)) {
                                    Text(preset.displayName, fontWeight = FontWeight.SemiBold)
                                    Text("${preset.vendor} · ${preset.material}", fontSize = 12.sp)
                                    if (preset.id != preset.displayName) Text(preset.id, fontSize = 12.sp, color = Palette.secondary)
                                }
                            }
                        }
                    }
                    if (defaults.isNotEmpty()) item { SectionTitle("Material Defaults") }
                    defaults.forEach { (material, settings) ->
                        item { TextButton({ fallback(material, settings) }) { Text("$material · ${settings.summary}") } }
                    }
                    if (results.isEmpty() && defaults.isEmpty()) item { Text("No matching presets.") }
                }
            }
        }
    }, confirmButton = { TextButton(close) { Text("Cancel") } })
}

@Composable
private fun SpareEditor(form: SpareFilamentForm, librarySize: Int, enabled: Boolean, change: (SpareFilamentForm) -> Unit,
                        invalid: Set<String>, offersPresets: Boolean = true, destinationId: String? = null, validate: (Set<String>) -> Unit) {
    var picking by remember { mutableStateOf(false) }
    var revision by remember { mutableStateOf(0) }
    var solidColour by remember(form.id) { mutableStateOf(if (form.opacity == FilamentOpacity.CLEAR) "#808080" else form.colour) }
    fun apply(next: SpareFilamentForm) {
        if (next.opacity != FilamentOpacity.CLEAR && next.hex != null) solidColour = next.colour
        change(next)
        validate(emptySet())
        revision++
        picking = false
    }
    if (offersPresets && picking) PresetPicker({ picking = false }, { apply(form.applyPreset(it)) }, destinationId = destinationId) { material, settings ->
        val inferred = FilamentOpacity.infer(null, material)
        val nextColour = if (inferred == FilamentOpacity.CLEAR) "#00000000" else solidColour
        apply(form.copy(material = material, settings = settings, basePreset = null, filamentId = null,
            opacity = inferred, colour = nextColour, vendor = "", source = "manual"))
    }
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        if (offersPresets) SecondaryButton("Start from Slicer Preset", Modifier.fillMaxWidth().testTag("spare-start-preset"), enabled = enabled) { picking = true }
        form.basePreset?.let { Text(it, color = Palette.secondary, fontSize = 13.sp) }
        OutlinedTextField(form.material, { change(form.copy(material = it.take(120))) }, Modifier.fillMaxWidth().testTag("spare-material"),
            label = { Text("Material") }, placeholder = { Text("PLA Wood") }, singleLine = true, enabled = enabled)
        Text("Opacity")
        Segmented(FilamentOpacity.entries.map { it.title }, form.opacity.ordinal, enabled,
            tags = FilamentOpacity.entries.map { "spare-opacity-${it.wire}" }) {
            val next = FilamentOpacity.entries[it]
            if (next != form.opacity) {
                if (form.opacity != FilamentOpacity.CLEAR && form.hex != null) solidColour = form.colour
                val nextColour = if (next == FilamentOpacity.CLEAR) "#00000000" else solidColour
                change(form.copy(opacity = next, colour = nextColour))
            }
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            FilamentSwatch(form.hex, 36, form.opacity)
            OutlinedTextField(if (form.opacity == FilamentOpacity.CLEAR) "#00000000" else form.colour, {
                val value = it.take(9)
                val nextOpacity = if (value.removePrefix("#").length == 8) FilamentOpacity.infer(value) else form.opacity
                if (nextOpacity != FilamentOpacity.CLEAR) solidColour = value
                change(form.copy(colour = value, opacity = nextOpacity))
            }, Modifier.weight(1f).testTag("spare-colour"),
                label = { Text("Hex Color") }, placeholder = { Text("#RRGGBB") }, singleLine = true, enabled = enabled && form.opacity != FilamentOpacity.CLEAR,
                textStyle = androidx.compose.ui.text.TextStyle(fontFamily = FontFamily.Monospace))
        }
        if (form.opacity != FilamentOpacity.CLEAR) Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            SWATCHES.forEach { hex ->
                val chosen = form.hex?.take(7) == hex
                Box(Modifier.size(32.dp).clip(CircleShape).background(hexColor(hex))
                    .border(if (chosen) 3.dp else 1.dp, if (chosen) Palette.filament else Color.White.copy(alpha = 0.35f), CircleShape)
                    .clickable(enabled = enabled, role = Role.Button) { solidColour = hex; change(form.copy(colour = hex)) }
                    .semantics { contentDescription = "Color $hex" })
            }
        }
        OutlinedTextField(form.name, { change(form.copy(name = it.take(160))) }, Modifier.fillMaxWidth().testTag("spare-name"),
            label = { Text("Name") }, placeholder = { Text("Optional, such as Walnut") }, singleLine = true, enabled = enabled)
        OutlinedTextField(form.vendor, { change(form.copy(vendor = it)) }, Modifier.fillMaxWidth(), label = { Text("Brand") }, singleLine = true, enabled = enabled)
        OutlinedTextField(form.finish, { change(form.copy(finish = it)) }, Modifier.fillMaxWidth(), label = { Text("Finish") }, singleLine = true, enabled = enabled)
        OutlinedTextField(form.notes, { change(form.copy(notes = it)) }, Modifier.fillMaxWidth(), label = { Text("Notes") }, singleLine = true, enabled = enabled)
        androidx.compose.runtime.key(revision) {
            SlicerEditor(form.settings, enabled, { change(form.copy(settings = it)) }, invalid, validate)
        }
        (if (invalid.isNotEmpty()) "Check ${invalid.joinToString()}." else form.problem(librarySize))?.let {
            Text(it, color = Palette.needsYou, fontSize = 13.sp)
        }
    }
}

@Composable
private fun SlicerEditor(settings: FilamentSlicerSettings, enabled: Boolean, update: (FilamentSlicerSettings) -> Unit,
                         invalid: Set<String>, validate: (Set<String>) -> Unit) {
    // Keep partial numeric input across collapse/expand. An invalid draft must never save a previous value.
    val drafts = remember { androidx.compose.runtime.mutableStateMapOf<String, String>() }
    @Composable
    fun field(label: String, value: Number?, min: Number, max: Number, set: (Number?) -> FilamentSlicerSettings) {
        val whole = min is Int
        OutlinedTextField(drafts[label] ?: value?.toString().orEmpty(), { raw ->
            drafts[label] = raw
            val number = if (whole) raw.toIntOrNull() else raw.replace(',', '.').toDoubleOrNull()
            val valid = raw.isBlank() || (number != null && number.toDouble() in min.toDouble()..max.toDouble())
            validate(if (valid) invalid - label else invalid + label)
            if (valid) update(set(number))
        }, Modifier.fillMaxWidth(), enabled = enabled, singleLine = true,
            isError = label in invalid, label = { Text(label) },
            supportingText = if (label in invalid) ({ Text("Enter $min–$max") }) else null,
            keyboardOptions = KeyboardOptions(keyboardType = if (whole) KeyboardType.Number else KeyboardType.Decimal))
    }
    @Composable
    fun section(title: String, content: @Composable () -> Unit) {
        var open by remember { mutableStateOf(false) }
        SecondaryButton((if (open) "− " else "+ ") + title, Modifier.fillMaxWidth()) { open = !open }
        if (open) content()
    }
    with(settings) {
        section("Temperatures (°C)") {
            field("Nozzle, first layer", nozzleTempInitial, 1, 350) { copy(nozzleTempInitial = it?.toInt()) }
            field("Nozzle, other layers", nozzleTemp, 1, 350) { copy(nozzleTemp = it?.toInt()) }
            field("Minimum nozzle", nozzleTempMin, 1, 350) { copy(nozzleTempMin = it?.toInt()) }
            field("Maximum nozzle", nozzleTempMax, 1, 350) { copy(nozzleTempMax = it?.toInt()) }
            field("Textured, first layer", bedTempTexturedInitial, 0, 150) { copy(bedTempTexturedInitial = it?.toInt()) }
            field("Textured, other layers", bedTempTextured, 0, 150) { copy(bedTempTextured = it?.toInt()) }
            field("Smooth, first layer", bedTempSmoothInitial, 0, 150) { copy(bedTempSmoothInitial = it?.toInt()) }
            field("Smooth, other layers", bedTempSmooth, 0, 150) { copy(bedTempSmooth = it?.toInt()) }
            field("Cool, first layer", bedTempCoolInitial, 0, 150) { copy(bedTempCoolInitial = it?.toInt()) }
            field("Cool, other layers", bedTempCool, 0, 150) { copy(bedTempCool = it?.toInt()) }
            field("SuperTack, first layer", bedTempSuperTackInitial, 0, 150) { copy(bedTempSuperTackInitial = it?.toInt()) }
            field("SuperTack, other layers", bedTempSuperTack, 0, 150) { copy(bedTempSuperTack = it?.toInt()) }
            field("Engineering, first layer", bedTempEngInitial, 0, 150) { copy(bedTempEngInitial = it?.toInt()) }
            field("Engineering, other layers", bedTempEng, 0, 150) { copy(bedTempEng = it?.toInt()) }
            field("Chamber", chamberTemp, 0, 100) { copy(chamberTemp = it?.toInt()) }
            field("Softening", softeningTemp, 20, 300) { copy(softeningTemp = it?.toInt()) }
        }
        section("Flow & Speed") {
            field("Flow ratio", flowRatio, 0.5, 1.5) { copy(flowRatio = it?.toDouble()) }
            field("Maximum flow (mm³/s)", maxVolumetricSpeed, 0.5, 100.0) { copy(maxVolumetricSpeed = it?.toDouble()) }
            field("Pressure advance", pressureAdvance, 0.0, 2.0) { copy(pressureAdvance = it?.toDouble()) }
            field("Diameter (mm)", diameterMm, 1.5, 3.0) { copy(diameterMm = it?.toDouble()) }
            field("Density (g/cm³)", density, 0.5, 5.0) { copy(density = it?.toDouble()) }
            field("Shrinkage (%)", shrinkagePct, 80.0, 120.0) { copy(shrinkagePct = it?.toDouble()) }
            field("Cost per kg", costPerKg, 0.0, 10000.0) { copy(costPerKg = it?.toDouble()) }
        }
        section("Cooling") {
            field("Minimum fan (%)", fanMinSpeed, 0, 100) { copy(fanMinSpeed = it?.toInt()) }
            field("Maximum fan (%)", fanMaxSpeed, 0, 100) { copy(fanMaxSpeed = it?.toInt()) }
            field("First layers without cooling", noCoolingFirstLayers, 0, 100) { copy(noCoolingFirstLayers = it?.toInt()) }
            field("Full fan at layer", fullFanSpeedLayer, 0, 100) { copy(fullFanSpeedLayer = it?.toInt()) }
            field("Slow down below (s)", slowDownLayerTime, 0.0, 300.0) { copy(slowDownLayerTime = it?.toDouble()) }
            field("Minimum speed (mm/s)", slowDownMinSpeed, 1.0, 500.0) { copy(slowDownMinSpeed = it?.toDouble()) }
            field("Overhang fan (%)", overhangFanSpeed, 0, 100) { copy(overhangFanSpeed = it?.toInt()) }
            field("Auxiliary fan (%)", auxFanSpeed, 0, 100) { copy(auxFanSpeed = it?.toInt()) }
            field("Exhaust fan (%)", exhaustFanSpeed, 0, 100) { copy(exhaustFanSpeed = it?.toInt()) }
        }
        section("Retraction & Drying") {
            field("Length (mm)", retractionLength, 0.0, 15.0) { copy(retractionLength = it?.toDouble()) }
            field("Speed (mm/s)", retractionSpeed, 1.0, 150.0) { copy(retractionSpeed = it?.toDouble()) }
            field("Z hop (mm)", zHop, 0.0, 10.0) { copy(zHop = it?.toDouble()) }
            Text("Wipe")
            Segmented(listOf("Default", "Off", "On"), listOf(null, false, true).indexOf(wipe), enabled) {
                update(copy(wipe = listOf(null, false, true)[it]))
            }
            field("Wipe distance (mm)", wipeDistance, 0.0, 20.0) { copy(wipeDistance = it?.toDouble()) }
            field("Drying temperature (°C)", dryingTemp, 30, 120) { copy(dryingTemp = it?.toInt()) }
            field("Drying time (hours)", dryingHours, 1, 72) { copy(dryingHours = it?.toInt()) }
            field("Required nozzle hardness (HRC)", requiredNozzleHrc, 0, 100) { copy(requiredNozzleHrc = it?.toInt()) }
        }
    }
}

@Composable
internal fun SpoolPhotoPicker(title: String, destination: String?, enabled: Boolean, busy: (Boolean) -> Unit,
                              done: (CompanionClient.PhotoScan) -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var menu by remember { mutableStateOf(false) }
    var reading by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    fun read(uri: android.net.Uri, camera: File? = null) {
        reading = true
        busy(true)
        error = null
        scope.launch {
            try {
                val scan = withContext(Dispatchers.IO) {
                    val type = if (camera != null) "image/jpeg" else context.contentResolver.getType(uri).orEmpty()
                    val bytes = context.contentResolver.openInputStream(uri)?.use { input ->
                        val output = java.io.ByteArrayOutputStream()
                        val buffer = ByteArray(64 * 1024)
                        while (true) {
                            val count = input.read(buffer)
                            if (count < 0) break
                            if (output.size() + count > 15 * 1024 * 1024)
                                throw CompanionException("too-large", "Choose a photo up to 15 MB.")
                            output.write(buffer, 0, count)
                        }
                        output.toByteArray()
                    } ?: throw java.io.IOException()
                    Counterpart.instance.companion.identifyFilament(bytes, type, destination)
                }
                done(scan)
            } catch (e: CancellationException) { throw e }
            catch (e: CompanionException) { error = e.message }
            catch (_: Exception) { error = "Couldn’t read the photo. Try another or enter the filament manually." }
            finally { camera?.delete(); reading = false; busy(false) }
        }
    }
    val choose = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri -> uri?.let { read(it) } }
    val capturePhoto = rememberCameraCapture(
        onError = { error = it },
        onCaptured = { file -> read(android.net.Uri.fromFile(file), file) },
    )
    SecondaryButton(if (reading) "Reading spool label…" else title, Modifier.fillMaxWidth(),
        enabled = enabled && !reading, icon = CIcons.Camera) { menu = true }
    error?.let { Text(it, color = Palette.needsYou) }
    if (menu) AlertDialog(onDismissRequest = { menu = false }, title = { Text("Scan Spool Photo") },
        text = {
            Column {
                Text("Your computer’s AI provider will read the label. Review the details before saving.")
                TextButton({ menu = false; capturePhoto() }) { Text("Take Photo") }
                TextButton({ menu = false; choose.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) }) { Text("Choose Photo") }
            }
        }, confirmButton = { TextButton({ menu = false }) { Text("Cancel") } })
}

@Composable
internal fun ScannedSlotEditor(scan: CompanionClient.PhotoScan, count: Int, cancel: () -> Unit,
                               offersPresets: Boolean = true, destinationId: String? = null, saved: (List<SpareFilament>) -> Unit) {
    var form by remember { mutableStateOf(scan.draft) }
    var invalid by remember { mutableStateOf(emptySet<String>()) }
    var saving by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var uncertain by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    AlertDialog(onDismissRequest = { if (!saving) cancel() }, title = { Text("Add Filament") }, text = {
        Column {
            error?.let { Text(it, color = Palette.needsYou) }
            Column(Modifier.verticalScroll(rememberScrollState())) {
                scan.warnings.forEach { Text(it, color = Palette.secondary) }
                SpareEditor(form, count, !saving, { form = it }, invalid, offersPresets = offersPresets, destinationId = destinationId) { invalid = it }
            }
        }
    }, dismissButton = { TextButton(cancel, enabled = !saving) { Text("Cancel") } }, confirmButton = {
        TextButton({
            saving = true
            scope.launch {
                try {
                    val result = Counterpart.instance.companion.saveSpareFilament(form)
                    if (result.isEmpty()) throw CompanionException.unreachable
                    saved(result)
                } catch (e: CancellationException) { throw e }
                catch (e: Exception) {
                    uncertain = e !is CompanionException || e.isUnreachable
                    error = if (uncertain) FILAMENT_LIBRARY_UNCONFIRMED else e.message
                } finally { saving = false }
            }
        }, enabled = !saving && !uncertain && invalid.isEmpty() && form.problem(count) == null) { Text("Save and Assign") }
    })
}
