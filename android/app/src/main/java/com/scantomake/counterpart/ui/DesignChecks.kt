package com.scantomake.counterpart.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.scantomake.counterpart.api.DesignChecks

/** What was checked about the design on the stage, word for word as plain text. Collapsed, it still says to test it. */
@Composable
fun DesignChecksNote(checks: DesignChecks) {
    var expanded by remember(checks.id) { mutableStateOf(false) }
    GlassCard(Modifier.fillMaxWidth().testTag("design-checks")) { Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("design-checks-toggle")
            .clickable(role = Role.Button) { expanded = !expanded }
            .semantics { stateDescription = if (expanded) "Expanded" else "Collapsed" },
            verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Text(DesignChecks.TITLE, fontWeight = FontWeight.SemiBold)
                Text(checks.scope.label, Modifier.testTag("design-checks-scope"), color = Palette.secondary, fontSize = 14.sp)
                Text(DesignChecks.PHYSICAL_TESTING, color = Palette.secondary, fontSize = 14.sp)
            }
            Icon(CIcons.Chevron, null, Modifier.size(18.dp).rotate(if (expanded) 270f else 90f), tint = Palette.secondary)
        }
        if (expanded) {
            CheckedList(DesignChecks.CONDITIONS, checks.conditions)
            checks.findings.forEach { finding ->
                Column(Modifier.testTag("design-check"), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                    CheckHeading("${finding.status.label} · ${finding.name}")
                    if (finding.detail.isNotEmpty()) Text(finding.detail, color = Palette.secondary, fontSize = 14.sp)
                }
            }
            CheckedList(DesignChecks.LIMITATIONS, checks.limitations)
        }
    } }
}

@Composable
private fun CheckHeading(text: String) = Text(text, Modifier.semantics { heading() }, fontWeight = FontWeight.SemiBold, fontSize = 14.sp)

@Composable
private fun CheckedList(title: String, items: List<String>) {
    if (items.isEmpty()) return
    Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
        CheckHeading(title)
        items.forEach { Text("•  $it", color = Palette.secondary, fontSize = 14.sp) }
    }
}
