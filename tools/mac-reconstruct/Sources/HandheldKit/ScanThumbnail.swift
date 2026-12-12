import Foundation
import ImageIO
import UniformTypeIdentifiers

/// The phone's scan strip and grid. Let ImageIO scale during decode and apply
/// the original orientation. The preview omits location, depth and camera metadata.
public func scanThumbnail(_ data: Data) -> Data? {
    let options = [kCGImageSourceShouldCache: false] as CFDictionary
    guard !data.isEmpty, data.count <= 25 * 1024 * 1024,
          let source = CGImageSourceCreateWithData(data as CFData, options),
          let type = CGImageSourceGetType(source) as String?,
          [UTType.heic, .heif, .jpeg, .png].contains(where: { $0.identifier == type }),
          let info = CGImageSourceCopyPropertiesAtIndex(source, 0, options) as? [CFString: Any],
          let w = info[kCGImagePropertyPixelWidth] as? Int, let h = info[kCGImagePropertyPixelHeight] as? Int,
          w > 0, h > 0, w <= 64_000_000 / h,
          let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
              kCGImageSourceThumbnailMaxPixelSize: 384,
              kCGImageSourceCreateThumbnailFromImageAlways: true,
              kCGImageSourceCreateThumbnailWithTransform: true
          ] as CFDictionary) else { return nil }
    let jpeg = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(jpeg, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
    CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: 0.8] as CFDictionary)
    return CGImageDestinationFinalize(destination) ? jpeg as Data : nil
}
