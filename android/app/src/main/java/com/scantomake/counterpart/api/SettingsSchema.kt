package com.scantomake.counterpart.api

import com.scantomake.counterpart.core.arr
import com.scantomake.counterpart.core.bool
import com.scantomake.counterpart.core.jsonOf
import com.scantomake.counterpart.core.obj
import com.scantomake.counterpart.core.str
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject

/** Port of CounterpartKit SettingsSchema. The computer owns models, ranking and credentials. */
data class ModelPreference(val revision: String, val kind: String, val automatic: Boolean,
                           val choices: List<Option>, val check: String?, val message: String?,
                           val provider: String? = null, val model: String? = null, val reasoningEffort: String? = null) {
    data class Option(val kind: String, val label: String)
    data class EffortOption(val value: String?, val label: String)
    val selection get() = if (automatic) "automatic" else kind
    val label get() = choices.firstOrNull { it.kind == selection }?.label ?: when (kind) {
        "api" -> when (provider) {
            "anthropic" -> "Anthropic"
            "openai" -> "OpenAI"
            "openrouter" -> "OpenRouter"
            else -> "API key"
        }
        "endpoint" -> "Your own endpoint"
        else -> "Set on your computer"
    }
    val effortLabel get() = EFFORTS.firstOrNull { it.value == reasoningEffort }?.label ?: reasoningEffort ?: "Default"
    fun choose(option: Option) = jsonOf("ai" to jsonOf("expectedRevision" to revision, "choice" to jsonOf("kind" to option.kind)))
    fun chooseEffort(effort: String?) = jsonOf("ai" to jsonOf("expectedRevision" to revision, "reasoningEffort" to (effort ?: JsonNull)))

    companion object {
        val EFFORTS = listOf(
            EffortOption(null, "Default"),
            EffortOption("low", "Low"),
            EffortOption("medium", "Medium"),
            EffortOption("high", "High"),
            EffortOption("xhigh", "Extra high"),
        )
        fun decode(settings: JsonObject): ModelPreference? {
            val ai = settings["ai"].obj ?: return null
            val choice = ai["choice"].obj ?: return null
            val kind = choice["kind"].str ?: return null
            val revision = ai["revision"].str ?: return null
            val automatic = ai["automatic"].bool == true
            val logins = ai["logins"].arr
            val options = buildList {
                if (logins == null) {
                    add(Option("claude-code", "Claude Code (your login)"))
                    add(Option("codex-cli", "Codex (your login)"))
                } else {
                    val resolved = ai["modelLabel"].str ?: "No login found"
                    add(Option("automatic", if (automatic) "Automatic · $resolved" else "Automatic"))
                    for (entry in logins) {
                        val login = entry.obj ?: continue
                        val id = login["kind"].str ?: continue
                        val provider = login["provider"].str ?: continue
                        val model = login["label"].str ?: continue
                        add(Option(id, "$provider · $model"))
                    }
                }
                add(Option("none", "Off"))
            }
            val test = ai["check"].obj
            return ModelPreference(
                revision = revision,
                kind = kind,
                automatic = automatic,
                choices = options,
                check = test?.get("state").str,
                message = test?.get("message").str,
                provider = choice["provider"].str,
                model = choice["model"].str,
                reasoningEffort = choice["reasoningEffort"].str,
            )
        }
    }
}
