# iPhone and iPad energy and lifetime checks

Measured December 11, 2026 for #895 and #659. These runs count work avoided and objects released. A physical iPhone is still needed to measure joules and thermal impact.

## Results

| Workload | Before | After | Where it ran |
| --- | ---: | ---: | --- |
| 100 progress updates across 80 projects | 380 and 392 ms | 54 and 53 ms | iPhone and iPad simulators, respectively |
| 30 s scripted orbit | 901 motion checks | 277 checks, 70 photos requested | Deterministic capture test |
| Five full-resolution HEICs in a grid | 17,471,459 bytes | 201,755 bytes | Mac companion with captured images |
| Convert a 400,000-triangle binary STL | 32.62 ms | 6.43 ms | Release Swift on Apple silicon, median of seven runs |
| Peak resident memory for the same conversion | 82.1 MiB | 54.6 MiB | Separate host processes |

The library test times the app model, including filling the list and applying progress. No new library transfer was requested for progress alone. The orbit check counts motion samples considered by the capture logic. It does not measure sensor power. Opening the five pictures individually still returned the originals. Repeating the grid read hit the preview cache. The previews contained no EXIF. Mesh timing covers decoding and geometry preparation. It excludes GPU presentation.

## What stays alive

An instrumented simulator fixture created a project model, a decoded grid image, and a RealityKit scene on each visit. It cleared the stage and image caches before sampling. With allocation logging enabled, the same addresses were flagged by `leaks --list` before the first visit, after 10 visits, and after 80 visits.

| Simulator | Startup | After 10 | After 80 | New flagged allocations |
| --- | ---: | ---: | ---: | ---: |
| iPhone | 10, 384 bytes | 10, 384 bytes | 10, 384 bytes | 0 |
| iPad | 20, 768 bytes | 20, 768 bytes | 20, 768 bytes | 0 |

The startup allocations remain unattributed. This checks for growth across the tested path. It does not rule out leaks elsewhere. No project data or memory graphs are committed.

The shipping regression suite checks all 12 sets of weak references after the caches are released. The UI test drags a model, waits until the live renderer is idle, and drags again to see a new frame. A second test turns the model when producing a still failed. The iPhone and iPad runs each passed 25 focused unit tests and four UI tests.

## Repeat the checks

- Run `ARModelTests.testLeavingTheStageReleasesImagesModelsAndScenes`, `testLibraryTransfersEndWithTheirOwner`, `testPrintProgressDoesNotRefetchTheLibrary` and `testCameraCadenceRespondsToPowerAndHeat` in the mobile target. The camera cadence test also verifies 3, 2 and 1 second idle windows for normal, reduced power and high thermal load.
- Run `LayoutParityUITests.testADragOnTheStageTurnsThePartInThreeD` and the variant ending in `WhenItsStillFails` on both form factors. The test uses a longer idle delay so XCTest can observe the first frame under load.
- For comparable power readings, use [Apple’s Power Profiler](https://developer.apple.com/documentation/xcode/measuring-your-app-s-power-use-with-power-profiler) on the same unplugged device at fixed brightness and room temperature. Start each pair at the same thermal state. Alternate builds with the same library, connection, 30-second orbit, model movement, scan upload and idle interval. Record power, thermal transitions, frames and completed photos together. Check memory graphs after leaving capture, the gallery, live 3D and AR. A cooler run must still deliver the same work.
