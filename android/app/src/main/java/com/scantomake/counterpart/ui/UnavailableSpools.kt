package com.scantomake.counterpart.ui

import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.scantomake.counterpart.api.UnavailableSpool
import com.scantomake.counterpart.api.PrinterFilament

/** The printer owns slot numbering. External feeds are never positions in the rack. */
@Composable
internal fun SpoolSections(trays: List<PrinterFilament>, blocked: List<UnavailableSpool>, menu: Boolean = false,
                           row: @Composable (PrinterFilament) -> Unit) {
    for (external in listOf(false, true)) {
        val available = trays.filter { it.isExternal == external }
        val unavailable = blocked.filter { it.isExternal == external }
        if (external && (available.isNotEmpty() || unavailable.isNotEmpty())) SectionTitle("External spool")
        available.forEach { row(it) }
        unavailable.forEach { UnavailableSpoolRow(it, dot = !menu) }
    }
}

/**
 * A spool that is loaded but can't print now (#912), dimmed, with the computer's reason. Every one is listed, so the
 * sheet always shows as many spools as the printer holds; none of them can be chosen. [dot] is off in a menu of names;
 * it is an empty ring when the printer doesn't know the colour.
 */
@Composable
fun UnavailableSpoolRow(spool: UnavailableSpool, dot: Boolean = true) {
    Row(Modifier.fillMaxWidth().testTag("unavailable-spool-${spool.slot}").semantics(mergeDescendants = true) { disabled() }.padding(vertical = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
        if (dot) Box(Modifier.size(22.dp).alpha(0.5f).clip(CircleShape).border(1.dp, Color.White.copy(alpha = 0.35f), CircleShape)) {
            spool.colour?.let { FilamentSwatch(it, 22, spool.resolvedOpacity, modifier = Modifier.testTag("unavailable-colour-${spool.slot}")) }
        }
        Column(Modifier.weight(1f)) {
            Text(spool.title, color = Palette.secondary, fontSize = 14.sp)
            Text(spool.reason, color = Palette.secondary, fontSize = 12.sp)
        }
    }
}
