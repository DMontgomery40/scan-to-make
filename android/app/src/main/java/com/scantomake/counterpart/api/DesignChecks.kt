package com.scantomake.counterpart.api

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** What was checked about one design (`designChecks` on `current` and on each version's `result`), in the checker's own words. */
data class DesignChecks(val id: String, val scope: Scope, val conditions: List<String>, val findings: List<Finding>, val limitations: List<String>) {
    enum class Scope(val wire: String, val label: String) { Assembly("assembly", "Whole assembly"), Part("part", "Part") }
    enum class Status(val wire: String, val label: String) { Checked("checked", "Checked"), Issue("issue", "Issue"), Unresolved("unresolved", "Unresolved") }
    data class Finding(val name: String, val status: Status, val detail: String)

    companion object {
        /** These two show while the checks are collapsed. */
        const val TITLE = "Design checks"
        const val PHYSICAL_TESTING = "Physical testing needed"
        const val CONDITIONS = "Conditions"
        const val LIMITATIONS = "Limitations"
        private const val MAX_ITEMS = 16
        private const val MAX_FINDINGS = 48
        private const val MAX_NAME_LENGTH = 120
        private const val MAX_TEXT_LENGTH = 512
        private val ID = Regex("[0-9a-f]{64}")

        /**
         * The checks as the computer sent them, or null. All or nothing: one entry that can't be read hides them all, so
         * an issue is never left out of a list that looks complete.
         */
        fun of(value: JsonElement?): DesignChecks? {
            val checks = value as? JsonObject ?: return null
            val id = checks.text("id")?.takeIf(ID::matches) ?: return null
            val scope = checks.text("scope").let { wire -> Scope.entries.firstOrNull { it.wire == wire } } ?: return null
            val rawFindings = checks["findings"] as? JsonArray ?: return null
            if (rawFindings.isEmpty() || rawFindings.size > MAX_FINDINGS) return null
            val findings = rawFindings.map { item ->
                val finding = item as? JsonObject ?: return null
                val name = finding.text("name")?.takeIf { isValidText(it, MAX_NAME_LENGTH) } ?: return null
                val status = finding.text("status").let { wire -> Status.entries.firstOrNull { it.wire == wire } } ?: return null
                val detail = finding.text("detail")?.takeIf { isValidText(it) } ?: return null
                Finding(name, status, detail)
            }
            val conditions = checks.texts("conditions") ?: return null
            val limitations = checks.texts("limitations") ?: return null
            return DesignChecks(id, scope, conditions, findings, limitations)
        }

        private fun isValidText(value: String, maxLength: Int = MAX_TEXT_LENGTH): Boolean {
            if (value.isEmpty() || value.length > maxLength || value.trim { it.isWhitespace() } != value) return false
            var index = 0
            while (index < value.length) {
                val cp = Character.codePointAt(value, index)
                when (Character.getType(cp)) {
                    Character.CONTROL.toInt(),
                    Character.FORMAT.toInt(),
                    Character.LINE_SEPARATOR.toInt(),
                    Character.PARAGRAPH_SEPARATOR.toInt() -> return false
                }
                index += Character.charCount(cp)
            }
            return true
        }

        private fun words(value: JsonElement?): String? = (value as? JsonPrimitive)?.takeIf { it.isString }?.content
        private fun JsonObject.text(key: String): String? = words(this[key])
        private fun JsonObject.texts(key: String): List<String>? {
            val list = this[key] as? JsonArray ?: return null
            if (list.size > MAX_ITEMS) return null
            return list.map { words(it)?.takeIf { text -> isValidText(text) } ?: return null }
        }
    }
}
