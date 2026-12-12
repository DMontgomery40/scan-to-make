package com.scantomake.counterpart.api

import com.scantomake.counterpart.core.arr
import com.scantomake.counterpart.core.bool
import com.scantomake.counterpart.core.jsonOf
import com.scantomake.counterpart.core.obj
import com.scantomake.counterpart.core.str
import kotlinx.serialization.json.JsonObject

/** Port of CounterpartKit SettingsSchema. The computer owns models, ranking and credentials. */
data class ModelPreference(val revision: String, val kind: String, val automatic: Boolean,
                           val choices: List<Option>, val check: String?, val message: String?) {
    data class Option(val kind: String, val label: String)
    val selection get() = if (automatic) "automatic" else kind
    val label get() = choices.firstOrNull { it.kind == selection }?.label ?: when (kind) {
        "api" -> "API key"
        "endpoint" -> "Your own endpoint"
        else -> "Set on your computer"
    }
    fun choose(option: Option) = jsonOf("ai" to jsonOf("expectedRevision" to revision, "choice" to jsonOf("kind" to option.kind)))

    companion object {
        fun decode(settings: JsonObject): ModelPreference? {
            val ai = settings["ai"].obj ?: return null
            val kind = ai["choice"].obj?.get("kind").str ?: return null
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
            return ModelPreference(revision, kind, automatic, options, test?.get("state").str, test?.get("message").str)
        }
    }
}
