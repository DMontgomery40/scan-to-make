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
internal fun ReleaseActions(state: AppState, plan: PlatePlan?, printers: () -> Unit, automatic: Boolean,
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
                SectionTitle("Engineered for your printer")
                Text("Designs target your printer's exact bed, nozzles, and Filament Library — factoring in flexural strain, clip forces in Newtons, tolerances, thermal ceilings, and Shore-grade TPU mechanics. Choose your target printer right when starting a project.")
                SectionTitle("Real Filament Library")
                Text("Start with a slicer preset, tune temperatures and flow, and save clear or translucent spools.")
                if ("filamentLibrary" in caps) SecondaryButton("Open Filament Library", Modifier.fillMaxWidth()) {
                    close(); library = true
                }
                SectionTitle("Print Together")
                Text("Choose finished STL or 3MF models on Home and arrange them on one plate, including multiple copies.")
                if (plan != null) SecondaryButton("Print Together", Modifier.fillMaxWidth()) { close(); setTogether(plan) }
                SectionTitle("H3C and mixed nozzles")
                Text("See all nine docks with their nozzle sizes and flow, plus a separate external spool.")
                SectionTitle("Default Printer")
                Text("Tap the default printer row to choose where new projects print.")
                SecondaryButton("Open Printers", Modifier.fillMaxWidth()) { close(); printers() }
            }
        },
        confirmButton = { TextButton(::close) { Text("Done") } },
    )
    return false
}
