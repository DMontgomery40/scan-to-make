# Handoff: Counterpart

Updated in place; git history keeps older snapshots. Build/deploy commands live in [`operations.md`](../operations.md); architecture and paths live in [`infrastructure.md`](../infrastructure.md); open work lives in GitHub Issues (overview pinned in [#610](https://github.com/DMontgomery40/scan-to-make/issues/610)).

## Current release (2026-12-28): `v2.0-beta.12`

- **Release:** [`v2.0-beta.12`](https://github.com/DMontgomery40/scan-to-make/releases/tag/v2.0-beta.12) from clean `main` `53ca8f5eff50` (PRs #949, #950):
  - **Mac:** `2.0 (202612281700)`, Developer ID notarized (`e2c91ab6-5d00-43d9-9065-dbbd28039440`), stapled, Sparkle `appcast.xml` signed and published. Not installed by the release work: David's `/Applications/Counterpart.app` was still development build `202612280218`.
  - **iOS / iPadOS:** TestFlight `2.0 (12)` (ASC build ID `09622f15-5bf7-4095-bbc3-1ef819de953d`), `VALID`, internal `Counterpart Team` ready; external `Counterpart Public Beta` submission needs one click in App Store Connect UI (ASC API key gets 403 on external group writes).
  - **Android:** `Counterpart-android.apk` (`versionName 2.0`, `versionCode 8`, 337 debug unit tests + lint, signed with the release key).
  - **Linux:** `Counterpart-linux-amd64.deb` and `Counterpart-linux-x86_64.AppImage` built on `agents-136`.
  - **Printer MCPs:** [`bambu-printer-mcp` `v1.1.144`](https://github.com/DMontgomery40/bambu-printer-mcp/releases/tag/v1.1.144) and [`mcp-3D-printer-server` `v1.2.115`](https://github.com/DMontgomery40/mcp-3D-printer-server/releases/tag/v1.2.115) on npm.
- **What changed:** the MCPs' own design engine is in by default and installs itself on the first design; Take Out removes it. Scan touch-up, repair and Make Printable run on it, and the Blender path is gone from the app, the companion and the packages. Old projects made with Blender still open. Fusion stays optional.
- **Verification scope:**
  - On the signed Mac app: a copy of Beta 11 updated itself to this build; a brand-new setup imported a real scan, downloaded the MCP, set the engine up in 26 s (501 MB), took it out and kept it out.
  - The companion's scan touch-up ran on a real photographed scan (a crochet potato) on Linux and kept a valid three-colour 3MF after 775 s. With `bambu-printer-mcp` 1.1.143 the same run made a good model that the app then threw away, because the engine took a body touching itself along an edge for an open one; 1.1.144 and 1.2.115 fix that, so older versions should be updated. The former Blender path took about 383 s on this scan.
  - Not done with this build: a physical print, a paired phone, Android or Linux on a device, most of the iPhone and iPad UI tests, and the Docker image build.
- **Open tracked items:** #915/#916 (Forester v2), #918 (site copy: the owner does not want Opus writing it).
