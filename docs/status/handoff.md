# Handoff: Counterpart

Updated in place; git history keeps older snapshots. Build/deploy commands live in [`operations.md`](../operations.md); architecture and paths live in [`infrastructure.md`](../infrastructure.md); open work lives in GitHub Issues (overview pinned in [#610](https://github.com/DMontgomery40/scan-to-make/issues/610)).

## Current release (2026-12-28): `v2.0-beta.11`

- **Release:** [`v2.0-beta.11`](https://github.com/DMontgomery40/scan-to-make/releases/tag/v2.0-beta.11) from clean `main` `b55752e8af5d` (PRs #919, #926, #944, #945, #946, #947):
  - **Mac:** `2.0 (202612280553)`, Developer ID notarized (`88ec114e-547f-4a76-8f15-926646791114`), stapled, Sparkle `appcast.xml` signed and published. Not installed by the release work: David's `/Applications/Counterpart.app` was still development build `202612280218`.
  - **iOS / iPadOS:** TestFlight `2.0 (11)` (ASC build ID `53e5213f-0d46-48f6-9b7b-c5f62e97f415`), `VALID`, internal `Counterpart Team` ready; external `Counterpart Public Beta` submission needs one click in App Store Connect UI (ASC API key gets 403 on external group writes).
  - **Android:** `Counterpart-android.apk` (`versionName 2.0`, `versionCode 7`, 336 debug unit tests + lint, signed with the release key).
  - **Linux:** `Counterpart-linux-amd64.deb` and `Counterpart-linux-x86_64.AppImage` built on `agents-136`.
  - **Printer MCPs:** [`bambu-printer-mcp` `v1.1.141`](https://github.com/DMontgomery40/bambu-printer-mcp/releases/tag/v1.1.141) and [`mcp-3D-printer-server` `v1.2.113`](https://github.com/DMontgomery40/mcp-3D-printer-server/releases/tag/v1.2.113) on npm.
- **How it ships now:** the companion and both MCPs are bundled at release time, and scans are read with LightUSD instead of OpenUSD. A dependency security fix therefore reaches MCP users only through a new MCP release.
- **Verification scope:**
  - On the signed Mac app: 13 real scans (up to 201 MB) gave the same files as the previous converter; scans uploaded over the paired connection imported on a fresh setup and on one with migrated settings; a copy of Beta 10 updated itself to this build.
  - Swift package tests passed on the release commit. Nobody has clicked through the Mac app's windows in this exact build.
  - Not done with this build: a physical print, a paired phone, Android or Linux on a device, make-printable end to end (it needs a configured Blender MCP server with Blender open), and any idle CPU measurement.
  - If the companion's login item is switched off in System Settings, the Mac app notices at the next restart, settings change or retry, not immediately.
- **Open tracked items:** #915/#916 (Forester v2), #918 (site copy: the owner does not want Opus writing it).
