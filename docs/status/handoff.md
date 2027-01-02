# Handoff: Counterpart

Updated in place; git history keeps older snapshots. Build/deploy commands live in [`operations.md`](../operations.md); architecture and paths live in [`infrastructure.md`](../infrastructure.md); open work lives in GitHub Issues (overview pinned in [#610](https://github.com/DMontgomery40/scan-to-make/issues/610)).

## Current release (2027-01-01): `v2.0-beta.15`

- **Release:** [`v2.0-beta.15`](https://github.com/DMontgomery40/scan-to-make/releases/tag/v2.0-beta.15) from clean `main` `f6ca783b72f5` (PRs #957, #958, #959, #961):
  - **Mac:** `2.0 (202701020203)`, Developer ID notarized (`5a250de1-a60e-4e22-bdba-f0a0532df2fc`), stapled, Sparkle `appcast.xml` signed and published (`79.24 MB` ZIP). Includes automatic `SMAppService` self-heal after updates (#961). Archive saved in `/Volumes/Spillover/counterpart-release-archives/Counterpart-mac-2.0-202701020203.xcarchive`.
  - **iOS / iPadOS:** TestFlight `2.0 (15)` uploaded to App Store Connect. Archive saved in `/Volumes/Spillover/counterpart-release-archives/ios-2.0-15-testflight.xcarchive`.
  - **Android:** `Counterpart-android.apk` (`versionName 2.0`, `versionCode 11`, signed with the release key).
  - **Linux:** `Counterpart-linux-amd64.deb` (`81.65 MB`) and `Counterpart-linux-x86_64.AppImage` (`159.78 MB`) built on `agents-136` with bundled Python 3.12.16 + LightUSD.
  - **Printer MCPs:** [`bambu-printer-mcp` `v1.1.152`](https://github.com/DMontgomery40/bambu-printer-mcp/releases/tag/v1.1.152) (with `bambu-printer-mcp.mcpb`) and [`mcp-3D-printer-server` `v1.2.120`](https://github.com/DMontgomery40/mcp-3D-printer-server/releases/tag/v1.2.120) on npm.
- **What changed:** adds the CAD engine's **Studio Showcase & Exploded "Inside" View** across both MCPs, the companion, and all five clients; unified **Projects · Printers · Materials · Settings** app navigation and scoped Settings; and per-send **Reasoning level** selection plus phone-side Anthropic/OpenAI/OpenRouter API key setup.
- **Verification scope:**
  - Mac app notarized/stapled and installed to `/Applications/Counterpart.app`; iOS IPA verified, uploaded to App Store Connect, and installed on physical iPhone; Android APK signed and Linux `.deb`/`.AppImage` passed `verify-packages.sh`; studio hero and exploded Inside renders visually verified; full CI passed across all three repositories.
  - Not done with this build: a physical print.
- **Open tracked items:** #915/#916 (Forester v2), #918 (site copy authorship policy).
