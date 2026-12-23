# Infrastructure map: Counterpart

Reference for repositories, fleet hosts, bundle identifiers, ports, and local state paths. Build/deploy commands live in [`operations.md`](operations.md); current release status lives in [`status/handoff.md`](status/handoff.md).

## Hosts & devices

| Host / device | Role & key facts |
|---|---|
| **Mac mini** | macOS/iOS build, signing, notarization, simulator, and physical device host (`Xcode` / Swift / Wrangler login). Install checkout: `~/fleet/scan-to-make`; scratch checkouts: `~/fleet/stm-lane-a`, `~/fleet/stm-lane-b`. |
| **agents-171** | Linux x86_64 CI fan-out host for `ci_local.py` (`CI_LOCAL_LINUX_HOSTS=agents-171`). |
| **agents-136** | Linux x86_64 host with Node, Python, OpenJDK 17, Android SDK (`/home/david/Android/Sdk`), and Linux `.deb`/AppImage packaging. |
| **agents-173** | Linux x86_64 host with Android SDK (leave out of `CI_LOCAL_LINUX_HOSTS`). |
| **Physical iPhone / iPad** | Both can share the same display name; always match target devices by UDID via `xcrun devicectl list devices`. |

## Product & runtime architecture

| Layer | Details |
|---|---|
| **iPhone / iPad / iPhone Duo** | SwiftUI in `apps/mobile/ios/ScanToMake*` (`project.yml` → `ScanToMake.xcodeproj`). Bundles: `com.scantomake`, `com.scantomake.widgets`, `com.scantomake.notifications`, `com.scantomake.guidedobjectcapture`. Keychain service `org.scantomake.companion.v1` (`current`, `installation`) preserves pairing across upgrades. |
| **Object Capture** | Fork of Apple's `GuidedCaptureSample` in `apps/mobile/modules/object-capture/GuidedCaptureSample`; host glue in `apps/mobile/modules/object-capture/ios/`. |
| **Mac app + companion** | SwiftUI Mac app in `apps/mac` (`com.scantomake.mac$(STM_VARIANT)`). `prepare-payload.sh` embeds the companion under `Contents/Resources/Payload`. Companion LaunchAgent: `com.scantomake.mac<variant>.companion`. |
| **Companion service** | TypeScript Node package `@scan-to-make/companion` in `services/companion` (build order: `packages/contracts` → `services/project` & `services/printer-handoff` → `services/companion`). Loopback port `9077` (`19077` test variant; override via `SCAN_TO_MAKE_GENERATION_PORT`). |
| **Shared contracts** | `packages/contracts` (Zod), `services/project` (filesystem store), `packages/CounterpartKit` (shared Swift models/pairing/client). Wire specs in `docs/protocols/`. |
| **Printer backend seam** | `services/printer-handoff` relays MCP tools & elicitations to [bambu-printer-mcp](https://github.com/DMontgomery40/bambu-printer-mcp) and [mcp-3D-printer-server](https://github.com/DMontgomery40/mcp-3D-printer-server). Contract checked by `services/companion/tests/mcp-contract.test.mjs`. |
| **Geometry & capture tools** | `tools/mac-reconstruct` (Swift PhotogrammetrySession), `capture-mesh-convert`, `capture-pipeline`, `scan-repair`, `scan-correct`, `capture-fit-eval`, `linux-reconstruct`, `linux-host`, `licence-audit`, `tailscale`. |
| **Android** | Kotlin/Jetpack Compose in `android/` (minSdk 26 / target 35, JDK 17). `pairing/`, `net/`, `api/` mirror `packages/CounterpartKit`. |
| **Linux** | Tauri 2 + React/TS/Three.js in `apps/linux` (`src-tauri` + `tools/linux-host`). Run `prepare-frontend.sh` before TS build; package with `apps/linux/scripts/bundle.sh`. |
| **Cloud & distribution** | Site: Cloudflare Worker `counterpart-site` (`counterpart.dtmont.com`, from `site/`). Live Activity relay: `counterpart-relay` (`counterpart.dtmont.com/relay/*`, Durable Object `RelayLimiter`; sandbox `counterpart-relay-sandbox`). App Store Connect app "Counterpart 3D" (Apple ID `6830483457`, team `X7F5F9LR24`, CloudKit `iCloud.com.scantomake.counterpart`). |
| **Not deployed** | `docs/hosted-service.md` (Modal + R2) is design-only; no hosted cleanup backend is deployed. |

## Local state, ports & secrets

- **Mac app state root:** `~/Library/Application Support/Scan to Make/` (`events.ndjson`, `capture/objects/<id>/object.json`, `printers/profiles.json`, `printers/overrides.json`, `auth/control.sock`, `companion.env`). Preserve `auth`, `tls`, pairing, and printer profiles across installs.
- **Phone capture storage:** App container `Documents/NativeCaptures/<run>/`.
- **Pairing & auth:** One-time 5-minute `scantomake://pair` links with TLS cert/SPKI pinning; LAN binds explicit private IPv4 on port `9077`; nearby pairing uses Bonjour `_scantomake._tcp`; Tailscale uses private Serve to loopback only (never Funnel).
- **Ports & processes:** Companion `9077` (`19077` test), Blender MCP bridge `127.0.0.1:9876`, FULU in Colima profile `bambu-fulu` stored at `/Volumes/Spillover/bambu-printer-mcp-testing/colima/` (never delete or relocate).
- **Secrets (locations only — never commit or print values):** iPhone Keychain (`org.scantomake.companion.v1`), Mac Keychain (`com.scantomake.model-access`), `companion.env` (0600), Cloudflare Worker secrets (`APNS_KEY_P8`, `APNS_KEY_ID`, `TEAM_ID`), Jev keys (`~/.config/jev/env` or env vars).
- **Mac build lane & temp cleanup:** `scripts/lane.py` coordinates `~/.stm-ios.lock` and `~/.stm-ios-2.lock`. `com.scantomake.gate-temp-cleanup` clears idle `$TMPDIR/stm-ci-local-*` folders and thins Time Machine snapshots under 20 GiB free.
- **Evidence & release archives:** Local build receipts in `~/scan-to-make-work/`; permanent shipped Xcode release archives in `/Volumes/Spillover/counterpart-release-archives/`.
