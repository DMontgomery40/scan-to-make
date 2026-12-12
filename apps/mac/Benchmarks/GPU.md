# Mac drawing and GPU measurements · #894

**The 93-part first view took 3,052 → 195 ms (15.7×).** Rebuilding its mesh for interaction took 2,869.0 → 37.2 ms and 239.7 → 21.1 ms CPU. All 13 requested posters completed with 14 → 2 mesh loads and 13 → 2 renderer creations. The stage now combines STL meshes and batches matching opaque materials when their draw order is safe. When the window hides, the stage releases its interactive mesh cache and idle renderer. Completed pictures and dimensions can serve a revisit while cached.

These are offscreen Mac workloads. They do not establish a 15× reduction in overall resource use, a 5–10× improvement across the app or a gain on iOS. Peak resident memory fell on all four designs. Physical footprint increased slightly on the multipart run. Short turns were slower in three cases.

## Stage

Five alternating release pairs on an Apple M4 Pro, macOS 27.2 (26B123). [Raw samples](gpu.csv) compare `03ecd411` with `4566a03d` in the `main` and `helpers` series. The later fixed-size picture change in `3e8f5b31` has hostless test coverage. The offscreen benchmark does not exercise live SwiftUI error presentation. [Separate measurements](README.md) cover project refresh, idle waiting, service lifetime and STL export.

Median milliseconds per request. Each reopening creates a fresh view after dropping the model. Both the still and measured dimensions must match the version, colors, seat matrices and pose. Changing the pose can still reuse the same mesh.

| Drawing | First view | Same view reopened | Mesh for interaction | New pose | New pose CPU |
| --- | ---: | ---: | ---: | ---: | ---: |
| Large STL | 222.90 → 202.17 | 31.356 → 0.011 | 31.21 → 36.57 | 22.74 → 7.32 | 21.44 → 4.29 |
| 93 parts | 3,052.21 → 194.58 | 2,879.123 → 0.171 | 2,869.03 → 37.20 | 29.57 → 7.16 | 28.75 → 4.44 |
| Textured USDZ | 301.88 → 303.68 | 65.836 → 0.008 | 66.48 → 72.80 | 20.80 → 5.04 | 20.88 → 4.09 |
| Two seats | 302.49 → 278.37 | 103.253 → 0.017 | 99.99 → 101.36 | 23.19 → 7.43 | 21.74 → 4.20 |

The explicit mesh load after the repeated reopens took longer for the STL, scan and assembly. That phase includes one native import after release. It excludes the twelve loads avoided on reopening.

### Completed frames and memory

Milliseconds per frame for 120 consecutive frames per pass. The Metal columns are separate timestamp intervals. Peak RSS and physical footprint cover the entire job and measure different resources.

| Drawing | Orbit wall | Orbit CPU | Metal orbit | Metal zoom | Peak RSS MiB | Peak footprint MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Large STL | 1.524 → 1.507 | 0.423 → 0.352 | 0.933 → 0.862 | 2.172 → 1.827 | 337.4 → 151.7 | 617.4 → 473.8 |
| 93 parts | 1.173 → 1.559 | 0.542 → 0.330 | 0.624 → 0.750 | 1.428 → 1.116 | 311.2 → 156.6 | 479.0 → 488.5 |
| Textured USDZ | 0.665 → 0.811 | 0.273 → 0.319 | 0.181 → 0.466 | 0.183 → 0.245 | 176.9 → 169.4 | 460.0 → 449.9 |
| Two seats | 1.258 → 1.547 | 0.302 → 0.390 | 0.604 → 0.735 | 1.073 → 1.065 | 386.1 → 190.7 | 632.6 → 524.1 |

The five longer pairs (`long`, 900 frames per pass, one changed pose, `03ecd411` to `e1a37145`) show how strongly the result depends on the workload. The 93-part orbit became faster, the scan barely changed, and the two-seat turn remained slightly slower.

| Drawing | Orbit wall | Orbit CPU | Metal orbit | Metal zoom |
| --- | ---: | ---: | ---: | ---: |
| Large STL | 1.010 → 0.982 | 0.309 → 0.265 | 0.712 → 0.615 | 1.027 → 1.094 |
| 93 parts | 1.660 → 0.881 | 0.572 → 0.259 | 1.070 → 0.506 | 1.110 → 1.081 |
| Textured USDZ | 0.496 → 0.493 | 0.251 → 0.245 | 0.173 → 0.162 | 0.185 → 0.181 |
| Two seats | 1.103 → 1.179 | 0.298 → 0.367 | 0.729 → 0.624 | 1.063 → 1.139 |

The first still and the last frame of each full and zoomed orbit matched exactly. The last changed pose in the 120-frame run differed by at most one eight-bit step per channel. The 900-frame comparisons matched exactly. The failure threshold was fixed at one step for each comparison.

### Release and repeated use

- One sustained pair (`sustained`) reopened the 93-part view 60 times, requested 60 new poses and ran 600 frames per pass. It completed all 61 posters with 62 → 2 mesh loads and 61 → 2 renderer creations. Changed poses took 30.08 → 6.24 ms each and 28.74 → 2.96 ms CPU. Peak physical footprint was 1,266.7 → 468.3 MiB and peak RSS 1,097.1 → 149.9 MiB. Ten seconds after the simulated hide, footprint was 287.7 → 279.2 MiB with 3.41 → 2.07 ms CPU during that interval. Metal still reported 290.8 → 291.3 MiB of process allocations. Both ended with 13 descriptors. Releasing the model did not return all process allocations to the system.
- The `immediate` control called the window’s release path immediately after each of 12 new poses, before the idle renderer could expire. All three pairs required 12 submissions, 12 fresh renderer creations and 12 fresh mesh loads on each side. Weak references to the display clones cleared in the regular stage runs. A separate weak-reference test checks the cached prototype and verifies a displayed clone can outlive it.
- The `touching` control used adjacent boxes of different colors and preserved their order. Three pairs of 300 frames took 2.620 → 1.616 ms per orbit frame and matched exactly. Both controls compare `03ecd411` to `33e115f4`.
- The `grouping` experiment compared the packed stage with 93 separate draw ranges to six ranges, with the same renderer reuse in both builds. Three pairs of 240 frames reduced the median Metal orbit interval from 1.478 to 0.656 ms and zoom from 2.061 to 0.966 ms. This isolates batching from the rest of the renderer changes.
- The CSV keeps the five preliminary 120-frame pairs and the first sustained pair (`initial` and `initial-sustained`, `03ecd411` to `9c17710e`). The initial multipart mesh load measured 497 → 20 ms CPU versus 239.7 → 21.1 ms in the final run. Timing varies between runs on a shared Mac.

## Gallery and thumbnails

The actual `mac-reconstruct picture` process draws one 720 × 720 gallery picture per launch. SceneKit reads positions and normals from one [shared Metal buffer](https://developer.apple.com/documentation/scenekit/scngeometrysource/init(buffer:vertexformat:semantic:vertexcount:dataoffset:datastride:)). A single material draws in implicit corner order. For conventional binary STL, the helper keeps authored unit normals or computes them when all are missing. Nonstandard authored data and textured scans retain the native Model I/O path. The 3MF reader waits on each extractor’s exit callback after draining or closing its output.

| Picture process | Wall ms | CPU ms | Peak RSS MiB |
| --- | ---: | ---: | ---: |
| STL, zero normals | 125.61 → 101.36 | 71.67 → 50.14 | 124.3 → 55.6 |
| 93 STLs, zero normals | 129.82 → 113.14 | 78.32 → 58.51 | 78.4 → 56.2 |
| Exported STL | 120.33 → 100.62 | 60.19 → 50.95 | 136.3 → 55.7 |
| Exported STL split into 93 parts | 165.54 → 113.28 | 94.27 → 60.57 | 142.3 → 57.6 |
| STL, deliberately conflicting normals | 121.81 → 98.58 | 58.12 → 50.69 | 136.2 → 55.6 |
| Two-color 3MF | 996.70 → 701.34 | 744.06 → 644.64 | 159.6 → 130.5 |
| 3MF with 32 component files | 2,784.35 → 307.22 | 459.23 → 250.10 | 70.4 → 61.2 |

The authored input came from the original scan exporter. The last STL case uses alternating +Y and −Z normals independent of winding. The colored 3MF and conflicting-normal pictures differed by at most one channel step. Four pairs of the original helper against itself (`control`) also showed one-step 3MF variation. All other CLI PNGs matched byte for byte.

The exporter writes zero normals on zero-area faces. In a follow-up comparison (`followup`, `03ecd411` to `3389ac53`, five pairs), we collapsed the first, middle and last triangles of the exported file. Its gallery picture took 125.25 → 101.00 ms, 64.16 → 53.52 ms CPU and 136.8 → 56.0 MiB peak RSS. A zero normal on a visible facet among authored faces still sends the whole file to Model I/O, as do oversized authored meshes. These synthetic examples do not establish how often a real scan qualifies.

The same run repeated the other authored cases, the large zero-normal STL and both 3MF packages, with at most one channel step of difference. With the updated extractor read and failure handling, the 32-component picture took 2,703.94 → 318.24 ms (8.5×) and the two-color 3MF 1,005.19 → 705.06 ms. A short `smoke` pair repeated the immediate-release and touching checks after separating live-load errors from still-picture failures.

The 900 × 900 scan overview took 177.63 → 173.71 ms with peak RSS 202.9 → 190.4 MiB. For 48 concurrent thumbnail requests across 24 files, duplicate decoding fell from 48 to 24 images. Wall time was 0.499 → 0.353 ms per request, CPU 4.67 → 2.08 ms and peak footprint 43.8 → 28.2 MiB. With 24 unique requests, wall time was 2.70 → 2.80 ms, CPU 5.94 → 4.98 ms and peak footprint 36.2 → 25.3 MiB.

## Workloads and counters

All files are synthetic. The benchmark runs native release code offscreen on an Apple M4 Pro. It leaves the installed app, real projects and printers alone. The two revisions take turns going first. Other jobs could occupy the Mac’s second build slot, and the system managed clock frequencies. Each case uses a fresh process with the same temporary home directory for both builds. “First” includes the stage’s initial mesh and poster work. It excludes app launch and does not flush system caches.

- The stage loads a 204,800-face wavy STL, 93 colored STL tiles totaling 190,464 faces, a 51,200-face textured USDZ, or the large STL with two copies of that USDZ placed by seat matrices. The benchmark renders a 768 × 768 sRGB still, drops the model and requests the same still in a new view 12 times, explicitly loads the mesh for interaction, then requests 12 new poses. It checks returned dimensions and image identity on every revisit. A simple uncover that keeps the same view and its still was already a fast path.
- Orbit uses the app's own mesh, camera, lights and scene in [RealityRenderer](https://developer.apple.com/documentation/realitykit/realityrenderer). After one unmeasured first frame it submits and awaits 120 rotating frames. This measures an offscreen turn at fixed resolution. It excludes SwiftUI, the window compositor, gestures, display refresh limits and device input latency. A separate one-second sample follows model release. In the sustained run, a second sample covers ten seconds. Weak references track the displayed clone and its first mesh-owning entity. Neither proves that GPU memory has been returned to the system.
- The companion draws 720 × 720 gallery pictures of the large STL, 93 tiles or a two-color 204,800-triangle 3MF. Another 3MF uses 32 component model files with 65,536 triangles total. Its scan overview draws a 204,800-face USD at 900 × 900. Both use the production [SceneKit snapshot](https://developer.apple.com/documentation/scenekit/scnrenderer/snapshot(attime:with:antialiasingmode:)) with 4× multisampling. Separate process runs include launching the actual `mac-reconstruct picture` binary and waiting for exit. The sidebar cases concurrently request the same 24 PNGs either once or twice at 256 pixels.
- The comparison reads every pixel of the first and last requested poses, final orbit and zoom frames, and each helper output into matching sRGB buffers. It checks for visible content and an unclipped transparent border on the full RealityKit views. Zoom intentionally fills the frame. It checks the number of completed poster submissions in the media trace. It also compares the CLI’s PNG bytes and decodes them outside the timed process. Each job records its largest absolute eight-bit channel difference and fails above one. The `exact` column indicates identical RGBA for stage and helper runs and identical PNG bytes for CLI runs.
- The separate instrumented passes use [Metal event actions](https://developer.apple.com/documentation/realitykit/realityrenderer/metaleventaction) to place the RealityKit render between two four-byte blits on another GPU queue. One full turn uses normal framing. The second moves the camera to 35% of its original distance to exercise culling. The markers-only control omits the render and events. [GPU end time](https://developer.apple.com/documentation/metal/mtlcommandbuffer/gpuendtime) minus [start time](https://developer.apple.com/documentation/metal/mtlcommandbuffer/gpustarttime) includes handoffs, stalls and any remaining CPU submission latency. The two-blit control medians ranged from 0.003 to 0.016 ms per frame. The intervals include that overhead. This cannot isolate shader time, GPU utilization or energy. An initial attempt to use a process GPU counter returned zero on this machine even during a draw.
- The CSV combines runs by adding a `series` column and stores phase totals. Divide elapsed, CPU and GPU milliseconds by `count` for a request or a frame. Each table shows the median across runs for each revision separately. CPU time comes from `getrusage` including reaped subprocesses. Physical footprint and lifetime peak come from `TASK_VM_INFO`. [Metal allocated bytes](https://developer.apple.com/documentation/metal/mtldevice/currentallocatedsize) and file descriptors are end-of-phase snapshots. CLI rows use `wait4` including process peak resident bytes. Blank fields mean that counter is unavailable. The final idle row holds work counts for the entire run. Neither physical footprint nor RSS can be added to Metal bytes, since the measurements overlap.

### Preview framing on December 12

The pixel comparisons above cover the packing and renderer changes. The later #657 fix intentionally changes printed-part previews. It centres the visible outline and favours the broad face of a thin part. A small fill light keeps dark plastic visible on the same dark background. The camera reads the existing vertex buffer and the outline comes from the one snapshot already drawn. Photos and textured scans keep their existing picture keys.

For the same black guitar pick, seven alternating release pairs after warm-up at 900 pixels compared the helper at `c1fdf96a` with this change. The medians were 91.9 and 90.4 ms, with peak physical footprints of 210.4 and 210.1 MiB. That difference is too small to claim a speedup. With the merged STL in a separate 768-pixel RealityKit still, the fraction of pixels with alpha above 200 rose from 6.4% to 18.7%. The release tests check outline, contrast and framing for flat, vertical and tilted sheets, disjoint objects and offset shapes.

## Reproduce

From the repo root, supply a fresh temporary directory for the two builds. The baseline archive contains only the source files needed by this harness. Its adapter mirrors the old Mac stage's still task for a newly created view. The updated stage calls the same implementation as the app. No build is installed.

```sh
work=$(mktemp -d /tmp/counterpart-gpu.XXXXXXXX)
mkdir "$work/baseline"
git archive 03ecd4118397024cc49c8b1eaab7d42d18e0a7a9 \
  apps/mac/App/{ModelStage,ModelMesh,Files}.swift packages/CounterpartKit tools/mac-reconstruct \
  | tar -x -C "$work/baseline"
python3 scripts/lane.py --label "Mac GPU before" -- bash apps/mac/Benchmarks/build-gpu.sh "$work/before" "$work/baseline"
python3 scripts/lane.py --label "Mac GPU after" -- bash apps/mac/Benchmarks/build-gpu.sh "$work/after"
python3 scripts/lane.py --label "Mac GPU paired" -- python3 -B apps/mac/Benchmarks/gpu.py \
  "$work/before/gpu" "$work/after/gpu" --jobs stage parts scan together > "$work/stage.csv"
python3 scripts/lane.py --label "Mac gallery paired" -- python3 -B apps/mac/Benchmarks/gpu.py \
  "$work/before/gpu" "$work/after/gpu" --jobs cli-authored cli-authored-gallery cli-authored-directions \
  cli-components cli-stl cli-gallery cli-3mf stl gallery 3mf overview thumbnails > "$work/helpers.csv"
python3 scripts/lane.py --label "Mac GPU sustained" -- python3 -B apps/mac/Benchmarks/gpu.py \
  "$work/before/gpu" "$work/after/gpu" --jobs parts --frames 600 --iterations 60 --rounds 1 > "$work/sustained.csv"
```

The default job list includes both the touching and immediate-release controls. For a complete default run, allow extra lane time with `--max-minutes 20`. The follow-up used `--jobs cli-authored-degenerate cli-authored cli-authored-directions cli-authored-gallery cli-stl cli-3mf cli-components`. The smoke pair used `--jobs touching lifetime --frames 120 --iterations 2 --rounds 1`.

For the other runs use `--jobs scan together stage parts --frames 900 --iterations 1`, `--jobs touching --frames 300 --iterations 1 --rounds 3` or `--jobs lifetime --rounds 3`. Run the two-color 3MF control with the original executable in both positions and `--jobs cli-3mf 3mf --rounds 4`. The grouping experiment used the Mac stage files before and after `883bd9ad`, with the same shared kit at `b5c97a9d` and `--jobs parts --frames 240 --rounds 3`. Remove only the disposable build folder once the results have been saved.

## Focused checks

All 84 hostless Mac project, thumbnail and stage tests, 20 shared ModelPoster tests and 62 release reconstruction tests passed. The tests cover visibility changes during a draw, cancellation of queued and in-flight decodes, cache invalidation, assembly failures, materials, bounds, empty geometry, renderer lifetime, implicit triangle counts, authored normal directions, budgets, malformed input and extractor failures. The app window, live projects, printer jobs and the distribution build were outside this test run.


The iPhone gallery loads the same pick as a two-colour 3MF. Its letters and body have separate meshes, unlike the single merged STL in the benchmark. The first version of the fix still showed the edge in the actual gallery. The iPhone simulator now shows the yellow lettering on the dark face at the largest text size. `testFlatTwoColourPrintTurnsAsOneWithoutMovingItsLettering` checks the angle and centre of the packed model against this case. The camera changes only the displayed copy. An assembly with a seated scan keeps its original pose.
