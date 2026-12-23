package com.scantomake.counterpart.api

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * A spare spool in the companion's filament library (docs/protocols/settings.md, "Filament library"): a design
 * reference only. It has no tray or printer; to print with one, it has to be loaded into the printer first.
 */
@Serializable
data class SpareFilament(val id: String, val material: String, val colour: String, val name: String? = null) {
    /** What a row calls the spool: its name, else its material. */
    val title: String get() = name ?: material
    /** Whether [query] is in its material, colour or name (case ignored); an empty query matches every spool. */
    fun matches(query: String): Boolean {
        val q = query.trim()
        return q.isEmpty() || listOfNotNull(material, colour, name).any { it.contains(q, ignoreCase = true) }
    }
}

/**
 * Add or edit one spare spool, checked as the companion checks it (`spareEdit`): a material of 1–48 characters, a
 * `#RRGGBB` colour (sent upper case) and an optional name of 1–80 characters, each on one line of visible characters.
 * Port of ControlKit `SpareFilamentForm`.
 */
data class SpareFilamentForm(val id: String? = null, val material: String = "", val colour: String = "#808080", val name: String = "") {
    val trimmedMaterial: String get() = material.trim()
    val trimmedName: String get() = name.trim()

    /** `#RRGGBB` in upper case, from "#7c4f35" or "7C4F35"; null when it isn't six hex digits. */
    val hex: String? get() {
        val value = colour.trim().removePrefix("#")
        return if (value.length == 6 && value.all { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }) "#" + value.uppercase() else null
    }

    /** Why this can't be saved yet, in words; null when it can. */
    val problem: String? get() = when {
        trimmedMaterial.isEmpty() -> "Enter the material printed on the spool."
        trimmedMaterial.length > MATERIAL_LIMIT -> "Use up to $MATERIAL_LIMIT characters for the material."
        hex == null -> "Choose a color or enter six hex digits, such as #7C4F35."
        trimmedName.length > NAME_LIMIT -> "Use up to $NAME_LIMIT characters for the name."
        HIDDEN.containsMatchIn(trimmedMaterial) || HIDDEN.containsMatchIn(trimmedName) -> "Enter each label on one line using visible characters."
        else -> null
    }

    /** The same check, with the library's size: a new spool can't be added to a full library. */
    fun problem(librarySize: Int): String? =
        if (id == null && librarySize >= LIBRARY_LIMIT) "Your library holds up to $LIBRARY_LIMIT spools. Remove an old spool before adding another." else problem

    /** `POST /v1/filaments`: the trimmed fields; a blank name is left out, and no id adds a new spool. */
    val body: JsonObject get() {
        val json = LinkedHashMap<String, JsonElement>()
        id?.let { json["id"] = JsonPrimitive(it) }
        json["material"] = JsonPrimitive(trimmedMaterial)
        json["colour"] = JsonPrimitive(hex ?: colour.trim())
        if (trimmedName.isNotEmpty()) json["name"] = JsonPrimitive(trimmedName)
        return JsonObject(json)
    }

    companion object {
        const val MATERIAL_LIMIT = 48
        const val NAME_LIMIT = 80
        const val LIBRARY_LIMIT = 256
        /** Control, format and line/paragraph separator characters: the companion refuses them in a label. */
        private val HIDDEN = Regex("[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}]")
        fun editing(spool: SpareFilament?) = SpareFilamentForm(spool?.id, spool?.material ?: "", spool?.colour ?: "#808080", spool?.name ?: "")
    }
}
