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
        private val ID = Regex("[0-9a-f]{64}")

        /**
         * The checks as the computer sent them, or null. All or nothing: one entry that can't be read hides them all, so
         * an issue is never left out of a list that looks complete.
         */
        fun of(value: JsonElement?): DesignChecks? {
            val checks = value as? JsonObject ?: return null
            val id = checks.text("id")?.takeIf(ID::matches) ?: return null
            val scope = checks.text("scope").let { wire -> Scope.entries.firstOrNull { it.wire == wire } } ?: return null
            val findings = (checks["findings"] as? JsonArray ?: return null).map { item ->
                val finding = item as? JsonObject ?: return null
                val status = finding.text("status").let { wire -> Status.entries.firstOrNull { it.wire == wire } } ?: return null
                Finding(finding.text("name") ?: return null, status, finding.text("detail") ?: return null)
            }
            return DesignChecks(id, scope, checks.texts("conditions") ?: return null, findings, checks.texts("limitations") ?: return null)
        }

        private fun words(value: JsonElement?): String? = (value as? JsonPrimitive)?.takeIf { it.isString }?.content
        private fun JsonObject.text(key: String): String? = words(this[key])
        private fun JsonObject.texts(key: String): List<String>? = (this[key] as? JsonArray)?.map { words(it) ?: return null }
    }
}
