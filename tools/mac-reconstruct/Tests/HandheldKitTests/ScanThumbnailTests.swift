import XCTest
import ImageIO
import UniformTypeIdentifiers
@testable import HandheldKit

final class ScanThumbnailTests: XCTestCase {
    func testStripShowsAnUprightJPEGWithNoLocationOrCaptureMetadata() throws {
        let context = try XCTUnwrap(CGContext(data: nil, width: 1800, height: 1200, bitsPerComponent: 8,
                                              bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                                              bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        let data = NSMutableData()
        let target = try XCTUnwrap(CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil))
        let photo = try XCTUnwrap(context.makeImage())
        CGImageDestinationAddImage(target, photo, [
            kCGImagePropertyOrientation: 6,
            kCGImagePropertyGPSDictionary: [kCGImagePropertyGPSLatitude: 1, kCGImagePropertyGPSLatitudeRef: "N"],
            kCGImagePropertyExifDictionary: [kCGImagePropertyExifUserComment: "private"]
        ] as CFDictionary)
        XCTAssertTrue(CGImageDestinationFinalize(target))
        func properties(_ frame: Data) throws -> [CFString:Any] {
            let source = try XCTUnwrap(CGImageSourceCreateWithData(frame as CFData, nil))
            XCTAssertEqual(CGImageSourceGetType(source) as String?, UTType.jpeg.identifier)
            return try XCTUnwrap(CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString:Any])
        }
        XCTAssertNotNil(try properties(data as Data)[kCGImagePropertyGPSDictionary])
        let thumbnail = try XCTUnwrap(scanThumbnail(data as Data))
        let info = try properties(thumbnail)
        XCTAssertEqual(info[kCGImagePropertyPixelWidth] as? Int, 256)
        XCTAssertEqual(info[kCGImagePropertyPixelHeight] as? Int, 384)
        XCTAssertNil(info[kCGImagePropertyGPSDictionary])
        XCTAssertNil(thumbnail.range(of: Data("private".utf8)))
        XCTAssertNil(scanThumbnail(Data()))
        XCTAssertNil(scanThumbnail(Data("no photo".utf8)))
    }
}
