package com.scantomake.counterpart.ui

import androidx.activity.compose.BackHandler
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
import com.scantomake.counterpart.api.SpareFilament
import com.scantomake.counterpart.api.SpareFilamentForm
import com.scantomake.counterpart.app.AppState
import com.scantomake.counterpart.app.Counterpart
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/** What Settings → Printers says about the library on every layout (the Mac's sheet, word for word). */
const val FILAMENT_LIBRARY_LINE = "Counterpart can suggest these spares when designing a project. To print with one, load it into your printer first."
const val FILAMENT_LIBRARY_UNCONFIRMED = "Counterpart couldn’t confirm the change. Reload the library to check your spares."

/** A few common spool colours to start from; the hex field takes any other. */
private val SWATCHES = listOf("#FFFFFF", "#000000", "#808080", "#C12E1F", "#F4B400", "#2E7D32", "#1E5BB8", "#7C4F35")

/**
 * Settings → Printers → Filament Library (docs/protocols/settings.md): the spare spools the computer keeps for designs,
 * as on the Mac. The library has no printer or tray: printing with a spare still means loading it first. A save whose
 * reply was lost is never sent again by itself: the list is read again before another change.
 */
@Composable
fun FilamentLibraryScreen(back: () -> Unit) {
    val client = Counterpart.instance.companion
    val state = AppState.of(LocalContext.current)
    val scope = rememberCoroutineScope()
    val changes by state.settingsChanges.collectAsState()
    var spools by remember { mutableStateOf<List<SpareFilament>?>(null) }
    var form by remember { mutableStateOf<SpareFilamentForm?>(null) }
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

    fun change(operation: suspend () -> List<SpareFilament>, saving: Boolean) {
        if (busy) return
        busy = true; problem = null
        scope.launch {
            try {
                spools = operation()
                form = null
                if (saving) search = ""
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

    BackHandler { if (form != null && !busy) { form = null; problem = null } else if (!busy) back() }

    Column(Modifier.fillMaxSize().background(Color.Black).statusBarsPadding().navigationBarsPadding().testTag("filament-library-screen")) {
        Row(Modifier.fillMaxWidth().padding(4.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = { if (form != null) { form = null; problem = null } else back() }, enabled = !busy) { Icon(CIcons.Back, "Back") }
            val editing = form
            Text(when { editing == null -> "Filament Library"; editing.id == null -> "Add Spare Spool"; else -> "Edit Spare Spool" },
                Modifier.weight(1f).semantics { heading() }, fontWeight = FontWeight.SemiBold, fontSize = 17.sp)
            if (busy || reading) CircularProgressIndicator(Modifier.size(18.dp).padding(end = 4.dp), color = Palette.filament, strokeWidth = 2.dp)
        }
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(FILAMENT_LIBRARY_LINE, color = Palette.secondary, fontSize = 14.sp)
            val editing = form
            val list = spools
            when {
                editing != null -> SpareEditor(editing, librarySize = list?.size ?: 0, enabled = !busy, change = { form = it })
                list == null -> if (!reading && !busy) SecondaryButton("Reload Library", Modifier.fillMaxWidth().testTag("reload-filament-library"), icon = CIcons.Refresh) { problem = null; reload++ }
                    else Text("Reading your filament library…", color = Palette.secondary)
                list.isEmpty() -> GlassCard(Modifier.fillMaxWidth()) {
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text("No spare spools yet", fontWeight = FontWeight.SemiBold)
                        Text("Add the material and color from a spool’s label.", color = Palette.secondary, fontSize = 13.sp)
                    }
                }
                else -> {
                    OutlinedTextField(search, { search = it.take(80) }, Modifier.fillMaxWidth().testTag("filament-library-search"),
                        label = { Text("Find a material, color or name") }, singleLine = true, leadingIcon = { Icon(CIcons.Search, null) })
                    val shown = list.filter { it.matches(search) }
                    if (shown.isEmpty()) Text("No matching spools.", color = Palette.secondary)
                    shown.forEach { spool -> SpareRow(spool, enabled = !busy, edit = { problem = null; form = SpareFilamentForm.editing(spool) }, remove = { removing = spool }) }
                    if (list.size >= SpareFilamentForm.LIBRARY_LIMIT) Text("The library holds ${SpareFilamentForm.LIBRARY_LIMIT} spools. Remove a spare to add another.",
                        color = Palette.secondary, fontSize = 12.sp)
                }
            }
            problem?.let { Text(it, Modifier.testTag("filament-library-problem"), color = Palette.needsYou, fontSize = 14.sp) }
        }
        val editing = form
        val list = spools
        Row(Modifier.fillMaxWidth().padding(16.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            if (editing != null) {
                SecondaryButton("Cancel", Modifier.weight(1f), enabled = !busy) { form = null; problem = null }
                PrimaryButton(if (busy) "Saving…" else "Save", Modifier.weight(1f).testTag("save-spare-filament"),
                    enabled = !busy && editing.problem(list?.size ?: 0) == null) { change({ client.saveSpareFilament(editing) }, saving = true) }
            } else if (list != null) {
                PrimaryButton("Add Spool…", Modifier.fillMaxWidth().testTag("add-spare-filament"), icon = CIcons.Add,
                    enabled = !busy && list.size < SpareFilamentForm.LIBRARY_LIMIT) { problem = null; form = SpareFilamentForm() }
            }
        }
    }

    removing?.let { spool ->
        AlertDialog(onDismissRequest = { removing = null }, title = { Text("Remove this spare?") },
            text = { Text("${spool.title} (${spool.colour}) will be removed from the library. Your printer settings stay the same.") },
            confirmButton = { TextButton({ removing = null; change({ client.removeSpareFilament(spool.id) }, saving = false) },
                Modifier.testTag("confirm-remove-spare-filament")) { Text("Remove", color = Palette.failed) } },
            dismissButton = { TextButton({ removing = null }) { Text("Cancel") } })
    }
}

@Composable
private fun SpareRow(spool: SpareFilament, enabled: Boolean, edit: () -> Unit, remove: () -> Unit) {
    GlassCard(Modifier.fillMaxWidth().testTag("spare-filament-${spool.id}"), padding = 12.dp) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Swatch(spool.colour, 28)
            Column(Modifier.weight(1f)) {
                Text(spool.title, fontWeight = FontWeight.SemiBold, maxLines = 2)
                Text(if (spool.name == null) spool.colour else "${spool.material} · ${spool.colour}", color = Palette.secondary, fontSize = 12.sp)
            }
            TextButton(onClick = edit, enabled = enabled, modifier = Modifier.semantics { contentDescription = "Edit ${spool.title}" }) { Text("Edit") }
            IconButton(onClick = remove, enabled = enabled) { Icon(CIcons.Trash, "Remove ${spool.title}", tint = Palette.failed) }
        }
    }
}

@Composable
private fun Swatch(hex: String?, size: Int) =
    // A faint ring, so a black spool still shows on the dark screen.
    Box(Modifier.size(size.dp).clip(CircleShape).background(hexColor(hex)).border(1.dp, Color.White.copy(alpha = 0.35f), CircleShape))

@Composable
private fun SpareEditor(form: SpareFilamentForm, librarySize: Int, enabled: Boolean, change: (SpareFilamentForm) -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        OutlinedTextField(form.material, { change(form.copy(material = it.take(120))) }, Modifier.fillMaxWidth().testTag("spare-material"),
            label = { Text("Material") }, placeholder = { Text("PLA Wood") }, singleLine = true, enabled = enabled)
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Swatch(form.hex ?: "#808080", 36)
            OutlinedTextField(form.colour, { change(form.copy(colour = it.take(9))) }, Modifier.weight(1f).testTag("spare-colour"),
                label = { Text("Hex color") }, placeholder = { Text("#RRGGBB") }, singleLine = true, enabled = enabled,
                textStyle = androidx.compose.ui.text.TextStyle(fontFamily = FontFamily.Monospace))
        }
        Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            SWATCHES.forEach { hex ->
                val chosen = form.hex == hex
                Box(Modifier.size(32.dp).clip(CircleShape).background(hexColor(hex))
                    .border(if (chosen) 3.dp else 1.dp, if (chosen) Palette.filament else Color.White.copy(alpha = 0.35f), CircleShape)
                    .clickable(enabled = enabled, role = Role.Button) { change(form.copy(colour = hex)) }
                    .semantics { contentDescription = "Color $hex" })
            }
        }
        OutlinedTextField(form.name, { change(form.copy(name = it.take(160))) }, Modifier.fillMaxWidth().testTag("spare-name"),
            label = { Text("Name") }, placeholder = { Text("Optional, such as Walnut") }, singleLine = true, enabled = enabled)
        form.problem(librarySize)?.let { Text(it, color = Palette.secondary, fontSize = 12.sp) }
    }
}
