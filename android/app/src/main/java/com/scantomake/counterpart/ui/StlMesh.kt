package com.scantomake.counterpart.ui

import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.sqrt

/**
 * A preview mesh ready for the renderer: non-indexed triangles with flat normals, in the STL's own
 * (preview) coordinates. Rendering is stride-decimated to a bounded triangle count so a 64 MiB preview
 * can never become an unbounded GPU allocation; every selection and answer is computed from the review's
 * bounds/components, never from the decimated geometry.
 */
class StlMesh(
    val positions: FloatArray,
    val normals: FloatArray,
    val boundsMin: FloatArray,
    val boundsMax: FloatArray,
    val renderedTriangles: Int,
    val sourceTriangles: Int,
)

object StlParser {
    const val MAX_RENDERED_TRIANGLES = 120_000
    private const val MAX_ASCII_VERTICES = 3_000_000
    private val POW10 = floatArrayOf(1f, 1e1f, 1e2f, 1e3f, 1e4f, 1e5f, 1e6f, 1e7f, 1e8f, 1e9f, 1e10f)

    fun parse(bytes: ByteArray, maxTriangles: Int = MAX_RENDERED_TRIANGLES): StlMesh? {
        if (bytes.isEmpty() || maxTriangles <= 0) return null
        // An ASCII file can have 84 header-looking bytes; a binary header that begins "solid" is the
        // classic ambiguity, so text that reads as STL text is parsed as text first.
        val headLen = minOf(bytes.size, 1024)
        if (startsWithAscii(bytes, headLen, "solid") && containsAscii(bytes, headLen, "facet")) return parseAscii(bytes, maxTriangles)
        return parseBinary(bytes, maxTriangles) ?: parseAscii(bytes, maxTriangles)
    }

    private fun parseBinary(bytes: ByteArray, maxTriangles: Int): StlMesh? {
        if (bytes.size < 84) return null
        val buffer = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
        val declared = buffer.getInt(80).toLong() and 0xffffffffL
        val available = (bytes.size - 84) / 50
        if (declared <= 0 || available <= 0) return null
        // A text file can start with 84 plausible bytes; only trust binary when the size agrees.
        if (declared > available && bytes.size != 84 + declared.toInt() * 50) return null
        val count = minOf(declared, available.toLong()).toInt()
        val stride = (count + maxTriangles - 1) / maxTriangles
        val rendered = (count + stride - 1) / stride
        val positions = FloatArray(rendered * 9)
        val normals = FloatArray(rendered * 9)
        val lo = floatArrayOf(Float.POSITIVE_INFINITY, Float.POSITIVE_INFINITY, Float.POSITIVE_INFINITY)
        val hi = floatArrayOf(Float.NEGATIVE_INFINITY, Float.NEGATIVE_INFINITY, Float.NEGATIVE_INFINITY)
        val v = FloatArray(9)
        var out = 0
        var tri = 0
        while (tri < count) {
            val base = 84 + tri * 50 + 12
            var finite = true
            for (i in 0 until 9) { v[i] = buffer.getFloat(base + i * 4); if (!v[i].isFinite()) finite = false }
            if (finite) {
                writeTriangle(v, positions, normals, out, lo, hi)
                out += 1
            }
            tri += stride
        }
        if (out == 0) return null
        return finish(positions, normals, out, lo, hi, count)
    }

    private fun parseAscii(bytes: ByteArray, maxTriangles: Int): StlMesh? {
        val len = bytes.size
        if (!startsWithAscii(bytes, len, "solid") || !containsAscii(bytes, len, "facet")) return null
        var coords = FloatArray(1024 * 3)
        var vertexCount = 0
        var pos = 0
        while (pos < len) {
            val lineStart = pos
            while (pos < len) {
                val b = bytes[pos].toInt()
                if (b == '\n'.code || b == '\r'.code) break
                pos++
            }
            val lineEnd = pos
            if (pos < len) {
                if (bytes[pos].toInt() == '\r'.code && pos + 1 < len && bytes[pos + 1].toInt() == '\n'.code) pos += 2
                else pos++
            }
            var i = lineStart
            while (i < lineEnd && isAsciiSpace(bytes[i])) i++
            var end = lineEnd
            while (end > i && isAsciiSpace(bytes[end - 1])) end--
            // Match `"vertex"` followed by whitespace and exactly 3 float tokens.
            if (end - i > 6 &&
                bytes[i].toInt() == 'v'.code && bytes[i + 1].toInt() == 'e'.code &&
                bytes[i + 2].toInt() == 'r'.code && bytes[i + 3].toInt() == 't'.code &&
                bytes[i + 4].toInt() == 'e'.code && bytes[i + 5].toInt() == 'x'.code &&
                isAsciiSpace(bytes[i + 6])
            ) {
                var p = i + 6
                while (p < end && isAsciiSpace(bytes[p])) p++
                val t1s = p
                while (p < end && !isAsciiSpace(bytes[p])) p++
                val t1e = p
                while (p < end && isAsciiSpace(bytes[p])) p++
                val t2s = p
                while (p < end && !isAsciiSpace(bytes[p])) p++
                val t2e = p
                while (p < end && isAsciiSpace(bytes[p])) p++
                val t3s = p
                while (p < end && !isAsciiSpace(bytes[p])) p++
                val t3e = p
                // Exactly 4 whitespace-separated tokens on the line.
                if (t1e > t1s && t2e > t2s && t3e > t3s && p == end) {
                    val x = parseAsciiFloat(bytes, t1s, t1e)
                    val y = parseAsciiFloat(bytes, t2s, t2e)
                    val z = parseAsciiFloat(bytes, t3s, t3e)
                    if (!x.isFinite() || !y.isFinite() || !z.isFinite()) return null
                    if (vertexCount >= MAX_ASCII_VERTICES) return null
                    val needed = (vertexCount + 1) * 3
                    if (needed > coords.size) {
                        coords = coords.copyOf(minOf(coords.size * 2, MAX_ASCII_VERTICES * 3))
                    }
                    val o = vertexCount * 3
                    coords[o] = x; coords[o + 1] = y; coords[o + 2] = z
                    vertexCount++
                }
            }
        }
        val count = vertexCount / 3
        if (count == 0) return null
        val stride = (count + maxTriangles - 1) / maxTriangles
        val rendered = (count + stride - 1) / stride
        val positions = FloatArray(rendered * 9)
        val normals = FloatArray(rendered * 9)
        val lo = floatArrayOf(Float.POSITIVE_INFINITY, Float.POSITIVE_INFINITY, Float.POSITIVE_INFINITY)
        val hi = floatArrayOf(Float.NEGATIVE_INFINITY, Float.NEGATIVE_INFINITY, Float.NEGATIVE_INFINITY)
        val v = FloatArray(9)
        var out = 0
        var tri = 0
        while (tri < count) {
            val base = tri * 9
            coords.copyInto(v, 0, base, base + 9)
            writeTriangle(v, positions, normals, out, lo, hi)
            out += 1
            tri += stride
        }
        return finish(positions, normals, out, lo, hi, count)
    }

    private fun isAsciiSpace(b: Byte): Boolean {
        val c = b.toInt()
        return c == ' '.code || c == '\t'.code || c == '\u000B'.code || c == '\u000C'.code
    }

    private fun startsWithAscii(bytes: ByteArray, limit: Int, prefix: String): Boolean {
        if (limit < prefix.length) return false
        for (i in prefix.indices) if (bytes[i].toInt() != prefix[i].code) return false
        return true
    }

    private fun containsAscii(bytes: ByteArray, limit: Int, needle: String): Boolean {
        val n = needle.length
        if (n == 0) return true
        val maxStart = limit - n
        val first = needle[0].code
        var i = 0
        while (i <= maxStart) {
            if (bytes[i].toInt() == first) {
                var j = 1
                while (j < n && bytes[i + j].toInt() == needle[j].code) j++
                if (j == n) return true
            }
            i++
        }
        return false
    }

    private fun parseAsciiFloat(bytes: ByteArray, start: Int, end: Int): Float {
        if (start >= end) return Float.NaN
        var p = start
        var neg = false
        when (bytes[p].toInt()) {
            '-'.code -> { neg = true; p++ }
            '+'.code -> p++
        }
        if (p >= end) return Float.NaN
        var mantissa = 0L
        var digits = 0
        var fracDigits = 0
        var sawDot = false
        var exact = true
        while (p < end) {
            val c = bytes[p].toInt()
            if (c in '0'.code..'9'.code) {
                digits++
                val d = c - '0'.code
                if (mantissa <= 16_777_215L) {
                    mantissa = mantissa * 10L + d
                    if (mantissa > 16_777_215L) exact = false
                } else {
                    exact = false
                }
                if (sawDot) fracDigits++
                p++
            } else if (c == '.'.code && !sawDot) {
                sawDot = true
                p++
            } else {
                break
            }
        }
        if (digits == 0) return fallbackFloat(bytes, start, end)
        var exp = 0
        if (p < end && (bytes[p].toInt() == 'e'.code || bytes[p].toInt() == 'E'.code)) {
            p++
            var expNeg = false
            if (p < end) {
                when (bytes[p].toInt()) {
                    '-'.code -> { expNeg = true; p++ }
                    '+'.code -> p++
                }
            }
            var expDigits = 0
            while (p < end) {
                val c = bytes[p].toInt()
                if (c in '0'.code..'9'.code) {
                    expDigits++
                    if (exp < 1000) exp = exp * 10 + (c - '0'.code)
                    p++
                } else {
                    break
                }
            }
            if (expDigits == 0) return fallbackFloat(bytes, start, end)
            if (expNeg) exp = -exp
        }
        if (p != end) return fallbackFloat(bytes, start, end)
        if (mantissa == 0L) return if (neg) -0f else 0f
        val totalExp = exp - fracDigits
        if (!exact || totalExp < -10 || totalExp > 10) return fallbackFloat(bytes, start, end)
        val value = if (totalExp >= 0) mantissa.toFloat() * POW10[totalExp] else mantissa.toFloat() / POW10[-totalExp]
        return if (neg) -value else value
    }

    private fun fallbackFloat(bytes: ByteArray, start: Int, end: Int): Float =
        String(bytes, start, end - start, Charsets.US_ASCII).toFloatOrNull() ?: Float.NaN

    private fun writeTriangle(v: FloatArray, positions: FloatArray, normals: FloatArray, tri: Int, lo: FloatArray, hi: FloatArray) {
        val o = tri * 9
        v.copyInto(positions, o)
        val ux = v[3] - v[0]; val uy = v[4] - v[1]; val uz = v[5] - v[2]
        val wx = v[6] - v[0]; val wy = v[7] - v[1]; val wz = v[8] - v[2]
        var nx = uy * wz - uz * wy; var ny = uz * wx - ux * wz; var nz = ux * wy - uy * wx
        val len = sqrt(nx * nx + ny * ny + nz * nz)
        if (len > 0f && len.isFinite()) { nx /= len; ny /= len; nz /= len } else { nx = 0f; ny = 0f; nz = 1f }
        for (k in 0 until 3) { normals[o + k * 3] = nx; normals[o + k * 3 + 1] = ny; normals[o + k * 3 + 2] = nz }
        for (k in 0 until 3) for (a in 0 until 3) {
            val c = v[k * 3 + a]
            if (c < lo[a]) lo[a] = c
            if (c > hi[a]) hi[a] = c
        }
    }

    private fun finish(positions: FloatArray, normals: FloatArray, rendered: Int, lo: FloatArray, hi: FloatArray, source: Int): StlMesh =
        StlMesh(
            if (rendered * 9 == positions.size) positions else positions.copyOf(rendered * 9),
            if (rendered * 9 == normals.size) normals else normals.copyOf(rendered * 9),
            lo, hi, rendered, source)
}
