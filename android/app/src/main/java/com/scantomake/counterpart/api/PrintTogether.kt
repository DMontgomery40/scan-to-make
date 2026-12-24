package com.scantomake.counterpart.api

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** One project on a Print Together plate (`POST /v1/objects/plate`): `filament` is its colour group, 1…N. */
data class PlateLayoutItem(val id: String, val updatedAtMs: Long, val filament: Int) {
    fun toJson(): JsonObject = JsonObject(mapOf("id" to JsonPrimitive(id), "updatedAtMs" to JsonPrimitive(updatedAtMs), "filament" to JsonPrimitive(filament)))
}

/**
 * Print Together's choices (port of the Mac's `PlatePlan`): the project it opened on, the other finished STL or 3MF
 * projects it can join, which copies are picked (including repeated copies of the same project), and which copy shares
 * a spool with which. Colours are numbered in pick order, so joining or leaving a colour never renumbers the rest out
 * of sequence. Immutable: every change returns the next plan.
 */
data class PlatePlan(
    val id: String,
    val printer: PrinterDestination,
    val projects: List<Project>,
    val entries: List<Entry>,
    val shared: Boolean = false,
    private val nextKey: Int = 1,
    private val nextGroup: Int = 1,
) {
    /** One placed copy of a project on the plate: [key] distinguishes repeated copies so each can have its own spool. */
    data class Entry(val key: Int, val projectId: String, val group: Int)

    companion object {
        const val LIMIT = 64
        private val STATES = setOf(Project.State.Ready, Project.State.Printed, Project.State.Confirmed, Project.State.Sent, Project.State.Failed)

        /** A finished, checked design saved as an STL or 3MF, with no print whose result is unknown (the companion's own rule). */
        fun canUse(project: Project): Boolean {
            val model = project.current?.model ?: return false
            val lower = model.lowercase()
            return project.state in STATES && project.current.draft == null && !project.printNeedsCheck &&
                (lower.endsWith(".stl") || lower.endsWith(".3mf")) &&
                !model.startsWith("/") && model.split("/").none { it.isEmpty() || it == "." || it == ".." }
        }

        /** Home has no anchor project. Prefer the default only if it can prepare this plate now. */
        fun fromHome(capabilities: Set<String>, catalog: PrinterCatalog?, projects: List<Project>, busy: Set<String>): PlatePlan? {
            if ("makePlate" !in capabilities || catalog == null) return null
            val printers = catalog.destinations.filter { it.capabilities?.plateLayout == true && !it.isMonitoring }
            val printer = catalog.resolved(null)?.takeIf { it.offersPlateLayout }
                ?: printers.firstOrNull { it.offersPlateLayout } ?: printers.firstOrNull() ?: return null
            val eligible = projects.filter { it.id !in busy && !it.isArchived && canUse(it) }
            return if (eligible.isEmpty()) null else PlatePlan("", printer, eligible, emptyList())
        }

        /** The plan Print Together opens with: one copy of [starting] picked, every other usable project not [busy] offered. */
        fun start(starting: Project, printer: PrinterDestination, library: List<Project>, busy: Set<String> = emptySet()) = PlatePlan(
            id = starting.id, printer = printer,
            projects = listOf(starting) + library.filter { it.id != starting.id && it.id !in busy && canUse(it) },
            entries = listOf(Entry(0, starting.id, 0)), nextKey = 1, nextGroup = 1,
        )
    }

    /** Picked project IDs in pick order (may contain repeated IDs for multiple copies). */
    val selected: List<String> get() = entries.map { it.projectId }

    fun isSelected(projectId: String) = entries.any { it.projectId == projectId }

    fun countOf(projectId: String): Int = entries.count { it.projectId == projectId }

    fun entriesOf(projectId: String): List<Entry> = entries.filter { it.projectId == projectId }

    /** Picks or unpicks a project; the project it opened on always keeps at least one copy, and at most [LIMIT] copies are picked. */
    fun toggle(projectId: String): PlatePlan = when {
        projectId == id -> this
        isSelected(projectId) -> copy(entries = entries.filterNot { it.projectId == projectId })
        entries.size >= LIMIT || projects.none { it.id == projectId } -> this
        else -> copy(entries = entries + Entry(nextKey, projectId, nextGroup), nextKey = nextKey + 1, nextGroup = nextGroup + 1)
    }

    /** Adds another copy of [projectId] with its own spool group, up to [LIMIT] total models on the plate. */
    fun addCopy(projectId: String): PlatePlan {
        if (entries.size >= LIMIT || projects.none { it.id == projectId }) return this
        return copy(entries = entries + Entry(nextKey, projectId, nextGroup), nextKey = nextKey + 1, nextGroup = nextGroup + 1)
    }

    /** Removes the last copy of [projectId]; the project Print Together opened on always keeps at least one copy. */
    fun removeCopy(projectId: String): PlatePlan {
        val last = entries.lastOrNull { it.projectId == projectId } ?: return this
        if (projectId == id && countOf(projectId) <= 1) return this
        return copy(entries = entries.filterNot { it.key == last.key })
    }

    /** Removes a specific copy by [entryKey]; the anchored project always keeps at least one copy. */
    fun removeEntry(entryKey: Int): PlatePlan {
        val entry = entries.firstOrNull { it.key == entryKey } ?: return this
        if (entry.projectId == id && countOf(entry.projectId) <= 1) return this
        return copy(entries = entries.filterNot { it.key == entryKey })
    }

    /** Shares [other]'s first copy's spool with [projectId]'s first copy, or (null) gives it its own. */
    fun useColour(projectId: String, other: String?): PlatePlan {
        val entry = entries.firstOrNull { it.projectId == projectId } ?: return this
        val target = other?.let { oid -> entries.firstOrNull { it.projectId == oid }?.key }
        return useEntryColour(entry.key, target)
    }

    /** Shares [otherEntryKey]'s spool with [entryKey], or (null) gives [entryKey] its own spool group. */
    fun useEntryColour(entryKey: Int, otherEntryKey: Int?): PlatePlan {
        if (entries.none { it.key == entryKey }) return this
        val group = otherEntryKey?.let { key -> entries.firstOrNull { it.key == key }?.group }
        return if (group != null) copy(entries = entries.map { if (it.key == entryKey) it.copy(group = group) else it })
        else copy(entries = entries.map { if (it.key == entryKey) it.copy(group = nextGroup) else it }, nextGroup = nextGroup + 1)
    }

    fun sharing(value: Boolean) = copy(shared = value)

    /** Distinct display label for [entryKey], numbering repeated copies as the companion does ("Clip", "Clip (2)"). */
    fun labelFor(entryKey: Int): String {
        val entry = entries.firstOrNull { it.key == entryKey } ?: return ""
        val project = projects.firstOrNull { it.id == entry.projectId } ?: return ""
        val base = ProjectWords.title(project)
        val same = entriesOf(entry.projectId)
        val index = same.indexOfFirst { it.key == entryKey }
        return if (same.size <= 1 || index <= 0) base else "$base (${index + 1})"
    }

    /** The colour number (1…N) assigned to [entryKey], or null if not picked. */
    fun colourFor(entryKey: Int): Int? {
        if (entries.none { it.key == entryKey }) return null
        if (shared) return 1
        val numbers = LinkedHashMap<Int, Int>()
        for (entry in entries) {
            val number = numbers.getOrPut(entry.group) { numbers.size + 1 }
            if (entry.key == entryKey) return number
        }
        return null
    }

    /** Each picked copy with its colour number, in pick order; one colour for all with a shared spool. */
    val items: List<PlateLayoutItem> get() {
        val numbers = LinkedHashMap<Int, Int>()
        return entries.mapNotNull { entry ->
            val project = projects.firstOrNull { it.id == entry.projectId } ?: return@mapNotNull null
            val number = numbers.getOrPut(entry.group) { numbers.size + 1 }
            PlateLayoutItem(entry.projectId, project.updatedAtMs.toLong(), if (shared) 1 else number)
        }
    }

    val colourCount: Int get() = items.map { it.filament }.toSet().size

    /** The printer's spool limit for one plate, when these picks use more spools than it allows. */
    val exceededSpoolLimit: Int? get() {
        val limit = printer.capabilities?.plateFilamentLimit ?: return null
        return if (!shared && entries.map { it.group }.toSet().size > limit) limit else null
    }

    val canCreate: Boolean get() = printer.offersPlateLayout && items.size >= 2 && exceededSpoolLimit == null

    /** The request body: the printer and every picked copy with its colour group. */
    fun body(): JsonObject = JsonObject(mapOf("destinationId" to JsonPrimitive(printer.id), "items" to JsonArray(items.map { it.toJson() })))
}

/**
 * Which printer, plate and model a print-sheet read (spools, colours, estimate) was asked for, and which read it was.
 * A reply is applied only while its key is still the sheet's current one: a late answer for a printer the person
 * left (an offline P1S's spool error after switching to a live H3C) never lands on the printer now shown.
 */
data class PrintReadKey(val destinationId: String?, val plateId: String?, val mediaVersion: Long, val seq: Int)

/**
 * Which design a print sheet is on, as a count of the times it became another one: two designs can be the same plate of
 * the same file, so nothing else tells them apart. A design the computer names only later (it records it with the first
 * print or answer) is the one already here: nothing is read again for its name, and what was chosen stays. One it stops
 * naming is still the last one it named: a slice of any other isn't this sheet's.
 */
class PrintDesign {
    /** The last design the computer named here; null until it names one. */
    var known: String? = null
        private set
    private var file: String? = null
    private var chosenFile: String? = null
    private var changes = 0

    /** The person chose a plate of [model] in this sheet. Another file than the known design's has a design of its own, perhaps not named yet. */
    fun chose(model: String?) { chosenFile = model }

    fun changes(designId: String?, model: String? = null): Int {
        if (designId != null) {
            if (designId != known) { if (known != null) changes++; known = designId }
            file = model
        } else if (known != null && model != file && model == chosenFile) { changes++; known = null }
        return changes
    }
}

class PrintReadGuard {
    private var seq = 0
    @Volatile var current: PrintReadKey? = null
        private set

    /** A new read for these choices: every earlier key stops being current. */
    fun start(destinationId: String?, plateId: String?, mediaVersion: Long): PrintReadKey =
        PrintReadKey(destinationId, plateId, mediaVersion, ++seq).also { current = it }

    /** Nothing in flight counts any more (the sheet left these choices, or nothing should be read). */
    fun cancel() { seq++; current = null }

    fun isCurrent(key: PrintReadKey): Boolean = key == current
}
