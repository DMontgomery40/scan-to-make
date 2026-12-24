package com.scantomake.counterpart

import com.scantomake.counterpart.api.DesignChecks
import com.scantomake.counterpart.api.DesignChecks.Finding
import com.scantomake.counterpart.api.DesignChecks.Status
import com.scantomake.counterpart.api.Project
import com.scantomake.counterpart.api.showingDesign
import com.scantomake.counterpart.core.WireJson
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import kotlinx.serialization.json.jsonObject

/** A design's own checks (`designChecks` on `current` and on each version's `result`), read all or nothing. */
class DesignChecksTests {
    @Test fun sharedChecksFixture() {
        val wire = WireJson.parseToJsonElement(contractFixture("project-design-checks.json").readText()).jsonObject
        val read = Project.decode(wire.getValue("project").jsonObject)!!
        assertNull(read.showingDesign("first").current!!.designChecks)
        assertEquals(DesignChecks.Scope.Part, read.showingDesign("second").current!!.designChecks!!.scope)
        assertEquals(listOf(Status.Issue, Status.Unresolved, Status.Checked), read.current!!.designChecks!!.findings.map { it.status })
        assertEquals(read.current!!.designChecks, read.showingDesign("third").current!!.designChecks)
    }

    private val id = "0a".repeat(32)
    private val hinge = """{"name":"Hinge","status":"checked","detail":"0.4 mm"}"""
    private fun checks(id: String = this.id, scope: String = "assembly", conditions: String = """["Phone in"]""", findings: String = "[$hinge]",
                       limitations: String = """["No heat"]""") =
        """{"id":"$id","scope":"$scope","conditions":$conditions,"findings":$findings,"limitations":$limitations}"""
    private fun of(json: String) = DesignChecks.of(WireJson.parseToJsonElement(json))
    private fun result(checks: String?) = """{"model":"current/model.stl"${checks?.let { ""","designChecks":$it""" } ?: ""}}"""
    private fun project(current: String?, vararg versions: Pair<String, String?>) = Project.decode(WireJson.parseToJsonElement(
        """{"id":"p","state":"ready","createdAtMs":1,"updatedAtMs":2,"current":${result(current)},"versions":[${
            versions.joinToString { (id, own) -> """{"id":"$id","sealedAtMs":1,"modelSha256":"1","result":${result(own)}}""" }}]}""").jsonObject)!!

    @Test fun theChecksAreReadAsSent() {
        val findings = Status.entries.joinToString(",", "[", "]") { """{"name":"${it.label}","status":"${it.wire}","detail":"Measured."}""" }
        assertEquals(DesignChecks(id, DesignChecks.Scope.Assembly, listOf("Phone in"), Status.entries.map { Finding(it.label, it, "Measured.") }, listOf("No heat")),
            of(checks(findings = findings)))
        assertEquals("Whole assembly", of(checks())!!.scope.label)
        assertEquals("Part", of(checks(scope = "part"))!!.scope.label)
        assertEquals(listOf("Checked", "Issue", "Unresolved"), Status.entries.map { it.label })
    }

    @Test fun eachDesignHasOnlyItsOwnChecks() {
        val other = "1b".repeat(32)
        val project = project(checks(), "none" to null, "part" to checks(id = other, scope = "part"), "newest" to checks())
        assertEquals(id, project.current!!.designChecks!!.id)
        assertEquals(id, project.showingDesign("newest").current!!.designChecks!!.id)
        assertEquals(other, project.showingDesign("part").current!!.designChecks!!.id)
        assertNull(project.showingDesign("none").current!!.designChecks)
    }

    @Test fun checksThatCannotAllBeReadAreNoneAndTheDesignStays() {
        assertNull(DesignChecks.of(null))
        val unreadable = listOf("null", "\"checked\"", "[]", "{}", checks(id = id.uppercase()), checks(id = id.drop(1)), checks(scope = "plate"),
            checks(conditions = "null"), checks(conditions = "[3]"), checks(limitations = "\"none\""), checks(findings = "{}"),
            checks(findings = "[]"),
            checks(findings = List(49) { hinge }.joinToString(",", "[", "]")),
            checks(conditions = List(17) { "\"Dry.\"" }.joinToString(",", "[", "]")),
            checks(limitations = List(17) { "\"No heat.\"" }.joinToString(",", "[", "]")),
            checks(findings = "[$hinge,null]"), checks(findings = """[$hinge,{"name":"Clip","status":"passed","detail":"Clear."}]"""),
            checks(findings = """[{"status":"issue","detail":"Clear."}]"""), checks(findings = """[{"name":"Clip","status":"issue","detail":4}]"""),
            checks(findings = """[{"name":"","status":"checked","detail":"Clear."}]"""),
            checks(findings = """[{"name":"Clip","status":"checked","detail":""}]"""),
            checks(findings = """[{"name":" Clip","status":"checked","detail":"Clear."}]"""),
            checks(findings = """[{"name":"${"a".repeat(121)}","status":"checked","detail":"Clear."}]"""),
            checks(findings = """[{"name":"Clip","status":"checked","detail":"${"a".repeat(513)}"}]"""),
            checks(findings = """[{"name":"Clip","status":"checked","detail":"line1\nline2"}]"""),
            checks(conditions = """["bad\u007fchar"]"""),
            checks(limitations = """["a\u202eb"]"""))
        for (value in unreadable) {
            assertNull(value, of(value))
            val project = project(value, "only" to value)
            assertEquals(value, "current/model.stl", project.current?.model)
            assertNull(value, project.current!!.designChecks)
            assertEquals(value, 1, project.versions?.size)
        }
    }
}
