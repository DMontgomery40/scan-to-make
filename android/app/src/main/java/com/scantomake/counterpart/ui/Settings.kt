package com.scantomake.counterpart.ui

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.app.ActivityCompat
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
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
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.scantomake.counterpart.BuildConfig
import com.scantomake.counterpart.api.CompanionException
import com.scantomake.counterpart.api.ModelPreference
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import com.scantomake.counterpart.app.AppState
import com.scantomake.counterpart.app.Counterpart
import com.scantomake.counterpart.app.Diagnostics
import com.scantomake.counterpart.app.Notifications
import com.scantomake.counterpart.core.isPlainText
import com.scantomake.counterpart.core.jsonOf
import com.scantomake.counterpart.core.bool
import com.scantomake.counterpart.core.obj
import com.scantomake.counterpart.core.str
import kotlinx.serialization.json.JsonObject
import kotlinx.coroutines.launch

/** Printers: the printers configured in the MCPs on the Mac, what they're doing, and what they can do. */
@Composable
fun PrintersScreen(back: () -> Unit, isTab: Boolean = false) {
    val state = AppState.of(LocalContext.current)
    val catalog by state.catalog.collectAsState()
    val capabilities by state.capabilities.collectAsState()
    val capabilitiesLoaded by state.capabilitiesLoaded.collectAsState()
    var adding by remember { mutableStateOf(false) }
    var library by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val defaultId = catalog?.resolved(null)?.id
    var savingDefault by remember { mutableStateOf<String?>(null) }
    /** The printer that couldn't be made the default, and why. */
    var defaultProblem by remember { mutableStateOf<Pair<String, String>?>(null) }
    LaunchedEffect(defaultId) { defaultProblem = null }
    fun makeDefault(printer: String) {
        // A connection that only shows status can't print, so nothing can print there by default. An offline printer can be it.
        if (savingDefault != null || state.catalog.value?.resolved(printer)?.isMonitoring == true) return
        savingDefault = printer; defaultProblem = null
        // The app's scope: leaving this screen doesn't drop the computer's answer.
        state.scope.launch {
            try { state.makeDefaultPrinter(printer) }
            catch (e: CancellationException) { throw e }
            catch (e: Exception) {
                defaultProblem = printer to (e.message ?: "Your computer couldn’t save that change.")
                // The answer may be all that was lost: what the computer has now is what this screen shows.
                launch {
                    state.loadPrinters()
                    if (state.catalog.value?.resolved(null)?.id == printer) defaultProblem = null
                }
            } finally { savingDefault = null }
        }
    }
    LaunchedEffect(Unit) { state.loadCapabilities() }
    LaunchedEffect(Unit) { while (true) { state.loadPrinters(); kotlinx.coroutines.delay(10_000) } }
    // The computer's Add printer…, here (`printerAdd`): what the MCPs found, filled in.
    if (adding) { AddPrinterScreen(back = { adding = false }, added = { scope.launch { state.loadPrinters() } }); return }
    if (library && "filamentLibrary" in capabilities) { FilamentLibraryScreen(back = { library = false }); return }
    Column(
        Modifier.fillMaxSize().background(Color.Black).statusBarsPadding()
            .then(if (isTab) Modifier else Modifier.navigationBarsPadding())
    ) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = if (isTab) 16.dp else 4.dp, vertical = if (isTab) 12.dp else 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (!isTab) {
                IconButton(onClick = back) { Icon(CIcons.Back, "Back") }
            }
            Text("Printers", fontWeight = if (isTab) FontWeight.Bold else FontWeight.SemiBold, fontSize = if (isTab) 22.sp else 17.sp)
        }
        Column(Modifier.verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            val list = catalog?.destinations
            if (list == null) Text("Reading the printers on your computer…", color = Palette.secondary)
            else if (list.isEmpty()) Text(if ("printerAdd" in capabilities) "No printers are set up on your computer yet." else "No printers are set up on your computer yet. Add one in Counterpart on your computer (bambu-printer-mcp or mcp-3D-printer-server).", color = Palette.secondary)
            if ("printerAdd" in capabilities) PrimaryButton("Add a Printer", Modifier.fillMaxWidth().testTag("add-printer")) { adding = true }
            val severalPrinters = (list?.size ?: 0) > 1
            if ("defaultPrinter" in capabilities && !list.isNullOrEmpty()) {
                var expanded by remember { mutableStateOf(false) }
                Box(Modifier.fillMaxWidth()) {
                    Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(Palette.card)
                        .testTag("default-printer-menu").clickable(enabled = savingDefault == null) { expanded = true }
                        .padding(16.dp), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text("Default printer", fontWeight = FontWeight.SemiBold)
                            Text(list.find { it.id == defaultId }?.name ?: "Choose a printer", color = Palette.secondary)
                        }
                        Icon(CIcons.Chevron, null)
                    }
                    DropdownMenu(expanded, onDismissRequest = { expanded = false }) {
                        list.filterNot { it.isMonitoring }.forEach { printer ->
                            DropdownMenuItem(text = { Text("${printer.name} · ${printer.stateWords}") },
                                enabled = printer.id != defaultId, onClick = { expanded = false; makeDefault(printer.id) })
                        }
                    }
                }
            }
            if (severalPrinters && capabilitiesLoaded && "defaultPrinter" !in capabilities)
                Text("Update Counterpart on your computer to change the default printer here.", color = Palette.needsYou, fontSize = 13.sp)
            // Its card shows why; a printer that has left the list says so here.
            defaultProblem?.takeIf { (id, _) -> list?.none { it.id == id } == true }?.let { (_, words) -> Text(words, color = Palette.failed, fontSize = 13.sp) }
            list?.forEach { d ->
                GlassCard(Modifier.fillMaxWidth().testTag("printer-card-${d.id}")) { Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Dot(when (d.state) { "ready" -> Palette.okGreen; "busy", "printing" -> Palette.filament; "offline" -> Palette.failed; else -> Palette.secondary })
                        Spacer(Modifier.width(8.dp))
                        Text(d.name, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                        if (d.id == defaultId) Text("Default", Modifier.testTag("default-printer"), color = Palette.filament, fontSize = 12.sp)
                        else if ("defaultPrinter" in capabilities && !d.isMonitoring) TextButton(onClick = { makeDefault(d.id) }, enabled = savingDefault == null,
                            modifier = Modifier.testTag("make-default-${d.id}").semantics { contentDescription = "Make ${d.name} the default printer" }) {
                            Text(if (savingDefault == d.id) "Saving…" else "Make Default")
                        }
                    }
                    Text("${d.stateWords} · via ${d.via}", color = Palette.secondary, fontSize = 13.sp)
                    if (d.id == defaultId && severalPrinters) Text("Projects print here unless you choose another printer for them.", color = Palette.secondary, fontSize = 12.sp)
                    defaultProblem?.takeIf { it.first == d.id }?.let { Text(it.second, color = Palette.failed, fontSize = 13.sp) }
                    state.printing(d.id)?.let { Text("Printing ${state.words(it).title}", fontSize = 13.sp) }
                    d.capabilities?.let { c ->
                        Text(listOfNotNull(if (c.progress) "Progress" else null, if (c.camera != "none") "Camera" else null, if (c.pause) "Pause" else null,
                            if (c.filaments != "none") "Filaments" else null).joinToString(" · "), color = Palette.secondary, fontSize = 12.sp)
                        c.update?.message?.takeIf { it.isNotBlank() }?.let { Text(it, color = Palette.needsYou, fontSize = 12.sp) }
                    }
                    PrinterSettingsControls(d, state)
                } }
            }
            if (!isTab) {
                // The spare spools Counterpart can suggest in designs (Mac, iPhone, iPad, Android and Linux alike).
                GlassCard(Modifier.fillMaxWidth().testTag("filament-library-card")) { Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text("Filament Library", fontWeight = FontWeight.SemiBold)
                    Text(FILAMENT_LIBRARY_LINE, color = Palette.secondary, fontSize = 13.sp)
                    if ("filamentLibrary" in capabilities) SecondaryButton("Open Filament Library", Modifier.fillMaxWidth().testTag("filament-library")) { library = true }
                    else if (capabilitiesLoaded) Text("Update Counterpart on your computer to keep a filament library here.", color = Palette.needsYou, fontSize = 13.sp)
                    else Text("Checking your computer…", color = Palette.secondary, fontSize = 13.sp)
                } }
            }
            // Q9: one switch for all the printer software, after the printers whose MCP copies it updates.
            AutoUpdateMcpsSwitch()
        }
    }
}

/** The same pages the iPhone and Mac open (CounterpartKit `CounterpartIdentifiers.helpPage`, `.scanRig`). */
const val HELP_PAGE = "https://counterpart.dtmont.com/help"
const val SCAN_RIG_PAGE = "https://makerworld.com/en/models/1531561"

/** Settings: this phone's name, the Mac it's paired with, notifications and milestones. */
@Composable
fun SettingsScreen(back: () -> Unit, pairAgain: () -> Unit, openPrinters: () -> Unit, isTab: Boolean = false) {
    val context = LocalContext.current
    val app = Counterpart.instance
    val state = AppState.of(context)
    val scope = rememberCoroutineScope()
    var news by remember { mutableStateOf(false) }
    var together by remember { mutableStateOf<com.scantomake.counterpart.api.PlatePlan?>(null) }
    val catalog by state.catalog.collectAsState()
    val projects by state.projects.collectAsState()
    val sending by state.sending.collectAsState()
    val caps by state.capabilities.collectAsState()
    val plan = com.scantomake.counterpart.api.PlatePlan.fromHome(caps, catalog, projects, sending)
    if (ReleaseActions(state, plan, openPrinters, automatic = false, together = together,
            setTogether = { together = it }, manual = news, dismiss = { news = false })) return
    val status by state.status.collectAsState()
    val macName by state.macName.collectAsState()
    var name by remember { mutableStateOf(app.prefs.getString(Counterpart.DEVICE_NAME_KEY, null) ?: app.pairingStore.deviceName()) }
    var preference by remember { mutableStateOf<ModelPreference?>(null) }
    var milestones by remember { mutableStateOf<String?>(null) }
    var savingMilestones by remember { mutableStateOf(false) }
    var milestonesProblem by remember { mutableStateOf<String?>(null) }
    // The printer MCP's code design engine, as the companion reads its cad_status. Null on an older computer.
    var codeEngine by remember { mutableStateOf<JsonObject?>(null) }
    var codeEngineProblem by remember { mutableStateOf<String?>(null) }
    var settingUpCodeEngine by remember { mutableStateOf(false) }
    var forget by remember { mutableStateOf(false) }
    var diagnosticsProblem by remember { mutableStateOf<String?>(null) }
    var notifications by remember { mutableStateOf(Notifications.allowed(context)) }
    var notificationPermissionDenied by remember { mutableStateOf(false) }
    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                notifications = Notifications.allowed(context)
                if (notifications) notificationPermissionDenied = false
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }
    fun openNotificationSettings() {
        context.startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName))
    }
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        notifications = granted || Notifications.allowed(context)
        if (!granted) {
            notificationPermissionDenied = true
            val activity = context as? Activity
            if (Build.VERSION.SDK_INT >= 33 && activity != null &&
                !ActivityCompat.shouldShowRequestPermissionRationale(activity, Manifest.permission.POST_NOTIFICATIONS)
            ) {
                openNotificationSettings()
            }
        }
    }
    LaunchedEffect(Unit) {
        try {
            val settings = app.companion.settings()
            milestones = settings["milestones"].str
            preference = ModelPreference.decode(settings)
        } catch (e: CancellationException) { throw e } catch (_: Exception) {}
        try { codeEngine = app.companion.codeEngine() } catch (_: Exception) {}
    }
    // Checking or setting up: read again until it settles (an install can take minutes).
    LaunchedEffect(codeEngine?.get("state").str) {
        var reads = 0
        while (codeEngine?.get("state").str.let { it == "checking" || it == "setting-up" } && reads++ < 600) {
            kotlinx.coroutines.delay(2_000)
            try { codeEngine = app.companion.codeEngine() } catch (_: Exception) {}
        }
    }

    Column(
        Modifier.fillMaxSize().background(Color.Black).statusBarsPadding()
            .then(if (isTab) Modifier else Modifier.navigationBarsPadding())
    ) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = if (isTab) 16.dp else 4.dp, vertical = if (isTab) 12.dp else 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (!isTab) {
                IconButton(onClick = back) { Icon(CIcons.Back, "Back") }
            }
            Text("Settings", fontWeight = if (isTab) FontWeight.Bold else FontWeight.SemiBold, fontSize = if (isTab) 22.sp else 17.sp)
        }
        Column(Modifier.verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            SectionTitle("Your computer")
            GlassCard(Modifier.fillMaxWidth()) { Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(macName ?: "Your computer", fontWeight = FontWeight.SemiBold)
                Text("Address in use: ${status?.host ?: "–"}", color = Palette.secondary, fontSize = 13.sp)
                status?.expiresAtMs?.let { Text("The connection renews by itself; next renewal before ${java.text.DateFormat.getDateInstance().format(java.util.Date(it.toLong()))}", color = Palette.secondary, fontSize = 12.sp) }
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    SecondaryButton("Connect a Different Computer", Modifier.weight(1f), onClick = pairAgain)
                }
                SecondaryButton("Forget This Computer", Modifier.fillMaxWidth(), color = Palette.failed) { forget = true }
            } }

            SectionTitle("This phone")
            OutlinedTextField(name, { name = it }, Modifier.fillMaxWidth(), label = { Text("Name your computer shows") }, singleLine = true)
            SecondaryButton("Save Name", Modifier.fillMaxWidth(), enabled = isPlainText(name, 80)) { app.prefs.edit().putString(Counterpart.DEVICE_NAME_KEY, name.trim()).apply() }
            Text("Your computer shows the new name after you reopen Counterpart here.", color = Palette.secondary, fontSize = 12.sp)

            // Keep on this phone: what it keeps so projects show with the computer away,
            // the space it takes, and Clear. Same three choices as the iPhone and iPad.
            SectionTitle("Keep on this phone")
            val keep by state.library.keep.collectAsState()
            val usage by state.library.usage.collectAsState()
            com.scantomake.counterpart.api.OnDeviceLibrary.Keep.entries.forEach { choice ->
                Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(Palette.card).clickable { state.library.choose(choice) }
                    .padding(14.dp).testTag("library-keep-${choice.name.lowercase()}")) {
                    Text(choice.title, Modifier.weight(1f)); if (keep == choice) Icon(CIcons.Tick, null, tint = Palette.filament)
                }
            }
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text("Uses ${android.text.format.Formatter.formatShortFileSize(context, usage)}", Modifier.weight(1f).testTag("library-usage"), color = Palette.secondary)
                SecondaryButton("Clear", Modifier.testTag("library-clear"), enabled = usage > 0) { state.library.clear() }
            }
            Text("So your projects show even when your computer isn't answering. Pictures always come; 3D models wait for an unmetered connection unless you open one; scans only when you choose Everything. Up to ${android.text.format.Formatter.formatShortFileSize(context, keep.ceiling)}, then the projects you opened longest ago make room.",
                color = Palette.secondary, fontSize = 12.sp)

            SectionTitle("Notifications")
            if (!notifications) {
                val canAsk = Build.VERSION.SDK_INT >= 33 && !notificationPermissionDenied
                SecondaryButton(
                    if (canAsk) "Turn On Notifications" else "Open Notification Settings",
                    Modifier.fillMaxWidth().testTag("notifications-permission"),
                ) {
                    if (canAsk) permission.launch(Manifest.permission.POST_NOTIFICATIONS)
                    else openNotificationSettings()
                }
            } else SecondaryButton("Choose Which Ones", Modifier.fillMaxWidth().testTag("notifications-settings")) {
                openNotificationSettings()
            }
            Text("Print milestones (shared with ${macName ?: "your computer"})", fontWeight = FontWeight.Medium)
            val options = listOf("off" to "Off", "50" to "Halfway", "25-50-75" to "Every quarter", "every-10" to "Every 10%")
            options.forEach { (value, label) ->
                Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(Palette.card).clickable(enabled = !savingMilestones) {
                    if (savingMilestones || milestones == value) return@clickable
                    savingMilestones = true
                    milestonesProblem = null
                    scope.launch {
                        try { milestones = app.companion.changeSettings(jsonOf("milestones" to value))["milestones"].str }
                        catch (e: CancellationException) { throw e }
                        catch (e: CompanionException) { milestonesProblem = e.message }
                        catch (_: Exception) { milestonesProblem = CompanionException.unreachable.message }
                        finally { savingMilestones = false }
                    }
                }.padding(14.dp)) { Text(label, Modifier.weight(1f)); if (milestones == value) Icon(CIcons.Tick, null, tint = Palette.filament) }
            }
            milestonesProblem?.let { Text(it, Modifier.testTag("milestones-problem"), color = Palette.failed, fontSize = 13.sp) }
            Text("Notifications come from your computer over your Wi-Fi (or Tailscale). Away from both, they arrive when the phone can reach your computer again.",
                color = Palette.secondary, fontSize = 12.sp)

            SectionTitle("${macName ?: "Your computer"} · AI & Design")
            preference?.let { current -> ModelAccessSettings(current) { preference = it } }
            codeEngine?.let { cad ->
                SectionTitle("Code design engine")
                GlassCard(Modifier.fillMaxWidth().testTag("code-engine")) { Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(cad["message"].str ?: "Checking…", fontWeight = FontWeight.Medium)
                    // What it takes on disk, in the companion's words from the MCP's own figures.
                    cad["size"].str?.let { Text(it, color = Palette.secondary, fontSize = 13.sp) }
                    // A refusal shows the MCP's sentence and suggestion; its code travels with it, unread.
                    cad["result"].obj?.let { result ->
                        Text(result["message"].str ?: "", color = if (result["ok"].bool == true) Palette.filament else Palette.failed, fontSize = 13.sp)
                        result["suggestion"].str?.let { Text(it, color = Palette.secondary, fontSize = 12.sp) }
                    }
                    codeEngineProblem?.let { Text(it, color = Palette.failed, fontSize = 13.sp) }
                    fun change(remove: Boolean) {
                        if (settingUpCodeEngine) return
                        settingUpCodeEngine = true
                        scope.launch {
                            codeEngineProblem = null
                            try { codeEngine = app.companion.setUpCodeEngine(remove)["cad"].obj }
                            catch (e: CancellationException) { throw e }
                            catch (e: Exception) { codeEngineProblem = e.message ?: CompanionException.unreachable.message }
                            finally { settingUpCodeEngine = false }
                        }
                    }
                    if (cad["canSetUp"].bool == true) SecondaryButton(
                        if (settingUpCodeEngine) "Starting…" else if (cad["state"].str == "ready") "Set Up Again" else "Set Up",
                        Modifier.fillMaxWidth().testTag("code-engine-setup"),
                        enabled = !settingUpCodeEngine,
                    ) { change(false) }
                    if (cad["canTakeOut"].bool == true) SecondaryButton(
                        "Take Out", Modifier.fillMaxWidth().testTag("code-engine-take-out"), color = Palette.failed, enabled = !settingUpCodeEngine,
                    ) { change(true) }
                    Text("Designs new parts and cleans up scans as a script, and a later change starts from that script. It runs inside ${cad["server"].str ?: "your printer MCP"} on your computer, which sets it up by itself. Take Out frees its space: your designs stay, and it stays out until you press Set Up. Printing an existing model never needs it.",
                        color = Palette.secondary, fontSize = 12.sp)
                } }
            }

            SectionTitle("${macName ?: "Your computer"} · Printer Software")
            if (isTab) {
                AutoUpdateMcpsSwitch()
            }
            SecondaryButton("Printers and Their MCPs", Modifier.fillMaxWidth(), onClick = openPrinters)

            // Help, as on iPhone, Mac and Linux: the guide, privacy, reporting, and the scan rig.
            SectionTitle("Help & About")
            SecondaryButton("Open the Guide", Modifier.fillMaxWidth()) { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(HELP_PAGE))) }
            SecondaryButton("Privacy", Modifier.fillMaxWidth()) { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("$HELP_PAGE#privacy"))) }
            SecondaryButton("Report a Problem", Modifier.fillMaxWidth()) { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("$HELP_PAGE#report"))) }
            SecondaryButton("Print the Scan Rig by Kass 3D", Modifier.fillMaxWidth()) { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(SCAN_RIG_PAGE))) }
            // #799: the beta exists so testers send logs. The phone's half; the computer exports its own.
            SecondaryButton("Share Diagnostics…", Modifier.fillMaxWidth().testTag("share-diagnostics")) {
                scope.launch {
                    diagnosticsProblem = null
                    try { Diagnostics.share(context, app) } catch (e: kotlinx.coroutines.CancellationException) { throw e } catch (_: Exception) { diagnosticsProblem = "The diagnostics couldn't be made. Try again." }
                }
            }
            diagnosticsProblem?.let { Text(it, color = Palette.failed, fontSize = 13.sp) }
            Text("A ZIP of this app's version, the connection to your computer, recent errors and the scans on this phone, without their pictures. Tokens, codes, addresses and e-mail addresses are removed. Send it with your report; the computer's own Export Diagnostics has the rest.",
                color = Palette.secondary, fontSize = 12.sp)
            SectionTitle("About")
            SecondaryButton("What's New", Modifier.fillMaxWidth()) { news = true }
            Text("Counterpart for Android ${BuildConfig.VERSION_NAME} · open source · github.com/DMontgomery40/scan-to-make", color = Palette.secondary, fontSize = 13.sp)
        }
    }
    if (forget) AlertDialog(onDismissRequest = { forget = false }, title = { Text("Forget This Computer?") },
        text = { Text("This phone stops connecting to it. Your projects stay on your computer; connect again to see them.") },
        confirmButton = { TextButton({ forget = false; state.forgetMac() }) { Text("Forget This Computer", color = Palette.failed) } },
        dismissButton = { TextButton({ forget = false }) { Text("Cancel") } })
}

@Composable
private fun ModelAccessSettings(current: ModelPreference, changed: (ModelPreference?) -> Unit) {
    val companion = Counterpart.instance.companion
    val scope = rememberCoroutineScope()
    var picking by remember { mutableStateOf(false) }
    var pickingEffort by remember { mutableStateOf(false) }
    var editingApiKey by remember { mutableStateOf(false) }
    var saving by remember { mutableStateOf(false) }
    var problem by remember { mutableStateOf<String?>(null) }

    // Watch only while the test is running and the screen is visible.
    LaunchedEffect(current.revision, current.check, saving) {
        if (saving || current.check != "checking") return@LaunchedEffect
        try {
            for (attempt in 1..36) {
                delay(minOf(attempt, 5) * 1000L)
                val next = ModelPreference.decode(companion.settings())
                changed(next)
                if (next?.check != "checking" || next.revision != current.revision) break
            }
        } catch (e: CancellationException) { throw e } catch (e: Exception) { problem = e.message }
    }
    fun save(call: suspend () -> JsonObject) {
        if (saving) return
        saving = true
        problem = null
        scope.launch {
            try { changed(ModelPreference.decode(call())) }
            catch (e: CancellationException) { throw e }
            catch (e: Exception) {
                problem = e.message
                // Refresh the revision after a concurrent choice on another device.
                try { changed(ModelPreference.decode(companion.settings())) }
                catch (cancel: CancellationException) { throw cancel } catch (_: Exception) {}
            } finally { saving = false }
        }
    }

    SectionTitle("AI model jobs")
    GlassCard(Modifier.fillMaxWidth()) { Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        SecondaryButton(current.label, Modifier.fillMaxWidth().testTag("ai-provider"), enabled = !saving) { picking = true }
        if (current.kind == "antigravity-cli") {
            Text("Uses your Antigravity plan quota. Credit overages are off.", color = Palette.secondary, fontSize = 13.sp)
        }
        if (current.automatic && current.kind == "none") {
            current.choices.firstOrNull { it.kind == "automatic" }?.let { automatic ->
                SecondaryButton("Check for logins", Modifier.fillMaxWidth(), enabled = !saving) {
                    save { companion.changeSettings(current.choose(automatic)) }
                }
            }
        }
        if (current.kind != "none") {
            SecondaryButton("Reasoning level: ${current.effortLabel}", Modifier.fillMaxWidth().testTag("ai-reasoning-effort"), enabled = !saving) { pickingEffort = true }
        }
        SecondaryButton(
            if (current.kind == "api") "Change API key…" else "Use an API key (OpenRouter, Anthropic, OpenAI)…",
            Modifier.fillMaxWidth().testTag("ai-api-key-button"),
            enabled = !saving,
        ) { editingApiKey = true }
        if (current.kind != "none") {
            Text(when (current.check) {
                "connected" -> "Connected"
                "checking" -> "Checking…"
                "failed" -> current.message ?: "Check the connection on your computer."
                else -> "Not tested yet"
            }, fontSize = 13.sp)
            SecondaryButton("Test connection", Modifier.fillMaxWidth(), enabled = !saving && current.check != "checking") {
                save { companion.testAI(current.revision) }
            }
            Text("Test sends a small request. API keys are saved only on your computer.", color = Palette.secondary, fontSize = 13.sp)
        }
        problem?.let { Text(it, color = Palette.failed, fontSize = 13.sp) }
    } }
    if (editingApiKey) {
        var provider by remember { mutableStateOf(if (current.kind == "api") (current.provider ?: "openrouter") else "openrouter") }
        fun suggestedModel(p: String) = when (p) {
            "anthropic" -> "claude-sonnet-4-6"
            "openai" -> "gpt-5.4"
            else -> "anthropic/claude-sonnet-4.6"
        }
        var modelName by remember { mutableStateOf(if (current.kind == "api") (current.model ?: suggestedModel(provider)) else suggestedModel(provider)) }
        var apiKey by remember { mutableStateOf("") }
        var apiEffort by remember { mutableStateOf(current.reasoningEffort) }
        var localError by remember { mutableStateOf<String?>(null) }
        AlertDialog(
            onDismissRequest = { if (!saving) { apiKey = ""; editingApiKey = false } },
            title = { Text("API Key") },
            text = { Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                val providers = listOf("openrouter" to "OpenRouter", "anthropic" to "Anthropic", "openai" to "OpenAI")
                Segmented(
                    options = providers.map { it.second },
                    selected = providers.indexOfFirst { it.first == provider }.coerceAtLeast(0),
                    enabled = !saving,
                    tags = providers.map { "api-provider-${it.first}" },
                ) { idx ->
                    val old = provider
                    val next = providers[idx].first
                    provider = next
                    if (modelName.isBlank() || modelName == suggestedModel(old)) modelName = suggestedModel(next)
                }
                OutlinedTextField(
                    value = apiKey,
                    onValueChange = { apiKey = it },
                    label = { Text("API key") },
                    singleLine = true,
                    visualTransformation = androidx.compose.ui.text.input.PasswordVisualTransformation(),
                    modifier = Modifier.fillMaxWidth().testTag("api-key-field"),
                )
                OutlinedTextField(
                    value = modelName,
                    onValueChange = { modelName = it },
                    label = { Text("Model") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth().testTag("api-key-model"),
                )
                ReasoningEffortPicker(
                    selected = apiEffort,
                    enabled = !saving,
                    tag = "api-key-effort",
                    onSelect = { apiEffort = it },
                )
                Text("Sent over your paired connection and saved only on your computer.", color = Palette.secondary, fontSize = 12.sp)
                localError?.let { Text(it, color = Palette.failed, fontSize = 13.sp) }
            } },
            confirmButton = {
                TextButton(
                    enabled = !saving && apiKey.isNotBlank() && modelName.isNotBlank(),
                    onClick = {
                        saving = true; localError = null
                        val keyToSend = apiKey.trim()
                        val modelToSend = modelName.trim()
                        scope.launch {
                            try {
                                changed(ModelPreference.decode(companion.setAIApiKey(current.revision, provider, modelToSend, keyToSend, apiEffort)))
                                apiKey = ""
                                editingApiKey = false
                            } catch (e: CancellationException) { throw e }
                            catch (e: Exception) {
                                localError = e.message ?: "Couldn't save the API key."
                                try { changed(ModelPreference.decode(companion.settings())) } catch (_: Exception) {}
                            } finally { saving = false }
                        }
                    },
                ) { Text("Save") }
            },
            dismissButton = { TextButton(enabled = !saving, onClick = { apiKey = ""; editingApiKey = false }) { Text("Cancel") } },
        )
    }
    if (picking) AlertDialog(onDismissRequest = { picking = false },
        title = { Text("AI model jobs") },
        text = { Column(Modifier.verticalScroll(rememberScrollState())) {
            if (current.choices.any { it.kind == "automatic" }) {
                Text("Automatic uses the first available login in the order shown. Choose a login to keep using it.")
            }
            for (option in current.choices) TextButton(modifier = Modifier.testTag("login-" + option.kind), onClick = {
                picking = false
                save { companion.changeSettings(current.choose(option)) }
            }) { Text(option.label) }
        } },
        confirmButton = { TextButton(onClick = { picking = false }) { Text("Cancel") } })
    if (pickingEffort) AlertDialog(onDismissRequest = { pickingEffort = false },
        title = { Text("Reasoning level") },
        text = { Column(Modifier.verticalScroll(rememberScrollState())) {
            for (option in ModelPreference.EFFORTS) TextButton(
                modifier = Modifier.testTag("effort-" + (option.value ?: "default")),
                onClick = {
                    pickingEffort = false
                    save { companion.changeSettings(current.chooseEffort(option.value)) }
                },
            ) { Text(option.label) }
        } },
        confirmButton = { TextButton(onClick = { pickingEffort = false }) { Text("Cancel") } })
}
