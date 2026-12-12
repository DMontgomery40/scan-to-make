import CoreGraphics
import Metal
import simd

/// Inspect a few corners already in the shared Metal vertex buffer. Don't copy
/// the mesh or rely on authored normals (some exports have zero or reversed ones).
final class PictureFacing {
    private var meshes: [(buffer: MTLBuffer, triangles: Int)] = []
    private var otherCorners: [SIMD3<Double>] = []

    // An STL with mixed normals can arrive through Model I/O without a packed
    // buffer. Include its full extent before treating the whole print as flat.
    func observeBounds(_ low: SIMD3<Double>, _ high: SIMD3<Double>) {
        for x in [low.x, high.x] {
            for y in [low.y, high.y] {
                for z in [low.z, high.z] { otherCorners.append([x, y, z]) }
            }
        }
    }

    func observe(_ buffer: MTLBuffer, corners: Int) {
        if corners >= 3 { meshes.append((buffer, corners / 3)) }
    }

    // Colours share one build frame. Sample across the same buffers SceneKit
    // already owns, giving small details a vote even beside a very dense mesh.
    private func sheetNormal() -> SIMD3<Double>? {
        guard !meshes.isEmpty else { return nil }
        let quota = max(2, 160 / meshes.count)
        var points = otherCorners
        points.reserveCapacity(otherCorners.count + meshes.count * quota * 3)
        for (buffer, count) in meshes {
            let vertices = buffer.contents().assumingMemoryBound(to: Float.self)
            // Use whole facets and both ends. A fixed corner stride can visit
            // only the common anchor of a fan and miss the sheet completely.
            let samples = min(quota, count)
            for i in 0..<samples {
                let triangle = i * (count - 1) / max(1, samples - 1)
                for corner in 0..<3 {
                    let offset = (triangle * 3 + corner) * 6
                    points.append(SIMD3(Double(vertices[offset]), Double(vertices[offset + 1]), Double(vertices[offset + 2])))
                }
            }
        }
        guard let first = points.first,
              let far = points.max(by: { simd_distance_squared($0, first) < simd_distance_squared($1, first) }) else { return nil }
        let line = far - first
        // The most distant third point gives a stable plane even for a sheet
        // exported on its edge or at an arbitrary angle.
        let span = simd_length(line)
        guard span > 0 else { return nil }
        let area = points.map { simd_cross(line, $0 - first) }
        guard let axis = area.max(by: { simd_length_squared($0) < simd_length_squared($1) }) else { return nil }
        let breadth = simd_length(axis) / span
        guard breadth > span * 0.08 else { return nil }
        let face = simd_normalize(axis)
        guard points.allSatisfy({ abs(simd_dot($0 - first, face)) <= breadth * 0.12 }) else { return nil }
        return face
    }

    func direction(zUp: Bool, preservingPose: Bool) -> SIMD3<Double> {
        let usual = simd_normalize(SIMD3<Double>(0.55, 0.42, 1))
        guard !preservingPose, var face = sheetNormal() else { return usual }
        if zUp { face = SIMD3(face.x, face.z, -face.y) }
        if simd_dot(face, usual) < 0 { face = -face }
        return simd_normalize(face + usual * 0.5)
    }
}

/// Measure the rendered outline, not a box around the model's empty space.
/// One small alpha sample of the existing frame also handles disjoint parts.
struct PicturePlacement {
    let outline: CGRect
    let frame: CGRect

    init?(_ image: CGImage, size: Int) {
        let side = min(image.width, max(192, image.width / 3))
        guard let mask = CGContext(data: nil, width: side, height: side, bitsPerComponent: 8, bytesPerRow: 0,
                                   space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
              let data = mask.data?.assumingMemoryBound(to: UInt8.self) else { return nil }
        // A fine lip or a separate pin still counts, even when it covers
        // only one source pixel in a block of nine.
        mask.interpolationQuality = .high
        mask.draw(image, in: CGRect(x: 0, y: 0, width: side, height: side))
        var left = side, top = side, right = -1, bottom = -1
        for y in 0..<side {
            let row = data + y * mask.bytesPerRow
            for x in 0..<side where row[x * 4 + 3] >= 5 {
                left = min(x, left)
                top = min(y, top)
                right = max(x, right)
                bottom = max(y, bottom)
            }
        }
        guard right >= left, bottom >= top else { return nil }
        let width = right - left + 1, height = bottom - top + 1
        let canvas = CGFloat(size)
        let scale = canvas * 0.82 / CGFloat(max(width, height))
        let extent = scale * CGFloat(side)
        outline = CGRect(x: (canvas - CGFloat(width) * scale) / 2, y: (canvas - CGFloat(height) * scale) / 2,
                         width: CGFloat(width) * scale, height: CGFloat(height) * scale)
        frame = CGRect(x: outline.minX - CGFloat(left) * scale, y: outline.minY - CGFloat(side - 1 - bottom) * scale,
                       width: extent, height: extent)
    }

    func drawShadow(in context: CGContext) {
        let shades = [CGColor(gray: 0, alpha: 0.31), CGColor(gray: 0, alpha: 0)]
        guard let shadow = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: shades as CFArray, locations: nil) else { return }
        context.saveGState()
        context.translateBy(x: outline.midX, y: outline.minY)
        context.scaleBy(x: outline.width * 0.54, y: min(outline.height * 0.12, outline.width * 0.07))
        context.drawRadialGradient(shadow, startCenter: .zero, startRadius: 0, endCenter: .zero, endRadius: 1, options: [])
        context.restoreGState()
    }
}
