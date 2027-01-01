# Handoff: Counterpart

Updated in place; git history keeps older snapshots. Build/deploy commands live in [`operations.md`](../operations.md); architecture and paths live in [`infrastructure.md`](../infrastructure.md); open work lives in GitHub Issues (overview pinned in [#610](https://github.com/DMontgomery40/scan-to-make/issues/610)).

## Current release (2027-01-01): `v2.0-beta.14`

- **Release:** [`v2.0-beta.14`](https://github.com/DMontgomery40/scan-to-make/releases/tag/v2.0-beta.14) from clean `main` `b50f024c5b7b` (PR #955):
  - **Mac:** `2.0 (202701010902)`, Developer ID notarized (`7c69b496-fe92-44ec-b22a-710ab4b825a5`), stapled, Sparkle `appcast.xml` signed and published (`79.05 MB` ZIP). Archive saved in `/Volumes/Spillover/counterpart-release-archives/mac-2.0-202701010902-beta14.xcarchive`.
  - **iOS / iPadOS:** TestFlight `2.0 (14)` uploaded to App Store Connect. Archive saved in `/Volumes/Spillover/counterpart-release-archives/ios-2.0-14-testflight.xcarchive`.
  - **Android:** `Counterpart-android.apk` (`versionName 2.0`, `versionCode 10`, debug unit tests green, signed with the release key).
  - **Linux:** `Counterpart-linux-amd64.deb` (`81.54 MB`) and `Counterpart-linux-x86_64.AppImage` (`159.77 MB`) built on `agents-136` with bundled Python 3.12.16 + LightUSD.
  - **Printer MCPs:** [`bambu-printer-mcp` `v1.1.151`](https://github.com/DMontgomery40/bambu-printer-mcp/releases/tag/v1.1.151) (with `bambu-printer-mcp.mcpb`) and [`mcp-3D-printer-server` `v1.2.119`](https://github.com/DMontgomery40/mcp-3D-printer-server/releases/tag/v1.2.119) on npm.
- **What changed:** adds per-client **Reasoning level** selection (`Default`, `Low`, `Medium`, `High`, `Extra high`) for AI model jobs, first-class **OpenRouter** API key support on Mac and Linux, **Open Bamboo Networking (`open_bamboo_networking`)** route selection across all five clients and both printer MCPs, and 4-client What's New parity.
- **Verification scope:**
  - All four public `v2.0-beta.14` downloads re-fetched and matched `SHA256SUMS`; Mac app notarized/stapled and Gatekeeper verified; iOS IPA verified and uploaded to App Store Connect; OpenRouter connection check and structured tool-calling verified live; both MCP npm packages smoke-tested via clean install (`tools/list` + `counterpart_self_check`); full CI passed across all three repositories.
  - Not done with this build: a physical print or interactive on-device walkthrough.
- **Open tracked items:** #915/#916 (Forester v2), #918 (site copy authorship policy).
