package com.scantomake.counterpart.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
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
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.scantomake.counterpart.api.CompanionException
import com.scantomake.counterpart.api.PlatePlan
import com.scantomake.counterpart.api.Project
import com.scantomake.counterpart.api.ProjectWords
import com.scantomake.counterpart.app.AppState
import com.scantomake.counterpart.app.Counterpart
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

const val PLATE_UNCONFIRMED = "Counterpart couldn’t confirm the new plate. Check your projects before creating another one."

/**
 * Print Together (`POST /v1/objects/plate`): finished STL or 3MF models (including repeated copies of the same
 * project) join on one plate for the chosen printer, as on the Mac. Each copy has its own spool or shares one; the
 * printer's spool limit (its MCP's `plateFilamentLimit`) is said before Create Plate. The originals stay as they are.
 * A lost reply is never sent again: the person checks the project list first. [done] gets the new plate, or null.
 */
@Composable
fun PrintTogetherScreen(start: PlatePlan, done: (Project?) -> Unit) {
    val client = Counterpart.instance.companion
    val state = AppState.of(LocalContext.current)
    val scope = rememberCoroutineScope()
    val catalog by state.catalog.collectAsState()
    val printers = catalog?.destinations.orEmpty().filter { it.capabilities?.plateLayout == true && !it.isMonitoring }
    var picks by remember(start.id) { mutableStateOf(start) }
    val active = printers.find { it.id == picks.printer.id }
    val plan = picks.copy(printer = active ?: picks.printer)
    var search by remember { mutableStateOf("") }
    var creating by remember { mutableStateOf(false) }
    var problem by remember { mutableStateOf<String?>(null) }
    var checkLibrary by remember { mutableStateOf(false) }
    val items = plan.items
    val locked = creating || checkLibrary

    fun create() {
        if (locked || active == null || !plan.canCreate) return
        // The picks as they are now: a project that changed or went busy since Print Together opened is not sent.
        val latest = state.projects.value
        val stale = items.any { item ->
            val now = latest.firstOrNull { it.id == item.id }
            now == null || now.updatedAtMs.toLong() != item.updatedAtMs || !PlatePlan.canUse(now) || item.id in state.sending.value
        }
        if (stale) { problem = "A selected project changed or is unavailable. Reopen Print Together to use the latest models."; return }
        creating = true; problem = null
        scope.launch {
            try {
                val made = client.makePlate(plan.printer.id, items)
                if (made.id in items.map { it.id }) throw CompanionException("invalid-response", "Your computer sent something this app doesn't understand. Update both apps.")
                state.show(made)
                done(made)
            } catch (e: CancellationException) { throw e
            } catch (e: CompanionException) {
                creating = false
                // A lost reply may follow a plate that was made: never send it again by itself.
                if (e.isUnreachable) { checkLibrary = true; problem = PLATE_UNCONFIRMED; state.scope.launch { state.load() } }
                else problem = e.message
            } catch (_: Exception) {
                creating = false; checkLibrary = true; problem = PLATE_UNCONFIRMED
                state.scope.launch { state.load() }
            }
        }
    }

    BackHandler { if (!creating) done(null) }

    Column(Modifier.fillMaxSize().background(Color.Black).statusBarsPadding().navigationBarsPadding().testTag("print-together-screen")) {
        Row(Modifier.fillMaxWidth().padding(4.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = { done(null) }, enabled = !creating) { Icon(CIcons.Close, if (checkLibrary) "Close" else "Cancel") }
            Text("Print Together", Modifier.weight(1f), fontWeight = FontWeight.SemiBold, fontSize = 17.sp)
        }
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text("Arrange 2–64 finished STL or 3MF models on one plate for ${plan.printer.name}, including repeated copies. The original projects stay unchanged.", color = Palette.secondary)
            if (plan.id.isEmpty() || printers.size > 1 || active == null) {
                var choosing by remember { mutableStateOf(false) }
                Box {
                    SecondaryButton("Printer · ${plan.printer.name}", Modifier.fillMaxWidth(), enabled = !locked) { choosing = true }
                    DropdownMenu(choosing, onDismissRequest = { choosing = false }) {
                        printers.forEach { printer ->
                            DropdownMenuItem(text = { Text("${printer.name} · ${printer.stateWords}") },
                                enabled = printer.offersPlateLayout, onClick = {
                                    picks = plan.copy(printer = printer)
                                    choosing = false
                                    problem = null
                                })
                        }
                    }
                }
            }
            if (active?.offersPlateLayout != true) Text("Choose an available printer or reconnect this one.", color = Palette.needsYou)
            Segmented(listOf("A spool per model", "One shared spool"), if (plan.shared) 1 else 0, enabled = !locked) { picks = plan.sharing(it == 1) }
            if (plan.projects.isNotEmpty()) {
                if (plan.projects.size > 1) OutlinedTextField(search, { search = it.take(80) }, Modifier.fillMaxWidth().testTag("plate-search"),
                    label = { Text("Find a project") }, singleLine = true, leadingIcon = { Icon(CIcons.Search, null) }, enabled = !locked)
                val filtered = plan.projects.filter { it.id == plan.id || search.isBlank() || ProjectWords.title(it).contains(search.trim(), ignoreCase = true) }
                GlassCard(Modifier.fillMaxWidth(), padding = 4.dp) {
                    Column {
                        filtered.forEachIndexed { index, project ->
                            if (index > 0) HorizontalDivider(color = Color.White.copy(alpha = 0.08f))
                            PlateProjectRow(project, plan, enabled = !locked,
                                toggle = { picks = plan.toggle(project.id) },
                                addCopy = { picks = plan.addCopy(project.id) },
                                removeCopy = { picks = plan.removeCopy(project.id) },
                                colour = { entryKey, otherKey -> picks = plan.useEntryColour(entryKey, otherKey) })
                        }
                        if (plan.projects.size > 1 && filtered.none { it.id != plan.id }) Text("No other matching projects.", Modifier.padding(12.dp), color = Palette.secondary)
                    }
                }
                val colours = plan.colourCount
                Text("${items.size} selected · $colours ${if (colours == 1) "color" else "colors"}", Modifier.testTag("plate-summary"), fontWeight = FontWeight.SemiBold)
                Text(if (plan.shared) "Choose one spool for the whole plate in the preview."
                    else "Use the same color number to share a spool. Choose the spools in the preview.", color = Palette.secondary, fontSize = 13.sp)
            } else GlassCard(Modifier.fillMaxWidth()) {
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text("No ready STL or 3MF projects yet", fontWeight = FontWeight.SemiBold)
                    Text("Finished STL and 3MF projects appear here when their models are ready.", color = Palette.secondary, fontSize = 13.sp)
                }
            }
            val limit = plan.exceededSpoolLimit
            if (limit != null) Text("⚠ This printer supports up to $limit colors on one plate. Share a spool or choose fewer projects.",
                Modifier.testTag("plate-spool-limit"), color = Palette.needsYou)
            else problem?.let { Text("⚠ $it", Modifier.testTag("plate-problem"), color = Palette.needsYou) }
        }
        Row(Modifier.fillMaxWidth().padding(16.dp), horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
            SecondaryButton(if (checkLibrary) "Close" else "Cancel", Modifier.weight(1f), enabled = !creating) { done(null) }
            PrimaryButton(if (creating) "Creating plate…" else "Create Plate", Modifier.weight(1f).testTag("create-plate"),
                enabled = active != null && plan.canCreate && !locked) { create() }
            if (creating) CircularProgressIndicator(Modifier.size(18.dp), color = Palette.filament, strokeWidth = 2.dp)
        }
    }
}

@Composable
private fun PlateProjectRow(
    project: Project,
    plan: PlatePlan,
    enabled: Boolean,
    toggle: () -> Unit,
    addCopy: () -> Unit,
    removeCopy: () -> Unit,
    colour: (Int, Int?) -> Unit,
) {
    val entries = plan.entriesOf(project.id)
    val count = entries.size
    val total = plan.entries.size
    val title = ProjectWords.title(project)
    val canToggle = enabled && project.id != plan.id && (count > 0 || total < PlatePlan.LIMIT)
    val canDec = enabled && count > 0 && !(project.id == plan.id && count <= 1)
    val canInc = enabled && total < PlatePlan.LIMIT
    Column(Modifier.fillMaxWidth()) {
        Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).testTag("plate-project-${project.id}")
            .toggleable(value = count > 0, enabled = canToggle, role = Role.Checkbox) { toggle() }.padding(horizontal = 8.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Checkbox(count > 0, null, enabled = canToggle)
            Box(Modifier.size(36.dp).clip(RoundedCornerShape(8.dp)).background(Palette.glass), contentAlignment = Alignment.Center) {
                Icon(CIcons.Cube, null, Modifier.size(18.dp), tint = Palette.secondary)
            }
            Text(title, Modifier.weight(1f), maxLines = 2)
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                Text("−", Modifier.clip(RoundedCornerShape(8.dp)).background(Palette.card)
                    .clickable(enabled = canDec, role = Role.Button) { removeCopy() }
                    .semantics { contentDescription = "Remove a copy of $title" }
                    .testTag("plate-dec-${project.id}").padding(horizontal = 10.dp, vertical = 6.dp),
                    color = if (canDec) Color.White else Palette.secondary, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                Text("${count}×", Modifier.testTag("plate-count-${project.id}").padding(horizontal = 4.dp), fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                Text("+", Modifier.clip(RoundedCornerShape(8.dp)).background(Palette.card)
                    .clickable(enabled = canInc, role = Role.Button) { addCopy() }
                    .semantics { contentDescription = "Add another copy of $title" }
                    .testTag("plate-inc-${project.id}").padding(horizontal = 10.dp, vertical = 6.dp),
                    color = if (canInc) Palette.filament else Palette.secondary, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
            }
            if (!plan.shared && entries.size == 1) {
                PlateEntryColourMenu(plan, entries[0], title, "plate-colour-${project.id}", enabled) { otherKey -> colour(entries[0].key, otherKey) }
            }
        }
        if (!plan.shared && entries.size > 1) {
            Column(Modifier.fillMaxWidth().padding(start = 52.dp, end = 8.dp, bottom = 8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                entries.forEachIndexed { idx, entry ->
                    val copyTitle = if (idx == 0) title else "$title (${idx + 1})"
                    val tag = if (idx == 0) "plate-colour-${project.id}" else "plate-colour-${project.id}-${idx + 1}"
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                        Text("Copy ${idx + 1}", color = Palette.secondary, fontSize = 13.sp)
                        PlateEntryColourMenu(plan, entry, copyTitle, tag, enabled) { otherKey -> colour(entry.key, otherKey) }
                    }
                }
            }
        }
    }
}

@Composable
private fun PlateEntryColourMenu(
    plan: PlatePlan,
    entry: PlatePlan.Entry,
    label: String,
    tag: String,
    enabled: Boolean,
    onChoose: (Int?) -> Unit,
) {
    val number = plan.colourFor(entry.key) ?: return
    var open by remember(entry.key) { mutableStateOf(false) }
    Box {
        Text("Color $number", Modifier.clip(RoundedCornerShape(12.dp)).background(Palette.card)
            .clickable(enabled = enabled, role = Role.Button) { open = true }
            .semantics { contentDescription = "Color for $label"; stateDescription = "Color $number" }
            .testTag(tag).padding(horizontal = 10.dp, vertical = 8.dp), color = Palette.filament, fontSize = 14.sp)
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            DropdownMenuItem(text = { Text("Use its own spool") }, onClick = { open = false; onChoose(null) })
            plan.entries.filter { it.key != entry.key && plan.colourFor(it.key) != number }.forEach { other ->
                val otherLabel = plan.labelFor(other.key)
                if (otherLabel.isNotEmpty()) {
                    DropdownMenuItem(text = { Text("Share with $otherLabel") }, onClick = { open = false; onChoose(other.key) })
                }
            }
        }
    }
}
