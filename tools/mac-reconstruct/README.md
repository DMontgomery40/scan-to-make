# mac-reconstruct

macOS command-line tools for rebuilding and checking scans on the Mac.

- `mac-reconstruct <images-folder> <output.usdz> [reduced|medium|full|raw]` rebuilds a model from an
  Object Capture photo folder with Apple's `PhotogrammetrySession`. On a Mac it can use detail levels
  above the iPhone's `.reduced`. It prints one JSON line per progress step, then `{"done":…}` or `{"error":…}`.
  First it prints `{"images":N,"depth":D}`: how many photos carry LiDAR depth, where the model's real-world size
  comes from. Apple's `stitchingIncomplete` and `automaticDownsampling` come out as `{"warning":…}`. It runs Apple's
  way with Apple's settings: each photo's own camera, depth and gravity, Apple's own object masking (always on),
  `featureSensitivity = .high`, the default (unordered) sample ordering, and `ignoreBoundingBox = true`; the first
  line names both. `--feature normal|high` and `--honor-box` (`ignoreBoundingBox = false`) change those two without
  changing the defaults. The companion reruns a failed rebuild once with `--feature normal` (on Apple's own 33 unicorn
  photos `.high` failed 6 of 6 times; `.normal` placed 27–28); `--honor-box` is for diagnostics only. Apple's capture box was fitted to the script on David's sign and cut off the letters; the masks still separate the object from the room. On David's rig scan, `.sequential` with
  `.high` placed 5–7 of 24 photos in three runs, against 9 of 24 unordered. The companion runs it at `full` on every
  image a walk-around sent (`ReconstructInput.objectCapture`).
- **A flat green or yellow-green backdrop is keyed out** (`HandheldKit/BackdropKey.swift`, `--backdrop auto`, the
  default), on any scan that has one: a green screen, or the lime panel on David's scan rig (nothing assumes the rig).
  Apple's masking kept the rig's panel, which filled the DAD sign's counters and the gaps between its letters with
  green surface (Nov 8 and Nov 14). A pixel is of the colour when it is saturated yellow-green to green with almost no
  blue (the panel measured RGB ≈ 160,147,31 in warm light to 202,211,67 in daylight; the sign's wood base, black
  letters and grey plate all fail it). Grass, leaves and a yellow-green wall pass that too, so a photo shows a backdrop
  only when its largest region of the colour (depth cells mostly that colour, connected) is a deliberate panel: at least
  2% of the photo, its cells at least 80% that colour on average (flat, not broken up), the middle 80% of their hues
  within 15° (one paint, not many greens), its median depth at least 0.12 m behind the nearest surface in the
  LiDAR depth, and something clearly in front of it: across its border, the nearer surfaces next to it sit at least
  0.04 m nearer (DAD rig photos: median 0.10 m) (the median step, sampled past the depth map's blurred edge). A deep object of the colour with no
  backdrop (a lime crate) fails that last test: its far face meets its own walls and the table at about its own depth. Measured on every capture on David's Mac (Nov 14): the rig's panel at fill 0.73–0.99 and hue spread
  1–13.5° per photo; no photo of any other capture reached 2% of the colour. When a quarter of the photos or more show one, the folder goes in as `PhotogrammetrySample`s
  (`loadCaptureSample`: the same image, metadata, depth and gravity Apple's folder input reads) and each such photo
  gets an object mask: Vision's foreground minus the backdrop, cleaned by a 4 px opening, which also drops any feature
  of the object thinner than 9 px (about half a millimetre at 0.17 m). The masks are made once, in the first pass, and
  kept as PNGs in a temporary folder for the build; a photo that can't be read is skipped, never the rebuild, and a
  keyed photo Vision finds no foreground in logs `{"warning":"no-object-mask"}` and keeps Apple's own masking. A supplied mask switches
  Apple's own masking off for that photo, so the mask leaves out the room too.
  Within such a photo, another region of the colour covering at least 2% of it whose median depth sits within 0.12 m of
  the nearest surface is part of the object and stays. Smaller regions are keyed by colour: the LiDAR depth is
  upsampled from far fewer points and reads a letter's counter at the letter's own depth. The trade-off is a green
  screen's: a small feature of the object in the backdrop's own colour (under 2% of the photo, or touching the panel in
  the photo) is keyed with it.
  `--backdrop off` keeps the folder input untouched; `--backdrop samples` goes through samples with no key (on Nov 14
  it matched the folder input: 194.3 × 25.3 × 102.2 against 194.6 × 24.7 × 102.5 mm).
  `mac-reconstruct backdrop <images-folder> [--save-masks <dir>]` prints what the key sees in each photo and saves the
  masks. The rig's stand under the plate then comes along with the plate; `--remove-support` handles that (below).
- `mac-reconstruct stl <model.usdz> <output.stl> [--render <png>] [--remove-support]` writes the model's triangles as a
  binary STL in millimetres (PhotogrammetrySession writes metres, `metersPerUnit = 1`), each mesh placed by its
  composed transform. The companion uses it to keep a scan as the project's model without a touch-up.
  `--remove-support` (the companion passes it for every Object Capture scan) cuts away whatever the object stood on
  that Apple's masking kept: a table, a desk, the floor, a plate, any platform. Nothing assumes what it was
  (`HandheldKit/SupportCut.swift`): the support is the dominant upward plane in the bottom half (leaning at most 15°),
  everything up to 0.5 mm above it goes, the largest part standing on it is kept, and the support's own low scraps
  outside that part's footprint go too. It only counts as a support when most of it, and at least 50 cm², lies
  outside the footprint of what stands on it, so an object's own step (a sign's plank under its letters) is never
  cut. When nothing is found it tries again without loose pieces floating wholly below the largest one, then over the
  model's lower 60% (a rig's stand under its plate pushes the plate just past the bottom half; an object's own high
  step, a stool's top or a shelf's top board, sits above that and is never cut; one between 50% and 60%, such as a
  chair's seat under a tall back, is still cut, #803). The cut is then closed (`HandheldKit/Cap.swift`): each opening it left on the plane is filled flat by ear
  clipping its own edge, holes kept (a hollow foot gets a ring, not a disc), with no new corners, so the kept triangles
  are unchanged and a scan that was watertight stays watertight. The result is levelled on the plane, turned so its
  long side runs along x, and drawn for the project page. The `{"done":…}` line then carries `"support"`, with
  `"capTriangles"` and the `"openEdges"` left (0 when the scan was closed). On David's DAD sign (Nov 9, 94 photos) the
  cut alone left 1,081 open edges; the cap closes them with 1,079 triangles and leaves the other 68,113 byte for byte.
  Apple's `Request.Geometry` box was tried instead and doesn't do it: with its floor just above the plate (0.5 mm over the sign's lowest points), the
  sign came back clipped at the floor and open (3,302 open edges), with the plate's scraps above the floor still on it. On David's Nov 9 rescan (28 photos) it took the rebuild from
  185 × 230 × 125 mm (half a round plate) to the sign alone, 204 × 58 × 101 mm.
- `mac-reconstruct samples <images-folder> <output.usdz> [detail] [--masks <dir> | --no-masks] [--save-masks <dir> [--masks-only]]`
  rebuilds a handheld scan: the phone stays still and the object turns in the hand. Each photo becomes a
  `PhotogrammetrySample` with its embedded depth (metres), EXIF and calibration, and no gravity (the object moves
  relative to it). Without `--masks`, each photo's object mask is made on the Mac with Vision (below).
  `--no-object-masking` and `--no-depth` switch off Apple's own masking or the photos' depth, for tests.
- `model-look <model.usdz|.stl|.obj> <output-prefix> [--clay] [--pca]` prints the triangle count, the size in
  millimetres along the model's own axes (`sizeMm`) and along its principal axes (`pcaSizeMm`, which doesn't
  depend on orientation), and writes front, side and top renders. `--clay` renders plain grey so the shape shows
  instead of the photo texture; `--pca` renders in the principal-axis frame.
- `model-compare <reference> <candidate>` rigidly aligns the candidate to the reference (no scaling) and prints the
  candidate's size in the reference's axes and its mean, 95th-percentile and maximum surface distance in mm.
- `turntable-synth render|score|overlay` makes a synthetic handheld capture of a known model (fixed camera with the
  iPhone's field of view, a still real photo 0.8 m behind, a real hand cut out of a photo holding it in half the
  frames, exact depth), scores masks against its ground truth, and draws masks over photos.

## Rebuild checkpoints

Each reconstruction sets `PhotogrammetrySession.Configuration.checkpointDirectory` to a new, private folder. Setting `TMPDIR` alone leaves session data in the system photogrammetry cache. The helper removes its folder when the attempt finishes. The companion waits for the child process to close before removing any remainder after a cancellation or crash.

A later run can reclaim a leftover folder after 24 hours if its name matches Counterpart’s UUID and process ID format, it belongs to the current user, it is a directory rather than a symlink, and the process no longer exists. The cleanup never sweeps Apple’s shared cache or other applications’ checkpoints.

## Object masks

`HandheldKit/ObjectMasker.swift`. Measured on real photos: Vision's foreground-instance mask merges a hand with
the object it touches, and person segmentation counts a held object as part of the person, so "foreground minus
person" deletes the object. Instead:

1. Hands are segmented with Vision's promptable segmentation (`GenerateIterativeSegmentationRequest`, macOS 27),
   seeded on hand-pose knuckles and on person-segmented pixels nearest the frame edge (hand pose often finds
   nothing on a close-up hand cut off by the frame).
2. A seed for the object comes from the foreground minus those hands, minus anything more than 0.2 m behind the
   nearest surface in the depth map, preferring blobs near the middle of the frame and continuing the last photo.
3. The object is segmented from a box around that blob (a point alone often returns part of the object), and
   the hands are subtracted.

Set `MASK_DEBUG_DIR=<dir>` to write the hand segments, candidate and person mask for each photo.

## The handheld gate

`scripts/handheld-gate.sh <reference.usdz> <background-photo> <hand-photo> <work-dir>` renders the synthetic
capture, rebuilds it from ground-truth masks, Vision masks and no masks, and passes when the Vision-mask rebuild
is within ±2 mm of the reference on every axis with a mean surface distance under 1 mm, nothing is skipped, and the
masks have a mean IoU of at least 0.9 while keeping at most 5% of the hand.

Build: `swift build -c release --package-path tools/mac-reconstruct`. Unit tests: `swift test --package-path tools/mac-reconstruct`.

## 3MF picture safety

The 3MF reader uses the open core mesh/build format, standard colours and referenced model parts. It never opens
private `Metadata/` entries. Unsupported geometry (including a build with no mesh triangles), unknown units and
malformed transforms return a reason rather than a successful empty or misplaced picture. A missing or malformed
referenced part is skipped so the other components can still be drawn; resource-limit refusals always stop the read.
The caller must record a failed attempt and present that state to clients (the companion and client UI own that).

`Sources/HandheldKit/ThreeMFLimits.swift` is the single budget policy. ZIP directory sizes are checked before any
entry is inflated, and the output pipe is capped at the declared size as well. The full directory is bounded, as are
parsed geometry across model parts, component visits/depth and all placed geometry. SceneKit checks the same placed
budget before expanding triangles into positions, normals and indices. DTD entity declarations are refused.

The Nov 10 read-only baseline from the four real original 3MFs: largest model XML 62.2 MB total, 8.1 MB per part,
395,982 stored vertices and 792,360 triangles; expanded build 54 meshes, 568,964 vertices and 1,138,264 triangles.
The byte allowances leave room for larger files; the geometry allowances account for both repeated components and
flat-shading's three corners per triangle, without retaining the previous 20-million-vertex allowance.

API references checked for this change: Apple's [XMLParser](https://developer.apple.com/documentation/foundation/xmlparser)
(delegate callbacks and aborting parsing) and [SCNGeometrySource](https://developer.apple.com/documentation/scenekit/scngeometrysource)
(geometry buffer ownership). SceneKit is the existing drawer; replacing that renderer is outside this fix.
