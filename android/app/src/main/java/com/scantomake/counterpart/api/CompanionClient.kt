package com.scantomake.counterpart.api

import com.scantomake.counterpart.core.Hex
import com.scantomake.counterpart.core.Pattern
import com.scantomake.counterpart.core.WireJson
import com.scantomake.counterpart.core.arr
import com.scantomake.counterpart.core.bool
import com.scantomake.counterpart.core.encodePath
import com.scantomake.counterpart.core.encodeQueryValue
import com.scantomake.counterpart.core.encodeURIComponent
import com.scantomake.counterpart.core.jsonOf
import com.scantomake.counterpart.core.obj
import com.scantomake.counterpart.core.parseObject
import com.scantomake.counterpart.core.str
import com.scantomake.counterpart.net.HttpReply
import com.scantomake.counterpart.net.HttpRequest
import com.scantomake.counterpart.net.HttpTransport
import com.scantomake.counterpart.net.TransportException
import com.scantomake.counterpart.net.TrustPolicy
import com.scantomake.counterpart.pairing.PairingClient
import com.scantomake.counterpart.pairing.PairingRecord
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.decodeFromJsonElement
import java.io.File

/** A refusal in one sentence a screen can show as it is. Port of CounterpartKit `CompanionError`. */
class CompanionException(val code: String, override val message: String) : Exception(message) {
    val needsPairing: Boolean get() = code in setOf("pairing-required", "pairing-changed", "certificate-changed", "scope-denied", "pairing")
    val isUnreachable: Boolean get() = code == "unreachable"
    val isUnsupported: Boolean get() = code == "not-supported"

    companion object {
        val unreachable get() = CompanionException("unreachable", "Your computer isn't answering. Check it's on and awake, then try again.")
        val cancelled get() = CompanionException("cancelled", "Cancelled.")
        val unsupported get() = CompanionException("not-supported", "Update Counterpart on your computer to use this here.")

        fun transport(code: String): CompanionException = when (code) {
            "pairing-required", "scope-denied", "pairing-changed" -> CompanionException(code, "Connect to your computer again.")
            "certificate-changed" -> CompanionException(code, "Your computer presented a different certificate. Scan a new QR code from it.")
            "too-large", "payload-too-large" -> CompanionException("payload-too-large", "That file is too large to send.")
            "invalid-request" -> CompanionException(code, "That request isn't allowed.")
            "cancelled" -> cancelled
            "network", "timeout", "certificate", "unreachable" -> unreachable
            else -> CompanionException(code, "Something went wrong talking to your computer. Try again.")
        }
    }
}

/**
 * The companion's phone API (docs/protocols/objects-api.md), over the paired, pinned connection. Port of
 * CounterpartKit `CompanionClient`: every request carries the device token and is pinned like pairing.
 */
class CompanionClient(
    val pairing: PairingClient,
    private val transport: HttpTransport,
    deviceModel: String?,
    deviceName: String?,
    val cache: File,
    /** What this phone keeps of the computer's projects (`OnDeviceLibrary`): read first, written once a file has fully arrived. */
    val library: OnDeviceLibrary? = null,
    /** The last failed requests, for Settings → Share Diagnostics… (#799); in memory only. */
    val failures: RecentFailures? = null,
) {
    /** `X-Scan-Device-Model`: the hardware model ("Pixel 8"), shown in the Mac's device list. */
    val deviceModel: String? = deviceModel?.takeIf { DEVICE_MODEL_PATTERN.matches(it) }
    /** `X-Scan-Device-Name`: the phone's own name, percent-encoded as encodeURIComponent does. */
    val deviceName: String? = deviceName?.takeIf { it.length <= 80 }?.let(::encodeURIComponent)

    companion object {
        /** The companion may slice an estimate for 600 s (630 s with what it reads first): wait a little longer. */
        const val ESTIMATE_TIMEOUT_MS = 640_000L
        const val JSON_LIMIT = 4 * 1024 * 1024
        const val SCAN_LIMIT = 64 * 1024 * 1024
        const val PHOTO_LIMIT = 25 * 1024 * 1024
        const val DEPTH_LIMIT = 8 * 1024 * 1024
        const val UUID = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}"

        internal fun jsonRequestLimit(method: String, path: String): Int {
            if ((method == "POST" || method == "DELETE") && path.endsWith("/capture-manifest")) return 256 * 1024
            if (method != "POST") return 16 * 1024
            if (path.endsWith("/start")) return 128 * 1024
            if (path == "/v1/filaments/lab" || path.endsWith("/estimate") || path.endsWith("/estimate/cached") || path.endsWith("/print")) {
                return 64 * 1024
            }
            return 16 * 1024
        }

        private const val ONE = "/v1/objects/$UUID"
        private val UUID_PATTERN = Pattern(UUID)
        private val DEVICE_MODEL_PATTERN = Pattern("[A-Za-z0-9,._ -]{1,64}")
        private val REVIEW_ID_PATTERN = Pattern("[0-9a-f-]{36}", caseInsensitive = true)
        private val ONE_PATTERN = Pattern(ONE)
        private val GET_PASS_ACTIVITY = Pattern("$ONE/passes/(0|[1-9][0-9]{0,15})/activity")
        private val GET_OBJECT_FILE = Pattern("$ONE/(model\\.stl|reconstruction-preview\\.stl|renders/[^/]+|photos/[^/]+|capture/[^/]+|scan/[^/]+|pictures/[^/]+|current/parts/[^/]+|original/[0-9]+|asks/[^/]+|prints/[^/]+/frames/[^/]+|versions/[^/]+/(?:(?:renders|pictures|parts)/)?[^/]+)")
        private val GET_OBJECT_PRINTER = Pattern("$ONE/(filaments|colour-mapping|camera\\.jpg)")
        private val GET_PRINTER_CAMERA = Pattern("/v1/objects/printers/[^/]+/camera\\.jpg")
        private val PRINTER_FILAMENTS = Pattern("/v1/objects/printers/[A-Za-z0-9_-]{1,256}/filaments")
        private val PRINTER_SLOT = Pattern("/v1/objects/printers/[A-Za-z0-9_-]{1,256}/slot")
        private val PRINTER_ROUTE = Pattern("/v1/objects/printers/[A-Za-z0-9_-]{1,256}/route")
        private val PATCH_SETTINGS = Pattern("$ONE/settings")
        private val DELETE_DEVICE = Pattern("/v1/devices/[^/]+")
        private val PUT_SCAN = Pattern("$ONE/scan")
        private val POST_IMPORT = Pattern("$ONE/(start|cancel-pass|duplicate|make-from-scan|locate|corrections|closeup|model|ask|plate-selection|photos|capture|capture-depth|capture-camera|reconstruction)")
        private val POST_PRINT = Pattern("$ONE/(print|printer|print-confirmation|estimate|estimate/cached|print/pause|print/resume|print/cancel)")
        private val POST_SETTINGS_ACTION = Pattern("/v1/settings/(ai/test|fusion/setup|cad/setup)")
        private val POST_MCP_UPDATE = Pattern("/v1/printers/mcp/mcp-[0-9a-f]{16}/update")
        private val POST_PRINTER_MCP = Pattern("/v1/objects/printers/[A-Za-z0-9_-]{1,256}/mcp")
        private val POST_DEFAULT_PRINTER = Pattern("/v1/objects/printers/[A-Za-z0-9_-]{1,256}/default")
        private val POST_PRINTER_SETUP = Pattern("/v1/printers/setup/(discover|check|obtain|add)")
        private val FILAMENT_ITEM = Pattern("/v1/filaments/$UUID")
        /** Print Together asks the companion to arrange and slice-check up to 64 models: outlive the companion's 180 s. */
        const val PLATE_TIMEOUT_MS = 190_000L
        /** Pause/resume/cancel may wait for a 10 min printer confirmation (730 s on the companion). */
        const val CONTROL_TIMEOUT_MS = 740_000L
        /** Direct printer filament reads, slot writes and preset catalogs/imports may cold-start the printer MCP (120 s on the companion). */
        const val FILAMENT_TIMEOUT_MS = 130_000L
        /** Sheet filament menu and colour mapping may cold-start the MCP and inspect plates (90 s on the companion). */
        const val SHEET_FILAMENTS_TIMEOUT_MS = 100_000L

        /** The scope a route needs (its path without the query), or null when the phone never calls it. */
        fun scope(method: String, path: String): String? {
            when (method) {
                "GET" -> {
                    if (path == "/v1/printers/mcps") return "projects:read"
                    if (path == "/v1/objects" || path == "/v1/objects/printers" || ONE_PATTERN.matches(path) || GET_PASS_ACTIVITY.matches(path)) return "projects:read"
                    if (path == "/healthz") return "generation:health"
                    if (path == "/v1/events" || path == "/v1/settings" || path == "/v1/settings/cad" || path == "/v1/devices") return "projects:read"
                    if (path == "/v1/filaments" || path == "/v1/filaments/presets") return "projects:read"
                    if (PRINTER_FILAMENTS.matches(path)) return "printer-handoff:use"
                    if (GET_OBJECT_FILE.matches(path)) return "projects:read"
                    if (GET_OBJECT_PRINTER.matches(path) || GET_PRINTER_CAMERA.matches(path)) return "printer-handoff:use"
                    if (PRINTER_ROUTE.matches(path)) return "printer-handoff:use"
                }
                "PATCH" -> {
                    if (ONE_PATTERN.matches(path)) return "captures:import"
                    if (PATCH_SETTINGS.matches(path)) return "captures:import"
                    if (path == "/v1/settings") return "projects:write"
                }
                "DELETE" -> {
                    if (ONE_PATTERN.matches(path)) return "captures:import"
                    if (DELETE_DEVICE.matches(path)) return "projects:write"
                    if (FILAMENT_ITEM.matches(path)) return "projects:write"
                }
                "PUT" -> {
                    if (PUT_SCAN.matches(path)) return "captures:import"
                    if (path == "/v1/filaments") return "projects:write"
                }
                "POST" -> {
                    if (path == "/v1/filaments/identify" || path == "/v1/filaments/import" || path == "/v1/filaments/lab" || PRINTER_SLOT.matches(path)) return "projects:write"
                    if (path == "/v1/objects" || POST_IMPORT.matches(path)) return "captures:import"
                    // Print Together needs printing too (`printer-handoff:use`): [makePlate] checks it before sending.
                    if (path == "/v1/objects/plate") return "captures:import"
                    if (path == "/v1/filaments") return "projects:write"
                    if (POST_PRINT.matches(path)) return "printer-handoff:use"
                    if (path == "/v1/devices/live-activity-tokens") return "projects:write"
                    if (POST_SETTINGS_ACTION.matches(path)) return "projects:write"
                    if (POST_MCP_UPDATE.matches(path)) return "projects:write"
                    if (PRINTER_ROUTE.matches(path)) return "printer-handoff:use"
                    // The default printer needs printing too (`printer-handoff:use`): [makeDefaultPrinter] checks it before sending.
                    if (POST_PRINTER_MCP.matches(path) || POST_DEFAULT_PRINTER.matches(path)) return "projects:write"
                    // Add printer (the computer also checks printing, `printer-handoff:use`; every phone pairing has both).
                    if (POST_PRINTER_SETUP.matches(path)) return "projects:write"
                }
            }
            return null
        }

        /** The Mac's refusal in plain words. A 409's message is written for the person, so it's shown as is. */
        fun refusal(reply: HttpReply, path: String): CompanionException {
            val error = parseObject(reply.body)?.get("error").obj
            val message = error?.get("message").str
            val code = error?.get("code").str
            val newer = path.startsWith("/v1/events") || path.startsWith("/v1/settings") || path.endsWith("/camera.jpg") || path.contains("/print/") ||
                path.endsWith("/estimate") || path.endsWith("/estimate/cached") || path.contains("/asks/") || path.startsWith("/v1/devices") || path.endsWith("/settings") ||
                path.startsWith("/v1/printers/") || path.startsWith("/v1/objects/printers/") ||
                path.endsWith("/capture-camera") || path.endsWith("/reconstruction") || path.contains("/reconstruction-preview") ||
                path.endsWith("/cancel-pass") || path == "/v1/objects/plate" || path == "/v1/filaments" || path.startsWith("/v1/filaments/")
            return when {
                reply.status == 401 || reply.status == 403 -> CompanionException("pairing", "Connect to your computer again.")
                // #827: only a companion from before the fix refuses the project list, and it does so when no printer is set up.
                // A newer companion refuses it only when it runs without a capture folder; that companion is unsupported (the
                // computer app's agent always has one), so it isn't told apart here (review F8).
                reply.status == 404 && path == "/v1/objects" -> CompanionException("not-set-up", "Add your printer on your computer first: in Counterpart, open Settings › Printers.")
                reply.status == 404 && path.startsWith("/v1/objects/") && path.endsWith("/filaments") -> CompanionException("not-set-up", "Update Counterpart on your computer to choose a filament here.")
                reply.status == 404 && path.endsWith("/camera.jpg") && code == "not-found" && message?.contains("camera") == true ->
                    CompanionException("no-camera", "This printer has no camera Counterpart can use.")
                reply.status == 404 && (newer || code == "method-not-allowed") -> CompanionException.unsupported
                reply.status == 405 -> CompanionException.unsupported
                // The computer's own sentence, whatever the status, when it says it's written for the person.
                !error?.get("sentence").str.isNullOrBlank() -> CompanionException(code ?: "refused", error?.get("sentence").str!!)
                reply.status == 404 -> CompanionException("not-found", "This is no longer on your computer.")
                reply.status == 409 -> CompanionException("conflict", message ?: "Wait until the current step finishes.")
                reply.status == 503 -> CompanionException("unavailable", if (path.endsWith("/camera.jpg")) "The printer's camera isn't answering right now."
                    else "The printer isn't answering right now. Try again in a moment.")
                // Reconstruction answers and camera metadata carry sentences written for the person
                // (a stale preview, a mismatched capture): show them as they are.
                reply.status == 400 && message != null && (path.endsWith("/reconstruction") || path.endsWith("/capture-camera")) ->
                    CompanionException("invalid-answer", message)
                reply.status == 400 && code == "invalid-request" -> CompanionException("invalid-request", "Your computer didn't accept that. Update Counterpart on your computer, then try again.")
                else -> CompanionException("failed", "Something went wrong on your computer. Try again.")
            }
        }
    }

    /** The pairing, when it allows [scope]; a request that needs a second one asks for it here before it is sent. */
    internal fun record(scope: String): PairingRecord {
        val record = try { pairing.store.read() } catch (_: Exception) { throw CompanionException.transport("pairing-required") }
        if (record == null || record.requestBaseURL == null || record.isExpired()) throw CompanionException.transport("pairing-required")
        if (!record.has(scope)) throw CompanionException.transport("scope-denied")
        return record
    }

    /** One request: pinned, size-limited, and refused afterwards if the pairing changed while it ran. */
    suspend fun send(method: String, path: String, body: ByteArray? = null, contentType: String = "application/json",
                     limit: Int = JSON_LIMIT, timeoutMs: Long = 90_000, ifNoneMatch: String? = null): HttpReply {
        val scope = scope(method, path.substringBefore("?")) ?: throw CompanionException.transport("invalid-request")
        var attempt = record(scope)
        if (method == "POST" && PRINTER_SLOT.matches(path.substringBefore("?")) && !attempt.has("printer-handoff:use"))
            throw CompanionException.transport("scope-denied")
        for (retry in 0..1) {
            val base = attempt.requestBaseURL
            val token = attempt.token
            val device = attempt.deviceId
            if (base == null || token == null || device == null) throw CompanionException.transport("invalid-request")
            val headers = LinkedHashMap<String, String>()
            ifNoneMatch?.let { headers["If-None-Match"] = it }
            headers["Authorization"] = "Bearer $token"
            headers["X-Scan-Device"] = device
            deviceModel?.let { headers["X-Scan-Device-Model"] = it }
            deviceName?.let { headers["X-Scan-Device-Name"] = it }
            val request = HttpRequest(method, base + path, headers, body, if (body != null) contentType else null, timeoutMs)
            try {
                val resource = if ((body?.size ?: 0) > PHOTO_LIMIT) 600_000 else maxOf(180_000, timeoutMs + 10_000)
                val reply = transport.send(request, TrustPolicy.Record(attempt), limit, resource)
                val latest = try { pairing.store.read() } catch (_: Exception) { null }
                if (!attempt.isSamePairing(latest)) { failures?.record(method, path, code = "pairing-changed"); throw CompanionException.transport("pairing-changed") }
                if (reply.status !in 200..299 && reply.status != 304) failures?.record(method, path, status = reply.status)
                return reply
            } catch (e: TransportException) {
                // A GET that can't reach the Mac checks its other addresses once, moving to whichever answers.
                if (retry == 0 && method == "GET" && !path.startsWith("/v1/events") && e.code in setOf("network", "timeout") && (attempt.addresses?.size ?: 0) > 1) {
                    val checked = try { pairing.check() } catch (_: Exception) { null }
                    val moved = try { record(scope) } catch (_: Exception) { null }
                    if (checked != null && checked.activeUrl != attempt.activeUrl && moved != null) { attempt = moved; continue }
                }
                failures?.record(method, path, code = e.code)
                throw CompanionException.transport(e.code)
            }
        }
        throw CompanionException.unreachable
    }

    /** A JSON request and its decoded reply object, with the Mac's refusals in plain words. */
    suspend fun request(method: String, path: String, json: JsonObject? = null, timeoutMs: Long = 90_000): JsonObject {
        var body: ByteArray? = null
        if (json != null) {
            val data = WireJson.encodeToString(JsonObject.serializer(), json).toByteArray()
            if (data.size > jsonRequestLimit(method, path)) throw CompanionException.transport("invalid-request")
            body = data
        }
        val reply = send(method, path, body, timeoutMs = timeoutMs)
        return decode(reply, path)
    }

    private fun decode(reply: HttpReply, path: String): JsonObject {
        if (reply.status in 200..299) {
            return parseObject(reply.body) ?: throw CompanionException("invalid-response", "Your computer sent something this app doesn't understand. Update both apps.")
        }
        throw refusal(reply, path)
    }

    private fun invalid() = CompanionException("invalid-response", "Your computer sent something this app doesn't understand. Update both apps.")
    private fun one(o: JsonObject): Project = o["object"].obj?.let(Project::decode) ?: throw invalid()
    private fun HttpReply.checked(path: String): HttpReply { if (status !in 200..299) throw refusal(this, path); return this }

    // MARK: Projects

    suspend fun list(): List<Project> = request("GET", "/v1/objects")["objects"].arr?.mapNotNull { it.obj?.let(Project::decode) } ?: throw invalid()
    suspend fun get(id: String): Project = one(request("GET", "/v1/objects/$id"))

    suspend fun addStarter(starterId: String): Project = one(request("POST", "/v1/objects", jsonOf("starterId" to starterId)))

    suspend fun selectPlate(id: String, fileIndex: Int, plateIndex: Int): Project =
        one(request("POST", "/v1/objects/$id/plate-selection", jsonOf("fileIndex" to fileIndex, "plateIndex" to plateIndex)))

    /** Creates a project. `kind` is `fit`, `copy` or `published` (with a model page `url`). */
    suspend fun create(instructions: String, kind: String? = null, url: String? = null, fit: ProjectFit? = null, destinationId: String? = null): Project =
        one(request("POST", "/v1/objects", createBody(instructions, kind, url, fit, destinationId)))

    /** A draft's fit choice is sent every time: the fields, or null when the draft is no longer a fit. */
    suspend fun updateDraft(id: String, instructions: String, kind: String? = null, fit: ProjectFit? = null): Project =
        one(request("PATCH", "/v1/objects/$id", draftBody(instructions, kind, fit)))

    suspend fun startIncompleteCapture(id: String, capture: IncompleteCapture): Project {
        require(capture.canStart && capture.enough && capture.received < capture.total)
        val expected = jsonOf("received" to capture.received, "total" to capture.total, "run" to capture.run)
        return one(request("POST", "/v1/objects/$id/start", jsonOf("allowIncompleteCapture" to true, "expectedCapture" to expected)))
    }

    suspend fun start(id: String, captureManifest: JsonObject? = null, reasoningEffort: String? = null): Project =
        one(request("POST", "/v1/objects/$id/start", jsonOf("captureManifest" to captureManifest, "reasoningEffort" to reasoningEffort?.takeIf { it.isNotEmpty() })))
    /** Stops an active or queued pass for this project (`POST /v1/objects/:id/cancel-pass`). */
    suspend fun cancelPass(id: String): Project =
        one(request("POST", "/v1/objects/$id/cancel-pass", JsonObject(emptyMap())))
    /** Ask for changes: a new pass with your text. Upload new photos first. */
    /** [messageId] is this note's own id ([NoteAttempt]): the Mac records a note once per id. */
    suspend fun correct(id: String, note: String, photoNames: List<String>? = null, messageId: String? = null, reasoningEffort: String? = null): Project =
        one(request("POST", "/v1/objects/$id/corrections", jsonOf("note" to note, "photoNames" to photoNames, "messageId" to messageId, "reasoningEffort" to reasoningEffort?.takeIf { it.isNotEmpty() })))
    /** Answers the open Ask with uploaded photos, a best guess, or words. */
    /** `sizes`: a size question's numbers (`AskSizesForm.answer`), which may go with words and photos. */
    suspend fun answerAsk(id: String, bestGuess: Boolean = false, text: String? = null, photoNames: List<String> = emptyList(), sizes: List<AskSizesForm.Answer> = emptyList()): Project {
        val json = LinkedHashMap<String, Any?>()
        if (bestGuess) json["bestGuess"] = true
        text?.let { json["text"] = it }
        json["photoNames"] = photoNames
        if (sizes.isNotEmpty()) {
            json["sizes"] = sizes.map { mapOf("id" to it.id, "mm" to wholeOrDecimal(it.mm)) }
            // The ids the person typed go beside the numbers, not in them, so a computer from before Nov 12 still takes the answer (#622).
            json["measured"] = sizes.filter { it.measured }.map { it.id }
        }
        return one(request("POST", "/v1/objects/$id/closeup", com.scantomake.counterpart.core.toJson(json) as JsonObject))
    }
    /** A whole number goes out as `64`, not `64.0`, as the other clients send it. */
    private fun wholeOrDecimal(mm: Double): Number =
        if (mm % 1.0 == 0.0 && kotlin.math.abs(mm) < 1e15) mm.toLong() else mm
    suspend fun answerPreference(id: String, askId: String, text: String): Project =
        one(request("POST", "/v1/objects/$id/ask", jsonOf("askId" to askId, "choices" to emptyList<String>(), "text" to text)))
    suspend fun choosePublishedPlate(id: String, askId: String, choice: String): Project =
        one(request("POST", "/v1/objects/$id/ask", jsonOf("askId" to askId, "choices" to listOf(choice))))
    suspend fun addModelFile(id: String, name: String, bytes: ByteArray): Project {
        if (bytes.isEmpty() || bytes.size > 64 * 1024 * 1024 || name.substringAfterLast('.').lowercase() !in setOf("3mf", "stl")) {
            throw CompanionException("invalid-model", "Choose a 3MF or STL file at most 64 MB.")
        }
        val path = "/v1/objects/$id/model?name=${encodeQueryValue(name)}"
        val reply = send("POST", path, bytes, "application/octet-stream").checked(path)
        return one(parseObject(reply.body) ?: throw invalid())
    }
    /** Project Settings: status, archived or title. Returns the project when the Mac sends it back. */
    suspend fun changeProjectSettings(id: String, patch: JsonObject): Project? {
        val path = "/v1/objects/$id/settings"
        val reply = send("PATCH", path, WireJson.encodeToString(JsonObject.serializer(), patch).toByteArray()).checked(path)
        return parseObject(reply.body)?.get("object").obj?.let(Project::decode)
    }
    /** The project's status; with [versionId], that earlier design's own It works / Needs changes (#616). */
    suspend fun setStatus(id: String, status: ProjectStatus, versionId: String? = null) =
        changeProjectSettings(id, jsonOf("status" to status.wire, "versionId" to versionId))
    suspend fun setArchived(id: String, archived: Boolean) = changeProjectSettings(id, jsonOf("archived" to archived))
    suspend fun rename(id: String, title: String) = changeProjectSettings(id, jsonOf("title" to title))
    suspend fun duplicate(id: String) = one(request("POST", "/v1/objects/$id/duplicate", JsonObject(emptyMap())))
    /** Make something else from this project's scan (design §3.3): the computer copies the scan into a new project. */
    suspend fun makeFromScan(id: String, kind: String, instructions: String, fit: ProjectFit? = null, destinationId: String? = null, deferStart: Boolean = false, reasoningEffort: String? = null) =
        one(request("POST", "/v1/objects/$id/make-from-scan", makeFromScanBody(kind, instructions, fit, destinationId, deferStart, reasoningEffort)))
    /** Where the scanned object sits in a fit part made before passes said: a short pass that changes no geometry (docs/protocols/seats.md). */
    suspend fun locate(id: String, versionId: String? = null, refresh: Boolean = false) = one(request("POST", "/v1/objects/$id/locate",
        JsonObject(buildMap {
            versionId?.let { put("versionId", JsonPrimitive(it)) }
            if (refresh) put("refresh", JsonPrimitive(true))
        })))

    /**
     * capture-camera v1 for the frames already uploaded (`POST …/capture-camera`, ≤ 4 MiB). Sent as raw
     * bytes: 150 frames exceed the small-JSON cap in [request]. The companion binds every frame to the
     * exact saved photo bytes and refuses a mismatch in words.
     */
    suspend fun addCaptureCamera(id: String, json: ByteArray): Project {
        if (json.isEmpty() || json.size > 4 * 1024 * 1024)
            throw CompanionException("invalid-capture-camera", "This scan's camera information couldn't be sent. Scan it again.")
        val path = "/v1/objects/$id/capture-camera"
        val reply = send("POST", path, json, "application/json").checked(path)
        return one(parseObject(reply.body) ?: throw invalid())
    }

    /** The current reconstruction review's preview STL (≤ 64 MiB), only ever by its exact review id. */
    suspend fun reconstructionPreview(id: String, reviewId: String): ByteArray {
        if (!REVIEW_ID_PATTERN.matches(reviewId))
            throw CompanionException("invalid-review", "That question has been answered or replaced. Look again.")
        val path = "/v1/objects/$id/reconstruction-preview.stl?reviewId=${encodeQueryValue(reviewId)}"
        val reply = send("GET", path, limit = SCAN_LIMIT).checked(path.substringBefore("?"))
        if (reply.body.isEmpty()) throw CompanionException("download-failed", "The rebuilt model couldn't be loaded. Try again.")
        return reply.body
    }

    /** The explicit reconstruction answer, bound to the open review's id and hashes. */
    suspend fun answerReconstruction(id: String, reviewId: String, answer: JsonObject): Project =
        one(request("POST", "/v1/objects/$id/reconstruction", jsonOf("reviewId" to reviewId, "answer" to answer)))
    suspend fun delete(id: String) { request("DELETE", "/v1/objects/$id") }
    suspend fun passActivity(id: String, index: Int): List<Project.Activity> =
        request("GET", "/v1/objects/$id/passes/$index/activity").opt<List<Project.Activity>>("activity") ?: emptyList()

    // MARK: Health and printing

    /** `checking`: capabilities the host is still checking (#751); each is false in `capabilities` until it settles. */
    data class Health(val capabilities: Set<String>, val name: String?, val checking: Set<String> = emptySet())

    /** A quick "are you there?": `/healthz` with a short timeout. */
    suspend fun answers(): Boolean = try { send("GET", "/healthz", timeoutMs = 6_000).checked("/healthz"); true } catch (_: Exception) { false }

    suspend fun health(): Health {
        val o = request("GET", "/healthz")
        val caps = o["capabilities"].obj?.filter { it.value.bool == true }?.keys ?: emptySet()
        val name = (o["name"].str ?: o["macName"].str)?.trim()?.takeIf { it.isNotEmpty() }
        val checking = o["checking"].arr?.mapNotNull { it.str }?.toSet() ?: emptySet()
        return Health(caps, name, checking)
    }

    suspend fun printers(): PrinterCatalog = WireJson.decodeFromJsonElement(request("GET", "/v1/objects/printers"))
    suspend fun filaments(id: String): LoadedSpools = WireJson.decodeFromJsonElement(request("GET", "/v1/objects/$id/filaments", timeoutMs = SHEET_FILAMENTS_TIMEOUT_MS))
    suspend fun colourMapping(id: String): ColourMapping = WireJson.decodeFromJsonElement(request("GET", "/v1/objects/$id/colour-mapping", timeoutMs = SHEET_FILAMENTS_TIMEOUT_MS))
    suspend fun selectPrinter(id: String, destinationId: String) = one(request("POST", "/v1/objects/$id/printer", jsonOf("destinationId" to destinationId)))

    /**
     * Print Together (`POST /v1/objects/plate`, `/healthz` `makePlate`): a new ready project whose editable 3MF holds
     * every picked STL project on one plate, its colour groups as given. The originals stay as they are. Never sent
     * again by itself: a lost reply may follow a plate that was made.
     */
    suspend fun makePlate(destinationId: String, items: List<PlateLayoutItem>): Project {
        record("printer-handoff:use")
        val body = JsonObject(mapOf("destinationId" to JsonPrimitive(destinationId),
            "items" to kotlinx.serialization.json.JsonArray(items.map { it.toJson() })))
        return one(request("POST", "/v1/objects/plate", body, timeoutMs = PLATE_TIMEOUT_MS))
    }

    // MARK: Filament library (docs/protocols/settings.md, `/healthz` `filamentLibrary`)

    private fun spools(o: JsonObject): List<SpareFilament> = o["spools"]?.let {
        try { WireJson.decodeFromJsonElement<List<SpareFilament>>(it) } catch (_: Exception) { null }
    } ?: throw invalid()

    data class PhotoScan(val draft: SpareFilamentForm, val warnings: List<String>, val confidence: String)

    suspend fun identifyFilament(bytes: ByteArray, type: String, destinationId: String? = null): PhotoScan {
        val mime = when (val normalized = type.trim().lowercase()) {
            "image/heif" -> "image/heic"
            "image/jpg" -> "image/jpeg"
            else -> normalized
        }
        if (bytes.isEmpty() || bytes.size > 15 * 1024 * 1024 || mime !in setOf("image/jpeg", "image/png", "image/heic", "image/webp"))
            throw CompanionException("invalid-photo", "Choose a JPEG, PNG, HEIC or WebP up to 15 MB.")
        val path = "/v1/filaments/identify" + (destinationId?.let { "?destinationId=" + encodeURIComponent(it) } ?: "")
        val result = decode(send("POST", path, bytes, mime, timeoutMs = 130_000), path)
        val draft = result["draft"].obj ?: throw invalid()
        // A draft uses the stored profile shape without a library identity.
        val spool = WireJson.decodeFromJsonElement<SpareFilament>(JsonObject(draft + ("id" to JsonPrimitive(""))))
        return PhotoScan(SpareFilamentForm.editing(spool).copy(id = null),
            result["warnings"].arr.orEmpty().mapNotNull { it.str }, result["confidence"].str ?: throw invalid())
    }

    suspend fun filamentPresets(destinationId: String? = null, material: String? = null, query: String? = null): FilamentPresetsCatalog {
        val params = listOf("destinationId" to destinationId, "material" to material, "query" to query)
            .filterNot { it.second.isNullOrBlank() }.joinToString("&") { (key, value) -> "$key=${encodeURIComponent(value.orEmpty())}" }
        val path = "/v1/filaments/presets" + if (params.isEmpty()) "" else "?$params"
        return WireJson.decodeFromJsonElement(request("GET", path, timeoutMs = FILAMENT_TIMEOUT_MS))
    }

    suspend fun importFilamentPresets(destinationId: String? = null, presetIds: List<String>? = null): FilamentImport =
        WireJson.decodeFromJsonElement(request("POST", "/v1/filaments/import",
            jsonOf("destinationId" to destinationId, "presetIds" to presetIds), timeoutMs = FILAMENT_TIMEOUT_MS))

    suspend fun printerFilaments(destinationId: String): LoadedSpools {
        val path = "/v1/objects/printers/$destinationId/filaments"
        if (!PRINTER_FILAMENTS.matches(path)) throw CompanionException.transport("invalid-request")
        return WireJson.decodeFromJsonElement(request("GET", path, timeoutMs = FILAMENT_TIMEOUT_MS))
    }

    /** The write may succeed even when the companion could not refresh the printer afterwards. */
    suspend fun setPrinterSlot(destinationId: String, amsId: Int? = null, trayId: Int? = null, external: Boolean = false,
                               nozzle: String? = null, libraryFilamentId: String? = null, clear: Boolean = false): SlotUpdateReply {
        val path = "/v1/objects/printers/$destinationId/slot"
        if (!PRINTER_SLOT.matches(path) || clear == (libraryFilamentId != null) || libraryFilamentId != null && !UUID_PATTERN.matches(libraryFilamentId) ||
            (if (external) amsId != null || trayId != null || nozzle !in listOf(null, "main", "deputy")
             else amsId !in 0..135 || trayId !in 0..8 || nozzle != null)) throw CompanionException.transport("invalid-request")
        val reply = request("POST", path, jsonOf(
            "amsId" to amsId, "trayId" to trayId, "external" to external.takeIf { it }, "nozzle" to nozzle,
            "libraryFilamentId" to libraryFilamentId, "clear" to clear.takeIf { it }), timeoutMs = FILAMENT_TIMEOUT_MS)
        val resultObj = reply["result"].obj
        val status = resultObj?.get("status").str?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
        val message = resultObj?.get("message").str?.trim()?.takeIf { it.isNotEmpty() }
        val spools = reply["spools"]?.let { WireJson.decodeFromJsonElement<LoadedSpools>(it) }
        return SlotUpdateReply(status = status, message = message, spools = spools)
    }


    suspend fun materialLab(input: JsonObject): MaterialLabReply =
        WireJson.decodeFromJsonElement(request("POST", "/v1/filaments/lab", input, 255_000))

    suspend fun spareFilaments(): List<SpareFilament> = spools(request("GET", "/v1/filaments"))

    /** Adds a spool (no id) or changes one; the reply is the whole library. Checked first, as the companion checks it. */
    suspend fun saveSpareFilament(form: SpareFilamentForm): List<SpareFilament> {
        form.problem?.let { throw CompanionException("invalid-request", it) }
        return spools(request("POST", "/v1/filaments", form.body))
    }

    /** Removes one spool by its id; the reply is the whole library. */
    suspend fun removeSpareFilament(id: String): List<SpareFilament> {
        if (!UUID_PATTERN.matches(id)) throw CompanionException.transport("invalid-request")
        return spools(request("DELETE", "/v1/filaments/$id"))
    }

    /**
     * Slices exactly what Print would send with these choices: time, grams, layers, and the printer MCP's pictures
     * of that file. Print then sends its `sliceSha256`. Can take up to 150 s.
     */
    suspend fun estimate(id: String, destinationId: String?, choice: PrintChoice): SliceEstimate =
        WireJson.decodeFromJsonElement(request("POST", "/v1/objects/$id/estimate", choice.estimateBody(destinationId), timeoutMs = ESTIMATE_TIMEOUT_MS))

    sealed class CachedEstimateResult {
        data class Hit(val estimate: SliceEstimate) : CachedEstimateResult()
        data object Running : CachedEstimateResult()
        data object Miss : CachedEstimateResult()
    }

    /**
     * Checks whether the companion already has a verified sliced artifact (or an in-flight slice) for these exact
     * choices without ever invoking the slicer. Returns Miss against an older companion; throws on transient errors so
     * callers can retry.
     */
    suspend fun cachedEstimate(id: String, destinationId: String?, choice: PrintChoice): CachedEstimateResult {
        val body = try {
            request("POST", "/v1/objects/$id/estimate/cached", choice.estimateBody(destinationId), timeoutMs = 140_000)
        } catch (e: CompanionException) {
            if (e.isUnsupported || e.code == "not-found") return CachedEstimateResult.Miss
            throw e
        }
        val status = body["status"].str
        if (status == "running") return CachedEstimateResult.Running
        val element = body["estimate"]?.takeUnless { it is kotlinx.serialization.json.JsonNull }
            ?: return CachedEstimateResult.Miss
        return CachedEstimateResult.Hit(WireJson.decodeFromJsonElement(element))
    }

    /**
     * Starts preparing the print. The printer MCP still asks its own confirmation. [expectedDestinationId] is the printer
     * the shown preview was sliced for (`SliceEstimate.destinationId`): the computer refuses the print when it would go to
     * another one. Only a computer with `/healthz` `defaultPrinter` takes it.
     */
    suspend fun print(id: String, choice: PrintChoice, expectedPlate: String? = null, expectedDestinationId: String? = null): Project {
        val expected = listOfNotNull(expectedPlate?.let { "expectedPlate" to JsonPrimitive(it) },
            expectedDestinationId?.let { "expectedDestinationId" to JsonPrimitive(it) })
        return one(request("POST", "/v1/objects/$id/print", JsonObject(choice.body + expected), timeoutMs = 140_000))
    }
    suspend fun answerPrintConfirmation(id: String, response: JsonObject): Project = one(request("POST", "/v1/objects/$id/print-confirmation", response))

    enum class PrintControl(val wire: String) { Pause("pause"), Resume("resume"), Cancel("cancel") }
    /** Pause, resume or stop a running print. Older Macs answer `not-supported`. */
    suspend fun control(id: String, action: PrintControl): Project = one(request("POST", "/v1/objects/$id/print/${action.wire}", JsonObject(emptyMap()), timeoutMs = CONTROL_TIMEOUT_MS))

    class CameraFrame(val jpeg: ByteArray, val capturedAtMs: Long?, val etag: String?)

    /** A camera snapshot of the project's printer (ETag-aware), as the iPhone app's snapshot fallback reads it. */
    suspend fun camera(projectId: String? = null, destinationId: String? = null, fullScreen: Boolean = false, previous: CameraFrame? = null): CameraFrame {
        val path = if (projectId != null) "/v1/objects/$projectId/camera.jpg"
            else "/v1/objects/printers/${encodeURIComponent(destinationId ?: "")}/camera.jpg"
        val reply = send("GET", path + if (fullScreen) "?size=full" else "", limit = PHOTO_LIMIT, timeoutMs = 30_000, ifNoneMatch = previous?.etag)
        if (reply.status == 304 && previous != null) return previous
        if (reply.status != 200) throw refusal(reply, path)
        if (reply.body.isEmpty()) throw CompanionException("unavailable", "The printer's camera isn't answering right now.")
        return CameraFrame(reply.body, Iso.parse(reply.header("X-Captured-At")), reply.header("ETag"))
    }

    // MARK: Settings, devices and events

    suspend fun settings(): JsonObject = request("GET", "/v1/settings")["settings"].obj ?: throw invalid()
    suspend fun testAI(revision: String): JsonObject =
        request("POST", "/v1/settings/ai/test", jsonOf("revision" to revision))["settings"].obj ?: throw invalid()
    suspend fun setAIApiKey(revision: String, provider: String, model: String, apiKey: String, reasoningEffort: String? = null): JsonObject =
        request("POST", "/v1/settings/ai/api-key", jsonOf(
            "expectedRevision" to revision,
            "provider" to provider,
            "model" to model,
            "apiKey" to apiKey,
            "reasoningEffort" to reasoningEffort?.takeIf { it.isNotEmpty() },
        ))["settings"].obj ?: throw invalid()

    suspend fun changeSettings(patch: JsonObject): JsonObject = request("PATCH", "/v1/settings", patch)["settings"].obj ?: throw invalid()
    /** Settings → the code design engine's row, read fresh (the plain settings read never starts the printer MCP). */
    suspend fun codeEngine(): JsonObject? = request("GET", "/v1/settings/cad")["cad"].obj
    /** Settings → the code design engine's Set Up, or Take Out ([remove]): the computer starts the printer MCP's cad_setup and returns at once. */
    suspend fun setUpCodeEngine(remove: Boolean = false): JsonObject = request("POST", "/v1/settings/cad/setup", if (remove) jsonOf("remove" to true) else jsonOf())["settings"].obj ?: throw invalid()
    suspend fun devices(): List<JsonObject> = request("GET", "/v1/devices")["devices"].arr?.mapNotNull { it.obj } ?: emptyList()

    suspend fun events(after: Int, wait: Int, limit: Int): EventsPage {
        val o = request("GET", "/v1/events?after=${maxOf(0, after)}&wait=${wait.coerceIn(0, 25)}&limit=${limit.coerceIn(0, 500)}", timeoutMs = 40_000)
        return EventsPage.decode(o) ?: throw invalid()
    }

    // MARK: Files

    private val allowed = Pattern("""original/[0-9]+|model\.stl|renders/[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.png|asks/[a-f0-9-]{36}\.(jpg|png)|prints/[a-f0-9-]{36}/frames/[a-f0-9-]{36}\.jpg|(?:photos|capture|scan)/[A-Za-z0-9][A-Za-z0-9._ -]{0,127}|pictures/[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.png|current/parts/[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.stl|versions/[a-f0-9-]{36}/(?:(?:renders|pictures|parts)/)?[A-Za-z0-9][A-Za-z0-9._-]{0,120}""")

    /** The newest copy of this file the phone keeps, of any version: drawn at once, before (and whether or not) the computer answers. */
    fun stored(project: Project, name: String): File? = library?.latest(project.id, name)?.first

    /** Downloads one project file into the library (or the cache, for kinds not kept), once per project version, and returns where it is. */
    /**
     * [revalidate]: ask the computer every time, with the copy's validator, and never serve the library's or the cache's
     * copy unasked. For files whose bytes can change under the same name and media version: a part's mesh (#691) is
     * remade after the project is ready, with no new pass (a 304 keeps the copy).
     */
    suspend fun download(project: Project, name: String, revalidate: Boolean = false, grid: Boolean = false): File {
        if (!UUID_PATTERN.matches(project.id) || !allowed.matches(name) || name.contains("..")) throw CompanionException.transport("invalid-request")
        val version = project.mediaVersion.toString()
        val folder = File(File(cache, project.id), version)
        var filename = name.replace("/", "_")
        var resource = name
        if (name == "model.stl" && project.kind == "published") {
            val model = project.current?.model
            if (model != null) {
                val threeMf = model.lowercase().endsWith(".3mf")
                filename = "model-${Hex.sha256(model.toByteArray())}.${if (threeMf) "3mf" else "stl"}"
                val originals = project.files?.get("original").arr
                val index = originals?.indexOfFirst { it.str == model } ?: -1
                if (index >= 0) resource = "original/$index"
            }
        }
        val preview = grid && !revalidate && name.startsWith("capture/")
        val cacheName = if (preview) "grid/$name" else name
        if (preview) filename = "grid_$filename.jpg"
        val active = library?.takeIf { it.isActive }
        val keeps = active?.takeIf { it.keep.keeps(OnDeviceLibrary.Kind.of(cacheName)) }
        // A refusal for size is remembered for any file, kept or not, so it is never asked for again.
        if (active?.isTooLarge(project.id, cacheName, project.mediaVersion, filename) == true) throw CompanionException("file-too-large", "This file is too large for this phone.")
        val target = File(folder, filename)
        if (revalidate) {
            // The copy the phone has is asked about by its own validator: this version's cached copy, else the library's
            // newest, else an older version's cached copy.
            val copy = when {
                target.exists() -> Copy(target, cachedValidator(target), null)
                else -> keeps?.latest(project.id, cacheName)?.first?.let { Copy(it, keeps.validator(project.id, cacheName, filename), keeps) }
                    ?: olderCopy(filename, folder)?.let { Copy(it, cachedValidator(it), null) }
            }
            if (copy != null) return revalidateCopy(project, name, filename, resource, copy, active, target)
        }
        // The library first: its copy of this version is the file, with no network.
        val kept = keeps
        kept?.file(project.id, cacheName, project.mediaVersion, filename)?.let { return it }
        if (target.exists()) {
            if (kept == null) return target
            // Fetched before this kind was kept: into the library as it is, with its validator (as the iPhone's
            // `validator(of: target)`), so a later version is still answered 304 for unchanged bytes; never over the network again.
            runCatching { return kept.commit(target.readBytes(), project.id, cacheName, project.mediaVersion, filename, cachedValidator(target)) }
            return target
        }
        val path = "/v1/objects/${project.id}/${encodePath(resource)}" + if (preview) "?size=grid" else ""
        // The validator of the copy the phone has: the library's for a kept kind, else an older version's cached copy
        // and its `<file>.etag` (as the iPhone's CompanionClient). An unchanged file is answered 304 and never sent
        // twice (#720), kept or not: with Keep set to pictures only, a model is still not fetched again after every pass.
        val older = if (kept == null) olderCopy(filename, folder) else null
        val validator = kept?.validator(project.id, cacheName, filename) ?: older?.let(::cachedValidator)
        var reply = send("GET", path, limit = SCAN_LIMIT, ifNoneMatch = validator)
        if (reply.status == 304) {
            kept?.revalidated(project.id, cacheName, project.mediaVersion, filename)?.let { return it }
            if (kept == null && older != null && (folder.mkdirs() || folder.isDirectory) && (older.renameTo(target) || target.exists())) {
                validator?.let { setCachedValidator(it, target) }
                pruneOlder(filename, folder)
                return target
            }
            // The copy went meanwhile (Clear, eviction): the file itself.
            reply = send("GET", path, limit = SCAN_LIMIT)
        }
        if (reply.status == 413 && active != null && reply.body.decodeToString().contains("file-too-large")) {
            active.markTooLarge(project.id, cacheName, project.mediaVersion, filename)
            throw CompanionException("file-too-large", "This file is too large for this phone.")
        }
        if (reply.status != 200 || reply.body.isEmpty()) {
            throw if (reply.status == 404) CompanionException("not-found", "This is no longer on your computer.")
            else CompanionException("download-failed", "That file couldn't be saved on this phone.")
        }
        if (kept != null) {
            // Whole, then into the library; that one file's older copy goes only now.
            return try { kept.commit(reply.body, project.id, cacheName, project.mediaVersion, filename, reply.header("ETag")) } catch (_: Exception) {
                throw CompanionException("download-failed", "That file couldn't be saved on this phone.")
            }
        }
        // Older versions of this one file are no longer shown; the project's other files stay in their folders until
        // their own next fetch (each can still be answered 304 from its copy).
        pruneOlder(filename, folder)
        folder.mkdirs()
        val temp = File(folder, "$filename.part")
        try { temp.writeBytes(reply.body); temp.renameTo(target) } catch (_: Exception) {
            throw CompanionException("download-failed", "That file couldn't be saved on this phone.")
        }
        reply.header("ETag")?.let { setCachedValidator(it, target) }
        return target
    }

    /**
     * [download]'s `revalidate` with a copy on the phone ([copy]: the cache's, an older version's, or the library's):
     * 304 keeps it, new bytes replace it where it lives, 404 says it is gone, and a 413 is remembered as too large, as any
     * download's is. Anything else (the computer away, a timeout, a failing answer) draws the copy the phone has (review
     * of #869, P2-1): a part seen before never needs the computer to be drawn again.
     */
    /** A copy of a file the phone has, its validator, and the library when that is where it is kept. */
    private class Copy(val file: File, val validator: String?, val library: OnDeviceLibrary?)

    private suspend fun revalidateCopy(project: Project, name: String, filename: String, resource: String, copy: Copy,
                                       active: OnDeviceLibrary?, target: File): File {
        val reply = try { send("GET", "/v1/objects/${project.id}/${encodePath(resource)}", limit = SCAN_LIMIT, ifNoneMatch = copy.validator) }
            catch (e: CompanionException) { if (e.code == "invalid-request") throw e; return copy.file }
        if (reply.status == 304) return copy.library?.revalidated(project.id, name, project.mediaVersion, filename) ?: copy.file
        if (reply.status == 404) throw CompanionException("not-found", "This is no longer on your computer.")
        if (reply.status == 413 && active != null && reply.body.decodeToString().contains("file-too-large")) {
            active.markTooLarge(project.id, name, project.mediaVersion, filename)
            throw CompanionException("file-too-large", "This file is too large for this phone.")
        }
        if (reply.status != 200 || reply.body.isEmpty()) return copy.file
        copy.library?.let { library ->
            return try { library.commit(reply.body, project.id, name, project.mediaVersion, filename, reply.header("ETag"), replace = true) } catch (_: Exception) { copy.file }
        }
        val folder = target.parentFile ?: return copy.file
        val temp = File(folder, "$filename.part")
        try { folder.mkdirs(); temp.writeBytes(reply.body); if (!temp.renameTo(target)) return copy.file } catch (_: Exception) { return copy.file }
        reply.header("ETag")?.let { setCachedValidator(it, target) } ?: File(target.path + ".etag").delete()
        if (copy.file != target) pruneOlder(filename, folder)
        return target
    }

    // Validators beside cached files (files the library doesn't keep), as CounterpartKit's CompanionClient.

    /** The computer's `ETag` for a cached file, kept beside it (`<file>.etag`). */
    private fun cachedValidator(file: File): String? = runCatching { File(file.path + ".etag").readText() }.getOrNull()?.takeIf { it.isNotEmpty() }
    private fun setCachedValidator(etag: String, file: File) { runCatching { File(file.path + ".etag").writeText(etag) } }

    /** The newest older version's copy of [filename] beside [folder], if it has a validator to ask the computer with. */
    private fun olderCopy(filename: String, folder: File): File? {
        val mine = folder.name.toLongOrNull() ?: Long.MAX_VALUE
        return folder.parentFile?.listFiles().orEmpty().mapNotNull { dir -> dir.name.toLongOrNull()?.let { dir to it } }
            .filter { it.second < mine }.sortedByDescending { it.second }
            .map { File(it.first, filename) }.firstOrNull { it.exists() && cachedValidator(it) != null }
    }

    /** Removes [filename] (and its validator) from the project's version folders older than [folder], and any folder left empty. */
    private fun pruneOlder(filename: String, folder: File) {
        val mine = folder.name.toLongOrNull() ?: 0
        for (other in folder.parentFile?.listFiles().orEmpty()) {
            if ((other.name.toLongOrNull() ?: Long.MIN_VALUE) >= mine) continue
            File(other, filename).delete(); File(other, "$filename.etag").delete()
            if (other.listFiles().isNullOrEmpty()) other.delete()
        }
    }
}
