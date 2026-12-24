package com.scantomake.counterpart.api

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.util.Locale

/** Preview mode on the Print Sheet: instant client-side 3D Color Preview (default before slicing) vs Sliced Preview. */
enum class PrintPreviewMode(val title: String) {
    Color("Color Preview"),
    Sliced("Sliced Preview"),
}

/** Resolved 3D stage tint (dark-floored RGB hex + alpha) for instant client-side colored mesh rendering. */
data class StageTint(val hex: String, val alpha: Float, val opacity: FilamentOpacity) {
    fun toRgba(): FloatArray {
        val value = hex.removePrefix("#").take(6).toIntOrNull(16) ?: NEUTRAL_MATERIAL.removePrefix("#").toInt(16)
        return floatArrayOf(
            ((value shr 16) and 255) / 255f,
            ((value shr 8) and 255) / 255f,
            (value and 255) / 255f,
            alpha,
        )
    }

    /** Deterministic token for tests verifying instant color/opacity updates. */
    val token: String get() = "${hex.uppercase(Locale.ROOT)}·${opacity.wire}"
}

/** Pure helpers for Print Sheet copies, local 3D mesh selection, and instant spool/part tinting. */
object PrintPreview {
    /**
     * Explicit numeric copies sent on both estimate and print:
     * - pre-sliced original: forced to 1
     * - printer offers copies: always explicit max(1, copies) so saved defaults / profile repetitions never override "1"
     * - printer does not offer copies: null (omitted)
     */
    fun effectiveCopies(slicedOriginal: Boolean, offersCopies: Boolean, copies: Int): Int? = when {
        slicedOriginal -> 1
        offersCopies -> maxOf(1, copies)
        else -> null
    }

    /** Converts a spool or library filament colour + opacity into a visible 3D stage tint. */
    fun stageTint(colour: String?, opacity: FilamentOpacity): StageTint {
        if (opacity == FilamentOpacity.CLEAR) {
            return StageTint("#DCE6F2", 0.35f, FilamentOpacity.CLEAR)
        }
        val six = normalizedSixHex(colour) ?: return StageTint(NEUTRAL_MATERIAL, 1f, FilamentOpacity.OPAQUE)
        val drawn = drawnColour("#$six")
        val alpha = if (opacity == FilamentOpacity.TRANSLUCENT) 0.62f else 1f
        return StageTint(drawn, alpha, opacity)
    }

    /** Live tint for a single-color print: library profile override takes priority over loaded tray when chosen. */
    fun singleTint(chosen: PrinterFilament?, profile: SpareFilament?): StageTint = when {
        profile != null -> stageTint(profile.colour, profile.resolvedOpacity)
        chosen != null -> stageTint(chosen.colour, chosen.resolvedOpacity)
        else -> StageTint(NEUTRAL_MATERIAL, 1f, FilamentOpacity.OPAQUE)
    }

    /** The multi-part meshes belonging to the project's currently selected plate (0-based plate matching). */
    fun activePlateParts(project: Project): List<Project.Part> {
        val parts = project.current?.parts.orEmpty()
        if (parts.isEmpty()) return emptyList()
        val plates = project.plates.orEmpty()
        val platePos: Int? = when {
            plates.size > 1 -> plates.indexOfFirst { it.selected }.takeIf { it >= 0 }
            project.kind == "published" -> (project.raw["publishedSelection"] as? JsonObject)?.get("plateIndex")
                ?.let { (it as? JsonPrimitive)?.content?.toIntOrNull() }
            else -> null
        }
        return parts.filter { platePos == null || it.plate == null || it.plate == platePos }
    }

    /**
     * Resolves which colour-mapping filament index drives a given 3MF part:
     * 1. Explicit MCP `part.filament` index FIRST (exact match against `filaments`, or the raw index)
     * 2. Trimmed case-insensitive `part.name` match
     * 3. Normalized 6-digit hex `part.colour` match
     * 4. Positional fallback within `filaments`
     */
    fun matchPartFilamentIndex(part: Project.Part, orderIndex: Int, filaments: List<ModelColourFilament>): Int? {
        if (part.filament != null) {
            filaments.firstOrNull { it.index == part.filament }?.let { return it.index }
            return part.filament
        }
        if (filaments.isEmpty()) return null
        val partName = part.name?.trim()?.takeIf { it.isNotEmpty() }
        if (partName != null) {
            filaments.firstOrNull { it.name?.trim()?.equals(partName, ignoreCase = true) == true }?.let { return it.index }
        }
        val partHex = normalizedSixHex(part.colour)
        if (partHex != null) {
            filaments.firstOrNull { normalizedSixHex(it.colour) == partHex }?.let { return it.index }
        }
        return filaments[minOf(orderIndex, filaments.lastIndex)].index
    }

    /** Resolves instantaneous per-part 3D tints from the active colour mapping and chosen spools/profiles. */
    fun resolvePartTints(
        parts: List<Project.Part>,
        filaments: List<ModelColourFilament>,
        chosenByFilamentIndex: Map<Int, Pair<String, FilamentOpacity>>,
    ): List<StageTint> = parts.mapIndexed { orderIndex, part ->
        val matchedIndex = matchPartFilamentIndex(part, orderIndex, filaments)
        val chosen = matchedIndex?.let { chosenByFilamentIndex[it] }
        when {
            chosen != null -> stageTint(chosen.first, chosen.second)
            part.colour != null -> stageTint(part.colour, FilamentOpacity.infer(part.colour))
            else -> StageTint(NEUTRAL_MATERIAL, 1f, FilamentOpacity.OPAQUE)
        }
    }

    private fun normalizedSixHex(raw: String?): String? {
        val digits = raw?.trim()?.removePrefix("#") ?: return null
        if (digits.length < 6 || digits.take(6).toIntOrNull(16) == null) return null
        return digits.take(6).uppercase(Locale.ROOT)
    }
}
