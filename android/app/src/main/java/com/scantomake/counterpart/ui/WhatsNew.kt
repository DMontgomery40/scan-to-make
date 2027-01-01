package com.scantomake.counterpart.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.core.content.pm.PackageInfoCompat
import com.scantomake.counterpart.api.PlatePlan
import com.scantomake.counterpart.app.AppState
import com.scantomake.counterpart.app.Counterpart

/** Install timestamps also distinguish an upgrade from a release that predates this preference. */
internal fun shouldShowWhatsNew(previous: Long?, version: Long, updated: Boolean, idle: Boolean): Boolean =
    idle && (previous?.let { version > it } ?: updated)

private const val LAST_RELEASE = "lastWhatsNewVersion"

@Composable
internal fun ReleaseActions(state: AppState, @Suppress("UNUSED_PARAMETER") plan: PlatePlan?, printers: () -> Unit, automatic: Boolean,
                            together: PlatePlan?, setTogether: (PlatePlan?) -> Unit,
                            manual: Boolean = false, dismiss: () -> Unit = {}): Boolean {
    val app = Counterpart.instance
    val info = remember { app.packageManager.getPackageInfo(app.packageName, 0) }
    val version = PackageInfoCompat.getLongVersionCode(info)
    val loaded by state.loaded.collectAsState()
    val catalog by state.catalog.collectAsState()
    val caps by state.capabilities.collectAsState()
    val checked by state.capabilitiesLoaded.collectAsState()
    val idle = loaded && checked && catalog != null && !state.anyRunning &&
        catalog?.destinations?.none { it.state == "printing" || it.state == "busy" } == true
    var show by remember { mutableStateOf(false) }
    var library by remember { mutableStateOf(false) }
    LaunchedEffect(automatic, idle, together, library) {
        if (!automatic) return@LaunchedEffect
        val previous = app.prefs.getLong(LAST_RELEASE, -1).takeIf { it >= 0 }
        val upgraded = info.lastUpdateTime > info.firstInstallTime
        if (shouldShowWhatsNew(previous, version, upgraded, idle && together == null && !library)) {
            show = true
            app.prefs.edit().putLong(LAST_RELEASE, version).apply()
        } else if (previous == null && !upgraded) {
            app.prefs.edit().putLong(LAST_RELEASE, version).apply()
        }
    }
    if (library) {
        FilamentLibraryScreen { library = false }
        return true
    }
    if (together != null) {
        PrintTogetherScreen(together) { made ->
            setTogether(null)
            if (made != null) state.route.value = "print/${made.id}"
        }
        return true
    }
    fun close() { show = false; dismiss() }
    if (manual || (show && idle)) AlertDialog(
        onDismissRequest = ::close,
        title = { Text("What's New") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                SectionTitle("Reasoning level & OpenRouter API keys")
                Text("Choose the reasoning level (Default, Low, Medium, High, or Extra high) for model jobs from your phone or computer, and connect OpenRouter models with an API key on your computer.")
                SectionTitle("Open Bamboo Networking")
                Text("Select the open-source, LAN-only Open Bamboo Networking print route for supported Bambu Lab printers without relying on Bambu’s closed networking plug-in or cloud.")
                SectionTitle("Built-in design & scan-cleanup engine")
                Text("Designs, scan cleanup, and engineering checks run on Counterpart’s built-in engine on your computer. Autodesk Fusion remains optional.")
                SectionTitle("Material Lab & Engineering Q&A")
                Text("Ask engineering questions about your printer, loaded spools, and recorded nozzles or toolheads without starting a project, or enable optional bench measurements for tighter fits and stiffness.")
                if ("filamentLibrary" in caps) SecondaryButton("Open Filament Library", Modifier.fillMaxWidth()) {
                    close(); library = true
                }
                SectionTitle("Automatic assembly guides & layer stops")
                Text("Designs with enclosed magnets can include verified mid-print layer stops and an automatic assembly guide when your printer pauses. Other magnets may be fitted after printing. Optional manual stops live under Advanced in Print.")
                SectionTitle("Faster previews & cached slices")
                Text("Returning to the same printer, material, and settings reuses your verified preview and slice instead of slicing from scratch.")
                SecondaryButton("Open Printers", Modifier.fillMaxWidth()) { close(); printers() }
            }
        },
        confirmButton = { TextButton(::close) { Text("Done") } },
    )
    return false
}
