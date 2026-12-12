# iPhone and iPad energy and lifetime checks

Measured December 11–12, 2026 for #895 and #659. These runs count work avoided and objects released. A physical iPhone is still needed to measure joules and thermal impact.

## Results

| Workload | Before | After | Where it ran |
| --- | ---: | ---: | --- |
| 100 progress updates across 80 projects | 380 and 392 ms | 54 and 53 ms | iPhone and iPad simulators, respectively |
| 30 s scripted orbit | 901 motion checks | 277 checks, 70 photos requested | Deterministic capture test |
| Five full-resolution HEICs in a grid | 17,471,459 bytes | 201,755 bytes | Mac companion with captured images |
| Convert a 400,000-triangle binary STL | 32.62 ms | 6.43 ms | Release Swift on Apple silicon, median of seven runs |
| Peak resident memory for the same conversion | 82.1 MiB | 54.6 MiB | Separate host processes |
| Read and decode 50 printer-camera card frames, 20,000 bytes each | 45.2 ms CPU | 9.9 ms CPU | Release Swift, local HTTP |
| Read and decode 50 full-screen camera frames, 42,000 bytes each | 73.4 ms CPU | 14.2 ms CPU | Same test, larger payload |

The library test times the app model, including filling the list and applying progress. No new library transfer was requested for progress alone. The orbit check counts motion samples considered by the capture logic. It does not measure sensor power. Opening the five pictures individually still returned the originals. Repeating the grid read hit the preview cache. The previews contained no EXIF. Mesh timing covers decoding and geometry preparation. It excludes GPU presentation.

## Turning a model

The iPhone and iPad draw when the person moves the model. A completed Metal frame holds its angle after the renderer releases the scene. The viewer keeps at most one pending gesture sample. If drawing to the Metal layer is unavailable, a RealityView handles the turn. Both paths have an idle window of three seconds, two in Low Power Mode and one under high thermal load. The timer starts at the first frame. A separate 40-second limit bounds a stalled open.

[The 56 samples](mobile-turns.csv) include two experiments. The first held the drawing surface at 1,024 pixels square. The second limited the square to the stage’s visible short edge in screen pixels. Each test alternated the direction of seven horizontal drags through 40% of the stage width. It waited 3.25 seconds between drags, checked for a resting image and captured the last one. The results below are medians from the second experiment, before the change to start the timer at the first frame.

| Simulator | Path | Changes received | Scene updates | Frames drawn on demand | App CPU per turn | App CPU after last change |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| iPhone | RealityView | 17 | 194 | — | 669 ms | 570 ms |
| iPhone | Metal, 480 px | 20 | — | 18 | 405 ms | 324 ms |
| iPad | RealityView | 37 | 213 | — | 536 ms | 401 ms |
| iPad | Metal, 328 px | 40 | — | 36 | 149 ms | 37 ms |

A scene update counts a RealityKit callback, which can occur even when the pose stays unchanged. A frame counts a successful on-demand draw. They measure different work. The app’s process CPU time includes accessibility and test overhead. Individual runs varied widely. The smaller surface reduces pixel count, but did not consistently reduce process CPU. These measurements cannot establish device power or temperature changes.

## Camera stream

The [paired camera samples](mobile-camera.csv) compare the decoder and transport at `d1fb6088` with the new line buffer, reusable JSON decoder and ISO formatters. Each of seven pairs alternated which build ran first. For each payload size, discard trial zero as warm-up and take the median of the other three, then the median across pairs. Every run received all 50 frames. Transfer and decoding time fell from 45.0 to 9.6 ms for a card and from 73.1 to 13.4 ms for the full screen.

A local HTTP fixture sent 50 newline-delimited version 1 messages in order, with an ISO timestamp and base64 data beginning with the JPEG signature. Release Swift on the Mac measured elapsed time and process CPU from the start of `PinnedTransport.lines` through the last `CameraFrameDecoder.decode`. This isolates framing, timestamp validation and base64 decoding. It excludes image decompression, a real network, Keychain access and display. A separate test verifies one secure-store read per frame and refuses the next frame if the pairing disappears, expires or loses camera permission.

The experimental Scan in Hand route is still disabled. Its optional Vision outline now requests assets at most once per camera session and releases its work on dismissal. The recorder continues to receive synchronized frames independently. None of the measurements above credit this disabled path.

## What stays alive

An instrumented simulator fixture created a project model, a decoded grid image, and a RealityKit scene on each visit. It cleared the stage and image caches before sampling. With allocation logging enabled, the same addresses were flagged by `leaks --list` before the first visit, after 10 visits, and after 80 visits.

| Simulator | Startup | After 10 | After 80 | New flagged allocations |
| --- | ---: | ---: | ---: | ---: |
| iPhone | 10, 384 bytes | 10, 384 bytes | 10, 384 bytes | 0 |
| iPad | 20, 768 bytes | 20, 768 bytes | 20, 768 bytes | 0 |

In a second run with malloc stack histories, the iPhone held the same 10 flagged addresses (320 bytes) throughout, and the iPad the same 20 (640 bytes). Four on each traced to the test loader. Four more on iPad included Metal frames. The others remain unattributed. Physical footprint at 0, 10 and 80 visits was 93.6, 93.3 and 93.4 MiB on iPhone, and 93.3, 93.0 and 93.1 MiB on iPad. This checks for growth across the tested path. It does not rule out leaks elsewhere. No project data or memory graphs are committed.

A UI lifetime run repeated 14 live Metal turns and gallery switches on the revised renderer (188 drawn frames on iPhone, 418 on iPad) with memory captures after visits 2, 6 and 14. All five live-turn objects (session, renderer, surface, view and Metal layer) returned to zero after every visit on both displays. `leaks` flagged the same 42 addresses (1,344 bytes) on iPhone and the same 58 addresses (1,856 bytes) on iPad at visits 2, 6 and 14, with zero new flagged allocations; physical footprint was 282.0, 281.3 and 282.9 MiB on iPhone and 272.9, 290.9 and 290.8 MiB on iPad. This checks for growth across the tested UI path and does not prove zero leaks elsewhere or measure device temperature.

The shipping regression suite checks all 12 sets of weak references after the caches are released. The UI test drags a model, waits until the live renderer is idle, and drags again to see a new frame. A second test turns the model when producing a still failed. The iPhone and iPad runs each passed 25 focused unit tests and four UI tests.

## Repeat the checks

- Run `ARModelTests.testLeavingTheStageReleasesImagesModelsAndScenes`, `testLibraryTransfersEndWithTheirOwner`, `testPrintProgressDoesNotRefetchTheLibrary` and `testCameraCadenceRespondsToPowerAndHeat` in the mobile target. The camera cadence test also verifies 3, 2 and 1 second idle windows for normal, reduced power and high thermal load.
- Run `LayoutParityUITests.testADragOnTheStageTurnsThePartInThreeD` and the variant ending in `WhenItsStillFails` on both form factors. The test uses a longer idle delay so XCTest can observe the first frame under load.
- Repeat the live turn measurement on a single model. Count `SceneEvents.Update` callbacks on the fallback and completed `TurnRenderer.draw` calls on the primary path. Record elapsed time and process user plus system CPU (`getrusage`) from the first and last accepted changes to session expiry. The CSV stores milliseconds, the accepted sample count and the requested square edge in pixels. Zero in a renderer-specific column means that path was inactive. Use `-CounterpartFailMetal YES` only in a debug test to select the fallback.
- For comparable power readings, use [Apple’s Power Profiler](https://developer.apple.com/documentation/xcode/measuring-your-app-s-power-use-with-power-profiler) on the same unplugged device at fixed brightness and room temperature. Start each pair at the same thermal state. Alternate builds with the same library, connection, 30-second orbit, model movement, scan upload and idle interval. Record power, thermal transitions, frames and completed photos together. Check memory graphs after leaving capture, the gallery, live 3D and AR. A cooler run must still deliver the same work.
