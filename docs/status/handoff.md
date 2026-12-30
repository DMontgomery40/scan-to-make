# Handoff: Counterpart

Updated in place; git history keeps older snapshots. Build/deploy commands live in [`operations.md`](../operations.md); architecture and paths live in [`infrastructure.md`](../infrastructure.md); open work lives in GitHub Issues (overview pinned in [#610](https://github.com/DMontgomery40/scan-to-make/issues/610)).

## Current release (2026-12-30): `v2.0-beta.13`

- **Release:** [`v2.0-beta.13`](https://github.com/DMontgomery40/scan-to-make/releases/tag/v2.0-beta.13) from clean `main` `231e0071aa8f` (PR #952):
  - **Mac:** `2.0 (202612300851)`, Developer ID notarized (`44474f2c-7ccf-455e-97ed-c80ce91583ea`), stapled, Sparkle `appcast.xml` signed and published (`79.03 MB` ZIP). Archive saved in `/Volumes/Spillover/counterpart-release-archives/mac-2.0-202612300851-beta13.xcarchive`.
  - **iOS / iPadOS:** TestFlight `2.0 (13)` (ASC build ID `dc3a6655-2c48-4f60-b082-9c887d3b549d`), `VALID`, `What to Test` saved, internal `Counterpart Team` ready; external `Counterpart Public Beta` submission needs one click in App Store Connect UI (ASC API key gets 403 on external group writes). Archive saved in `/Volumes/Spillover/counterpart-release-archives/ios-2.0-13-testflight.xcarchive`.
  - **Android:** `Counterpart-android.apk` (`versionName 2.0`, `versionCode 9`, debug unit tests + lint green, signed with the release key).
  - **Linux:** `Counterpart-linux-amd64.deb` (`81.64 MB`) and `Counterpart-linux-x86_64.AppImage` (`159.76 MB`) built on `agents-136` with bundled Python 3.12.16 + LightUSD.
  - **Printer MCPs:** [`bambu-printer-mcp` `v1.1.148`](https://github.com/DMontgomery40/bambu-printer-mcp/releases/tag/v1.1.148) (with `bambu-printer-mcp.mcpb`) and [`mcp-3D-printer-server` `v1.2.117`](https://github.com/DMontgomery40/mcp-3D-printer-server/releases/tag/v1.2.117) on npm.
- **What changed:** promotes Material Lab (15 optional bench protocols, installed/spare nozzles & toolheads, and in-app Engineering Q&A working even with measurements off), standalone `cad_materials` Q&A via `npx`, verified automatic assembly guides and mid-print layer pauses for enclosed magnets plus Advanced manual stops, five-pattern rigid-flex joint playbook, focused multiple-choice + write-in design questions, cached preview/slice reuse, and full engineering/physics/slicer/XML/cache audit hardening across Counterpart and both printer MCPs.
- **Verification scope:**
  - All four public `v2.0-beta.13` downloads re-fetched and matched `SHA256SUMS`; Mac app notarized/stapled and Gatekeeper verified; iOS IPA validated in App Store Connect; both MCP npm packages smoke-tested via fresh `npx` install (`tools/list` + `counterpart_self_check`); full CI and regression suites passed across all three repositories.
  - Not done with this build: a physical print, interactive on-device phone/Android/Linux walkthrough, and the Docker image build.
- **Open tracked items:** #915/#916 (Forester v2), #918 (site copy authorship policy).
