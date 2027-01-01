package com.scantomake.counterpart.api

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * How a fit gets its exact size, chosen in New and sent as fields beside the request (contracts `FitSchema`). Port of
 * CounterpartKit `ProjectFit`. The request itself is only what the person typed.
 */
data class ProjectFit(val sizeSource: String, val measured: List<Size> = emptyList()) {
    /** One size in millimetres. `id` is opaque; `label` says what was measured in words a person can act on. */
    data class Size(val id: String, val label: String, val mm: Double)

    /** The `fit` field of a create or draft request. */
    val json: JsonObject get() = JsonObject(buildMap {
        put("sizeSource", JsonPrimitive(sizeSource))
        if (sizeSource == "measured") put("measured", JsonArray(measured.map {
            JsonObject(mapOf("id" to JsonPrimitive(it.id), "label" to JsonPrimitive(it.label), "mm" to JsonPrimitive(it.mm.wireNumber)))
        }))
    })

    companion object {
        /** Null for an unknown source, or "I measured" with no size: there is nothing to send. */
        fun of(sizeSource: String, measured: List<Size> = emptyList()): ProjectFit? = when {
            sizeSource !in setOf("lookup", "measured", "scan") -> null
            sizeSource == "measured" && measured.isEmpty() -> null
            else -> ProjectFit(sizeSource, if (sizeSource == "measured") measured else emptyList())
        }
    }
}

/** A whole number of millimetres goes out as `107`, as CounterpartKit and the companion write it, not `107.0`. */
private val Double.wireNumber: Number get() =
    if (this == Math.rint(this) && kotlin.math.abs(this) < 1e15) toLong() else this

/**
 * The kind New sends (#867): only one the person chose — copy or fit for their scan, or the kind the screen was opened
 * for. "Just save this scan" and no choice send none, and the computer decides from the words and files, so
 * "A replica of …" becomes a copy rather than a fit nobody picked.
 */
fun chosenNewKind(scanUse: String?, openedFor: String?): String? = scanUse?.takeIf { it != "later" } ?: openedFor

/** The body of a create request. `instructions` is what the person typed; how a fit's size is settled goes beside
 *  it as `fit`, never inside it. */
fun createBody(instructions: String, kind: String?, url: String?, fit: ProjectFit?, destinationId: String? = null): JsonObject {
    val text = instructions.trim()
    val json = LinkedHashMap<String, JsonElement>()
    if (text.isNotEmpty()) json["instructions"] = JsonPrimitive(text)
    if (kind != null && kind in setOf("fit", "copy", "published")) json["kind"] = JsonPrimitive(kind)
    url?.let { json["url"] = JsonPrimitive(it) }
    if (fit != null && kind == "fit" && text.isNotEmpty()) json["fit"] = fit.json
    destinationId?.trim()?.takeIf { it.isNotEmpty() }?.let { json["destinationId"] = JsonPrimitive(it) }
    return JsonObject(json)
}

/** The body of a draft update. The fit choice is sent every time: the fields, or null when the draft is no longer a fit. */
fun draftBody(instructions: String, kind: String?, fit: ProjectFit?): JsonObject {
    val json = LinkedHashMap<String, JsonElement>()
    json["instructions"] = JsonPrimitive(instructions)
    if (kind != null && kind in setOf("fit", "copy")) json["kind"] = JsonPrimitive(kind)
    json["fit"] = if (kind == "fit" && fit != null) fit.json else JsonNull
    return JsonObject(json)
}

/** "Make something else from this scan" (design §3.3): the kind chosen, the words, and a fit's size choice. */
fun makeFromScanBody(kind: String, instructions: String, fit: ProjectFit?, destinationId: String? = null, deferStart: Boolean = false, reasoningEffort: String? = null): JsonObject {
    val text = instructions.trim()
    val json = LinkedHashMap<String, JsonElement>()
    json["kind"] = JsonPrimitive(if (kind == "fit") "fit" else "copy")
    if (text.isNotEmpty()) json["instructions"] = JsonPrimitive(text)
    if (fit != null && kind == "fit" && text.isNotEmpty()) json["fit"] = fit.json
    destinationId?.trim()?.takeIf { it.isNotEmpty() }?.let { json["destinationId"] = JsonPrimitive(it) }
    if (deferStart) json["deferStart"] = JsonPrimitive(true)
    reasoningEffort?.takeIf { it.isNotEmpty() }?.let { json["reasoningEffort"] = JsonPrimitive(it) }
    return JsonObject(json)
}
