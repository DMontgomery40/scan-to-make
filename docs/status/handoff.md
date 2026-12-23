# Handoff: Counterpart

Updated in place; git history keeps older snapshots. Build/deploy commands live in [`operations.md`](../operations.md); architecture and paths live in [`infrastructure.md`](../infrastructure.md); open work lives in GitHub Issues (overview pinned in [#610](https://github.com/DMontgomery40/scan-to-make/issues/610)).

## Current release (2026-12-23): `v2.0-beta.10`

- **Release:** [`v2.0-beta.10`](https://github.com/DMontgomery40/scan-to-make/releases/tag/v2.0-beta.10) from clean `main` `19f9cadccfc2` (PR #910; site/appcast PR #911 at `230944eea`):
  - **Mac:** `2.0 (202612231911)`, Developer ID notarized (`3df5b0bc-b79c-4e69-8785-a579c8514394`), stapled, Sparkle `appcast.xml` signed and published; installed at `/Applications/Counterpart.app`.
  - **iOS / iPadOS:** TestFlight `2.0 (10)` (ASC build ID `84bd58e7-82d8-49d9-a940-b4ea2b48c102`), `VALID`, internal `Counterpart Team` ready; external `Counterpart Public Beta` submission needs one click in App Store Connect UI (ASC API key gets 403 on external group writes). Also installed via USB onto David's paired iPhone (`Davica3`, build `202612231927`).
  - **Android:** `Counterpart-android.apk` (`versionName 2.0`, `versionCode 6`, 242 unit tests + 0 lint errors on `agents-173`, signed via `ReleaseKey.app`).
  - **Linux:** `Counterpart-linux-amd64.deb` and `Counterpart-linux-x86_64.AppImage` built on `agents-136`.
  - **Printer MCPs:** [`bambu-printer-mcp` `v1.1.125`](https://github.com/DMontgomery40/bambu-printer-mcp/releases/tag/v1.1.125) and [`mcp-3D-printer-server` `v1.2.99`](https://github.com/DMontgomery40/mcp-3D-printer-server/releases/tag/v1.2.99) published on npm with Sigstore provenance and auto-updated inside David's Mac companion.
- **Verification scope & open items:**
  - Physical H3C (`01.01.03.00`) verified a 12-layer two-colour 0.4 mm Standard PLA print (`FINISH`) and a single-spool translucent teal PETG start on dock 5. Mixed nozzle diameters, High Flow slicing, nine-dock plates, and internal-storage fallback were verified via Bambu Studio `2.9.2.65` slices and simulated reports.
  - Android and Linux packages passed automated checks without on-device runs.
  - Open tracked items: #907 item 3 (upload retry when starting with >=20 photos), #912 (H3C missing docks repro), #913 (default printer control), #914 (H3C internal-storage helper), #915/#916 (Forester v2), #917 (CAD/physics trial), #918 (site copy).
