import Foundation
import RealityKit
import CoreVideo
import AppKit
import HandheldKit

// Rebuilds a model with Apple's PhotogrammetrySession on the Mac, where detail levels above the iPhone's
// `.reduced` are available (WWDC23 10191, WWDC24 10107).
//
//   mac-reconstruct <images-folder> <output.usdz> [reduced|medium|full|raw]
//       An Object Capture photo folder (walk-around scan): the iPhone's own HEICs, each carrying its LiDAR depth,
//       gravity and the capture box, which PhotogrammetrySession reads itself. Before building it prints
//       {"images":N,"depth":D,"featureSensitivity":…,"ignoreBoundingBox":…}: how many photos carry depth, which is
//       where the model's real-world size comes from, and the two settings that differ from Apple's defaults.
//       Defaults unchanged: --feature normal|high sets featureSensitivity (default high; the companion reruns a failed
//       rebuild once at normal); diagnostics only:
//       --honor-box lets Apple's capture box trim the model (ignoreBoundingBox = false; default true).
//   mac-reconstruct stl <model.usdz> <output.stl> [--render <overview.png>] [--remove-support]
//       Writes the model's triangles as a binary STL in millimetres, Z up, centred and resting on z = 0
//       (PhotogrammetrySession writes metres, Y up). --render also draws the model for the project page; a model
//       that can't be drawn still gets its STL, and the {"done":…} line names the picture only when there is one.
//       --remove-support cuts away the surface the object stood on (a rig's plate, a patch of table) when there is
//       one, closes the cut with a flat bottom so the model stays watertight, stands the object where it stood, and
//       draws the cut model; {"done":…} then carries "support" (with "capTriangles" and the "openEdges" left, 0 when
//       the scan was closed). Apple's own Request.Geometry box was tried for this on Nov 9 and doesn't do it: with
//       its floor just above David's plate, the DAD sign came back clipped at the floor and open (3,302 open edges),
//       with the plate's scraps above the floor still on it.
//   mac-reconstruct samples <images-folder> <output.usdz> [reduced|medium|full|raw]
//                   [--masks <dir> | --no-masks] [--save-masks <dir> [--masks-only]]
//       Handheld photos: the camera stays still and the object turns in the hand. Each photo becomes a
//       PhotogrammetrySample with its embedded depth and EXIF, no gravity, and an object mask. Masks come from
//       <dir>/<photo-name>.png when given, otherwise from Vision on this Mac (the object without the hand or room).
//
// Prints one JSON line per progress step and a final {"done":…} or {"error":…} line.

func emit(_ value: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: value), let line = String(data: data, encoding: .utf8) {
        print(line); fflush(stdout)
    }
}

/// Folders this run made for itself, removed on every way out (`exit` skips `defer`).
nonisolated(unsafe) var temporaryFolders: [URL] = []
func removeTemporaryFolders() { for folder in temporaryFolders { try? FileManager.default.removeItem(at: folder) } }

func fail(_ message: String) -> Never { emit(["error": message]); removeTemporaryFolders(); exit(1) }

let usage = """
usage: mac-reconstruct <images-folder> <output.usdz> [reduced|medium|full|raw] [--feature normal|high] [--honor-box] [--backdrop auto|off|samples]
       mac-reconstruct thumbnail < photo > preview.jpg
       mac-reconstruct backdrop <images-folder> [--save-masks <dir>]
       mac-reconstruct stl <model.usdz> <output.stl> [--render <overview.png>] [--remove-support]
       mac-reconstruct samples <images-folder> <output.usdz> [reduced|medium|full|raw] [--masks <dir> | --no-masks] [--save-masks <dir> [--masks-only]]
       mac-reconstruct picture <output.png> [--model <file> [--z-up] [--tint RRGGBB]] [--part <file.stl> [--part-tint RRGGBB] …] [--object <scan.usdz> --seat m00,…,m33 …] [--photo <file>] [--pixels N]

"""
var args = Array(CommandLine.arguments.dropFirst())
// One listed scan frame through its already-open descriptor. No user-supplied
// paths, temporary files or metadata survive on the way back to the grid.
if args == ["thumbnail"] {
    guard let data = try? FileHandle.standardInput.read(upToCount: 25 * 1024 * 1024 + 1),
          let jpeg = scanThumbnail(data) else { exit(1) }
    try FileHandle.standardOutput.write(contentsOf: jpeg)
    exit(0)
}
// mac-reconstruct picture <output.png> [--model <file> [--z-up] [--tint RRGGBB]] [--object <scan.usdz> --seat m00,…,m33 …]
//                         [--photo <file>] [--pixels N]
//     A project's picture (PRD §5.1): the object alone on the apps' stage. A project STL (--z-up) in its spool's colour
//     (--tint) or the neutral material; a scan in its own textures; a part with the scan at each seat (row-major 4×4 in
//     the part's millimetre frame, docs/protocols/seats.md); or, with no model, a photo's subject cut out by Vision.
if args.first == "picture" {
    var spec = PictureSpec()
    var rest = Array(args.dropFirst())
    func value(_ flag: String) -> String? {
        guard let i = rest.firstIndex(of: flag), i + 1 < rest.count else { return nil }
        let found = rest[i + 1]; rest.removeSubrange(i...(i + 1)); return found
    }
    if let model = value("--model") { spec.model = URL(fileURLWithPath: model) }
    if let object = value("--object") { spec.object = URL(fileURLWithPath: object) }
    if let photo = value("--photo") { spec.photo = URL(fileURLWithPath: photo) }
    if let pixels = value("--pixels").flatMap(Int.init), (64...2048).contains(pixels) { spec.pixels = pixels }
    if let hex = value("--tint"), let rgb = Int(hex.trimmingCharacters(in: CharacterSet(charactersIn: "#")).prefix(6), radix: 16) {
        spec.tint = NSColor(srgbRed: CGFloat((rgb >> 16) & 255) / 255, green: CGFloat((rgb >> 8) & 255) / 255, blue: CGFloat(rgb & 255) / 255, alpha: 1)
    }
    while let seat = value("--seat") { spec.seats.append(seat.split(separator: ",").compactMap { Double($0) }) }
    // #691: `--part <stl> [--part-tint RRGGBB]`, once per part, in order; a part's tint follows it, or it is neutral.
    while let i = rest.firstIndex(of: "--part"), i + 1 < rest.count {
        let url = URL(fileURLWithPath: rest[i + 1]); rest.removeSubrange(i...(i + 1))
        var tint: NSColor?
        if i + 1 < rest.count, rest[i] == "--part-tint", let rgb = Int(rest[i + 1].trimmingCharacters(in: CharacterSet(charactersIn: "#")).prefix(6), radix: 16) {
            tint = NSColor(srgbRed: CGFloat((rgb >> 16) & 255) / 255, green: CGFloat((rgb >> 8) & 255) / 255, blue: CGFloat(rgb & 255) / 255, alpha: 1)
            rest.removeSubrange(i...(i + 1))
        }
        spec.parts.append((url, tint))
    }
    spec.zUp = rest.contains("--z-up"); rest.removeAll { $0 == "--z-up" }
    guard rest.count == 1 else { FileHandle.standardError.write(Data(usage.utf8)); exit(2) }
    do { try renderPicture(spec, to: URL(fileURLWithPath: rest[0])); emit(["done": rest[0]]); exit(0) }
    catch { fail("\(error)") }
}
if args.first == "stl" {
    var render: String?
    if let i = args.firstIndex(of: "--render"), i + 1 < args.count { render = args[i + 1]; args.removeSubrange(i...(i + 1)) }
    let cutSupport = args.contains("--remove-support"); args.removeAll { $0 == "--remove-support" }
    guard args.count == 3 else { FileHandle.standardError.write(Data(usage.utf8)); exit(2) }
    do {
        let model = URL(fileURLWithPath: args[1]), stl = URL(fileURLWithPath: args[2])
        let summary = try writeSTL(model: model, to: stl, removeSupport: cutSupport)
        var done: [String: Any] = ["done": args[2], "triangles": summary.triangles, "vertices": summary.vertices,
                                   "sizeMm": [summary.sizeMm.x, summary.sizeMm.y, summary.sizeMm.z].map { ($0 * 10).rounded() / 10 }]
        if let support = summary.support {
            done["support"] = ["tiltDegrees": (support.tiltDegrees * 10).rounded() / 10, "areaMm2": Int(support.supportAreaMm2.rounded()),
                               "trianglesBefore": support.trianglesBefore, "trianglesAfter": support.trianglesAfter,
                               "capTriangles": support.capTriangles, "openEdges": support.openEdges]
        }
        if let render {
            // The picture shows what prints: the cut STL when the support went, else the model with its textures.
            do { try renderOverview(model: summary.support == nil ? model : stl, to: URL(fileURLWithPath: render), zUp: summary.support != nil); done["render"] = render }
            catch { FileHandle.standardError.write(Data("render: \(error)\n".utf8)) }
        }
        emit(done)
        exit(0)
    } catch { fail(String(describing: error)) }
}
// mac-reconstruct backdrop <images-folder> [--save-masks <dir>]
//     What the backdrop key sees in each photo of an Object Capture folder, one JSON line per photo (share of the
//     photo in the backdrop colour, its depth and the nearest surface's, whether it is keyed), then a summary. With
//     --save-masks, writes each keyed photo's keep mask (white = kept) as <dir>/<photo-name>.png.
if args.first == "backdrop" {
    var rest = Array(args.dropFirst())
    var save: URL? = nil
    if let i = rest.firstIndex(of: "--save-masks"), i + 1 < rest.count {
        save = URL(fileURLWithPath: rest[i + 1], isDirectory: true); rest.removeSubrange(i...(i + 1))
    }
    guard rest.count == 1 else { FileHandle.standardError.write(Data(usage.utf8)); exit(2) }
    do {
        let files = try photos(in: URL(fileURLWithPath: rest[0], isDirectory: true))
        if let save { try FileManager.default.createDirectory(at: save, withIntermediateDirectories: true) }
        var keyed = 0
        for file in files {
            let sample = try loadCaptureSample(file)
            let frame = try BackdropKey.key(image: sample.image, depth: sample.depthDataMap.flatMap { DepthImage(buffer: $0) })
            if frame.isBackdrop { keyed += 1 }
            var line: [String: Any] = ["photo": file.lastPathComponent, "share": (frame.share * 1000).rounded() / 1000,
                                       "keyed": frame.isBackdrop, "gravity": sample.gravity != nil, "depth": sample.depthDataMap != nil]
            line["panelShare"] = (frame.panelShare * 1000).rounded() / 1000
            line["fill"] = (frame.fill * 1000).rounded() / 1000
            if frame.hueSpread.isFinite { line["hueSpread"] = (Double(frame.hueSpread) * 10).rounded() / 10 }
            if let d = frame.backdropDepth { line["backdropM"] = (Double(d) * 1000).rounded() / 1000 }
            if let d = frame.frontStep { line["frontStepM"] = (Double(d) * 1000).rounded() / 1000 }
            if let d = frame.nearestDepth { line["nearestM"] = (Double(d) * 1000).rounded() / 1000 }
            let mask = frame.isBackdrop ? try BackdropKey.objectMask(image: sample.image, frame: frame) : nil
            if frame.isBackdrop && mask == nil { line["noObjectMask"] = true }
            if let save, let mask {
                try mask.writePNG(to: save.appendingPathComponent(file.deletingPathExtension().lastPathComponent + ".png"))
            }
            emit(line)
        }
        emit(["done": files.count, "keyed": keyed])
        exit(0)
    } catch { fail(String(describing: error)) }
}
let samplesMode = args.first == "samples"
if samplesMode { args.removeFirst() }
func option(_ name: String) -> String? {
    guard let i = args.firstIndex(of: name), i + 1 < args.count else { return nil }
    let value = args[i + 1]; args.removeSubrange(i...(i + 1)); return value
}
let maskFolder = option("--masks").map { URL(fileURLWithPath: $0, isDirectory: true) }
let saveMasks = option("--save-masks").map { URL(fileURLWithPath: $0, isDirectory: true) }
let noMasks = args.contains("--no-masks"); args.removeAll { $0 == "--no-masks" }
let masksOnly = args.contains("--masks-only"); args.removeAll { $0 == "--masks-only" }
// Diagnostics for tests: switch off Apple's own object masking, or drop the photos' depth.
let noObjectMasking = args.contains("--no-object-masking"); args.removeAll { $0 == "--no-object-masking" }
let noDepth = args.contains("--no-depth"); args.removeAll { $0 == "--no-depth" }
// An Object Capture folder only: the two settings that differ from Apple's defaults (the companion's retry uses --feature).
let featureOption = option("--feature")
let honorBox = args.contains("--honor-box"); args.removeAll { $0 == "--honor-box" }
// An Object Capture folder only: --backdrop auto (default) keys out a rig's coloured backdrop when the photos show
// one (BackdropKey); off keeps Apple's folder input untouched; samples (diagnostic) rebuilds through samples
// without any key, to compare the two input paths.
let backdropOption = option("--backdrop") ?? "auto"
if !["auto", "off", "samples"].contains(backdropOption) { FileHandle.standardError.write(Data(usage.utf8)); exit(2) }
let featureSensitivities: [String: PhotogrammetrySession.Configuration.FeatureSensitivity] = ["normal": .normal, "high": .high]
if samplesMode && (featureOption != nil || honorBox) { FileHandle.standardError.write(Data(usage.utf8)); exit(2) }
if let featureOption, featureSensitivities[featureOption] == nil { FileHandle.standardError.write(Data(usage.utf8)); exit(2) }
guard args.count >= 2 else { FileHandle.standardError.write(Data(usage.utf8)); exit(2) }

let input = URL(fileURLWithPath: args[0], isDirectory: true)
let output = URL(fileURLWithPath: args[1])
let details: [String: PhotogrammetrySession.Request.Detail] = ["reduced": .reduced, "medium": .medium, "full": .full, "raw": .raw]
let detail = details[args.count > 2 ? args[2] : "full"] ?? .full

guard PhotogrammetrySession.isSupported else { fail("Photogrammetry isn't supported on this Mac.") }

var configuration = PhotogrammetrySession.Configuration()
configuration.isObjectMaskingEnabled = !noObjectMasking   // the object, not what's around it
if samplesMode {
    configuration.sampleOrdering = .sequential  // the handheld recorder's photos are adjacent, in capture order
    configuration.featureSensitivity = .normal
} else {
    // An Object Capture folder, Apple's way: its own per-photo camera, depth, gravity and capture box, its own masks.
    // .high: Apple's setting "for challenging images" (dim 1/60 s rig frames, a plain backdrop). The ordering stays
    // Apple's default: on David's rig scan, .sequential with .high placed 5–7 of 24 photos and left part of the sign
    // in three runs, against 9 of 24 and the same front of the sign in three runs unordered.
    configuration.featureSensitivity = featureSensitivities[featureOption ?? "high"]!
    // Apple's capture box is not trusted to trim the object: on David's rig scan it was fitted to the script on the
    // base and cut the letters. Apple's object masking (on above) still separates the object from the room.
    configuration.ignoreBoundingBox = !honorBox
}

/// Core Object Capture ignores TMPDIR for its default session cache. Name this
/// session's checkpoint explicitly. If the helper is killed the companion can
/// remove exactly this directory after the process closes.
func sessionConfiguration(_ base: PhotogrammetrySession.Configuration) throws -> PhotogrammetrySession.Configuration {
    let process = ProcessInfo.processInfo
    let prefix = process.environment["COUNTERPART_REBUILD_PREFIX"]
        ?? FileManager.default.temporaryDirectory.appendingPathComponent("counterpart-rebuild-\(UUID().uuidString.lowercased())").path
    let folder = URL(fileURLWithPath: "\(prefix)-\(process.processIdentifier)", isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
    temporaryFolders.append(folder)
    var result = base
    result.checkpointDirectory = folder
    return result
}

let started = Date()

/// Object masks for handheld photos, written as PNGs next to nothing else, so a run can be checked afterwards.
func prepareMasks(for files: [URL], in folder: URL) async throws {
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    if maskFolder == nil {
        guard ObjectMasker.isSupported else { emit(["error": "needs-macos-27"]); exit(3) }
        // Vision fetches its model on first use; say so only when that actually takes a while.
        if await ObjectMasker.needsDownload() {
            let notice = Task { try await Task.sleep(for: .seconds(2)); emit(["stage": "downloading"]) }
            try await ObjectMasker.download()
            notice.cancel()
        }
    }
    let masker = ObjectMasker()
    for (index, file) in files.enumerated() {
        let sample = try loadSample(file)
        if isMirrored(orientation: orientation(of: sample)) { emit(["error": "mirrored-photos", "file": file.lastPathComponent]); exit(4) }
        let width = CVPixelBufferGetWidth(sample.image), height = CVPixelBufferGetHeight(sample.image)
        let target = folder.appendingPathComponent(file.deletingPathExtension().lastPathComponent + ".png")
        var note: [String: Any] = ["stage": "masking", "done": index + 1, "total": files.count]
        if let maskFolder {
            let supplied = maskFolder.appendingPathComponent(file.deletingPathExtension().lastPathComponent + ".png")
            let mask = try GrayImage(contentsOf: supplied).resized(width: width, height: height).thresholded()
            try mask.writePNG(to: target)
        } else {
            let depth = sample.depthDataMap.flatMap { DepthImage(buffer: $0) }
            let result = try await masker.mask(image: sample.image, depth: depth)
            try result.mask.writePNG(to: target)
            note["method"] = result.method; note["handJoints"] = result.handJoints; note["excluded"] = result.excludedPoints
            note["coverage"] = (Double(result.mask.onCount) / Double(width * height) * 1000).rounded() / 1000
            if result.mask.onCount == 0 { note["empty"] = file.lastPathComponent }
        }
        emit(note)
    }
}

do {
    let session: PhotogrammetrySession
    if samplesMode {
        let files = try photos(in: input)
        guard !files.isEmpty else { fail("No photos in \(input.path).") }
        var masks: URL? = nil
        if !noMasks {
            let folder = saveMasks ?? FileManager.default.temporaryDirectory.appendingPathComponent("mac-reconstruct-masks-\(UUID().uuidString)")
            try await prepareMasks(for: files, in: folder)
            masks = folder
            if masksOnly { emit(["done": folder.path, "seconds": Int(Date().timeIntervalSince(started))]); exit(0) }
        }
        emit(["samples": files.count, "masked": masks != nil, "stage": "reconstructing"])
        // Loaded lazily: a few hundred full-resolution photos don't need to sit in memory together.
        let samples = AnySequence<PhotogrammetrySample> {
            var iterator = files.makeIterator()
            return AnyIterator<PhotogrammetrySample> {
                while let file = iterator.next() {
                    do {
                        var sample = try loadSample(file)
                        if noDepth { sample.depthDataMap = nil }
                        if let masks {
                            let mask = try GrayImage(contentsOf: masks.appendingPathComponent(file.deletingPathExtension().lastPathComponent + ".png"))
                            if mask.onCount == 0 { emit(["skipped": file.lastPathComponent, "reason": "no object found"]); continue }
                            sample.objectMask = mask.pixelBuffer()
                        }
                        return sample
                    } catch {
                        emit(["skipped": file.lastPathComponent, "reason": String(describing: error)])
                    }
                }
                return nil
            }
        }
        session = try PhotogrammetrySession(input: samples, configuration: sessionConfiguration(configuration))
    } else {
        // Apple: "If your source images contain depth data, RealityKit uses it to calculate the real-world size of
        // the scanned object." Say how many do, so the size's source is on record.
        let files = try photos(in: input)
        guard !files.isEmpty else { fail("No photos in \(input.path).") }
        // A rig's backdrop: which photos show it. Keyed photos go in as samples with the key as their object mask;
        // the rest keep Apple's own masking. Decided over the whole scan so one stray frame never switches the path.
        var keyedPhotos = Set<String>()
        // Each keyed photo's object mask is made once, here, and kept as a PNG for the build pass (a few hundred KB each;
        // 12-megapixel masks for every photo wouldn't fit in memory together). One photo that can't be read is skipped
        // here and again in the build, never the whole rebuild (review of #801, F7).
        let maskFolder = FileManager.default.temporaryDirectory.appendingPathComponent("mac-reconstruct-backdrop-\(UUID().uuidString)")
        temporaryFolders.append(maskFolder)
        var backdropMasks: [String: URL] = [:]
        if backdropOption == "auto" {
            try FileManager.default.createDirectory(at: maskFolder, withIntermediateDirectories: true)
            struct BackdropOutcome: Sendable {
                let name: String
                let isBackdrop: Bool
                let maskURL: URL?
                let noObjectMask: Bool
                let error: String?
            }
            let maxConcurrency = min(4, max(1, ProcessInfo.processInfo.activeProcessorCount))
            await withTaskGroup(of: BackdropOutcome.self) { group in
                var nextIndex = 0
                var completed = 0
                let totalFiles = files.count
                func enqueue(_ file: URL) {
                    group.addTask {
                        do {
                            let sample = try loadCaptureSample(file)
                            let frame = try BackdropKey.key(image: sample.image, depth: sample.depthDataMap.flatMap { DepthImage(buffer: $0) })
                            if frame.isBackdrop {
                                if let mask = try BackdropKey.objectMask(image: sample.image, frame: frame) {
                                    let url = maskFolder.appendingPathComponent(file.deletingPathExtension().lastPathComponent + ".png")
                                    try mask.writePNG(to: url)
                                    return BackdropOutcome(name: file.lastPathComponent, isBackdrop: true, maskURL: url, noObjectMask: false, error: nil)
                                } else {
                                    return BackdropOutcome(name: file.lastPathComponent, isBackdrop: true, maskURL: nil, noObjectMask: true, error: nil)
                                }
                            }
                            return BackdropOutcome(name: file.lastPathComponent, isBackdrop: false, maskURL: nil, noObjectMask: false, error: nil)
                        } catch {
                            return BackdropOutcome(name: file.lastPathComponent, isBackdrop: false, maskURL: nil, noObjectMask: false, error: String(describing: error))
                        }
                    }
                }
                while nextIndex < min(maxConcurrency, totalFiles) {
                    enqueue(files[nextIndex])
                    nextIndex += 1
                }
                for await outcome in group {
                    if let err = outcome.error {
                        emit(["skipped": outcome.name, "reason": err, "stage": "backdrop"])
                    } else if outcome.isBackdrop {
                        keyedPhotos.insert(outcome.name)
                        if let url = outcome.maskURL {
                            backdropMasks[outcome.name] = url
                        } else if outcome.noObjectMask {
                            // Vision found no foreground: this photo keeps Apple's own masking (and its backdrop).
                            emit(["warning": "no-object-mask", "photo": outcome.name])
                        }
                    }
                    completed += 1
                    emit(["stage": "backdrop", "done": completed, "total": totalFiles])
                    if nextIndex < totalFiles {
                        enqueue(files[nextIndex])
                        nextIndex += 1
                    }
                }
            }
            if keyedPhotos.count * 4 < files.count { keyedPhotos.removeAll(); backdropMasks.removeAll() }   // under a quarter: no backdrop
            emit(["backdrop": keyedPhotos.count])
        }
        emit(["images": files.count, "depth": files.filter { embeddedDepth(in: $0) != nil }.count, "stage": "reconstructing",
              "featureSensitivity": featureOption ?? "high",
              "ignoreBoundingBox": configuration.ignoreBoundingBox])
        if keyedPhotos.isEmpty && backdropOption != "samples" {
            session = try PhotogrammetrySession(input: input, configuration: sessionConfiguration(configuration))
        } else {
            let samples = AnySequence<PhotogrammetrySample> {
                var iterator = files.makeIterator()
                return AnyIterator<PhotogrammetrySample> {
                    while let file = iterator.next() {
                        do {
                            var sample = try loadCaptureSample(file)
                            if noDepth { sample.depthDataMap = nil }
                            if let url = backdropMasks[file.lastPathComponent] {
                                sample.objectMask = try GrayImage(contentsOf: url).pixelBuffer()
                            }
                            return sample
                        } catch {
                            emit(["skipped": file.lastPathComponent, "reason": String(describing: error)])
                        }
                    }
                    return nil
                }
            }
            session = try PhotogrammetrySession(input: samples, configuration: sessionConfiguration(configuration))
        }
    }
    try session.process(requests: [.modelFile(url: output, detail: detail)])
    for try await out in session.outputs {
        switch out {
        case .requestProgress(_, let fraction):
            emit(["progress": (fraction * 100).rounded() / 100])
        case .requestComplete(_, .modelFile(let url)):
            emit(["done": url.path, "seconds": Int(Date().timeIntervalSince(started))])
        case .requestError(_, let error):
            fail(String(describing: error))
        case .processingComplete:
            removeTemporaryFolders()
            exit(0)
        case .invalidSample(let id, let reason):
            emit(["skipped": id, "reason": reason])
        case .skippedSample(let id):
            emit(["skipped": id, "reason": "not used"])
        case .stitchingIncomplete:
            emit(["warning": "stitching-incomplete"])
        case .automaticDownsampling:
            emit(["warning": "downsampled"])
        case .processingCancelled:
            fail("cancelled")
        default:
            break
        }
    }
    fail("Reconstruction ended before processing completed.")
} catch {
    fail(String(describing: error))
}
