package com.scantomake.counterpart.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.scantomake.counterpart.api.Project
import java.util.Locale
import kotlin.math.roundToInt

/**
 * Structured studio showcase card for a CAD design: highlight callout, tagline, parts/grams/mechanism spec pills,
 * color-coded parts breakdown, hardware BOM, numbered "How it works" steps, and a quick jump to the exploded
 * "Inside" view on the stage.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun DesignShowcaseCard(showcase: Project.Showcase, onShowInside: (() -> Unit)? = null) {
    var showAllParts by remember(showcase) { mutableStateOf(false) }
    GlassCard(Modifier.fillMaxWidth().testTag("design-showcase")) {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            if (showcase.highlight != null || !showcase.tagline.isNullOrEmpty()) {
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.Top) {
                    showcase.highlight?.let { hl ->
                        Column(
                            Modifier
                                .clip(RoundedCornerShape(12.dp))
                                .background(Palette.filament.copy(alpha = 0.16f))
                                .padding(horizontal = 10.dp, vertical = 6.dp),
                        ) {
                            Text(hl.value, color = Palette.filament, fontWeight = FontWeight.Bold, fontSize = 20.sp)
                            Text(hl.label, color = Palette.secondary, fontSize = 11.sp, lineHeight = 14.sp)
                        }
                    }
                    showcase.tagline?.takeIf { it.isNotEmpty() }?.let { tagline ->
                        Text(tagline, Modifier.weight(1f), fontWeight = FontWeight.Medium, fontSize = 15.sp, lineHeight = 20.sp)
                    }
                }
            }

            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier.fillMaxWidth(),
            ) {
                if (showcase.partCount > 0) {
                    ShowcasePill(if (showcase.partCount == 1) "1 part" else "${showcase.partCount} parts")
                }
                showcase.estimatedGrams?.takeIf { it > 0 }?.let { grams ->
                    val label = if (grams >= 10.0) "~${grams.roundToInt()} g" else String.format(Locale.US, "~%.1f g", grams)
                    ShowcasePill(label)
                }
                showcase.mechanisms.take(2).takeIf { it.isNotEmpty() }?.let { mechs ->
                    ShowcasePill(mechs.joinToString(" · ") { it.replaceFirstChar { c -> c.uppercaseChar() } })
                }
                if (!showcase.explodedRender.isNullOrEmpty() && onShowInside != null) {
                    Text(
                        "Inside",
                        Modifier
                            .testTag("showcase-show-inside")
                            .clip(RoundedCornerShape(50))
                            .background(Palette.filament.copy(alpha = 0.18f))
                            .clickable(role = Role.Button, onClick = onShowInside)
                            .padding(horizontal = 12.dp, vertical = 5.dp),
                        color = Palette.filament,
                        fontWeight = FontWeight.SemiBold,
                        fontSize = 12.sp,
                    )
                }
            }

            if (showcase.parts.size > 1 || showcase.parts.any { it.sizeMm != null || !it.material.isNullOrEmpty() }) {
                val limit = 6
                val visible = if (showAllParts) showcase.parts else showcase.parts.take(limit)
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            "PARTS",
                            Modifier.semantics { heading() },
                            color = Palette.secondary,
                            fontWeight = FontWeight.SemiBold,
                            fontSize = 11.sp,
                            letterSpacing = 0.6.sp,
                        )
                        Spacer(Modifier.weight(1f))
                        if (showcase.parts.size > limit) {
                            Text(
                                if (showAllParts) "Show fewer" else "Show all ${showcase.parts.size}",
                                Modifier.clickable(role = Role.Button) { showAllParts = !showAllParts },
                                color = Palette.filament,
                                fontWeight = FontWeight.SemiBold,
                                fontSize = 12.sp,
                            )
                        }
                    }
                    visible.forEach { part ->
                        Row(
                            Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Box(
                                Modifier
                                    .size(10.dp)
                                    .clip(CircleShape)
                                    .background(parseHexColor(part.color) ?: Palette.secondary.copy(alpha = 0.45f))
                                    .border(0.75.dp, Color.White.copy(alpha = 0.2f), CircleShape),
                            )
                            Text(
                                part.name,
                                Modifier.weight(1f),
                                fontSize = 13.sp,
                                fontWeight = FontWeight.Medium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            formatShowcaseDims(part.sizeMm)?.let { dims ->
                                Text(dims, color = Palette.secondary, fontSize = 11.sp)
                            }
                            part.material?.takeIf { it.isNotEmpty() }?.let { mat ->
                                Text(
                                    mat,
                                    Modifier
                                        .clip(RoundedCornerShape(50))
                                        .background(Color.White.copy(alpha = 0.08f))
                                        .padding(horizontal = 6.dp, vertical = 2.dp),
                                    color = Palette.secondary,
                                    fontSize = 10.sp,
                                    fontWeight = FontWeight.SemiBold,
                                )
                            }
                        }
                    }
                }
            }

            if (showcase.hardware.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(
                        "HARDWARE",
                        Modifier.semantics { heading() },
                        color = Palette.secondary,
                        fontWeight = FontWeight.SemiBold,
                        fontSize = 11.sp,
                        letterSpacing = 0.6.sp,
                    )
                    Text(showcase.hardware.joinToString(" · "), fontSize = 13.sp)
                }
            }

            if (showcase.howItWorks.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        "HOW IT WORKS",
                        Modifier.semantics { heading() },
                        color = Palette.secondary,
                        fontWeight = FontWeight.SemiBold,
                        fontSize = 11.sp,
                        letterSpacing = 0.6.sp,
                    )
                    showcase.howItWorks.forEachIndexed { idx, step ->
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.Top) {
                            Box(
                                Modifier
                                    .padding(top = 2.dp)
                                    .size(18.dp)
                                    .clip(CircleShape)
                                    .background(Palette.filament),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text("${idx + 1}", color = Color.White, fontWeight = FontWeight.Bold, fontSize = 10.sp)
                            }
                            Text(step, Modifier.weight(1f), fontSize = 13.sp, lineHeight = 18.sp)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ShowcasePill(text: String) {
    Text(
        text,
        Modifier
            .clip(RoundedCornerShape(50))
            .background(Color.White.copy(alpha = 0.08f))
            .padding(horizontal = 10.dp, vertical = 5.dp),
        color = Palette.secondary,
        fontWeight = FontWeight.SemiBold,
        fontSize = 12.sp,
    )
}

private fun formatShowcaseDims(mm: List<Double>?): String? {
    if (mm == null || mm.size != 3 || mm.any { !it.isFinite() || it <= 0 }) return null
    return mm.joinToString("×") { v -> if (v >= 10.0) v.roundToInt().toString() else String.format(Locale.US, "%.1f", v) } + " mm"
}

private fun parseHexColor(hex: String?): Color? {
    val digits = hex?.trim()?.removePrefix("#") ?: return null
    if (digits.length < 6) return null
    val rgb = digits.take(6).toIntOrNull(16) ?: return null
    return Color(0xFF000000.toInt() or rgb)
}
