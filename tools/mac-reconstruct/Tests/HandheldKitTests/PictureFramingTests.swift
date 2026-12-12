import XCTest
import AppKit
import CoreGraphics
import simd
@testable import HandheldKit

/// Inspect the pixels delivered to clients, including the stage behind them (#657).
extension ThreeMFTests {
    private func boxObject(
        id: Int,
        name: String,
        lo: SIMD3<Double>,
        hi: SIMD3<Double>,
        transform: simd_double4x4 = matrix_identity_double4x4
    ) -> String {
        let corners: [SIMD3<Double>] = [
            SIMD3(lo.x, lo.y, lo.z), SIMD3(hi.x, lo.y, lo.z), SIMD3(hi.x, hi.y, lo.z), SIMD3(lo.x, hi.y, lo.z),
            SIMD3(lo.x, lo.y, hi.z), SIMD3(hi.x, lo.y, hi.z), SIMD3(hi.x, hi.y, hi.z), SIMD3(lo.x, hi.y, hi.z)
        ].map { p in
            let q = transform * SIMD4<Double>(p.x, p.y, p.z, 1.0)
            return SIMD3<Double>(q.x, q.y, q.z)
        }
        let verts = corners.map { String(format: "<vertex x=\"%.4f\" y=\"%.4f\" z=\"%.4f\"/>", $0.x, $0.y, $0.z) }.joined()
        let tris = [
            (0, 2, 1), (0, 3, 2), (4, 5, 6), (4, 6, 7),
            (0, 1, 5), (0, 5, 4), (1, 2, 6), (1, 6, 5),
            (2, 3, 7), (2, 7, 6), (3, 0, 4), (3, 4, 7)
        ].map { "<triangle v1=\"\($0.0)\" v2=\"\($0.1)\" v3=\"\($0.2)\"/>" }.joined()
        return "<object id=\"\(id)\" name=\"\(name)\" type=\"model\"><mesh><vertices>\(verts)</vertices><triangles>\(tris)</triangles></mesh></object>"
    }

    private func writeThreeMF(_ name: String, objectsXML: String, buildIds: [Int]) throws -> URL {
        let items = buildIds.map { "<item objectid=\"\($0)\"/>" }.joined()
        return try package(name, ["3D/3dmodel.model": model(objectsXML, build: items)])
    }

    private func pixels(_ image: CGImage, size: Int) throws -> [UInt8] {
        let line = size * 4
        let ctx = try XCTUnwrap(CGContext(data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: line,
            space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: size, height: size))
        return Array(UnsafeBufferPointer(start: try XCTUnwrap(ctx.data).assumingMemoryBound(to: UInt8.self), count: line * size))
    }

    private struct SilhouetteMetrics {
        var fill: Double
        var widthFraction: Double
        var heightFraction: Double
        var centerX: Double
        var centerY: Double
        var areaFraction: Double
    }

    private func measureSilhouette(pictureURL: URL, size: Int, diffThreshold: Int = 14) throws -> SilhouetteMetrics {
        let cg = try XCTUnwrap(NSImage(contentsOf: pictureURL)?.cgImage(forProposedRect: nil, context: nil, hints: nil))
        XCTAssertEqual(cg.width, size)
        XCTAssertEqual(cg.height, size)

        let fg = try pixels(cg, size: size)
        let stageCtx = try XCTUnwrap(stage(size))
        let bg = try pixels(XCTUnwrap(stageCtx.makeImage()), size: size)
        var minX = size, maxX = -1, minY = size, maxY = -1
        var count = 0
        for y in 0..<size {
            for x in 0..<size {
                let o = (y * size + x) * 4
                let dr = abs(Int(fg[o]) - Int(bg[o]))
                let dg = abs(Int(fg[o + 1]) - Int(bg[o + 1]))
                let db = abs(Int(fg[o + 2]) - Int(bg[o + 2]))
                if max(dr, max(dg, db)) >= diffThreshold {
                    if x < minX { minX = x }
                    if x > maxX { maxX = x }
                    if y < minY { minY = y }
                    if y > maxY { maxY = y }
                    count += 1
                }
            }
        }
        guard maxX >= minX, maxY >= minY else {
            return SilhouetteMetrics(fill: 0, widthFraction: 0, heightFraction: 0, centerX: 0, centerY: 0, areaFraction: 0)
        }
        let wf = Double(maxX - minX + 1) / Double(size)
        let hf = Double(maxY - minY + 1) / Double(size)
        let cx = (Double(minX + maxX) * 0.5 + 0.5) / Double(size)
        let cy = (Double(minY + maxY) * 0.5 + 0.5) / Double(size)
        let af = Double(count) / Double(size * size)
        return SilhouetteMetrics(fill: max(wf, hf), widthFraction: wf, heightFraction: hf, centerX: cx, centerY: cy, areaFraction: af)
    }

    // MARK: - Tests

    /// Outline fills 78–86% of the frame and is centred within 3% across flat, tall, L-shaped, and multi-object plate shapes.
    func testOutlineFills78To86PercentAndStaysCentredWithin3PercentAcrossShapes() throws {
        let flat = try writeThreeMF(
            "flat",
            objectsXML: boxObject(id: 1, name: "base", lo: SIMD3(-60, -45, 0), hi: SIMD3(60, 45, 8)) +
                        boxObject(id: 2, name: "rim", lo: SIMD3(-60, 35, 8), hi: SIMD3(60, 45, 16)),
            buildIds: [1, 2]
        )
        let tall = try writeThreeMF(
            "tall",
            objectsXML: boxObject(id: 1, name: "tower", lo: SIMD3(80, -50, 0), hi: SIMD3(106, -24, 112)),
            buildIds: [1]
        )
        let lShape = try writeThreeMF(
            "l-shape",
            objectsXML: boxObject(id: 1, name: "arm", lo: SIMD3(0, 0, 0), hi: SIMD3(95, 28, 22)) +
                        boxObject(id: 2, name: "leg", lo: SIMD3(0, 0, 0), hi: SIMD3(26, 75, 68)),
            buildIds: [1, 2]
        )
        let multiPlate = try writeThreeMF(
            "plate",
            objectsXML: boxObject(id: 1, name: "holder", lo: SIMD3(75, 145, 0), hi: SIMD3(175, 180, 62)) +
                        boxObject(id: 2, name: "ring-1", lo: SIMD3(12, 72, 0), hi: SIMD3(82, 106, 10)) +
                        boxObject(id: 3, name: "ring-2", lo: SIMD3(92, 72, 0), hi: SIMD3(162, 106, 10)) +
                        boxObject(id: 4, name: "ring-3", lo: SIMD3(172, 72, 0), hi: SIMD3(242, 106, 10)),
            buildIds: [1, 2, 3, 4]
        )

        let cases: [(String, URL, NSColor?)] = [
            ("flat-dark", flat, nil),
            ("flat-charcoal", flat, NSColor(srgbRed: 0.08, green: 0.08, blue: 0.09, alpha: 1)),
            ("tall-dark", tall, nil),
            ("l-shape-dark", lShape, NSColor(srgbRed: 0.95, green: 0.33, blue: 0.49, alpha: 1)),
            ("l-shape-neutral", lShape, nil),
            ("plate-dark", multiPlate, nil),
            ("plate-blue", multiPlate, NSColor(srgbRed: 0.36, green: 0.40, blue: 0.48, alpha: 1))
        ]

        let px = 360
        for (label, url, tint) in cases {
            let out = folder.appendingPathComponent("\(label).png")
            var spec = PictureSpec()
            spec.model = url
            spec.zUp = true
            spec.tint = tint
            spec.pixels = px
            try renderPicture(spec, to: out)

            let m = try measureSilhouette(pictureURL: out, size: px)
            XCTAssertGreaterThanOrEqual(m.fill, 0.78, "\(label) fill \(m.fill) < 0.78")
            XCTAssertLessThanOrEqual(m.fill, 0.86, "\(label) fill \(m.fill) > 0.86")
            XCTAssertLessThanOrEqual(abs(m.centerX - 0.5), 0.03, "\(label) centerX \(m.centerX) off centre")
            XCTAssertLessThanOrEqual(abs(m.centerY - 0.5), 0.03, "\(label) centerY \(m.centerY) off centre")
        }
    }

    /// A thin flat part (0.7 mm pick/sheet) is never drawn edge-on whether lying flat, standing on edge, or tilted in 3D.
    func testThinFlatPartIsNeverEdgeOn() throws {
        let flatSheet = try writeThreeMF(
            "thin-flat",
            objectsXML: boxObject(id: 1, name: "pick-flat", lo: SIMD3(-17, -15, 0), hi: SIMD3(17, 15, 0.7)),
            buildIds: [1]
        )
        let verticalSheet = try writeThreeMF(
            "thin-vertical",
            objectsXML: boxObject(id: 1, name: "pick-vert", lo: SIMD3(-17, -0.35, 0), hi: SIMD3(17, 0.35, 30)),
            buildIds: [1]
        )
        let q = simd_quatd(angle: 42.0 * .pi / 180.0, axis: simd_normalize(SIMD3<Double>(0.7, 0.5, 0.3)))
        let rot = simd_double4x4(q)
        let tiltedSheet = try writeThreeMF(
            "thin-tilted",
            objectsXML: boxObject(id: 1, name: "pick-tilt", lo: SIMD3(-17, -15, -0.35), hi: SIMD3(17, 15, 0.35), transform: rot),
            buildIds: [1]
        )

        let px = 320
        for (label, url) in [("flat", flatSheet), ("vertical", verticalSheet), ("tilted", tiltedSheet)] {
            let out = folder.appendingPathComponent("thin-\(label).png")
            var spec = PictureSpec()
            spec.model = url
            spec.zUp = true
            spec.tint = NSColor(srgbRed: 0, green: 0, blue: 0, alpha: 1) // #000000 black PLA guitar pick
            spec.pixels = px
            try renderPicture(spec, to: out)

            let m = try measureSilhouette(pictureURL: out, size: px)
            XCTAssertGreaterThanOrEqual(m.fill, 0.78, "\(label) fill \(m.fill)")
            XCTAssertLessThanOrEqual(m.fill, 0.86, "\(label) fill \(m.fill)")
            XCTAssertGreaterThan(min(m.widthFraction, m.heightFraction), 0.38, "\(label) minor projection \(min(m.widthFraction, m.heightFraction)) would be edge-on")
            XCTAssertGreaterThan(m.areaFraction, 0.22, "\(label) visible face area \(m.areaFraction) shows broadside face, never edge-on")
            // A changed pixel alone isn't sufficient. The broad face must stand
            // clear of the stage, even away from the rim and its highlights.
            let distinct = try measureSilhouette(pictureURL: out, size: px, diffThreshold: 40)
            XCTAssertGreaterThan(distinct.areaFraction, 0.22, "\(label) face fades into the background")
        }
    }

    func testThinPrintFacesTheViewerWithMultipleBuildObjectsOrSeparateColouredParts() throws {
        let model = try writeThreeMF("thin-two-parts",
            objectsXML: boxObject(id: 1, name: "pick", lo: [0, 0, 0], hi: [34, 30, 0.7])
                      + boxObject(id: 2, name: "mark", lo: [7, 8, 0.7], hi: [27, 22, 0.9]),
            buildIds: [1, 2])
        let base = folder.appendingPathComponent("body.stl"), mark = folder.appendingPathComponent("mark.stl")
        try boxSTL([34, 30, 0.7], at: .zero).write(to: base)
        try boxSTL([20, 14, 0.2], at: [7, 8, 0.7]).write(to: mark)

        var spec = PictureSpec()
        spec.zUp = true
        spec.model = model
        spec.pixels = 320
        let parts: [(url: URL, tint: NSColor?)] = [(base, .black), (mark, .yellow)]
        for (entry, meshes) in [("build", []), ("parts", parts), ("reversed", Array(parts.reversed()))] {
            spec.parts = meshes
            let image = folder.appendingPathComponent("\(entry).png")
            try renderPicture(spec, to: image)
            let visible = try measureSilhouette(pictureURL: image, size: spec.pixels)
            XCTAssertGreaterThan(visible.areaFraction, 0.22, "\(entry) is edge-on")
            XCTAssertGreaterThan(min(visible.widthFraction, visible.heightFraction), 0.38, entry)
            if !meshes.isEmpty {
                let cg = try XCTUnwrap(NSImage(contentsOf: image)?.cgImage(forProposedRect: nil, context: nil, hints: nil))
                let rgba = try pixels(cg, size: spec.pixels)
                var yellow = 0
                for i in stride(from: 0, to: rgba.count, by: 4) {
                    if min(Int(rgba[i]), Int(rgba[i + 1])) > Int(rgba[i + 2]) + 50 { yellow += 1 }
                }
                XCTAssertGreaterThan(yellow, spec.pixels * spec.pixels / 30, "The raised mark faces away in \(entry)")
            }
        }
    }

    func testMixedNormalsDoNotHideAnUprightPartBehindAFlatBase() throws {
        let base = folder.appendingPathComponent("foot.stl")
        let bar = folder.appendingPathComponent("bar.stl")
        let fallback = folder.appendingPathComponent("mixed.stl")
        try boxSTL([34, 30, 0.7], at: .zero).write(to: base)
        var tall = boxSTL([5, 5, 54], at: [14, 12, 0.7])
        try tall.write(to: bar)
        // A single authored normal among zero normals routes this same geometry through Model I/O.
        withUnsafeBytes(of: Float(-1).bitPattern.littleEndian) { tall.replaceSubrange(92..<96, with: $0) }
        try tall.write(to: fallback)
        XCTAssertNil(try packedSTL(fallback, tint: .yellow))

        func outline(_ upright: URL, first: Bool) throws -> SilhouetteMetrics {
            var spec = PictureSpec()
            spec.zUp = true
            spec.pixels = 320
            spec.parts = [(base, .black), (upright, .yellow)]
            if first { spec.parts.reverse() }
            let image = folder.appendingPathComponent("\(upright.lastPathComponent)-\(first).png")
            try renderPicture(spec, to: image)
            return try measureSilhouette(pictureURL: image, size: spec.pixels)
        }

        let reference = try outline(bar, first: false)
        for first in [false, true] {
            let actual = try outline(fallback, first: first)
            XCTAssertEqual(actual.widthFraction, reference.widthFraction, accuracy: 0.035, "The mixed pair should keep its upright view")
            XCTAssertEqual(actual.heightFraction, reference.heightFraction, accuracy: 0.035)
        }
    }

    /// A black spool and even an older explicit light-stage request never turn the picture pale.
    func testBlackPlasticKeepsTheDarkBackdrop() throws {
        let model = try writeThreeMF("always-dark", objectsXML: boxObject(id: 1, name: "part",
            lo: SIMD3(0, 0, 0), hi: SIMD3(40, 30, 20)), buildIds: [1])
        XCTAssertFalse(wantsLightStage(.black))
        var spec = PictureSpec()
        spec.model = model
        spec.zUp = true
        spec.tint = .black
        spec.pixels = 128
        let out = folder.appendingPathComponent("dark.png")
        try renderPicture(spec, to: out)
        let cg = try XCTUnwrap(NSImage(contentsOf: out)?.cgImage(forProposedRect: nil, context: nil, hints: nil))
        let bytes = try pixels(cg, size: 128)
        XCTAssertLessThan(bytes.prefix(3).max()!, 64, "The top of the backdrop stays dark")
    }

    /// Metal can round a channel one level either side on consecutive snapshots.
    func testARepeatedPictureKeepsItsFramingAndShading() throws {
        let model = try writeThreeMF(
            "det",
            objectsXML: boxObject(id: 1, name: "a", lo: SIMD3(0, 0, 0), hi: SIMD3(40, 30, 25)) +
                        boxObject(id: 2, name: "b", lo: SIMD3(55, 5, 0), hi: SIMD3(85, 35, 12)),
            buildIds: [1, 2]
        )
        let outA = folder.appendingPathComponent("a.png")
        let outB = folder.appendingPathComponent("b.png")
        var spec = PictureSpec()
        spec.model = model
        spec.zUp = true
        spec.pixels = 360
        try renderPicture(spec, to: outA)
        try renderPicture(spec, to: outB)
        let frames = try [outA, outB].map { url in
            try pixels(XCTUnwrap(NSImage(contentsOf: url)?.cgImage(forProposedRect: nil, context: nil, hints: nil)), size: spec.pixels)
        }
        XCTAssertTrue(zip(frames[0], frames[1]).allSatisfy { abs(Int($0.0) - Int($0.1)) <= 1 })
    }

    /// High-polygon multi-part 3MF stays fast and well within the time bound.
    func testHighPolygonMultiMeshRendersWithinTimeBound() throws {
        // Build a 60x60 grid sphere/dome mesh (~7,200 tris) placed 10 times = 72,000 placed triangles.
        let nx = 60, ny = 60
        var vXML = String()
        vXML.reserveCapacity((nx + 1) * (ny + 1) * 44)
        for iy in 0...ny {
            for ix in 0...nx {
                let x = Double(ix) * 0.5
                let y = Double(iy) * 0.5
                let z = 4.0 * sin(Double(ix) * 0.15) * cos(Double(iy) * 0.15) + 5.0
                vXML += String(format: "<vertex x=\"%.2f\" y=\"%.2f\" z=\"%.2f\"/>", x, y, z)
            }
        }
        var tXML = String()
        tXML.reserveCapacity(nx * ny * 2 * 42)
        for iy in 0..<ny {
            for ix in 0..<nx {
                let v0 = iy * (nx + 1) + ix
                let v1 = v0 + 1
                let v2 = v0 + (nx + 1)
                let v3 = v2 + 1
                tXML += "<triangle v1=\"\(v0)\" v2=\"\(v1)\" v3=\"\(v3)\"/><triangle v1=\"\(v0)\" v2=\"\(v3)\" v3=\"\(v2)\"/>"
            }
        }
        let obj = "<object id=\"1\" name=\"patch\" type=\"model\"><mesh><vertices>\(vXML)</vertices><triangles>\(tXML)</triangles></mesh></object>"
        var buildItems = ""
        for k in 0..<10 {
            let tx = Double(k % 5) * 36.0
            let ty = Double(k / 5) * 36.0
            buildItems += "<item objectid=\"1\" transform=\"1 0 0 0 1 0 0 0 1 \(tx) \(ty) 0\"/>"
        }
        let modelURL = try package("perf", ["3D/3dmodel.model": model(obj, build: buildItems)])
        let out = folder.appendingPathComponent("perf.png")
        var spec = PictureSpec()
        spec.model = modelURL
        spec.zUp = true
        spec.pixels = 720
        let t0 = CFAbsoluteTimeGetCurrent()
        try renderPicture(spec, to: out)
        let elapsed = CFAbsoluteTimeGetCurrent() - t0
        XCTAssertLessThan(elapsed, 4.0, "72k-triangle multi-part 3MF rendered in \(elapsed)s")
    }
}
