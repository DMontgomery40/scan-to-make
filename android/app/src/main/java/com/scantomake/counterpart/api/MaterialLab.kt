package com.scantomake.counterpart.api

import com.scantomake.counterpart.core.jsonOf
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject

/** Definitions and calculations come from the printer's design engine. */
@Serializable
data class MaterialLabReply(
    val answer: Answer? = null,
    val enabled: Boolean, val destinations: List<Destination>, val destinationId: String? = null,
    val spools: List<Spool>, val tests: List<Specimen>, val records: List<Record>,
    val printerToken: String? = null, val tools: List<Tool> = emptyList(),
    val notice: String? = null, val projectId: String? = null, val projectTitle: String? = null,
    val specimens: List<SpecimenProject> = emptyList(),
    val feeds: List<Feed>? = null,
) {
    @Serializable data class Clarification(val followUp: String, val reply: String)
    @Serializable data class Answer(
        val answer: String, val assumptions: String, val followUp: String,
        val choices: List<String>, val calculations: List<Calculation>,
        val history: List<Clarification> = emptyList(),
    )
    @Serializable data class Calculation(val title: String, val detail: String)
    @Serializable data class Tool(val id: String, val label: String, val availability: String, val diameterMm: Double? = null)
    @Serializable data class Destination(val id: String, val name: String)
    @Serializable data class Spool(
        val token: String, val label: String, val estimate: String? = null,
        val linkedFeed: String? = null,
    )
    @Serializable data class SetupField(
        val id: String, val label: String, val numeric: Boolean = false,
        val options: List<String>? = null, val preset: String? = null, val example: String? = null,
    )
    @Serializable data class Specimen(
        val id: String, val title: String, val instrument: String, val model: String, val instructions: String,
        val columns: List<String>, val minRows: Int, val paired: Boolean, val precision: Boolean,
        val setupFields: List<SetupField> = emptyList(),
    )
    @Serializable data class SpecimenProject(
        val projectId: String, val title: String, val token: String, val partnerToken: String? = null,
        val test: String, val createdAt: String, val setup: Map<String, String>? = null,
    )
    @Serializable data class Feed(val feedToken: String, val label: String)
    @Serializable data class Record(
        val id: String, val test: String, val title: String, val printer: String, val spool: String,
        val source: String, val conditions: String, val readings: String, val summary: String, val recordedAt: String,
        val partner: String? = null, val count: Int, val active: Boolean,
        val reusable: Boolean? = null, val setup: Map<String, String>? = null,
    )
}

internal fun initialLabSetup(
    test: MaterialLabReply.Specimen?,
    projectSetup: Map<String, String>? = null,
): Map<String, String> {
    if (test == null || test.setupFields.isEmpty()) return emptyMap()
    val out = LinkedHashMap<String, String>()
    for (field in test.setupFields) {
        val value = projectSetup?.get(field.id) ?: field.preset ?: ""
        if (value.isNotEmpty()) out[field.id] = value
    }
    return out
}

internal fun buildLabSetupPayload(
    test: MaterialLabReply.Specimen?,
    values: Map<String, String>,
): Map<String, String>? {
    if (test == null || test.setupFields.isEmpty()) return null
    val out = LinkedHashMap<String, String>()
    for (field in test.setupFields) {
        val trimmed = values[field.id]?.trim().orEmpty()
        if (trimmed.isNotEmpty()) out[field.id] = trimmed
    }
    return out.ifEmpty { null }
}

internal fun matchingLabSpecimens(
    specimens: List<MaterialLabReply.SpecimenProject>,
    token: String?,
    test: MaterialLabReply.Specimen?,
    partnerToken: String?,
): List<MaterialLabReply.SpecimenProject> {
    if (specimens.isEmpty() || token.isNullOrEmpty() || test == null) return emptyList()
    return specimens.filter { s ->
        s.token == token &&
            s.test == test.id &&
            if (test.paired) !partnerToken.isNullOrEmpty() && s.partnerToken == partnerToken
            else s.partnerToken == null
    }
}

internal fun labFeedsRequest(destinationId: String, printerToken: String): JsonObject =
    jsonOf("action" to "feeds", "destinationId" to destinationId, "printerToken" to printerToken)

internal fun labLinkRequest(destinationId: String, printerToken: String, token: String, feedToken: String): JsonObject =
    jsonOf(
        "action" to "link",
        "destinationId" to destinationId,
        "printerToken" to printerToken,
        "token" to token,
        "feedToken" to feedToken,
    )

internal fun labUnlinkRequest(destinationId: String, printerToken: String, token: String): JsonObject =
    jsonOf(
        "action" to "unlink",
        "destinationId" to destinationId,
        "printerToken" to printerToken,
        "token" to token,
    )

internal fun labRenewRequest(destinationId: String, printerToken: String, token: String): JsonObject =
    jsonOf(
        "action" to "renew",
        "destinationId" to destinationId,
        "printerToken" to printerToken,
        "token" to token,
    )

internal fun labAskRequest(
    destinationId: String,
    printerToken: String,
    question: String,
    token: String? = null,
    followUp: String? = null,
    reply: String? = null,
    history: List<MaterialLabReply.Clarification> = emptyList(),
): JsonObject {
    val trimmedReply = reply?.trim()?.takeIf { it.isNotEmpty() }
    val trimmedFollowUp = followUp?.trim()?.takeIf { it.isNotEmpty() }
    val isFollowUp = trimmedReply != null && trimmedFollowUp != null
    val prior = if (isFollowUp) {
        history.takeLast(3).map { jsonOf("followUp" to it.followUp, "reply" to it.reply) }.takeIf { it.isNotEmpty() }
    } else null
    return jsonOf(
        "action" to "ask",
        "destinationId" to destinationId,
        "printerToken" to printerToken,
        "token" to token?.takeIf { it.isNotEmpty() },
        "question" to question.trim(),
        "followUp" to trimmedFollowUp.takeIf { isFollowUp },
        "reply" to trimmedReply.takeIf { isFollowUp },
        "history" to prior,
    )
}

internal fun labRecordRequest(
    destinationId: String,
    token: String,
    testId: String,
    partnerToken: String?,
    source: String,
    conditions: String,
    readings: String,
    setup: Map<String, String>?,
    projectId: String?,
): JsonObject = jsonOf(
    "action" to "record",
    "destinationId" to destinationId,
    "token" to token,
    "test" to testId,
    "partnerToken" to partnerToken,
    "source" to source,
    "conditions" to conditions,
    "readings" to readings,
    "setup" to setup?.takeIf { it.isNotEmpty() },
    "projectId" to projectId?.takeIf { it.isNotBlank() },
)
