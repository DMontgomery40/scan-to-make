package com.scantomake.counterpart.api

import com.scantomake.counterpart.core.WireJson
import com.scantomake.counterpart.core.jsonOf
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.encodeToJsonElement

@Serializable
enum class FilamentOpacity(val wire: String) {
    @SerialName("opaque") OPAQUE("opaque"),
    @SerialName("translucent") TRANSLUCENT("translucent"),
    @SerialName("clear") CLEAR("clear");

    val title get() = wire.replaceFirstChar { it.uppercase() }

    companion object {
        fun infer(colour: String?, name: String? = null): FilamentOpacity {
            val digits = colour?.trim()?.removePrefix("#")
            val alpha = digits?.takeIf { it.length == 8 }?.takeLast(2)?.toIntOrNull(16)
            if (alpha == 0) return CLEAR
            if (alpha != null && alpha < 240) return TRANSLUCENT
            val text = name.orEmpty().lowercase()
            if ("translucent" in text) {
                val tinted = listOf("pink", "teal", "blue", "green", "red", "orange", "purple", "gray", "grey",
                    "brown", "olive", "yellow", "smoke", "black").any { it in text }
                return if ("clear" in text && !tinted) CLEAR else TRANSLUCENT
            }
            return if ("transparent" in text || "clear" in text) CLEAR else OPAQUE
        }
    }
}

@Serializable
data class FilamentSlicerSettings(
    val nozzleTempInitial: Int? = null,
    val nozzleTemp: Int? = null,
    val nozzleTempMin: Int? = null,
    val nozzleTempMax: Int? = null,
    val bedTempTexturedInitial: Int? = null,
    val bedTempTextured: Int? = null,
    val bedTempSmoothInitial: Int? = null,
    val bedTempSmooth: Int? = null,
    val bedTempCoolInitial: Int? = null,
    val bedTempCool: Int? = null,
    val bedTempSuperTackInitial: Int? = null,
    val bedTempSuperTack: Int? = null,
    val bedTempEngInitial: Int? = null,
    val bedTempEng: Int? = null,
    val chamberTemp: Int? = null,
    val softeningTemp: Int? = null,
    val flowRatio: Double? = null,
    val maxVolumetricSpeed: Double? = null,
    val pressureAdvance: Double? = null,
    val diameterMm: Double? = null,
    val density: Double? = null,
    val shrinkagePct: Double? = null,
    val costPerKg: Double? = null,
    val fanMinSpeed: Int? = null,
    val fanMaxSpeed: Int? = null,
    val noCoolingFirstLayers: Int? = null,
    val fullFanSpeedLayer: Int? = null,
    val slowDownLayerTime: Double? = null,
    val slowDownMinSpeed: Double? = null,
    val overhangFanSpeed: Int? = null,
    val auxFanSpeed: Int? = null,
    val exhaustFanSpeed: Int? = null,
    val retractionLength: Double? = null,
    val retractionSpeed: Double? = null,
    val zHop: Double? = null,
    val wipe: Boolean? = null,
    val wipeDistance: Double? = null,
    val dryingTemp: Int? = null,
    val dryingHours: Int? = null,
    val requiredNozzleHrc: Int? = null,
) {
    val summary: String get() {
        val bed = bedTempTextured ?: bedTempSmooth ?: bedTempCool ?: bedTempSuperTack ?: bedTempEng ?: bedTempTexturedInitial
        val temperatures = listOfNotNull(nozzleTemp ?: nozzleTempInitial, bed).joinToString(" / ") { "$it°C" }
        return listOfNotNull(temperatures.ifEmpty { null }, maxVolumetricSpeed?.let { "${it.toString().removeSuffix(".0")} mm³/s" }).joinToString(" · ")
    }

    val problem: String? get() = when {
        nozzleTempMax != null && nozzleTempMin != null && nozzleTempMin > nozzleTempMax ->
            "Minimum nozzle temperature cannot exceed the maximum."
        nozzleTempMax != null && listOfNotNull(nozzleTemp, nozzleTempInitial).any { it > nozzleTempMax } ->
            "Nozzle temperature cannot exceed the maximum."
        fanMinSpeed != null && fanMaxSpeed != null && fanMinSpeed > fanMaxSpeed ->
            "Minimum fan speed cannot exceed maximum fan speed."
        else -> null
    }
}

@Serializable
data class FilamentPreset(
    val id: String, val displayName: String, val vendor: String, val material: String, val source: String,
    val inherits: String? = null, val filamentId: String? = null, val defaultColour: String? = null,
    val defaultOpacity: FilamentOpacity = FilamentOpacity.infer(defaultColour, displayName),
    val settings: FilamentSlicerSettings = FilamentSlicerSettings(),
)

@Serializable
data class FilamentPresetsCatalog(
    val slicer: String? = null, val model: String? = null, val nozzleDiameter: String? = null,
    val presets: List<FilamentPreset> = emptyList(),
    val fallbackDefaults: Map<String, FilamentSlicerSettings> = emptyMap(),
)

@Serializable
data class FilamentImport(val spools: List<SpareFilament>, val imported: Int)

@Serializable
data class SpareFilament(
    val id: String, val material: String, val colour: String, val name: String? = null,
    val opacity: FilamentOpacity? = null, val vendor: String? = null, val finish: String? = null,
    val basePreset: String? = null, val filamentId: String? = null, val settings: FilamentSlicerSettings? = null,
    val notes: String? = null, val source: String? = null,
) {
    val title get() = name ?: material
    val resolvedOpacity get() = opacity ?: FilamentOpacity.infer(colour, "$name $material")
    fun matches(query: String) = listOfNotNull(material, colour, name, vendor, finish, basePreset, resolvedOpacity.title)
        .any { it.contains(query.trim(), ignoreCase = true) }

    fun compatibleWith(loadedMaterial: String?, approved: List<String>? = null) =
        approved?.contains(id) ?: (loadedMaterial == null || polymerFamily(material) == polymerFamily(loadedMaterial))

    companion object {
        // Mirror the companion's polymerFamily for the picker. The companion rechecks the live spool.
        fun polymerFamily(value: String): String {
            val text = value.trim().uppercase().replace(Regex("""\s+"""), " ")
            val reinforced = Regex("""^(PLA|PET[- ]?G|ABS|ASA|PA6|PA12|PAHT|PA)[- ]?(CF|GF)\b""").find(text)
            val base = reinforced?.groupValues?.get(1)
                ?: Regex("""^(PLA|PET[- ]?G|TPU|ABS|ASA|PA|PA6|PA12|PAHT|NYLON|PC|PVA|BVOH|HIPS|PP)\b""").find(text)?.value
                ?: return text
            val polymer = when {
                base.startsWith("PA") || base == "NYLON" -> "PA"
                base.startsWith("PET") -> "PETG"
                else -> base
            }
            return if (reinforced != null) if (polymer == "ABS") "ABS-GF" else "$polymer-CF" else polymer
        }
    }
}

data class SpareFilamentForm(
    val id: String? = null, val material: String = "", val colour: String = "#808080", val name: String = "",
    val opacity: FilamentOpacity = FilamentOpacity.infer(colour, "$name $material"),
    val vendor: String = "", val finish: String = "", val basePreset: String? = null, val filamentId: String? = null,
    val settings: FilamentSlicerSettings = FilamentSlicerSettings(), val notes: String = "", val source: String = "manual",
) {
    fun applyPreset(preset: FilamentPreset) = copy(
        material = preset.material, vendor = preset.vendor, name = name.ifBlank { preset.displayName },
        colour = preset.defaultColour ?: colour, opacity = preset.defaultOpacity,
        basePreset = preset.id, filamentId = preset.filamentId, settings = preset.settings,
        source = if (preset.source == "user") "slicer-import" else "preset",
    )

    val trimmedMaterial get() = material.trim()
    val trimmedName get() = name.trim()
    val hex: String? get() {
        if (opacity == FilamentOpacity.CLEAR) return "#00000000"
        val value = colour.trim().removePrefix("#").uppercase()
        if (!Regex("[A-F0-9]{6}([A-F0-9]{2})?").matches(value)) return null
        val rgb = "#" + value.take(6)
        if (opacity == FilamentOpacity.OPAQUE) return rgb
        return rgb + (value.drop(6).takeIf { it.toIntOrNull(16) in 1..239 } ?: "80")
    }

    /** Why this can't be saved yet, in words; null when it can. */
    val problem: String? get() = when {
        trimmedMaterial.isEmpty() -> "Enter the material printed on the spool."
        trimmedMaterial.length > MATERIAL_LIMIT -> "Use up to $MATERIAL_LIMIT characters for the material."
        hex == null -> "Choose a color or enter six hex digits, such as #7C4F35."
        trimmedName.length > NAME_LIMIT -> "Use up to $NAME_LIMIT characters for the name."
        vendor.trim().length > 64 -> "Use up to 64 characters for the brand."
        finish.trim().length > 48 -> "Use up to 48 characters for the finish."
        notes.trim().length > 240 -> "Use up to 240 characters for notes."
        listOf(trimmedMaterial, trimmedName, vendor.trim(), finish.trim(), notes.trim()).any(HIDDEN::containsMatchIn) -> "Enter each label on one line using visible characters."
        else -> settings.problem
    }

    /** The same check, with the library's size: a new spool can't be added to a full library. */
    fun problem(librarySize: Int): String? =
        if (id == null && librarySize >= LIBRARY_LIMIT) "Your library holds up to $LIBRARY_LIMIT spools. Remove an old spool before adding another." else problem

    val body: JsonObject get() = jsonOf(
        "id" to id, "material" to trimmedMaterial, "colour" to hex, "name" to trimmedName.ifBlank { null },
        "opacity" to opacity.wire, "vendor" to vendor.trim().ifBlank { null }, "finish" to finish.trim().ifBlank { null },
        "basePreset" to basePreset, "filamentId" to filamentId?.ifBlank { null },
        "settings" to settings.takeUnless { it == FilamentSlicerSettings() }?.let { WireJson.encodeToJsonElement(it) },
        "notes" to notes.trim().ifBlank { null }, "source" to source,
    )

    companion object {
        const val MATERIAL_LIMIT = 48
        const val NAME_LIMIT = 80
        const val LIBRARY_LIMIT = 256
        /** Control, format and line/paragraph separator characters: the companion refuses them in a label. */
        private val HIDDEN = Regex("[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}]")
        fun editing(spool: SpareFilament?) = if (spool == null) SpareFilamentForm() else SpareFilamentForm(
            spool.id, spool.material, spool.colour, spool.name.orEmpty(), spool.resolvedOpacity,
            spool.vendor.orEmpty(), spool.finish.orEmpty(), spool.basePreset, spool.filamentId,
            spool.settings ?: FilamentSlicerSettings(), spool.notes.orEmpty(), spool.source ?: "manual",
        )
    }
}
