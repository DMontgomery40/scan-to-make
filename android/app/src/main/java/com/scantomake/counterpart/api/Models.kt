package com.scantomake.counterpart.api

import com.scantomake.counterpart.core.WireJson
import com.scantomake.counterpart.core.bool
import com.scantomake.counterpart.core.num
import com.scantomake.counterpart.core.obj
import com.scantomake.counterpart.core.str
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.decodeFromJsonElement
import java.time.OffsetDateTime
import java.time.format.DateTimeFormatter

/** Decodes one optional field; a field that doesn't decode is left out, never the whole object (as the Swift does). */
inline fun <reified T> JsonObject.opt(key: String): T? {
    val element = this[key] ?: return null
    if (element is kotlinx.serialization.json.JsonNull) return null
    return try { WireJson.decodeFromJsonElement<T>(element) } catch (_: Exception) { null }
}

@Serializable
data class CaptureDeclaration(
    val source: String, val images: List<String>, val run: String? = null, val canStartIncomplete: Boolean? = null,
)

data class IncompleteCapture(val received: Int, val total: Int, val run: String?, val canStart: Boolean) {
    val enough get() = received >= 20
    val action get() = "Start with $received photos"
    val summary get() = "$received of $total scan photos arrived."
    val confirmation get() = "$summary The remaining ${total - received} will be skipped. The model may have gaps."
}

/**
 * One thing you want made, as the Mac keeps it at `/v1/objects` (docs/protocols/objects-api.md). Port of
 * CounterpartKit `Project`. Wire names are the companion's; unknown fields are ignored; unknown states decode as
 * `Unknown`; only a missing id, time or state makes an object unreadable.
 */
data class Project(
    val id: String,
    val createdAtMs: Double,
    val updatedAtMs: Double,
    val state: State,
    val instructions: String? = null,
    val scan: String? = null,
    val photos: List<String> = emptyList(),
    val capture: List<String>? = null,
    val captureDepth: List<String>? = null,
    val progress: String? = null,
    val passes: List<Pass> = emptyList(),
    val current: Result? = null,
    val question: Question? = null,
    val failure: String? = null,
    val canRetryCleanup: Boolean? = null,
    val print: Print? = null,
    val printerDestinationId: String? = null,
    val printConfirmation: PrintConfirmation? = null,
    val status: Status? = null,
    val title: String? = null,
    val kind: String? = null,
    val ask: Ask? = null,
    val settings: Settings? = null,
    val outcome: String? = null,
    val archived: Boolean? = null,
    val credit: JsonObject? = null,
    val files: JsonObject? = null,
    val pendingFollowup: String? = null,
    val messages: List<Message>? = null,
    val pendingPhotos: List<String>? = null,
    val plates: List<ProjectPlate>? = null,
    /** The send in doubt that Print asks about, on any state of the project. Print sends back the one the person checked. An older computer doesn't name it. */
    val printCheckId: String? = null,
    /** A rebuild waiting on the person: which part is the object, or how big it is. */
    val reconstructionReview: ReconstructionReview? = null,
    val raw: JsonObject = JsonObject(emptyMap()),
    val captureDeclared: CaptureDeclaration? = null,
) {
    enum class State(val wire: String) {
        New("new"), TouchingUp("touching-up"), NeedsCloseup("needs-closeup"), Ready("ready"), Printing("printing"),
        Printed("printed"), Sent("sent"), Confirmed("confirmed"), Failed("failed"), Unknown("unknown");
        companion object { fun of(wire: String?) = entries.firstOrNull { it.wire == wire } ?: Unknown }
    }

    val incompleteCapture: IncompleteCapture? get() {
        val declared = captureDeclared ?: return null
        val frames = capture.orEmpty()
        if (state != State.New || declared.source != "object-capture" || frames.isEmpty() || frames.size >= declared.images.size) return null
        val names = declared.images.toSet()
        if (frames.distinct().size != frames.size || !names.containsAll(frames)) return null
        return IncompleteCapture(frames.size, declared.images.size, declared.run, declared.canStartIncomplete == true)
    }

    val hasScan: Boolean get() = scan != null || !capture.isNullOrEmpty()
    /** The computer has this project's scan, so something else can be made from it (design §3.3), whatever its kind. */
    val canMakeFromScan: Boolean get() = scan != null
    /** Cached copies of renders expire only when a pass finishes. */
    /** A locate pass changes no file (docs/protocols/seats.md), so it never rolls the version over. */
    val mediaVersion: Long get() = (passes.lastOrNull { it.endedAtMs != null && it.trigger != "locate" }?.endedAtMs ?: createdAtMs).toLong()
    val runningPass: Pass? get() = if (state == State.TouchingUp) passes.lastOrNull { it.endedAtMs == null } else null
    val projectStatus: ProjectStatus? get() = ProjectStatus.of(settings?.status) ?: ProjectStatus.of(outcome)
    val isArchived: Boolean get() = settings?.archived ?: (archived == true || projectStatus == ProjectStatus.Archived)
    val openAsk: Ask? get() = ask?.takeIf { it.status != "answered" }
    val selectedPlate: ProjectPlate? get() = plates?.firstOrNull { it.selected }
    /** A 3MF carries its own filament assignments. Only a per-part mapping may change them. */
    val preservesPublishedFilaments: Boolean get() = current?.model?.endsWith(".3mf", ignoreCase = true) == true
    val slicedOriginal: Boolean get() = selectedPlate?.sliced ?: (raw["publishedSelection"].obj?.get("sliced").bool == true)
    val completedPlateCount: Int get() = plates?.count { it.completedAtMs != null } ?: 0
    /**
     * Any plate can be chosen except while a step runs. A send Counterpart couldn't confirm stays on its own plate
     * ("Check print result") and never locks the others.
     */
    val canSelectPlate: Boolean get() = !plates.isNullOrEmpty() && state != State.Printing && state != State.TouchingUp
    /** Print asks "I checked the printer" first: the last send, or the chosen plate's, may have reached it (the companion's rule). */
    val printNeedsCheck: Boolean get() = printCheckId != null || print?.uncertain == true || selectedPlate?.uncertain == true
    /** Terminal reports take precedence over stale progress while the project transition arrives. */
    val printEnded: Boolean get() = print?.live?.state in setOf("finished", "failed", "cancelled") ||
        print?.monitor?.phase == "ended" || state in setOf(State.Printed, State.Confirmed, State.Failed) ||
        ProjectWords.phase(this) in setOf(ProjectPhase.Printed, ProjectPhase.Confirmed, ProjectPhase.Failed)

    companion object {
        fun decode(o: JsonObject): Project? {
            val id = o["id"].str ?: return null
            val created = o["createdAtMs"].num ?: return null
            val updated = o["updatedAtMs"].num ?: return null
            val state = o["state"].str ?: return null
            return Project(
                id = id, createdAtMs = created, updatedAtMs = updated, state = State.of(state),
                instructions = o.opt("instructions"), scan = o.opt("scan"), photos = o.opt<List<String>>("photos") ?: emptyList(),
                capture = o.opt("capture"), captureDeclared = o.opt("captureDeclared"), captureDepth = o.opt("captureDepth"), progress = o.opt("progress"),
                passes = o.opt<List<Pass>>("passes") ?: emptyList(), current = o.opt("current"), question = o.opt("question"),
                failure = o.opt("failure"), canRetryCleanup = o.opt("canRetryCleanup"), print = o.opt("print"),
                printerDestinationId = o.opt("printerDestinationId"), printConfirmation = o.opt("printConfirmation"),
                status = o.opt("status"), title = o.opt("title"), kind = o.opt("kind"), ask = o.opt("ask"), settings = o.opt("settings"),
                outcome = o.opt("outcome"), archived = o.opt("archived"), credit = o["credit"].obj, files = o["files"].obj,
                pendingFollowup = o.opt("pendingFollowup"), messages = o.opt("messages"), pendingPhotos = o.opt("pendingPhotos"), plates = o.opt("plates"),
                printCheckId = o.opt("printCheckId"),
                reconstructionReview = o.opt("reconstructionReview"), raw = o,
            )
        }
    }

    @Serializable data class Message(val id: String, val text: String, val atMs: Double, val photos: List<String> = emptyList())
    @Serializable data class SavedPrintSettings(
        val quality: String? = null,
        val strength: String? = null,
        val copies: Int? = null,
        val pauseBeforeLayers: List<Int>? = null,
    )
    @Serializable data class Settings(val status: String? = null, val archived: Boolean? = null, val printerDestinationId: String? = null,
                                      val designEngine: String? = null, val notifications: String? = null,
                                      val printDefaults: SavedPrintSettings? = null)
    /** The companion's state line (`ObjectStatus`). Show `text` as is. */
    /** `detail`: what a list row shows under its phase's heading or capsule, never the heading again. */
    @Serializable data class Status(val phase: String, val text: String, val symbol: String = "", val tint: String = "secondary", val detail: String? = null)
    @Serializable data class Activity(val atMs: Double, val kind: String, val text: String)
    @Serializable data class Stage(val id: String, val words: String, val startedAtMs: Double, val endedAtMs: Double? = null, val typicalSec: Double? = null)
    @Serializable data class Estimate(val remainingSec: Double, val endsAtMs: Double)
    @Serializable data class Change(val tag: String, val text: String, val toleranceMm: Double? = null)
    @Serializable data class Pass(
        val startedAtMs: Double, val endedAtMs: Double? = null, val note: String? = null, val status: String? = null,
        val words: String? = null, val summary: String? = null, val activityCount: Int? = null, val trigger: String? = null,
        val stages: List<Stage>? = null, val estimate: Estimate? = null, val engine: String? = null,
    ) {
        enum class Ending { Finished, Asked, Stopped }

        val currentStage: Stage? get() = stages?.lastOrNull { it.endedAtMs == null }

        /** How an ended pass is worded, matching CounterpartKit `Pass.endingWords`; null while still running. */
        val endingWords: String? get() {
            if (endedAtMs == null) return null
            words?.takeIf { it.isNotBlank() }?.let { return it }
            return when (status) {
                "needs_closeup" -> "Asked you a question"
                "interrupted" -> "Stopped when Counterpart restarted"
                "cancelled" -> "Cancelled"
                "done", null -> "Finished"
                else -> status.replace('_', ' ').replaceFirstChar { it.uppercase() }
            }
        }

        /** How an ended pass left things, matching CounterpartKit `Pass.ending`; null while still running. */
        val ending: Ending? get() {
            if (endedAtMs == null) return null
            return when (status) {
                "needs_closeup", "needs_file" -> Ending.Asked
                "capped", "failed", "interrupted", "cancelled" -> Ending.Stopped
                else -> Ending.Finished
            }
        }
    }
    @Serializable data class Result(val model: String, val renders: List<String> = emptyList(), val sizeMm: List<Double>? = null,
                                    /** The design on the page: one of `versions`, not always the newest, or one not kept there yet (a pass
                                     *  stopped at its limit). Two designs can be the very same file. Absent from an older companion,
                                     *  and until the design is recorded. */
                                    val designId: String? = null,
                                    val summary: String? = null, val changes: List<Change>? = null, val engine: String? = null,
                                    /** This 3MF prints with the settings it carries (a designer's project), as its printer's MCP says. */
                                    val ownSettings: Boolean? = null,
                                    /** A fit's places for the scanned object, as its pass said (docs/protocols/seats.md). */
                                    val seats: List<Seat>? = null,
                                    /** #769: the merged mesh beside a multi-part design's 3MF, listed only while the file is there. */
                                    val mergedMesh: String? = null,
                                    /** #788: a draft, never a finished design: the design engine's last valid run of a pass with no final run. */
                                    val draft: Draft? = null,
                                    /** #691: each part of a multi-part design as its own mesh and colour, read leniently ([parts]). */
                                    @SerialName("parts") val partsRaw: JsonElement? = null,
                                    /** What was checked about this design, read all or nothing ([designChecks]). */
                                    @SerialName("designChecks") val designChecksRaw: JsonElement? = null,
                                    /** Studio showcase metadata, exploded Inside diagram, parts breakdown, BOM, and "How it works". */
                                    @SerialName("showcase") val showcaseRaw: JsonElement? = null,
                                    @SerialName("assembly") val assemblyRaw: JsonElement? = null,
                                    val togetherNotice: String? = null,
                                    val versionPlacement: Boolean? = null,
                                    val placementLayout: Boolean? = null) {
        val assembly: Assembly? get() = (assemblyRaw as? JsonObject)?.let { json ->
            val path = json.opt<String>("mesh") ?: return null
            if (path != model.substringBeforeLast('/') + "/use.stl") return null
            Assembly(path, json.opt<List<Seat>>("seats").orEmpty())
        }
        /** This design's own checks: never its [draft] reasons, and never one plate's. */
        val designChecks: DesignChecks? get() = DesignChecks.of(designChecksRaw)
        /** Studio showcase metadata from the CAD engine, parsed leniently. */
        val showcase: Showcase? get() = Showcase.of(showcaseRaw)
        /**
         * #691: the parts the printer MCP meshed (`counterpart_part_meshes`, packages/contracts/fixtures/project-parts.json):
         * each mesh a project path in the 3MF's build frame, so all of them line up drawn together. All or nothing (review
         * of #869, P2-4): one unreadable entry (no safe mesh path, a plate that isn't a number) makes the whole list none
         * and the stage turns the merged mesh as before, never a design with a part silently missing.
         */
        val parts: List<Part> get() {
            val list = partsRaw as? kotlinx.serialization.json.JsonArray ?: return emptyList()
            return list.map { item ->
                val o = item as? JsonObject ?: return emptyList()
                fun text(key: String) = (o[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
                val mesh = text("mesh")?.takeIf { it.isNotEmpty() && !it.startsWith("/") && ".." !in it.split("/") } ?: return emptyList()
                val plate = o["plate"]?.let { (it as? JsonPrimitive)?.takeIf { p -> !p.isString }?.content?.toIntOrNull() ?: return emptyList() }
                val filament = o["filament"]?.let { (it as? JsonPrimitive)?.takeIf { p -> !p.isString }?.content?.toIntOrNull() }
                Part(text("id") ?: mesh, text("name"), text("colour"), plate, mesh, filament)
            }
        }
    }
    /** One part of a multi-part design (#691): `plate` is 0-based, absent for a plain 3MF (on every plate). `filament` is the 1-based MCP filament index when reported. */
    data class Part(val id: String, val name: String?, val colour: String?, val plate: Int?, val mesh: String, val filament: Int? = null)
    /** Studio showcase metadata, exploded "Inside" diagram, parts breakdown, hardware BOM, and "How it works" steps. */
    data class Showcase(
        val partCount: Int,
        val parts: List<ShowcasePart> = emptyList(),
        val estimatedGrams: Double? = null,
        val gramsBasis: String? = null,
        val hardware: List<String> = emptyList(),
        val mechanisms: List<String> = emptyList(),
        val tagline: String? = null,
        val howItWorks: List<String> = emptyList(),
        val highlight: ShowcaseHighlight? = null,
        val heroRender: String? = null,
        val explodedRender: String? = null,
    ) {
        data class ShowcasePart(
            val name: String,
            val color: String? = null,
            val material: String? = null,
            val filament: Int? = null,
            val sizeMm: List<Double>? = null,
            val volumeCm3: Double? = null,
        )
        data class ShowcaseHighlight(val value: String, val label: String)

        val hasDetailContent: Boolean
            get() = !tagline.isNullOrEmpty() || highlight != null || parts.size > 1 || estimatedGrams != null
                || hardware.isNotEmpty() || howItWorks.isNotEmpty() || mechanisms.isNotEmpty() || !explodedRender.isNullOrEmpty()

        companion object {
            private fun safeRelPath(raw: String?): String? =
                raw?.takeIf { it.isNotEmpty() && !it.startsWith("/") && ".." !in it.split("/") }

            fun of(raw: JsonElement?): Showcase? {
                val obj = raw as? JsonObject ?: return null
                fun str(o: JsonObject, key: String) = (o[key] as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim()?.ifEmpty { null }
                fun num(o: JsonObject, key: String) = (o[key] as? JsonPrimitive)?.takeIf { !it.isString }?.content?.toDoubleOrNull()?.takeIf { it.isFinite() }
                fun strList(key: String) = (obj[key] as? kotlinx.serialization.json.JsonArray)
                    ?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content?.trim()?.ifEmpty { null } }
                    .orEmpty()
                val parts = (obj["parts"] as? kotlinx.serialization.json.JsonArray)?.mapNotNull { item ->
                    val po = item as? JsonObject ?: return@mapNotNull null
                    val name = str(po, "name") ?: return@mapNotNull null
                    val size = (po["sizeMm"] as? kotlinx.serialization.json.JsonArray)
                        ?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> !p.isString }?.content?.toDoubleOrNull()?.takeIf { v -> v.isFinite() } }
                        ?.takeIf { it.size == 3 }
                    ShowcasePart(
                        name = name,
                        color = str(po, "color"),
                        material = str(po, "material"),
                        filament = num(po, "filament")?.toInt(),
                        sizeMm = size,
                        volumeCm3 = num(po, "volumeCm3"),
                    )
                }.orEmpty()
                val highlight = (obj["highlight"] as? JsonObject)?.let { ho ->
                    val value = str(ho, "value") ?: return@let null
                    val label = str(ho, "label") ?: return@let null
                    ShowcaseHighlight(value, label)
                }
                val partCount = num(obj, "partCount")?.toInt() ?: parts.size
                return Showcase(
                    partCount = partCount,
                    parts = parts,
                    estimatedGrams = num(obj, "estimatedGrams"),
                    gramsBasis = str(obj, "gramsBasis"),
                    hardware = strList("hardware"),
                    mechanisms = strList("mechanisms"),
                    tagline = str(obj, "tagline"),
                    howItWorks = strList("howItWorks"),
                    highlight = highlight,
                    heroRender = safeRelPath(str(obj, "heroRender")),
                    explodedRender = safeRelPath(str(obj, "explodedRender")),
                )
            }
        }
    }
    /**
     * #788: why a design is a draft, in the printer MCP's own words (`final_refused`, or its failing purpose requirements),
     * shown as given and never interpreted. None from an MCP before engine round 4. Reasons that aren't words are left out.
     */
    @Serializable data class Draft(@SerialName("reasons") val listed: JsonElement? = null) {
        val reasons: List<String> get() = (listed as? kotlinx.serialization.json.JsonArray)?.mapNotNull { item ->
            (item as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim()?.takeIf { it.isNotEmpty() } } ?: emptyList()
        /** All of them when expanded or few, else the first [COLLAPSE_AFTER]. */
        fun shown(expanded: Boolean): List<String> = if (expanded || reasons.size <= COLLAPSE_AFTER) reasons else reasons.take(COLLAPSE_AFTER)
        val collapses: Boolean get() = reasons.size > COLLAPSE_AFTER
        companion object {
            /** The one plain line every layout shows for a draft design (contracts `DRAFT_LINE`). */
            const val LINE = "Not finished: the design engine couldn't check everything"
            /** What Print's sheet adds for a draft design (contracts `DRAFT_PRINT_NOTE`). */
            const val PRINT_NOTE = "This part wasn't fully checked: the design engine couldn't check everything."
            const val COLLAPSE_AFTER = 2
            /** The status capsule's words on a ready draft's page. */
            const val CAPSULE = "Not finished"
        }
    }
    /** The scan turned about the fixed X, then Y, then Z axes (`rotationDeg`), then moved (`translationMm`), into the part's frame. */
    data class Assembly(val mesh: String, val seats: List<Seat>)
    @Serializable data class Seat(
        val name: String? = null,
        val translationMm: List<Double>,
        val rotationDeg: List<Double>,
        val replacesScan: Boolean = false,
        val sizeReference: SizeReference? = null,
    )
    @Serializable data class SizeReference(val label: String, val scanMm: Double, val measuredMm: Double)
    /** A spool a print used, as the printer MCP reported it when the print was sent. */
    @Serializable data class Spool(val index: Int? = null, val colour: String, val material: String? = null, val name: String? = null)
    @Serializable data class Question(val closeup: String? = null)
    @Serializable data class Region(val x: Double, val y: Double, val width: Double, val height: Double)
    @Serializable data class Ask(
        val id: String, val question: String, val type: String? = null, val url: String? = null, val options: List<Option>? = null,
        val photo: String? = null, val region: Region? = null, val answers: List<String> = emptyList(), val status: String = "open",
        val askedAtMs: Double? = null,
        /** closeup, file, choice, region, scale, sizes: what the project is waiting on the person for. */
        val kind: String? = null,
        /** `sizes`: the sizes to confirm or correct, prefilled. */
        val sizes: List<Size>? = null,
    ) {
        @Serializable data class Option(val id: String, val label: String, val detail: String? = null, val thumbnail: String? = null)
        /** One size in millimetres. `id` is opaque; `label` says what to measure; `from` is where the computer's number came
         *  from (`published`, `scan` or `estimate`); a published one names its `product` and `reference` (#622). A size with
         *  no `from` is from a computer that never said: it reads as an estimate, never as the scan's. */
        @Serializable data class Size(val id: String, val label: String, val mm: Double, val from: String = "estimate",
                                      val product: String? = null, val reference: String? = null)
    }
    @Serializable data class PrintDestination(val id: String, val name: String)
    @Serializable data class PrintEstimate(val seconds: Double? = null, val grams: Double? = null)
    @Serializable data class PrintMonitor(val phase: String, val startedAt: String? = null, val lastReportAt: String? = null,
                                          val unreachableSince: String? = null, val endState: String? = null, val endedAt: String? = null)
    @Serializable data class Print(
        val bundleId: String? = null, val uncertain: Boolean? = null, val destination: PrintDestination? = null,
        val estimate: PrintEstimate? = null, val printId: String? = null, val destinationId: String? = null,
        val dispatchedAt: String? = null, val jobName: String? = null, val live: PrintLive? = null, val monitor: PrintMonitor? = null,
        val sentVia: String? = null,
        val settings: SavedPrintSettings? = null,
        /** The spools this print uses: the result is drawn in them. */
        val spools: List<Spool>? = null,
        val insertPlan: PrintInsertPlan? = null,
    )

    /** Where the Print Sheet starts: saved print defaults (else last print settings), resetting quality/strength when ownSettings == true. */
    fun printSheetStart(): SavedPrintSettings {
        val base = settings?.printDefaults ?: print?.settings ?: SavedPrintSettings()
        return if (current?.ownSettings == true) base.copy(quality = null, strength = null) else base
    }

    /** Sealed designs of this project, oldest first (#616); `prints`, every print attempt, each naming its design;
     *  `historyRestored`, the plain line the computer wrote when it rebuilt them from its records. Older computers send none. */
    val versions: List<DesignVersion>? by lazy { raw.opt<List<DesignVersion>>("versions") }
    val prints: List<PrintAttempt>? by lazy { raw.opt<List<PrintAttempt>>("prints") }
    val historyRestored: String? get() = raw["historyRestored"].str
    /** What was asked and answered for the project this one was made from (Make something else from this scan, or
     *  Duplicate), as the computer snapshotted it (#600). Its `fit` and per-item `from` are for the worker; ignored here. */
    val inherited: InheritedHistory? by lazy { raw.opt<InheritedHistory>("inherited") }
    @Serializable data class InheritedHistory(val from: Source, val items: List<Item> = emptyList()) {
        @Serializable data class Source(val id: String, val title: String)
        @Serializable data class Item(val at: Double, val who: String, val text: String)
    }

    /** The project's picture: the object alone on the stage, as the computer drew it (`pictures/…png`). */
    val picture: String? get() = raw["picture"].str
    /** The project whose scan this one was made from, with its title then ("Make something else from this scan"). */
    val scanFrom: Pair<String, String>? get() = raw["scanFrom"].obj?.let { from -> from["id"].str?.let { id -> id to (from["title"].str ?: "") } }
    /** Each gallery picture the computer drew: `part`, `scan`, `together`, `photo`. */
    val pictures: Map<String, String> get() = raw["pictures"].obj?.mapNotNull { (key, value) -> value.str?.let { key to it } }?.toMap() ?: emptyMap()
    /** A picture the computer has not drawn, by role: `drawing`, or `failed` (none is coming until what it shows changes). */
    val pictureStates: Map<String, String> get() = raw["pictureStates"].obj?.mapNotNull { (key, value) -> value.str?.let { key to it } }?.toMap() ?: emptyMap()
}

/** The latest normalized printer report for a print (`PrintLive`). */
@Serializable
data class PrintLive(
    val state: String, val job: Job? = null, val observedAt: String? = null, val endsAt: String? = null, val temps: Temps? = null,
    val problems: List<Problem>? = null, val activeFilament: ActiveFilament? = null,
) {
    @Serializable data class ActiveFilament(
        val slot: String? = null, val material: String? = null, val color: String? = null,
        val label: String? = null, val name: String? = null, val nameSource: String? = null,
    ) {
        val displayText: String get() {
            val spool = name?.takeIf { it.isNotBlank() && (nameSource == "rfid" || nameSource == "manual") } ?: material
            return listOfNotNull(label ?: slot, spool).joinToString(" · ")
        }
    }
    @Serializable data class Job(val name: String = "", val progress: Double? = null, val elapsedSec: Double? = null, val remainingSec: Double? = null,
                                 val layer: Int? = null, val totalLayers: Int? = null, val stage: String? = null)
    @Serializable data class Temperature(val actual: Double, val target: Double)
    @Serializable data class Temps(val nozzle: Temperature? = null, val bed: Temperature? = null, val chamber: Double? = null)
    @Serializable data class Problem(val code: String = "", val severity: String = "", val message: String = "")
}

/** The printer MCP's own question (MCP elicitation). Only an explicit answer to this id approves it. */
@Serializable
data class PrintConfirmation(val id: String, val message: String, val expiresAtMs: Double, val fields: List<Field> = emptyList(), val supported: Boolean = false) {
    @Serializable
    data class Field(
        val name: String, val title: String? = null, val description: String? = null, val required: Boolean = false,
        /** Absent means boolean. */
        val type: String? = null,
        @SerialName("enum") val enumValues: List<String>? = null, val enumNames: List<String>? = null,
        @SerialName("default") val defaultValue: JsonElement? = null,
        val minimum: Double? = null, val maximum: Double? = null, val minLength: Int? = null, val maxLength: Int? = null, val format: String? = null,
    ) {
        val kind: String get() = type ?: "boolean"
        val label: String get() = title ?: name
        val known: Boolean get() = kind in setOf("boolean", "string", "number", "integer")
        fun displayName(value: String): String {
            val i = enumValues?.indexOf(value) ?: -1
            return if (i >= 0 && enumNames != null && i < enumNames.size) enumNames[i] else value
        }
        /** True when `value` is the right type and within this field's limits. */
        fun accepts(value: JsonElement?): Boolean {
            val p = value as? JsonPrimitive ?: return false
            return when (kind) {
                "boolean" -> !p.isString && p.bool != null
                "string" -> {
                    if (!p.isString) return false
                    val text = p.content
                    if (enumValues != null && text !in enumValues) return false
                    val length = text.codePointCount(0, text.length)
                    if (minLength != null && length < minLength) return false
                    if (maxLength != null && length > maxLength) return false
                    matches(format, text)
                }
                "number", "integer" -> {
                    if (p.isString) return false
                    val n = p.num ?: return false
                    if (!n.isFinite() || (kind == "integer" && Math.rint(n) != n)) return false
                    if (minimum != null && n < minimum) return false
                    if (maximum != null && n > maximum) return false
                    true
                }
                else -> false
            }
        }
        /** A switch always starts off: a person ticks every printer check themselves. */
        val initialValue: JsonElement?
            get() = if (kind == "boolean") JsonPrimitive(false) else defaultValue?.takeIf { accepts(it) }

        private fun matches(format: String?, text: String): Boolean = when (format) {
            "email" -> Regex("""[^@\s]+@[^@\s]+\.[^@\s]+""").matches(text)
            "uri" -> try { java.net.URI(text).scheme != null } catch (_: Exception) { false }
            "date" -> Regex("""\d{4}-\d{2}-\d{2}""").matches(text) && try { java.time.LocalDate.parse(text).toString() == text } catch (_: Exception) { false }
            "date-time" -> Iso.parse(text) != null
            else -> true
        }
    }

    /** What the person gave; untouched fields fall back to the default (never for a switch); a cleared field (JSON null) stays cleared. */
    private fun given(f: Field, content: Map<String, JsonElement?>): JsonElement? {
        if (content.containsKey(f.name)) return content[f.name]?.takeIf { it !is kotlinx.serialization.json.JsonNull }
        return if (f.kind == "boolean") null else f.defaultValue
    }

    /** The app can show every field natively. Otherwise the question goes to the Mac (or Don't Print). */
    val isRenderable: Boolean get() = supported && fields.all { it.known }

    /** Every required field has a valid value; a required switch must be on. */
    fun canAccept(content: Map<String, JsonElement?>, nowMs: Long): Boolean {
        if (!isRenderable || expiresAtMs <= nowMs) return false
        return fields.all { f ->
            val value = given(f, content)
            if (value == null) !f.required
            else if (f.kind == "boolean" && f.required) value == JsonPrimitive(true)
            else f.accepts(value)
        }
    }

    /** The `print-confirmation` body. Switches the person left alone are sent as false. */
    fun response(action: String, content: Map<String, JsonElement?>, nowMs: Long): JsonObject? {
        if (expiresAtMs <= nowMs) return null
        if (action == "accept" && !canAccept(content, nowMs)) return null
        val answer = LinkedHashMap<String, JsonElement>()
        for (f in fields) {
            val value = given(f, content)
            if (value != null && f.accepts(value)) answer[f.name] = value
            else if (f.kind == "boolean") answer[f.name] = JsonPrimitive(false)
        }
        val inner = LinkedHashMap<String, JsonElement>()
        inner["action"] = JsonPrimitive(action)
        if (action == "accept") inner["content"] = JsonObject(answer)
        return JsonObject(mapOf("confirmationId" to JsonPrimitive(id), "answer" to JsonObject(inner)))
    }
}

/** The status a person sets on a project (Project Settings). */
enum class ProjectStatus(val wire: String, val label: String) {
    NotPrinted("not-printed", "Not printed"), Printed("printed", "Printed"), Works("works", "Done"),
    NeedsChanges("needs-changes", "Needs changes"), Archived("archived", "Archived");
    companion object {
        fun of(wire: String?) = entries.firstOrNull { it.wire == wire }
        val choices = listOf(NotPrinted, Printed, Works, NeedsChanges)
    }
}

@Serializable
data class PrintAdvisory(val code: String, val message: String)

/** A printer configured in the user's MCPs on the Mac (`GET /v1/objects/printers`). */
@Serializable
data class PrinterDestination(
    val id: String, val name: String, val backend: String = "", val model: String? = null, val address: String? = null,
    val source: String = "", val origin: String? = null, val state: String? = null, val stateCheckedAt: String? = null,
    val capabilities: Capabilities? = null, val mcpId: String? = null, val mcps: List<McpChoice>? = null,
    /** Other catalog ids that now stand for this same printer, as the Mac resolves them. Absent on older Macs. */
    val aliases: List<String>? = null,
    val mcpLabel: String? = null,
    val printAdvisory: PrintAdvisory? = null,
) {
    @Serializable data class McpChoice(val backend: String, val destinationId: String)
    @Serializable
    data class Capabilities(
        val progress: Boolean = false, val layers: Boolean = false, val camera: String = "none", val filaments: String = "none",
        val pause: Boolean = false, val resume: Boolean = false, val cancel: Boolean = false, val quality: Boolean = false,
        val strength: Boolean = false, val copies: Boolean? = null, val materialChoice: Boolean? = null, val update: Update? = null,
        val layerPauses: Boolean? = null, val server: Server? = null, val statusOnly: Boolean = false,
        /** The MCP can arrange several finished STL projects on one plate (Print Together). */
        val plateLayout: Boolean? = null,
        /** How many spools one arranged plate can use, as the MCP reports it; absent means no limit is reported. */
        val plateFilamentLimit: Int? = null,
        val filamentPresets: Boolean? = null, val customFilaments: Boolean? = null,
    ) {
        @Serializable data class Update(val message: String = "", val latestVersion: String? = null)
        @Serializable data class Server(val name: String, val version: String)
    }

    val isMonitoring: Boolean get() = state == "monitoring" || capabilities?.statusOnly == true
    val isOffline: Boolean get() = state == "offline"
    /** A saved offline printer stays selected, but nothing is read, sliced or printed there until it reconnects. */
    val canPreparePrint: Boolean get() = !isOffline && !isMonitoring
    /** Print Together is offered for this printer: its MCP reports it can arrange one plate. */
    val offersPlateLayout: Boolean get() = canPreparePrint && capabilities?.plateLayout == true
    val via: String get() = mcpLabel?.takeIf { it.isNotBlank() } ?: backend
    val hasCamera: Boolean get() = capabilities?.let { it.camera != "none" } ?: false
    val canPause: Boolean get() = capabilities?.pause ?: false
    val canResume: Boolean get() = capabilities?.resume ?: false
    val canCancel: Boolean get() = capabilities?.cancel ?: false
    val stateWords: String get() = if (isMonitoring && state == "ready") "Monitoring" else when (state) {
        "monitoring" -> "Monitoring"; "ready" -> "Ready"; "busy" -> "Busy"; "offline" -> "Offline"; "printing" -> "Printing"; else -> "Not checked yet"
    }
}

@Serializable
data class PrinterCatalog(val destinations: List<PrinterDestination> = emptyList(), val defaultDestinationId: String = "") {
    fun destination(id: String?): PrinterDestination? = destinations.firstOrNull { it.id == (id ?: defaultDestinationId) }
    /**
     * The printer a saved id stands for now: itself, or the printer it became under its other MCP's id (review F2), or
     * one of the catalog's `aliases` for it (S4), as on iOS and the Mac.
     */
    fun resolved(id: String?): PrinterDestination? {
        val key = id ?: defaultDestinationId
        return destinations.firstOrNull { it.id == key }
            ?: destinations.firstOrNull { d -> d.mcps?.any { it.destinationId == key } == true || d.aliases?.contains(key) == true }
    }
}

/**
 * A spool the printer reports (`GET /v1/objects/<id>/filaments`). What it is goes back with the print as its identity, so
 * a row missing any of it isn't one to choose: the reply is refused rather than filled in.
 */
@Serializable
data class PrinterFilament(val slot: Int, val colour: String, val material: String, val name: String,
                           val filamentId: String, val destinationId: String, val suggested: Boolean? = null,
                           /** Where the spool sits, in the printer MCP's own words. */
                           val label: String? = null,
                           /** Which spools can feed one print together, as the printer MCP groups them. */
                           val feed: String? = null, val suggestion: String? = null,
                           /** What to do by hand to load it, in the computer's words. Shown, and sent back exactly with this spool:
                            *  that is how the computer knows the step was on the sheet. */
                           val manualFeedNote: String? = null,
                           val opacity: FilamentOpacity? = null,
                           val compatibleLibraryIds: List<String>? = null,
                           /** Unique current saved library profile matching this loaded spool; absent on older companions or when none/ambiguous. */
                           val libraryFilamentId: String? = null) {
    val resolvedOpacity get() = opacity ?: FilamentOpacity.infer(colour, "$name $material")
    val isExternal: Boolean get() = feed == "external"
    /** The very spool [other] was when it was chosen, in its place: not only the same slot. What is said about it (a suggestion, how to load it) can change. */
    fun isSameSpool(other: PrinterFilament): Boolean = identity == other.identity
    private val identity: PrinterFilament get() = copy(suggested = null, suggestion = null, manualFeedNote = null, compatibleLibraryIds = null, libraryFilamentId = null)
    /** Concise slot + material caption for compact spool chips (e.g. "1 · PLA", "7 · PETG", "8-Ext · PETG"),
     *  never truncating long H3C nozzle labels like "AMS-3H 1 · 0.4 mm Standard". */
    val shortChipCaption: String get() = compactSpoolCaption(label, material, name)
    /** The printer MCP's label for the spool; its material from an older Mac that doesn't send one. */
    val slotLabel: String get() = label ?: material
    /** The spool as a person reads it: the printer MCP's name ("Sunflower Yellow PLA Basic") once it sends a label. */
    val spoolName: String get() = if (label != null) name else "$material $displayName"
    /** "A2 · Sunflower Yellow PLA Basic", both the printer MCP's; the material and name from an older computer. */
    val title: String get() = label?.let { "$it · $name" } ?: spoolName
    val displayName: String get() {
        var text = name.replace(Regex("""\s*#[0-9a-fA-F]{6,8}\s*$"""), "").trim()
        val suffix = " $material"
        if (text.length > suffix.length && text.uppercase().endsWith(suffix.uppercase())) text = text.dropLast(suffix.length)
        return text.ifEmpty { material }
    }
    /** The spool as Estimate and Print send it; no `manualFeedNote` key when it has none, which an older computer refuses. */
    fun toJson(): JsonObject = JsonObject(mapOf("slot" to JsonPrimitive(slot), "colour" to JsonPrimitive(colour), "material" to JsonPrimitive(material),
        "name" to JsonPrimitive(name), "filamentId" to JsonPrimitive(filamentId), "destinationId" to JsonPrimitive(destinationId)) +
        listOfNotNull(
            opacity?.let { "opacity" to JsonPrimitive(it.wire) },
            manualFeedNote?.let { "manualFeedNote" to JsonPrimitive(it) },
        ))
}

/**
 * A spool the printer holds but can't print from now, with the computer's [reason] (#912). Its own type, so it is never
 * offered as a choice, suggested or sent with a print. A computer that doesn't send any leaves the list out.
 *
 * A printer can feel a spool it knows nothing else about: [name], [material], [colour] and [filamentId] are null then,
 * and nothing stands in for them.
 */
@Serializable
data class UnavailableSpool(val slot: Int, val label: String, val feed: String, val destinationId: String, val reason: String,
                            val name: String? = null, val material: String? = null, val colour: String? = null, val filamentId: String? = null,
                            val opacity: FilamentOpacity? = null, val libraryFilamentId: String? = null) {
    val isExternal get() = feed == "external"
    val resolvedOpacity get() = opacity ?: FilamentOpacity.infer(colour, "$name $material")
    /** "Dock 5 · Black PLA Basic", as a choosable spool reads; "Dock 5" when that is all the printer knows. */
    val title: String get() = listOfNotNull(label, listOf(name, material).firstOrNull { !it.isNullOrBlank() }).joinToString(" · ")
    /** Concise caption for compact spool chips (e.g. "5 · PLA", "5", "8-Ext · PETG"). */
    val shortChipCaption: String get() = compactSpoolCaption(label, material, name)
}

/** Short slot + material/name caption under compact spool circles, keeping full nozzle details for wide headers. */
internal fun compactSpoolCaption(label: String?, material: String?, name: String?): String {
    val head = label?.substringBefore("·")?.trim().orEmpty()
    val shortSlot = Regex("""^(?:AMS(?:-[A-Za-z0-9]+)?|Dock)\s+([A-Za-z0-9-]+)$""", RegexOption.IGNORE_CASE)
        .matchEntire(head)?.groupValues?.get(1)
        ?: if (head.startsWith("External", ignoreCase = true)) "Ext" else head
    val body = material?.trim()?.takeIf { it.isNotEmpty() } ?: name?.trim().orEmpty()
    return listOf(shortSlot, body).filter { it.isNotEmpty() }.joinToString(" · ")
}

/** Optional verified preview settings returned on `filaments` / `colour-mapping` to initialize the print sheet. */
@Serializable
data class PrintResume(
    val quality: String? = null,
    val strength: String? = null,
    val copies: Int? = null,
    val pauseBeforeLayers: List<Int>? = null,
    val libraryFilamentId: String? = null,
    val libraryFilamentIds: List<String?>? = null,
)

/** `GET /v1/objects/<id>/filaments`: the spools to choose from, the loaded ones that can't be used, and any refusal or notice. */
@Serializable
data class LoadedSpools(val filaments: List<PrinterFilament> = emptyList(), val unavailable: List<UnavailableSpool> = emptyList(), val problem: String? = null, val notice: String? = null, val resume: PrintResume? = null)

/** Result of declaring or clearing a non-RFID filament slot (`POST /v1/objects/printers/<id>/slot`). */
data class SlotUpdateReply(
    val status: String? = null,
    val message: String? = null,
    val spools: LoadedSpools? = null,
) {
    /** True only when the MCP confirmed the write (`applied` / `unchanged`) or an older mock omitted `status`. */
    val isConfirmed: Boolean get() = status == null || status == "applied" || status == "unchanged"
}

/** User-facing result of a filament slot update: error when `mismatch`/`unconfirmed`/other failure, status otherwise. */
data class SlotUpdateOutcome(val isError: Boolean, val text: String)

fun slotUpdateOutcome(reply: SlotUpdateReply): SlotUpdateOutcome {
    if (reply.isConfirmed) {
        return SlotUpdateOutcome(
            isError = false,
            text = if (reply.spools == null) "Slot updated. Read the spools again to verify." else "Slot updated.",
        )
    }
    val detail = reply.message?.trim()?.takeIf { it.isNotEmpty() }
    val fallback = when (reply.status) {
        "mismatch" -> "The printer reported a different spool than requested. Check the slot and try again."
        "unconfirmed" -> "The printer didn’t confirm the slot update. Refresh the loaded spools to check."
        else -> "Couldn’t confirm the slot update."
    }
    return SlotUpdateOutcome(isError = true, text = detail ?: fallback)
}

/** One part of a multi-colour model with the spool the printer MCP proposes for it (`GET /v1/objects/<id>/colour-mapping`). */
@Serializable
data class ModelColourFilament(val index: Int, val name: String? = null, val colour: String? = null, val material: String? = null,
                               val slot: Int? = null, val verdict: String? = null, val note: String? = null)

/** A multi-colour model's parts and the printer's spools: which spool each part prints from, as the printer MCP proposes. */
@Serializable
data class ColourMapping(val filaments: List<ModelColourFilament> = emptyList(), val trays: List<PrinterFilament> = emptyList(),
                         val modelVersion: String? = null,
                         /** Loaded spools no part can use now (#912), and the computer's words when none suits the model. */
                         val unavailable: List<UnavailableSpool> = emptyList(), val problem: String? = null,
                         /** One print here can use spools from different feeds. An older computer doesn't say, and it can't. */
                         val mixedFeeds: Boolean? = null,
                         val resume: PrintResume? = null) {
    /** The MCP's proposal per part (part index → slot): where the sheet starts. */
    val proposedSlots: Map<Int, Int> get() = filaments.mapNotNull { f -> f.slot?.let { f.index to it } }.toMap()
    /** The proposal as the spools themselves; none for a part whose proposed spool isn't one to choose. */
    val proposedSpools: Map<Int, PrinterFilament> get() = proposedSlots.mapNotNull { (part, slot) -> trays.firstOrNull { it.slot == slot }?.let { part to it } }.toMap()
    /** The slots of the spools chosen per part that are still loaded; a part whose spool was replaced has none until another is chosen. */
    fun slots(chosen: Map<Int, PrinterFilament>): Map<Int, Int> = chosen.filterValues { spool -> trays.any(spool::isSameSpool) }.mapValues { it.value.slot }
    /** Each part's spool, in the model's order; null for a part without one. */
    fun chosen(slots: Map<Int, Int>): List<PrinterFilament?> = filaments.map { f -> trays.firstOrNull { it.slot == slots[f.index] } }
    /** The chosen spool for every part, in the model's order; null until every part has one. */
    fun spools(slots: Map<Int, Int>): List<PrinterFilament>? {
        val chosen = chosen(slots)
        return if (filaments.isNotEmpty() && chosen.all { it != null }) chosen.filterNotNull() else null
    }
    /** The chosen spools come from more than one of the MCP's feeds, and this print can't take that: one print feeds from
     *  one, unless the computer says otherwise ([mixedFeeds]). */
    fun mixesFeeds(slots: Map<Int, Int>): Boolean = mixedFeeds != true && slots.values.mapNotNull { slot -> trays.firstOrNull { it.slot == slot }?.feed }.toSet().size > 1
    /** What the person should know about a part's spool: the MCP's note while its proposal stands. */
    fun note(part: ModelColourFilament, slots: Map<Int, Int>): String? {
        if (slots[part.index] == part.slot && part.note != null) return part.note
        val tray = trays.firstOrNull { it.slot == slots[part.index] } ?: return null
        return if (part.material != null && !tray.material.equals(part.material, ignoreCase = true)) "Prints in ${tray.material}, not ${part.material}." else null
    }
}

/** The chosen spools that are loaded by hand, once each: the print sheet says how beside Print. */
fun List<PrinterFilament?>.loadedByHand(): List<PrinterFilament> = filterNotNull().filter { !it.manualFeedNote.isNullOrBlank() }.distinctBy { it.slot }

@Serializable
data class PrintInsertPlan(val title: String, val steps: List<Step>) {
    @Serializable
    data class Step(val title: String, val detail: String, val layer: Int? = null, val mapPng: String? = null)
}

/** `POST /v1/objects/<id>/estimate`. */
@Serializable
data class SliceEstimate(val destinationId: String = "", val quality: String = "standard", val strength: String = "standard",
                         val seconds: Double? = null, val grams: Double? = null, val layers: Int? = null, val slicerWarning: String? = null, val processNote: String? = null,
                         val insertPlan: PrintInsertPlan? = null,
                         // What the printer MCP actually sliced with: the app never guesses slicer numbers.
                         val layerHeightMm: Double? = null, val wallLoops: Int? = null, val infillPercent: Double? = null,
                         // The sliced file this estimate made, and the printer MCP's pictures of that exact file.
                         val sliceSha256: String? = null, val preview: SlicePreview? = null,
                         // The design it was sliced from: Print sends it back as it came, with the slice.
                         val designId: String? = null,
                         // The installed printer MCP can't say whether this 3MF prints with its own settings: update it.
                         val ownSettingsUpdate: String? = null, val spoolNote: String? = null) {
    /** The slice Print may send: only one whose pictures are of that exact file. */
    val shownSlice: String? get() = sliceSha256?.takeIf { sha -> preview?.sha256 == sha && preview.views.isNotEmpty() }
}

/** `PrintEstimate.preview` (packages/contracts): base64 PNGs the printer MCP drew from the sliced G-code. */
@Serializable
data class SlicePreview(val sha256: String, val views: List<View> = emptyList(), val mmPerPixel: Double? = null) {
    @Serializable data class View(val name: String, val label: String, val png: String, val width: Int, val height: Int)
}

/** The print sheet's choices, sent as chosen; the printer MCP turns them into its slicer's settings. */
enum class PrintQuality(val wire: String, val title: String) {
    Draft("draft", "Draft"), Standard("standard", "Standard"), Fine("fine", "Fine")
}

enum class PrintStrength(val wire: String, val title: String) {
    Standard("standard", "Standard"), Strong("strong", "Strong"), Max("max", "Max")
}

/** Which filament a print uses (`colour` / `filament` in `POST …/print`). */
sealed class PrintColour {
    data class Tray(val filament: PrinterFilament) : PrintColour()
    data object Auto : PrintColour()
    data object External : PrintColour()
    data class Material(val material: String) : PrintColour()
}

/** What the print sheet sends with Print (CounterpartKit `PrintChoice.body`). */
data class PrintChoice(val colour: PrintColour? = null, val quality: PrintQuality = PrintQuality.Standard,
                       val strength: PrintStrength = PrintStrength.Standard, val checked: Boolean = false, val copies: Int? = null,
                       val pauseBeforeLayers: List<Int> = emptyList(), val sliceSha256: String? = null,
                       /** A multi-colour model: one spool per part, in the model's order, and the model version they were chosen for. */
                       val spools: List<PrinterFilament>? = null, val modelVersion: String? = null,
                       /** The estimate's own `designId`, never the project's: another design can slice to the very same file. */
                       val designId: String? = null,
                       /** The send the person [checked] (`Project.printCheckId` as the sheet showed it); null from a computer that doesn't name it. */
                       val printCheckId: String? = null,
                       val libraryFilamentId: String? = null, val libraryFilamentIds: List<String?>? = null,
                       /** A visible Standard selection overrides saved project defaults, just like Fine or Strong. */
                       val overrideDefaults: Boolean = false) {
    /** The estimate of these exact choices (no `checked`, no slice yet): it slices the file Print then sends. */
    fun estimateBody(destinationId: String?): JsonObject =
        JsonObject(body - "checked" - "printCheckId" - "sliceSha256" - "designId" + listOfNotNull(destinationId?.let { "destinationId" to JsonPrimitive(it) }))

    val body: JsonObject get() {
        val json = LinkedHashMap<String, JsonElement>()
        json["checked"] = JsonPrimitive(checked)
        if (checked) printCheckId?.let { json["printCheckId"] = JsonPrimitive(it) }
        if (spools != null) {
            json["filaments"] = kotlinx.serialization.json.JsonArray(spools.map { it.toJson() })
            modelVersion?.let { json["filamentsModelVersion"] = JsonPrimitive(it) }
        } else when (colour) {
            is PrintColour.Tray -> json["filament"] = colour.filament.toJson()
            PrintColour.Auto -> json["colour"] = JsonObject(mapOf("auto" to JsonPrimitive(true)))
            PrintColour.External -> json["colour"] = JsonObject(mapOf("external" to JsonPrimitive(true)))
            is PrintColour.Material -> json["colour"] = JsonObject(mapOf("material" to JsonPrimitive(colour.material)))
            null -> {}
        }
        libraryFilamentId?.let { json["libraryFilamentId"] = JsonPrimitive(it) }
        libraryFilamentIds?.takeIf { ids -> ids.any { it != null } }?.let { ids ->
            json["libraryFilamentIds"] = kotlinx.serialization.json.JsonArray(ids.map { JsonPrimitive(it) })
        }
        if (overrideDefaults || quality != PrintQuality.Standard) json["quality"] = JsonPrimitive(quality.wire)
        if (overrideDefaults || strength != PrintStrength.Standard) json["strength"] = JsonPrimitive(strength.wire)
        copies?.let { json["copies"] = JsonPrimitive(maxOf(1, it)) }
        if (pauseBeforeLayers.isNotEmpty()) {
            val pauses = pauseBeforeLayers.distinct().sorted()
            require(pauses.size <= 16 && pauses.all { it in 2..100_000 }) { "Choose up to 16 pause layers, starting at layer 2." }
            json["pauseBeforeLayers"] = kotlinx.serialization.json.JsonArray(pauses.map { JsonPrimitive(it) })
        }
        sliceSha256?.let { sha ->
            json["sliceSha256"] = JsonPrimitive(sha)
            designId?.let { json["designId"] = JsonPrimitive(it) }
        }
        return JsonObject(json)
    }
}

/** ISO 8601 dates with or without fractional seconds. */
object Iso {
    fun parse(text: String?): Long? {
        if (text == null) return null
        return try { OffsetDateTime.parse(text, DateTimeFormatter.ISO_OFFSET_DATE_TIME).toInstant().toEpochMilli() } catch (_: Exception) { null }
    }
}
