package com.scantomake.counterpart

import com.scantomake.counterpart.api.DesignChecks
import com.scantomake.counterpart.api.DesignChecks.Finding
import com.scantomake.counterpart.api.DesignChecks.Status
import com.scantomake.counterpart.api.Project
import com.scantomake.counterpart.api.showingDesign
import com.scantomake.counterpart.core.WireJson
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** A design's own checks (`designChecks` on `current` and on each version's `result`), read all or nothing from the shared contract fixture. */
class DesignChecksTests {
    private val fixture by lazy {
        WireJson.parseToJsonElement(contractFixture("project-design-checks.json").readText()).jsonObject
    }

    @Test fun sharedChecksFixture() {
        val projectJson = fixture.getValue("project").jsonObject
        val read = Project.decode(projectJson)!!
        assertNull(read.showingDesign("first").current!!.designChecks)
        val partChecks = read.showingDesign("second").current!!.designChecks!!
        assertEquals(DesignChecks.Scope.Part, partChecks.scope)
        assertEquals("Part", partChecks.scope.label)
        assertEquals(listOf("Under 8 N, pushing down."), partChecks.conditions)
        assertEquals(listOf(Finding("Tip deflection", Status.Checked, "0.3 mm under the stated load.")), partChecks.findings)
        assertEquals(listOf("Layer bonding was not tested."), partChecks.limitations)

        val assemblyChecks = read.current!!.designChecks!!
        assertEquals(DesignChecks.Scope.Assembly, assemblyChecks.scope)
        assertEquals("Whole assembly", assemblyChecks.scope.label)
        assertEquals(listOf(Status.Issue, Status.Unresolved, Status.Checked), assemblyChecks.findings.map { it.status })
        assertEquals(listOf("Checked", "Issue", "Unresolved"), Status.entries.map { it.label })
        assertEquals(assemblyChecks, read.showingDesign("third").current!!.designChecks)
    }

    @Test fun checksThatCannotAllBeReadAreNoneAndTheDesignStays() {
        assertNull(DesignChecks.of(null))
        val baseProject = fixture.getValue("project").jsonObject
        val baseCurrent = baseProject.getValue("current").jsonObject
        val baseVersions = baseProject.getValue("versions").jsonArray
        val lastVersion = baseVersions.last().jsonObject
        val lastResult = lastVersion.getValue("result").jsonObject
        val cases = fixture.getValue("unreadable").jsonArray
        assertTrue(cases.size >= 30)
        for (entry in cases) {
            val item = entry.jsonObject
            val name = item.getValue("name").jsonPrimitive.content
            val value = item.getValue("value")
            assertNull(name, DesignChecks.of(value))
            val mutatedCurrent = JsonObject(baseCurrent + ("designChecks" to value))
            val mutatedLast = JsonObject(lastVersion + ("result" to JsonObject(lastResult + ("designChecks" to value))))
            val mutated = JsonObject(baseProject + mapOf("current" to mutatedCurrent, "versions" to JsonArray(listOf(mutatedLast))))
            val decoded = Project.decode(mutated)!!
            assertEquals(name, "current/model.stl", decoded.current?.model)
            assertNull(name, decoded.current!!.designChecks)
            assertEquals(name, 1, decoded.versions?.size)
            assertNull(name, decoded.versions!!.single().result.designChecks)
        }
    }
}
