# Operating Counterpart

Build, test, deploy, and diagnostic reference for Counterpart. Architecture and paths are in [`infrastructure.md`](infrastructure.md); current release status is in [`status/handoff.md`](status/handoff.md).

## Safety & machine guardrails

- **Physical printers:** Never start prints autonomously or stop/pause/resume a real printer outside Counterpart. Bambu printers run their own bed checks.
- **No AI attribution:** No `Co-Authored-By` model lines or "Generated with" footers in commits, PRs, or releases (here or in both MCP repos).
- **Mac desktop:** Keep background commands and automation from stealing the active window or cursor.
- **Mac disk & FULU:** Never touch `/Volumes/Spillover/bambu-printer-mcp-testing/` or FULU's Colima profile `bambu-fulu`. Keep builds, DerivedData, and venvs on the internal disk (running binaries from external USB `/Volumes/Spillover` stalls code-signing).
- **Camera work:** Disconnect Continuity display when testing physical camera/LiDAR capture (it blacks out frames; see [`status/camera-incident-2026-11-02.md`](status/camera-incident-2026-11-02.md)).
- **Bambu Studio reference:** Local source is at `~/refs/BambuStudio` (AGPL-3.0). Reimplement observed behavior in the GPL-2.0 MCPs — never paste code.

## Local checks & gates

- **Local CI gate (on the Mac):**
  ```bash
  CI_LOCAL_LINUX_HOSTS=agents-171 /usr/local/bin/python3 scripts/ci_local.py all --changed-only --base origin/main
  python3 scripts/branch_check.py --merge <branch>
  ```
  (Hosted GitHub macOS workflows are disabled; `agents-171` runs the Linux/Android jobs. Leave `agents-173` out of `CI_LOCAL_LINUX_HOSTS`.)
- **Mac build lane:** Avoid running concurrent iOS simulators on the Mac mini (it saturates CPU/RAM). Wrap heavy Mac `xcodebuild` or simulator runs with `scripts/lane.py` (`--exclusive` for simulators; see [`../scripts/README.md`](../scripts/README.md)).
- **Trunk guard:** Release/install scripts call `scripts/trunk_guard.sh` and require a clean checkout on `origin/main`. `STM_TRUNK_OVERRIDE="<why>"` is for local debugging only.
- **Offline H3C plate check:** Build the companion, set `PRINTER_HANDOFF_BAMBU_ENTRY` to the built Bambu checkout's `dist/index.js` and `H3C_STUDIO_EXECUTABLE` to the Studio binary, then run `node --test services/companion/tests/plate-studio.test.mjs` (optionally set `H3C_CAD_TEST_DATA_DIR` for design-revision coverage).

## Building & deploying

- **Mac local Release build & install** (from clean `origin/main` on the Mac):
  ```bash
  bash apps/mac/scripts/prepare-payload.sh
  python3 scripts/lane.py --label "Mac Release build" -- \
    xcodebuild -project apps/mac/ScanToMake.xcodeproj -scheme ScanToMake \
    -configuration Release -destination 'generic/platform=macOS' \
    -derivedDataPath <out> CURRENT_PROJECT_VERSION=<yyyymmddhhmm> \
    STM_ENTITLEMENTS_SUFFIX=+CloudKit -allowProvisioningUpdates build
  ```
  Over plain SSH, keychain codesign can fail with `errSecInternalComponent`; run signing in the Mac's GUI session (`gui/$(id -u)`). After backing up `/Applications/Counterpart.app` and copying with `ditto`, restart the companion with `launchctl kickstart -k gui/$(id -u)/com.scantomake.mac.companion`.
  Developer ID notarized releases: `apps/mac/scripts/release.sh` ([`distribution.md`](distribution.md)).
- **iPhone USB install:** `apps/mobile/scripts/install-iphone.sh` (preserves data/pairing; writes receipts outside the checkout).
- **TestFlight export:** `apps/mobile/scripts/prepare-testflight.sh` ([`distribution.md`](distribution.md)).
- **Printer MCPs:** Publish reviewed releases from their repos (`bambu-printer-mcp` / `mcp-3D-printer-server`), then update via Counterpart **Settings → Printers → Update** (don't hand-copy `dist` for release builds).
- **Site (Cloudflare Worker):** Does not auto-deploy on merge. From clean `main` on the Mac:
  ```bash
  npx wrangler@4 deploy --config site/wrangler.jsonc
  ```
- **Linux package:** `apps/linux/scripts/bundle.sh` on Ubuntu 26.04 x86_64.
- **Android APK:** `./gradlew assembleDebug` in `android/` (Android SDK is on `agents-173` / `agents-136`).
- **Mac disk thinning:** If Time Machine local snapshots pin deleted gate temp space (`stm-ci-local-*`), run `tmutil thinlocalsnapshots / 40000000000 4`.

## Diagnostics & useful paths

- **Mac app state:** `~/Library/Application Support/Scan to Make/`
  - Events: `events.ndjson`
  - Projects: `capture/objects/<id>/object.json`
  - Printers: `printers/profiles.json`
  - Companion control socket: `auth/control.sock`
- **FULU trace:** `~/.config/bambu-printer-mcp/bambu-network/control-trace.log`
- **Build receipts:** `~/scan-to-make-work/` on the Mac
- **Physical iPhone (Davica3):** UDID `00008150-001A488C3642401C` (`xcrun devicectl` requires local Wi-Fi or USB; WireGuard reaches the companion LAN but not `devicectl` discovery).
