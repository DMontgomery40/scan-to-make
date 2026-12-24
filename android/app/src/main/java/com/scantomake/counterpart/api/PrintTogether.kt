package com.scantomake.counterpart.api

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** One project on a Print Together plate (`POST /v1/objects/plate`): `filament` is its colour group, 1…N. */
data class PlateLayoutItem(val id: String, val updatedAtMs: Long, val filament: Int) {
    fun toJson(): JsonObject = JsonObject(mapOf("id" to JsonPrimitive(id), "updatedAtMs" to JsonPrimitive(updatedAtMs), "filament" to JsonPrimitive(filament)))
}

/**
 * Print Together's choices (port of the Mac's `PlatePlan`): the project it opened on, the other finished STL
 * projects it can join, which are picked, and which pick shares a spool with which. Colours are numbered in the order
 * projects are picked, so joining or leaving a colour never renumbers the rest out of sequence. Immutable: every
 * change returns the next plan.
 */
data class PlatePlan(
    val id: String,
    val printer: PrinterDestination,
    val projects: List<Project>,
    val selected: List<String>,
    private val groups: Map<String, Int>,
    val shared: Boolean = false,
    private val nextGroup: Int = 1,
) {
    companion object {
        const val LIMIT = 64
        private val STATES = setOf(Project.State.Ready, Project.State.Printed, Project.State.Confirmed, Project.State.Sent, Project.State.Failed)

        /** A finished, checked design saved as an STL, with no print whose result is unknown (the companion's own rule). */
        fun canUse(project: Project): Boolean {
            val model = project.current?.model ?: return false
            return project.state in STATES && project.current.draft == null && !project.printNeedsCheck &&
                model.lowercase().endsWith(".stl") && !model.startsWith("/") && model.split("/").none { it.isEmpty() || it == "." || it == ".." }
        }

        /** Home has no anchor project. Prefer the default only if it can prepare this plate now. */
        fun fromHome(capabilities: Set<String>, catalog: PrinterCatalog?, projects: List<Project>, busy: Set<String>): PlatePlan? {
            if ("makePlate" !in capabilities || catalog == null) return null
            val printers = catalog.destinations.filter { it.capabilities?.plateLayout == true && !it.isMonitoring }
            val printer = catalog.resolved(null)?.takeIf { it.offersPlateLayout }
                ?: printers.firstOrNull { it.offersPlateLayout } ?: printers.firstOrNull() ?: return null
            val eligible = projects.filter { it.id !in busy && !it.isArchived && canUse(it) }
            return if (eligible.size < 2) null else PlatePlan("", printer, eligible, emptyList(), emptyMap())
        }

        /** The plan Print Together opens with: [starting] picked, every other usable project not [busy] offered. */
        fun start(starting: Project, printer: PrinterDestination, library: List<Project>, busy: Set<String> = emptySet()) = PlatePlan(
            id = starting.id, printer = printer,
            projects = listOf(starting) + library.filter { it.id != starting.id && it.id !in busy && canUse(it) },
            selected = listOf(starting.id), groups = mapOf(starting.id to 0), nextGroup = 1,
        )
    }

    fun isSelected(projectId: String) = projectId in groups

    /** Picks or unpicks a project; the project it opened on always stays, and at most [LIMIT] are picked. */
    fun toggle(projectId: String): PlatePlan = when {
        projectId == id -> this
        projectId in groups -> copy(selected = selected - projectId, groups = groups - projectId)
        selected.size >= LIMIT || projects.none { it.id == projectId } -> this
        else -> copy(selected = selected + projectId, groups = groups + (projectId to nextGroup), nextGroup = nextGroup + 1)
    }

    /** Shares [other]'s spool, or (null) gives the project its own. */
    fun useColour(projectId: String, other: String?): PlatePlan {
        if (projectId !in groups) return this
        val group = other?.let { groups[it] }
        return if (group != null) copy(groups = groups + (projectId to group))
        else copy(groups = groups + (projectId to nextGroup), nextGroup = nextGroup + 1)
    }

    fun sharing(value: Boolean) = copy(shared = value)

    /** Each picked project with its colour number, in pick order; one colour for all with a shared spool. */
    val items: List<PlateLayoutItem> get() {
        val numbers = LinkedHashMap<Int, Int>()
        return selected.mapNotNull { pid ->
            val project = projects.firstOrNull { it.id == pid } ?: return@mapNotNull null
            val group = groups[pid] ?: return@mapNotNull null
            val number = numbers.getOrPut(group) { numbers.size + 1 }
            PlateLayoutItem(pid, project.updatedAtMs.toLong(), if (shared) 1 else number)
        }
    }

    val colourCount: Int get() = items.map { it.filament }.toSet().size

    /** The printer's spool limit for one plate, when these picks use more spools than it allows. */
    val exceededSpoolLimit: Int? get() {
        val limit = printer.capabilities?.plateFilamentLimit ?: return null
        return if (!shared && groups.values.toSet().size > limit) limit else null
    }

    val canCreate: Boolean get() = printer.offersPlateLayout && items.size >= 2 && exceededSpoolLimit == null

    /** The request body: the printer and every picked project with its colour group. */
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

    fun changes(designId: String?, model: String?): Int {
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
