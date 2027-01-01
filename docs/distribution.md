# External TestFlight release

The release is an iPhone IPA **and a usable Mac installation**. TestFlight does not
install the companion or the printer MCPs.
The iPhone identifiers remain `com.scantomake`, `com.scantomake.notifications`, and
`com.scantomake.widgets`; the Mac remains `com.scantomake.mac`, team `X7F5F9LR24`.

## Distribution verified January 1, 2027 (Beta 15)

- [Beta 15](https://github.com/DMontgomery40/scan-to-make/releases/tag/v2.0-beta.15) from clean `main` `dddf174c9752` carries Mac `2.0 (202701011955)` (Developer ID notarized as `702d4f06-9cf2-4bb0-abd3-85cc8be34daa`, stapled, signed Sparkle feed), Android `2.0` (`versionCode 11`, signed with the release key), and Linux x86_64 `.deb` and `.AppImage` (built on `agents-136`). Archives are stored in `/Volumes/Spillover/counterpart-release-archives/mac-2.0-202701011955-beta15.xcarchive` and `ios-2.0-15-testflight.xcarchive`.
- iOS / iPadOS `2.0 (15)` uploaded cleanly to App Store Connect for TestFlight (`Counterpart Team` and `Counterpart Public Beta`, public link `https://testflight.apple.com/join/S4tExVzp`).
- Matching printer MCPs published to npm with OIDC provenance: `bambu-printer-mcp` `1.1.152` (with `bambu-printer-mcp.mcpb` on GitHub Release `v1.1.152`) and `mcp-3d-printer-server` `1.2.120` (GitHub Release `v1.2.120`).

## Distribution verified January 1, 2027

- [Beta 14](https://github.com/DMontgomery40/scan-to-make/releases/tag/v2.0-beta.14) from clean `main` `b50f024c5b7b` carries Mac `2.0 (202701010902)` (Developer ID notarized as `7c69b496-fe92-44ec-b22a-710ab4b825a5`, stapled, signed Sparkle feed), Android `2.0` (`versionCode 10`, same release cert `15e9d0b6004a834e58129a4b615ee29e5a96c2c3225768cbe1a97aa56862c649`), and Linux x86_64 `.deb` and `.AppImage` (built on `agents-136`). All four public downloads were fetched again and match `SHA256SUMS`. Archives are stored in `/Volumes/Spillover/counterpart-release-archives/mac-2.0-202701010902-beta14.xcarchive` and `ios-2.0-14-testflight.xcarchive`.
- iOS / iPadOS `2.0 (14)` uploaded cleanly to App Store Connect for TestFlight (`Counterpart Team` and `Counterpart Public Beta`, public link `https://testflight.apple.com/join/S4tExVzp`).
- Matching printer MCPs published to npm with OIDC provenance: `bambu-printer-mcp` `1.1.151` (with `bambu-printer-mcp.mcpb` on GitHub Release `v1.1.151`) and `mcp-3d-printer-server` `1.2.119` (GitHub Release `v1.2.119`). Both installed from npm into an empty folder, started, listed their tools (including `open_bamboo_networking_status` and `counterpart_print_route`), and passed `counterpart_self_check`.

## Distribution verified December 30, 2026

- [Beta 13](https://github.com/DMontgomery40/scan-to-make/releases/tag/v2.0-beta.13) from clean `main` `231e0071aa8f` carries Mac `2.0 (202612300851)` (Developer ID notarized as `44474f2c-7ccf-455e-97ed-c80ce91583ea`, stapled, signed Sparkle feed), Android `2.0` (`versionCode 9`, same release cert `15e9d0b6004a834e58129a4b615ee29e5a96c2c3225768cbe1a97aa56862c649`), and Linux x86_64 `.deb` and `.AppImage` (built on `agents-136`). All four public downloads were fetched again and match `SHA256SUMS`. Archives are stored in `/Volumes/Spillover/counterpart-release-archives/mac-2.0-202612300851-beta13.xcarchive` and `ios-2.0-13-testflight.xcarchive`.
- App Store Connect lists Counterpart 3D `2.0 (13)` (build ID `dc3a6655-2c48-4f60-b082-9c887d3b549d`) as `VALID`, `usesNonExemptEncryption: false`, `autoNotifyEnabled: true`, `What to Test`, Beta App Description, and Review Notes updated, `internalBuildState: READY_FOR_BETA_TESTING` (`Counterpart Team`), and `externalBuildState: IN_BETA_TESTING` (`betaReviewState: APPROVED` in `Counterpart Public Beta`, public link `https://testflight.apple.com/join/S4tExVzp`).
- Matching printer MCPs published to npm with OIDC provenance: `bambu-printer-mcp` `1.1.148` (with `bambu-printer-mcp.mcpb` on GitHub Release `v1.1.148`) and `mcp-3d-printer-server` `1.2.117` (GitHub Release `v1.2.117`). Both installed from npm into an empty folder, started, listed their tools, and passed `counterpart_self_check`.

## Distribution verified December 28, 2026

- [Beta 12](https://github.com/DMontgomery40/scan-to-make/releases/tag/v2.0-beta.12) from clean `main` `53ca8f5eff50` carries Mac `2.0 (202612281700)` (Developer ID notarized as `e2c91ab6-5d00-43d9-9065-dbbd28039440`, stapled, signed Sparkle feed), Android `2.0` (`versionCode 8`, same release cert as Beta 11), and Linux x86_64 `.deb` and `.AppImage`. The public downloads were fetched again and match `SHA256SUMS`. Archives are stored in `/Volumes/Spillover/counterpart-release-archives/mac-2.0-202612281700-beta12.xcarchive` and `ios-2.0-12-testflight.xcarchive`.
- App Store Connect lists Counterpart 3D `2.0 (12)` (build ID `09622f15-5bf7-4095-bbc3-1ef819de953d`) as `VALID`, `usesNonExemptEncryption: false`, `What to Test` saved, internal testing ready, external `READY_FOR_BETA_SUBMISSION` (needs the same App Store Connect click as Beta 11).
- Matching printer MCPs: `bambu-printer-mcp` `1.1.144` (with `bambu-printer-mcp.mcpb` on GitHub Release `v1.1.144`) and `mcp-3d-printer-server` `1.2.115` (GitHub Release `v1.2.115`). Both installed from npm into an empty folder, started, listed their tools and passed `counterpart_self_check`; the first `cad_run` of each installed the engine and finished a part in 22 s on Linux.
- [Beta 11](https://github.com/DMontgomery40/scan-to-make/releases/tag/v2.0-beta.11) from clean `main` `b55752e8af5d` carries Mac `2.0 (202612280553)` (Developer ID notarized as `88ec114e-547f-4a76-8f15-926646791114`, stapled, signed Sparkle feed), Android `2.0` (`versionCode 7`, signed with cert SHA-256 `15e9d0b6004a834e58129a4b615ee29e5a96c2c3225768cbe1a97aa56862c649`), and Linux x86_64 `.deb` and `.AppImage`. The public downloads were fetched again and match `SHA256SUMS`. Archives are stored in `/Volumes/Spillover/counterpart-release-archives/mac-2.0-202612280553-beta11.xcarchive` and `ios-2.0-11-testflight.xcarchive`.
- App Store Connect lists Counterpart 3D `2.0 (11)` (build ID `53e5213f-0d46-48f6-9b7b-c5f62e97f415`) as `VALID`, `usesNonExemptEncryption: false`, `What to Test` saved, `internalBuildState: READY_FOR_BETA_TESTING` (`Counterpart Team`), and `externalBuildState: READY_FOR_BETA_SUBMISSION`. Submitting it to `Counterpart Public Beta` needs an App Manager / Admin click in App Store Connect; the API key gets 403.
- Matching printer MCPs published on npm: `bambu-printer-mcp` `1.1.141` (with `bambu-printer-mcp.mcpb` on GitHub Release `v1.1.141`) and `mcp-3d-printer-server` `1.2.113` (GitHub Release `v1.2.113`). Both installed from npm into an empty folder, started, listed their tools and passed `counterpart_self_check`.
- Sizes, Beta 10 to Beta 11: Mac download 171.8 to 78.8 MB, Mac app 616.9 to 201.6 MB, iPhone IPA 27.1 to 16.7 MB, `.deb` 131.8 to 81.6 MB, AppImage 202.5 to 159.7 MB.

## Distribution verified December 23, 2026

- [Beta 10](https://github.com/DMontgomery40/scan-to-make/releases/tag/v2.0-beta.10) from clean `main` `19f9cadccfc2` carries Mac `2.0 (202612231911)` (Developer ID notarized, stapled, signed Sparkle feed), Android `2.0` (`versionCode 6`, signed with cert SHA-256 `15e9d0b6004a834e58129a4b615ee29e5a96c2c3225768cbe1a97aa56862c649`), and Linux x86_64 `.deb` and `.AppImage`. Archives are stored in `/Volumes/Spillover/counterpart-release-archives/mac-2.0-202612231911-beta10.xcarchive` and `ios-2.0-10-testflight.xcarchive`.
- App Store Connect lists Counterpart 3D `2.0 (10)` (build ID `84bd58e7-82d8-49d9-a940-b4ea2b48c102`) as `VALID`, `usesNonExemptEncryption: false`, `autoNotifyEnabled: true`, `What to Test` saved, `internalBuildState: READY_FOR_BETA_TESTING` (`Counterpart Team`), and `externalBuildState: READY_FOR_BETA_SUBMISSION` (external `Counterpart Public Beta` group assignment requires an App Manager / Admin account in App Store Connect).
- Matching printer MCPs published on npm: `bambu-printer-mcp` `1.1.125` (with `bambu-printer-mcp.mcpb` on GitHub Release `v1.1.125`) and `mcp-3d-printer-server` `1.2.99` (GitHub Release `v1.2.99`).
- Website (`counterpart.dtmont.com`) updated with `changelog.html`, `v2.0-beta.10` download links on `index.html` and `beta.html`, and the signed `appcast.xml`.

## Distribution verified December 12, 2026

- App Store Connect lists Counterpart 3D 2.0 (8) as valid and in external beta testing. Both Counterpart Team and Counterpart Public Beta include it. The public group has the [TestFlight link](https://testflight.apple.com/join/S4tExVzp) enabled, and the build has automatic notifications enabled. Check the group’s build relationship before requesting any action from the account owner.
- [Beta 8](https://github.com/DMontgomery40/scan-to-make/releases/tag/v2.0-beta.8) carries Mac 2.0 (202611170622), Android version code 5 and the Linux packages. The Mac development install and the public update feed serve different builds.
- Neither the distribution state nor the absence of new App Store Connect feedback proves that a phone received a production push. Track the device check in #798.

## November 7, 2026 release record

- **App Store Connect:** Counterpart 3D, Apple ID **6830483457**, bundle `com.scantomake`.
  The internal group is Counterpart Team; the external group is **Counterpart Public Beta**.
  Beta description and David’s supplied private review/feedback contacts were saved earlier.
- **Latest uploaded iPhone/iPad build: 2.0 (4)**, clean main `30e3afdd`, uploaded
  November 6 at 19:50Z. Archive/export/upload receipts are in
  `~/scan-to-make-work/testflight-2.0-4/`. On November 7, the live browser showed build 2
  Approved but not notified, and build 4 Ready to Submit. Build 4 was added to Counterpart
  Public Beta with the saved What to Test and automatic tester notification; Apple then
  showed **Approved**. The group’s public link is enabled, with no tester limit or
  device/OS criteria configured, and **Tester Feedback is On**. There were 0 testers.
  A fresh tester installation is not claimed; the desktop public-link page showed Apple’s generic instructions.
- **Public link:** https://testflight.apple.com/join/S4tExVzp, configured open to anyone.
  Build 4 is approved in this group, with automatic tester notification selected on submission.
  Build 2 remains approved with Notify Testers unpressed; it was not released by this work.
  No individual email invitations are needed or were sent.
- **Matching Mac beta 6:** clean main `30e3afdd`, Developer ID signed, notarized and stapled,
  [published with Android and Linux](https://github.com/DMontgomery40/scan-to-make/releases/tag/v2.0-beta.6).
  The setup page is https://counterpart.dtmont.com/beta.html and the signed Sparkle feed is live.
  The Mac ZIP is `Counterpart-202611061933.zip`, SHA-256
  `403666f93f9bf41e9eabe028015ba89fe80147c69350993eeb2d074c6db137c2`.
  Notarization `fc7218ce-1f91-49f4-a1a9-058b0c6ae35f` was Accepted.
  Receipts: `~/scan-to-make-work/mac-beta-export-202611061933/` and `release-v2.0-beta.6/`.
- **Printer software:** Download/Update installs npm’s latest independently of the app release.
  Add the printer in the computer app first when using this matching release pair; adding a printer
  from the phone landed later on main (#392). Printer behavior belongs in the MCPs.
- **Design engine:** part of the printer MCP, installed by it. Printing an existing STL/3MF needs no AI and no engine.

**Beta scope:** get more people testing their own printers and sending logs.
Other printer models are the purpose of the beta, not an acceptance prerequisite. In-hand scanning
is **Labs** and remains unavailable in this build (`HandheldCapture.offered = false`). AR is
optional and does not block the public beta. Walk-around scan quality, production notification
delivery, and other open device checks are tracked in GitHub Issues rather than treated as accepted.

The existing distribution scripts validate the app and both extensions’ signatures, matching
versions, Production entitlements and absence of debug entitlements. Keep using clean main;
never archive a feature branch or a dirty checkout. This preparation does not replace David’s
installed apps, restart his companion, or start a physical print.

## Production services

The complete CloudKit schema was deployed and verified in Production on Nov 3 at
23:23. The development export was missing `CounterpartCommand` and
`CounterpartProject.openAsk`; both were added before deployment. The exact schema
is retained in [cloudkit-schema.ckdb](protocols/cloudkit-schema.ckdb). All five
record types are present and `CounterpartEvent.type` is Queryable. No records
were changed. Container:
`iCloud.com.scantomake.counterpart`: `CounterpartEvent`, `CounterpartProject`,
`CounterpartCommand`, `CounterpartMac`, and `CounterpartDevice`, with every field in
[the CloudKit contract](protocols/cloudkit.md). `CounterpartEvent.type` must be
Queryable. Deployment copies schema, not development records. Both clients must
use Production for same-account discovery, events and commands to meet.

The production Live Activity relay is deployed at `https://counterpart.dtmont.com/relay/v1`.
Its Production key is scoped to `com.scantomake`. The deployed random-token probe
returned `410 token_inactive` with `BadDeviceToken`, verifying APNs authentication
and connectivity for `com.scantomake.push-type.liveactivity`. The docs site remains
healthy; Sandbox deployment and installed development settings are unchanged.
Actual delivery to a TestFlight phone is still unverified; see
[relay setup](../services/relay/README.md).

**Check the Mac's saved relay settings after upgrading the phone.** David's current
Mac has a saved Sandbox relay URL. A TestFlight phone has production push tokens;
in Mac Settings → Advanced, use the verified production address
`https://counterpart.dtmont.com/relay/v1` and enable Live Activity relay. A fresh
Mac defaults to that address. The relay is on by default in a production-signed
(Developer ID, `aps-environment` production) build and off in a development-signed
one; a choice saved in Settings wins either way. Do not send production tokens
to Sandbox or development tokens to Production: the relay can deny a rejected
token for 30 days. Do not switch a working development installation early merely
to prepare a release. Validate real start/update/end delivery after the phone and
Mac have both been moved to the production environment.

## iPhone archive and local export

Use a fresh absolute output directory outside the checkout and an unused ASC build
number for version 2.0. The helper permits automatic provisioning updates; running
it may create/fetch signing assets through the signed-in Xcode account. It does
not upload, submit for review, or install on a device.

```sh
BUILD_NUMBER=42 RELEASE_DIR="$HOME/scan-to-make-work/release-42" \
  bash apps/mobile/scripts/prepare-testflight.sh
```

The helper archives Release, exports with `method=app-store-connect`, explicitly
sets CloudKit Production and `testFlightInternalTestingOnly=false`, and preserves
the chosen build number. It verifies the exported app and both extensions, their
distribution signatures, version agreement, production entitlements and absence
of debug entitlements. These checks inspect the signed output, not source plists.
They do not prove production schema or push delivery.

Upload the verified IPA through Xcode Organizer, Transporter, or authenticated
`xcrun altool`. The local `altool --help` documents `--validate-app`,
`--upload-package`, `--list-providers`, `--list-apps`, and `--build-status`.
Use the existing account or a configured keychain/API authentication path; do not
print private keys, passwords, or tokens. Do not use the Sandbox APNs key as an
App Store Connect API key. Wait for processing and inspect warnings/compliance.

## Mac artifact

Prepare `apps/mac/Payload` from the exact release source using its existing
`scripts/prepare-payload.sh` process. `apps/mac/scripts/release.sh` requires:

- `DEVELOPER_ID_APPLICATION`: installed Developer ID Application identity.
- `MAC_PROVISIONING_PROFILE`: matching Developer ID CloudKit profile name or UUID.
- `NOTARY_PROFILE`: configured notarytool Keychain profile.
- `BUILD_NUMBER`, `SPARKLE_PUBLIC_KEY`, `SPARKLE_FEED_URL`, `SPARKLE_BIN`, and
  `RELEASE_DOWNLOAD_URL`: reviewed release/update configuration.

```sh
bash apps/mac/scripts/release.sh
```

The script archives and exports with Xcode, disables base debug-entitlement injection, applies
`App+CloudKitProduction.entitlements`, pins production push and
CloudKit, validates the signed app, notarizes/staples it, checks Gatekeeper and
creates the ZIP/appcast. It does not upload them. The profile setting applies only
to the app target, not AgentKit. Verify a downloaded copy on a clean Mac, including
the Local Network permission prompt, companion startup, built-in design and scan-cleanup engine, printer
MCP discovery, update path and same-account phone pairing before sharing the link.

On a clean Mac, open the quarantined download first. The move-to-Applications notice must
appear without a Local Network request. Move the app to Applications and open it on a LAN.
Choose **Don’t Allow**. Check for an explanation below the first pairing code, in the main
window and in Settings → Phones and iPads. Use **Open Settings…**, enable Counterpart in Privacy & Security →
Local Network, and switch back. The notice should disappear without relaunching. Check
discovery again. On a second clean profile, allow access at the first prompt and check that
an offline printer alone never triggers the permission notice.

## Keep the shipped archives

Every build that ships keeps its Xcode archive, so its crash reports can be symbolicated later. That means each Mac release on the appcast and each TestFlight build uploaded. Copy its `.xcarchive` (with its dSYMs) to
`/Volumes/Spillover/counterpart-release-archives/<mac|ios>-<version>-<build>/`, next to the folder's README, as part of the release. It holds Mac betas 6–13 and TestFlight 2.0 (5)–(13). This folder is never cleaned up. Every other build folder is removed when the release is done (operations.md, "Clean up when you finish").

## Beta information and public link

Beta App Description (ready for Beta 13 / `2.0 (13)` in App Store Connect):

> Scan a real object. Describe an idea. Make something that fits.
>
> Counterpart combines your iPhone’s cameras and LiDAR depth to capture real objects in 3D, then automatically touches up the scan on your Mac—smoothing defects and cleaning up the model so you can work with it and print it. Add close-up photos to show the details that matter.
>
> Or just say what you want to make. Type your idea or use your phone’s voice-to-text: a hook for your stroller, a replacement knob, a mount that fits your microphone. Counterpart turns the conversation into a 3D model. You don’t need to know CAD or how to write a design prompt.
>
> Name a known product or part and Counterpart automatically looks up its dimensions, so you don’t have to measure everything yourself. Use a scan, photos or a measurement to show a particular shape or fit.
>
> Keep talking as you refine it. Say “make the opening wider,” “add a hole here,” or “use this part but change the base.” Change a scan, a new design, or a designer’s model from MakerWorld, Printables or Thingiverse. You can also bring your own STL or 3MF.
>
> Check the model and what will print, choose your printer and colours, then send it to your printer from the app. Make something new, replace a broken part, or adapt an existing design to what you need.
>
> Use your own 3D printer and your choice of AI connection. Your Mac does the work; your iPhone or iPad lets you describe, photograph, scan, review and print.
>
> Beta setup: https://counterpart.dtmont.com/beta.html
> iPhone/iPad: iOS/iPadOS 27. Companion: Apple silicon Mac, macOS 27. LiDAR capture requires compatible hardware. Printing an existing file needs no AI account. Scan cleanup runs on the built-in engine on your Mac (Autodesk Fusion stays optional).
>
> In-hand scanning is Labs work and unavailable in this build. AR preview is optional and still being fixed. Walk-around scans can have missing or inaccurate surfaces; check geometry and dimensions that need to fit.

What to Test for Beta 13 / `2.0 (13)` (ready for App Store Connect):

> Try making something useful: describe it in your own words (your phone’s voice-to-text works), name a known part/product so Counterpart can look up its dimensions, or make a LiDAR-assisted scan and let the Mac’s built-in engine touch it up. Ask for a change, try Material Lab’s Engineering question, and inspect the result.
>
> 1. Install the matching Mac companion from https://counterpart.dtmont.com/beta.html.
>    In the Mac’s Settings → Printers, install/update the printer software and add your printer.
> 2. Pair your iPhone or iPad. Import an STL/3MF, start a design, or choose a starter project. Check
>    connection status, the estimate and the What will print pictures (cached previews and slices reuse matching settings).
> 3. Start a small print when you’re ready. Test progress, automatic assembly guides or Advanced layer stops, Pause, Resume, Stop and
>    the finished result. Tell us which steps worked, too.
> 4. For a failure, send a screenshot through TestFlight with the steps, expected
>    result, actual result, approximate time and project name. Include your phone and
>    computer OS versions, printer firmware, slicer and connection method. You don’t need to
>    copy versions from Settings → Printers: the diagnostics ZIP includes the app’s version,
>    your printers and the printer software they use, with its version.
> 5. Just after the problem, on the Mac choose Settings → Advanced → Export Diagnostics…
>    (on Linux, Settings → About → Export Diagnostics…). It saves a local ZIP with the
>    event log and the printer software’s own diagnostics; nothing is sent. Email it to the
>    developer’s feedback address in TestFlight’s App Details, with the same time and
>    project name. Review it before sharing; it keeps printer serial numbers and network
>    addresses, and removes the access codes, keys, tokens and email addresses it recognises; look before you send.
> 6. On your phone or tablet, Settings → Share Diagnostics… (iPhone and iPad) or Settings → Help →
>    Share Diagnostics… (Android) makes a ZIP of what the phone knows: its connection to your
>    computer, recent request errors and the scans it keeps, without the pictures. Email it
>    with the computer’s ZIP; it works even when your computer is away.
>
> In-hand scanning is Labs work and unavailable in this build. AR is optional.
> Neither is needed to test your printer. Reporting guide:
> https://counterpart.dtmont.com/help.html#report

Review notes addition:

> This beta focuses on pairing, printer setup and printing with testers’ own hardware.
> The companion download, prerequisites and setup instructions for the built-in design
> and scan-cleanup engine are at https://counterpart.dtmont.com/beta.html. Existing
> STL/3MF printing does not require an AI account or scanning. In-hand capture is
> unavailable; AR preview is optional.

For later submissions, keep the companion/setup URLs and review instructions current. Feedback/review email and phone are saved in App Store Connect; do not copy private review contact details into
public setup documentation. Help is
`https://counterpart.dtmont.com/help`; privacy is `/help#privacy`. Review the live
copy for accuracy, especially which AI worker actually receives project inputs.
Explain the companion, user-selected AI connection and printer setup to review, and provide
usable review resources for this hardware-dependent workflow.

In App Store Connect, use the existing app record for `com.scantomake` if present.
Create an internal group before the external group; add the processed build,
enter beta/review information and submit Beta App Review. After approval, open
the external group's Testers tab and Create Public Link. Use device/OS criteria
consistent with the build. Record the actual link and status; uploaded, processing,
in review and available to external testers are different outcomes.

## Checks without signing or uploading

```sh
bash -n apps/mac/scripts/release.sh apps/mobile/scripts/prepare-testflight.sh
python3 -m unittest discover -s scripts/tests -v
node site/check.mjs
```

## Apple references checked 2026-11-03

- [Current SDK acceptance and release notes](https://developer.apple.com/help/app-store-connect/release-notes/)
- [Uploading builds](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds/)
- [External groups, review and public links](https://developer.apple.com/help/app-store-connect/test-a-beta-version/invite-external-testers/)
- [Required beta information](https://developer.apple.com/help/app-store-connect/test-a-beta-version/provide-test-information/)
- [APS environment from the signed provisioning profile](https://developer.apple.com/documentation/bundleresources/entitlements/aps-environment)
- [Deploying CloudKit schema](https://developer.apple.com/documentation/cloudkit/deploying-an-icloud-container-s-schema)
- [Developer ID capabilities](https://developer.apple.com/help/account/certificates/create-developer-id-certificates/)
- [Notarization requirements](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution)
- [Review access and app completeness](https://developer.apple.com/app-store/review/guidelines/#app-completeness)

Release update configuration: public key `Q4iK0moZS/pqxA5lrVvBbESdU218oW49rKlNGTd0z8A=`,
feed `https://counterpart.dtmont.com/appcast.xml`. The signed feed is published and its live bytes were verified.

Apple’s [common notarization issues](https://developer.apple.com/documentation/security/resolving-common-notarization-issues)
documents `CODE_SIGN_INJECT_BASE_ENTITLEMENTS=NO` for a custom distribution build.

## Android signing and recovery

The permanent Android update identity was created Nov 5, 2026. **Never regenerate
or replace it for an update.** The app ID is `com.scantomake`; key alias
`counterpart`, RSA 4096, JKS. On David's Mac:

- Keystore: `~/Library/Application Support/Counterpart-release/android-release.jks`
  (directory mode 700, file mode 600).
- Login Keychain service: `Counterpart Android release`; accounts
  `store-password`, `key-password`, and `backup-passphrase`.
- The same three values have synchronizable data-protection Keychain copies for
  iCloud Keychain recovery, access group `X7F5F9LR24.com.counterpart.release-key`.
  Synchronizable items require a provisioned, signed helper in the logged-in GUI
  session. The local login copies require Keychain access approval; an SSH
  `security find-generic-password` attempt was denied (exit 36). Use the signed
  GUI helper for unattended signing; never treat an empty password as success.
- Encrypted backup:
  `~/Library/Mobile Documents/com~apple~CloudDocs/Counterpart-release/android-release.jks.enc`.
  Encryption: OpenSSL AES-256-CBC, salted, PBKDF2, 600000 iterations. Local
  decrypt-and-compare passed. Upload to iCloud and recovery on a second Mac have
  not been independently verified. A later iCloud read returned “Resource deadlock
  avoided” while the Mac disk was full, and replacing the cloud file was refused.
  A second encrypted copy is `android-release-new.jks.enc` in the same cloud folder;
  its local source is `android-release.jks.enc` beside the keystore and passed
  recovery again. Ensure iCloud Drive and iCloud Keychain sync finish and verify
  recovery on another Mac before relying on this as an off-machine backup.

Recovery on a replacement Mac: sign in to the same iCloud account and enable
Drive and Keychain. Download the encrypted backup. Retrieve `backup-passphrase`
from the synchronizable item using a helper signed by team `X7F5F9LR24` with
that access group authorized by its provisioning profile; do not create new
passwords if an item is missing. The current helper uses the existing Counterpart
Mac development profile, in a separate `ReleaseKey.app` under the release folder.
Its source is `release-key.swift` beside the keystore; a source and entitlement
copy are also beside the encrypted backup in iCloud Drive. The helper only reads
existing secrets. Run `ReleaseKey.app/Contents/MacOS/release-key recover
<encrypted-backup> <new-staging-file>` in a `gui/501` LaunchAgent on the current
Mac. On a replacement Mac, compile that source, embed a current Counterpart Mac
provisioning profile, and sign the helper with that profile’s team and authorized
access group. Recovered certificate SHA-256 must be
`15e9d0b6004a834e58129a4b615ee29e5a96c2c3225768cbe1a97aa56862c649`.
With the recovered passphrase in `COUNTERPART_BACKUP_PASSWORD` (never in a command
argument or log), decrypt to a new private staging file:

```sh
umask 077
openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 \
  -in android-release.jks.enc -out recovered-android-release.jks \
  -pass env:COUNTERPART_BACKUP_PASSWORD
```

Recover the store/key passwords from their synchronizable items into the login
Keychain. Check the recovered key's certificate fingerprint against the published
APK (`apksigner verify --print-certs`) before moving it into the permanent path.
Keep the encrypted backup and its Keychain passphrase together in the recovery
inventory, never in Git. Lost credentials mean recovery, not a new identity.

Gradle accepts the following names as user Gradle properties or environment
variables: `COUNTERPART_ANDROID_KEYSTORE` (absolute path),
`COUNTERPART_ANDROID_STORE_PASSWORD`, `COUNTERPART_ANDROID_KEY_ALIAS`, and
`COUNTERPART_ANDROID_KEY_PASSWORD`. Supply all four or none; none deliberately
produces an unsigned release for subsequent `apksigner sign`. Never put these in
repository properties or shell tracing. Increment `COUNTERPART_ANDROID_VERSION_CODE`
for each update (the first public APK is code 1). From a clean commit on
`origin/main`, run `./gradlew --no-daemon assembleRelease` in `android/`, then
`apksigner verify --verbose --print-certs` on the final APK. The signed GUI helper
also supports `sign-apk <apksigner.jar> <unsigned.apk> <signed.apk>`, supplying
Keychain passwords directly to the signing subprocess environment. Android requires
Android 8 / API 26 and a Counterpart Mac or Linux companion; phone pairing,
capture and printing still need device acceptance.

## Linux prerelease packages

Build on Ubuntu 26.04 x86_64 (agents-136), from clean `origin/main`, using
`apps/linux/scripts/bundle.sh`. Use a separate checkout from concurrent Android
builds: temporary Linux payload files correctly trip Android's clean-tree guard.
Publish the verified `.deb` and `.AppImage` with SHA-256 checksums and exact source
revision. Linux runs its own companion; it does not pair to the Mac desktop.
It needs a printer MCP and a slicer (Bambu Studio), configured through
Settings → Printers. Engineering build/package checks are not end-to-end device
or printer acceptance.
