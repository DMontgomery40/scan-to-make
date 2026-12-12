# Mac resource and lifetime measurements · #894 and #876

Measured on Apple silicon, macOS 27.2 (26B123), Node 22.22.0, release Swift. The first study compares train `3d3aa5c4` with `58d8bcc5`. All data, sockets, logins, monitors and helper trees are disposable fixtures. No running app, registered agent, Keychain credential, LAN service, live printer or cloud account participates.

The [Mac GPU comparison](GPU.md) measures the real offscreen stage, gallery renderer, interaction, release and thumbnail decoding separately.

## Integrated app results

After the first refresh study, the app also reused gallery checks and raised its snapshot limit to 512 small records, still capped at 8 MiB of source data. [The integrated results](gallery-refresh.csv) compare the same `3d3aa5c4` baseline to `8f4d15c8`. The 80-project figures are medians from five pairs with alternating order. Each warm phase contains 12 reads. CPU sums Node and Swift milliseconds per read. The full study includes 226 rows.

| 80 projects | Elapsed ms | Speedup | CPU ms | CPU reduction factor |
| --- | ---: | ---: | ---: | ---: |
| First list after recovery | 26.38 → 17.10 | 1.54× | 72.16 → 51.80 | 1.39× |
| Visible window, unchanged | 19.93 → 1.49 | 13.35× | 68.75 → 2.69 | 25.55× |
| Relay | 18.35 → 0.95 | 19.35× | 62.65 → 1.96 | 31.96× |
| One persisted change | 19.92 → 2.84 | 7.01× | 65.22 → 6.41 | 10.18× |
| Live monitor | 19.49 → 1.94 | 10.02× | 63.83 → 3.39 | 18.80× |

Visible refreshes issued 960 file operations across 12 reads, down from 14,076. Cold reads still did more file work, 1,328 operations compared with 1,173. In one 300-project pair an unchanged read went from 70.16 to 5.17 ms, with CPU falling from 226.55 to 12.16 ms. A separate 300-project run with Node garbage collection forced after each hidden interval ended with 28.0 → 36.9 MiB of live heap and 278.7 → 149.8 MiB resident. The cache retains more live data. RSS is sensitive to allocator behavior and timing. The sample does not establish a general memory or energy reduction factor.

## First study

**The 5–10× speed target holds for several recurring reads.** The measurements fall short of a 15× CPU or memory reduction. Reducing object.json reads by more than 15× on some workloads did not reduce the remaining work by the same factor.

Medians of five paired runs, 12 reads per warm phase. Each column gives before → after in milliseconds, with the reduction factor. [Per-run samples](refresh.csv) include cold reads and the larger single-run checks.

| Library | Operation | Wall ms | CPU ms |
| --- | --- | ---: | ---: |
| 80 projects | Recover | 37.71 → 9.24 (4.1×) | 43.83 → 14.91 (2.9×) |
| 80 projects | First read | 26.52 → 16.20 (1.6×) | 71.87 → 52.06 (1.4×) |
| 80 projects | Unchanged window | 20.78 → 3.41 (6.1×) | 70.40 → 12.85 (5.5×) |
| 80 projects | Relay list | 18.75 → 2.28 (8.2×) | 63.59 → 11.84 (5.4×) |
| 80 projects | Persist one update | 20.24 → 4.95 (4.1×) | 64.58 → 14.42 (4.5×) |
| 80 projects | Live monitor | 19.75 → 3.69 (5.4×) | 64.57 → 12.39 (5.2×) |
| 80 projects | Steady after updates | 19.95 → 3.11 (6.4×) | 63.88 → 11.48 (5.6×) |
| 80 projects | Quiet wait | 1002.81 → 1002.42 (1.0×) | 3.32 → 2.01 (1.7×) |
| 8 long histories | Recover | 33.87 → 9.40 (3.6×) | 39.30 → 11.56 (3.4×) |
| 8 long histories | First read | 24.87 → 9.09 (2.7×) | 52.10 → 17.46 (3.0×) |
| 8 long histories | Unchanged window | 17.09 → 1.41 (12.2×) | 48.10 → 4.96 (9.7×) |
| 8 long histories | Relay list | 15.61 → 0.85 (18.4×) | 47.76 → 4.09 (11.7×) |
| 8 long histories | Persist one update | 18.55 → 5.35 (3.5×) | 48.48 → 8.24 (5.9×) |
| 8 long histories | Live monitor | 17.00 → 1.50 (11.4×) | 48.27 → 4.83 (10.0×) |
| 8 long histories | Steady after updates | 16.69 → 1.07 (15.6×) | 48.03 → 4.36 (11.0×) |
| 8 long histories | Quiet wait | 1003.01 → 1002.31 (1.0×) | 3.70 → 1.72 (2.2×) |

- The 80-project unchanged phase went from 4,800 object.json reads, 960 rows and 24 window change notifications to zero of each. It still issued 24 control requests. Persisting one update per read took 24 object.json reads instead of 4,812. First-read stat/lstat calls increased from 773 to 1,328 with gallery cleanup and file verification.
- In one 300-project check beyond the 256-record cache limit, unchanged reads took 68.86 → 12.76 ms wall and 221.52 → 41.76 ms CPU. The last sample showed 268 → 162 MiB Node RSS and 27.9 → 26.5 MiB Swift peak RSS. In the first idle second CPU increased from 3.88 to 13.96 ms. A separate ten-wait GC trace found 2.56 → 1.88 ms median CPU per wait but 91 → 109 ms total including compaction. Both issued one event wait per second and zero project reads. After compaction, Node held 109 → 119 MiB RSS. The cache trades some idle memory for lower active CPU, with a limit of 8 MiB of source records and 1 MiB per record.
- A separate 500-refresh burst (100 reads per warm phase, unsettled between reads) retained the same active handle types after each drain and left no lock, socket or partial thumbnail at teardown. End RSS was 273 → 142 MiB for Node and peak RSS 20.1 → 18.9 MiB for Swift. Longer sessions remain unmeasured.
- Seven agent cycles gave median startup 199 → 185 ms, lifetime CPU 248 → 233 ms and stop 18 → 19 ms. With one Node process instead of two, open descriptors went from 28 to 15 and summed physical footprint from 87.9 to 77.4 MiB. Both had zero median interrupt wakeups in the one-second idle sample.
- Five alternating release runs of `mac-reconstruct stl` on the same generated 204,800-triangle USD mesh took 147 → 111 ms wall, 162 → 126 ms CPU and 173.5 → 151.6 MiB peak RSS. All ten STLs matched SHA-256 `a4f920be0589649b083dba3bf86511a696d450f2105880f3f914f40c7a3f8ef4`.

## What the measurements include

- The real `ObjectsModel.refresh()` and relay list/apply paths use ControlKit, a Unix socket, the control dispatcher and ObjectService. Each run seeds 80 projects with six passes of 20 activity records each, or eight projects with 18 passes of 175 records each. Each includes a sealed version. One project has eight versions and 93 part meshes. Fixture files stand in for model bytes and pre-existing thumbnails. Cached records are invalidated by file identity, size or timestamp changes. The local list cursor covers each projected row in order, so restarts or missed deltas fall back to a full list. The list benchmark exercises picture validation and scheduling. The [render benchmark](GPU.md) covers drawing and readback. Every read checks the project count, changed title and monitor percentage.
- Recovery covers version migration with a 20,000-line history file, interrupted-work recovery and resume on an upgraded library. Cold is the first Mac model read after recovery. Neither measures desktop launch. Busy includes one persisted update per read. Monitor changes one in-memory report without a write. Hidden measures a quiet one-second event wait with window polling stopped. It excludes CloudKit and notifications.
- Wall time stops at the Swift reply. CPU adds Swift process clock and Node process CPU, including queued work, socket fixture and counters. Both galleries settle between reads except in the separate burst. `reads` counts object.json readFile/open calls. `stats` counts stat/lstat calls, excluding descriptor stats. RSS includes fixture setup and garbage collection. The Swift peak is cumulative. Handle counts come from Node active resources. In the CSV, `changes` is the mean number of Swift change notifications per read. The other work counts cover the whole phase. `library`, `deep`, `library300` and `long` label the regular, long-history, over-cache and burst runs. These measures cannot establish whole-app battery use or frame rate.
- The agent benchmark starts the real bootstrap, imports the local control service graph and opens an isolated socket with a dummy handler. It times readiness and graceful termination on the same private state folder. It measures the Node processes only. The signed supervisor remains responsible for the background service. Closing the foreground window does not stop it.
- Cleanup tests cover cancellation, failed startup, owner loss before approval and during import, normal and failed exits with inherited pipes, readiness shutdown, reconstruction scratch, gallery interruption and failed saves. Only private worker groups are reaped. Shared printer sessions keep their existing close path. Tests include restart of a dispatched print monitor. A process that leaves its group and a simultaneous forced kill of all supervisors remain outside this guarantee.

## Focused checks

- 120 hostless Mac tests (ObjectsModel, EventRelay, PublishedModel and FileImages), 69 ControlKit tests, 54 release reconstruction tests, 21 agent fixtures and two compiled model-worker tests passed.
- Overlapping companion suites passed 331 control and monitoring checks, 175 project, gallery and worker checks, and 148 scan and worker checks. One Linux-only check skipped. The 11 process fixtures passed again after removing their fallback signal to PIDs read from a fixture file.

## Reproduce

Use the same benchmark directory with each revision, keeping separate absolute scratch paths and binaries. From a prepared repo root, build the companion as in CI. The baseline predates this directory, so use this copy of the harness with the baseline's app sources. Run revisions in alternating order, five times per library. One invocation prints JSON lines with per-phase mean milliseconds and total work counts.

```sh
work=$(mktemp -d /tmp/counterpart-bench.XXXXXXXX)
for package in packages/contracts services/project services/printer-handoff services/companion; do
  npm ci --prefix "$package" --ignore-scripts --no-audit --no-fund
done
npm run build --prefix services/companion
python3 scripts/lane.py --label "Mac model benchmark" -- bash apps/mac/Benchmarks/build.sh "$work"
python3 scripts/lane.py --label "STL export benchmark" -- swift build --package-path tools/mac-reconstruct --scratch-path "$work/tool" -c release --product mac-reconstruct -j 4
node apps/mac/Benchmarks/list.mjs "$work/refresh" services/companion/dist 80 12 6 20
node apps/mac/Benchmarks/list.mjs "$work/refresh" services/companion/dist 8 12 18 175
node apps/mac/Benchmarks/list.mjs "$work/refresh" services/companion/dist 300 6
node --trace-gc apps/mac/Benchmarks/list.mjs "$work/refresh" services/companion/dist 300 6 6 20 --idle
node apps/mac/Benchmarks/list.mjs "$work/refresh" services/companion/dist 80 100 6 20 --burst
python3 apps/mac/Benchmarks/agent.py apps/mac/Resources/agent.mjs services/companion/dist --cycles 7
python3 apps/mac/Benchmarks/mesh.py "$before/tool/release/mac-reconstruct" "$work/tool/release/mac-reconstruct"
```

Here `before` is the baseline scratch path. Remove the two disposable build directories and any newly created dependencies after comparison. Run the failure fixtures with `node --test apps/mac/Tests/runtime.test.mjs` and `node scripts/test-with-temp-guard.mjs services/companion/tests/{mac-processes,objects-pictures,objects-control,objects-store}.test.mjs`.

Apple references cover [SwiftUI performance](https://developer.apple.com/documentation/xcode/understanding-and-improving-swiftui-performance), [Process pipe ownership](https://developer.apple.com/documentation/foundation/process/standardinput), [Model I/O index buffers](https://developer.apple.com/documentation/modelio/mdlsubmesh/indexbuffer) and [raw buffer writes](https://developer.apple.com/documentation/swift/unsafemutablerawbufferpointer/storebytes%28of%3Atobyteoffset%3Aas%3A%29).
