package com.scantomake.counterpart

import com.scantomake.counterpart.api.MaterialLabReply
import com.scantomake.counterpart.api.buildLabSetupPayload
import com.scantomake.counterpart.api.initialLabSetup
import com.scantomake.counterpart.api.labAskRequest
import com.scantomake.counterpart.api.labFeedsRequest
import com.scantomake.counterpart.api.labLinkRequest
import com.scantomake.counterpart.api.labRecordRequest
import com.scantomake.counterpart.api.labRenewRequest
import com.scantomake.counterpart.api.labUnlinkRequest
import com.scantomake.counterpart.api.matchingLabSpecimens
import com.scantomake.counterpart.core.WireJson
import com.scantomake.counterpart.core.arr
import com.scantomake.counterpart.core.obj
import com.scantomake.counterpart.core.str
import kotlinx.serialization.decodeFromString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MaterialLabTests {
    private val printer = "a".repeat(64)
    private val spoolA = "1".repeat(64)
    private val spoolB = "2".repeat(64)
    private val feedA = "f".repeat(64)
    private val projectUuid = "11111111-1111-4111-8111-111111111111"

    @Test fun decodesLegacyAndExtendedMaterialLabReplies() {
        val legacy = WireJson.decodeFromString<MaterialLabReply>(
            """
            {
              "enabled": false,
              "destinations": [{"id": "p1", "name": "Workshop"}],
              "destinationId": "p1",
              "spools": [{"token": "$spoolA", "label": "Matte PLA"}],
              "tests": [{
                "id": "clearance", "title": "Fit clearance", "instrument": "Calipers",
                "model": "gap.stl", "instructions": "Measure.", "columns": ["nominal", "measured"],
                "minRows": 1, "paired": false, "precision": false
              }],
              "records": [{
                "id": "r1", "test": "clearance", "title": "Fit clearance", "printer": "Workshop",
                "spool": "Matte PLA", "source": "Calipers", "conditions": "Dry", "readings": "0.2, 0.21",
                "summary": "0.01 mm", "recordedAt": "2026-12-21T10:00:00Z", "count": 1, "active": true
              }]
            }
            """.trimIndent(),
        )
        assertNull(legacy.spools.single().linkedFeed)
        assertTrue(legacy.tests.single().setupFields.isEmpty())
        assertTrue(legacy.specimens.isEmpty())
        assertNull(legacy.feeds)
        assertNull(legacy.records.single().reusable)
        assertNull(legacy.records.single().setup)

        val extended = WireJson.decodeFromString<MaterialLabReply>(
            """
            {
              "enabled": true,
              "destinationId": "p1",
              "printerToken": "$printer",
              "answer": {
                "answer": "Looks good.", "assumptions": "", "followUp": "Load?",
                "choices": ["Light", "Heavy"], "calculations": [],
                "history": [{"followUp": "Indoor or outdoor?", "reply": "Outdoor"}]
              },
              "destinations": [{"id": "p1", "name": "Workshop"}],
              "spools": [{"token": "$spoolA", "label": "Matte PLA", "linkedFeed": "AMS 1 Slot 2"}],
              "feeds": [{"feedToken": "$feedA", "label": "AMS 1 Slot 2"}],
              "tests": [{
                "id": "clearance", "title": "Fit clearance", "instrument": "Calipers",
                "model": "gap.stl", "instructions": "Measure.", "columns": ["nominal", "measured"],
                "minRows": 1, "paired": false, "precision": false,
                "setupFields": [
                  {"id": "nozzle", "label": "Nozzle size", "numeric": true, "preset": "0.4", "example": "0.4"},
                  {"id": "orientation", "label": "Orientation", "options": ["flat", "upright"], "preset": "flat"}
                ]
              }],
              "specimens": [{
                "projectId": "$projectUuid", "title": "Clearance coupon", "token": "$spoolA",
                "test": "clearance", "createdAt": "2026-12-20T10:00:00Z",
                "setup": {"nozzle": "0.6", "orientation": "upright"}
              }],
              "records": [{
                "id": "r1", "test": "clearance", "title": "Fit clearance", "printer": "Workshop",
                "spool": "Matte PLA", "source": "Calipers", "conditions": "Dry", "readings": "0.2, 0.21",
                "summary": "0.01 mm", "recordedAt": "2026-12-21T10:00:00Z", "count": 1, "active": true,
                "reusable": true, "setup": {"nozzle": "0.6", "orientation": "upright"}
              }]
            }
            """.trimIndent(),
        )
        assertEquals("AMS 1 Slot 2", extended.spools.single().linkedFeed)
        assertEquals(
            listOf(MaterialLabReply.Clarification("Indoor or outdoor?", "Outdoor")),
            extended.answer?.history,
        )
        assertEquals(1, extended.feeds?.size)
        assertEquals(feedA, extended.feeds?.single()?.feedToken)
        assertEquals(2, extended.tests.single().setupFields.size)
        assertTrue(extended.tests.single().setupFields[0].numeric)
        assertEquals(listOf("flat", "upright"), extended.tests.single().setupFields[1].options)
        assertEquals(projectUuid, extended.specimens.single().projectId)
        assertEquals(true, extended.records.single().reusable)
        assertEquals(mapOf("nozzle" to "0.6", "orientation" to "upright"), extended.records.single().setup)
    }

    @Test fun setupInitializationOverridesPresetsAndPayloadOmitsBlankOrStaleKeys() {
        val spec = MaterialLabReply.Specimen(
            id = "clearance", title = "Fit clearance", instrument = "Calipers", model = "gap.stl",
            instructions = "Measure.", columns = listOf("nominal", "measured"), minRows = 1,
            paired = false, precision = false,
            setupFields = listOf(
                MaterialLabReply.SetupField("nozzle", "Nozzle size", numeric = true, preset = "0.4"),
                MaterialLabReply.SetupField("orientation", "Orientation", options = listOf("flat", "upright"), preset = "flat"),
                MaterialLabReply.SetupField("chamber", "Chamber temp", numeric = true),
            ),
        )
        assertEquals(mapOf("nozzle" to "0.4", "orientation" to "flat"), initialLabSetup(spec))
        assertEquals(
            mapOf("nozzle" to "0.6", "orientation" to "flat"),
            initialLabSetup(spec, mapOf("nozzle" to "0.6", "stale" to "ignored")),
        )
        assertEquals(
            mapOf("nozzle" to "0.6", "orientation" to "upright"),
            buildLabSetupPayload(spec, mapOf("nozzle" to " 0.6 ", "orientation" to "upright", "chamber" to "   ", "otherTest" to "x")),
        )
        assertNull(buildLabSetupPayload(spec, mapOf("nozzle" to " ", "orientation" to "")))
    }

    @Test fun specimenPickerMatchesExactTokenTestAndPartnerOnly() {
        val unpaired = MaterialLabReply.Specimen(
            id = "clearance", title = "Fit clearance", instrument = "Calipers", model = "gap.stl",
            instructions = "Measure.", columns = listOf("a"), minRows = 1, paired = false, precision = false,
        )
        val paired = unpaired.copy(id = "seam", paired = true)
        val specimens = listOf(
            MaterialLabReply.SpecimenProject(projectUuid, "Exact unpaired", spoolA, null, "clearance", "2026-12-20T10:00:00Z"),
            MaterialLabReply.SpecimenProject("22222222-2222-4222-8222-222222222222", "Wrong partner", spoolA, spoolB, "clearance", "2026-12-20T10:00:00Z"),
            MaterialLabReply.SpecimenProject("33333333-3333-4333-8333-333333333333", "Wrong spool", spoolB, null, "clearance", "2026-12-20T10:00:00Z"),
            MaterialLabReply.SpecimenProject("44444444-4444-4444-8444-444444444444", "Exact paired", spoolA, spoolB, "seam", "2026-12-20T10:00:00Z"),
        )
        assertEquals(listOf("Exact unpaired"), matchingLabSpecimens(specimens, spoolA, unpaired, spoolB).map { it.title })
        assertEquals(listOf("Exact paired"), matchingLabSpecimens(specimens, spoolA, paired, spoolB).map { it.title })
        assertTrue(matchingLabSpecimens(specimens, spoolA, paired, null).isEmpty())
    }

    @Test fun requestBuildersSendExactKeysWithoutExtraFields() {
        val feeds = labFeedsRequest("p1", printer)
        assertEquals(setOf("action", "destinationId", "printerToken"), feeds.keys)
        assertEquals("feeds", feeds["action"].str)

        val link = labLinkRequest("p1", printer, spoolA, feedA)
        assertEquals(setOf("action", "destinationId", "printerToken", "token", "feedToken"), link.keys)
        assertEquals("link", link["action"].str)
        assertEquals(feedA, link["feedToken"].str)

        val unlink = labUnlinkRequest("p1", printer, spoolA)
        assertEquals(setOf("action", "destinationId", "printerToken", "token"), unlink.keys)
        assertEquals("unlink", unlink["action"].str)

        val renew = labRenewRequest("p1", printer, spoolA)
        assertEquals(setOf("action", "destinationId", "printerToken", "token"), renew.keys)
        assertEquals("renew", renew["action"].str)

        val bareRecord = labRecordRequest("p1", spoolA, "clearance", null, "Calipers", "Dry", "0.2, 0.21", null, null)
        assertFalse(bareRecord.containsKey("setup"))
        assertFalse(bareRecord.containsKey("projectId"))
        assertFalse(bareRecord.containsKey("partnerToken"))

        val fullRecord = labRecordRequest(
            "p1", spoolA, "clearance", spoolB, "Calipers", "Dry", "0.2, 0.21",
            mapOf("nozzle" to "0.6"), projectUuid,
        )
        assertEquals("0.6", fullRecord["setup"].obj?.get("nozzle").str)
        assertEquals(projectUuid, fullRecord["projectId"].str)
        assertEquals(spoolB, fullRecord["partnerToken"].str)

        val freshAsk = labAskRequest("p1", printer, "Will it hold?", spoolA)
        assertEquals(setOf("action", "destinationId", "printerToken", "token", "question"), freshAsk.keys)
        assertFalse(freshAsk.containsKey("history"))

        val firstFollowUp = labAskRequest("p1", printer, "Will it hold?", spoolA, "Indoor or outdoor?", "Outdoor")
        assertEquals(setOf("action", "destinationId", "printerToken", "token", "question", "followUp", "reply"), firstFollowUp.keys)
        assertFalse(firstFollowUp.containsKey("history"))

        val prior = listOf(
            MaterialLabReply.Clarification("Indoor or outdoor?", "Outdoor"),
            MaterialLabReply.Clarification("Load?", "Heavy"),
            MaterialLabReply.Clarification("Axis?", "Flat"),
            MaterialLabReply.Clarification("Temp?", "Warm"),
        )
        val secondFollowUp = labAskRequest("p1", printer, "Will it hold?", spoolA, "Finish?", "Matte", prior)
        val sentHistory = secondFollowUp["history"].arr!!
        assertEquals(3, sentHistory.size)
        assertEquals("Load?", sentHistory[0].obj?.get("followUp").str)
        assertEquals("Warm", sentHistory[2].obj?.get("reply").str)
    }
}
