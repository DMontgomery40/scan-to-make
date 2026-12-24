# Counterpart for Android

A native Android client for Counterpart (Kotlin, Jetpack Compose, minSdk 26 / Android 8.0, target 35). It uses
the iPhone app's companion protocol: it pairs by QR code (or nearby on the
same Wi-Fi), sends it what you want made (a description, photos, a MakerWorld/Printables link, a scan), follows the
work and the print, pauses and stops prints, and shows notifications ("Ready to print", "Did it fit?").

Status: **first version, compiled and unit-tested, not yet run against a real Mac or on a real phone.** See
"What's verified" below before relying on it.

The release branch now includes the shared scan-platform and long-vernier starter catalog,
with fresh projects created by the companion. Imported projects retain all plates and per-plate completion;
choose a plate to print or reprint it, and import multiple original files into one project. Active and uncertain
prints lock plate selection. A print sheet retains its original plate identity so a change on another client
cannot silently print a different plate. These additions have build/lint coverage; visible app acceptance is pending.

The print sheet includes capability-gated copies and pauses before selected layers, and preserves the settings
in sliced originals. Printers includes the MCP-reported connection choices, selection between configured MCPs,
and updates through the companion's existing updater. Update events show completion or failure; an uncertain
update request is never automatically resent. Pairing, status and error wording also supports a Linux computer;
Linux desktop integration and all Android × Mac/Linux acceptance remain open.

Settings → Printers includes the Filament Library. Import user presets from the slicer or start with a user preset,
a system preset, or material defaults supplied by the companion. Edit temperatures, flow, cooling, retraction,
drying and opacity. Changes from other clients refresh after editing. A lost save reply requires a reload.
Printers also shows loaded docks and external feeds separately. For non-RFID spools, use the printer's AMS and
tray IDs or choose an external feed. Printers supporting custom profiles can use saved settings for estimates
and prints. Live AMS spools only offer profiles from a compatible polymer family.

Print Together opens from Home with two finished STL projects or from a finished project's print sheet when the
companion advertises `makePlate` and a printer supports `plateLayout`. Choose the printer and 2–64 projects,
then share spools as needed to fit the printer's `plateFilamentLimit`. Creating the plate opens a print preview.
Settings → About reopens What's New, which appears automatically on an idle Home after an upgrade.

A project's offline printer stays selected. Spool, color and estimate requests wait until the printer reconnects
or you choose another one. Each reply applies only to the printer, plate and model requested, so a late reply can't
replace the chosen printer's spools. Spool labels (an H3C's dock, nozzle and flow) are shown whole and re-slice when
they change. Unit and Robolectric coverage only; not yet run against a real H3C.
Finished prints stop camera refreshes and hide Pause/Resume/Stop and remaining-time claims; a retained camera
image is labeled as the last photo. Terminal project/monitor evidence wins over late active printer reports.
This behavior has build/contract coverage; device UI acceptance remains pending.

## Build

You need JDK 17 and the Android SDK (platform 35, build-tools 35). Android Studio has both; or the command line
tools from <https://developer.android.com/studio#command-tools>.

```sh
cd android
echo "sdk.dir=$HOME/Android/Sdk" > local.properties   # wherever your SDK is (Android Studio writes this for you)
./gradlew assembleDebug        # app/build/outputs/apk/debug/app-debug.apk
./gradlew testDebugUnitTest    # unit tests (they read fixtures from ../packages, so run them inside this repo)
./gradlew lintDebug
```

Or open the `android/` folder in Android Studio and press Run.

## Install the APK

- **With a cable:** turn on Developer options and USB debugging on the phone, then `adb install -r app-debug.apk`.
- **Without a cable:** copy `app-debug.apk` to the phone (Drive, e-mail, USB), open it, and allow "Install unknown
  apps" for the app you opened it from when Android asks.

The debug APK is signed with the standard Android debug key, so it installs anywhere but can't go on Google Play.
For Play you need a release build signed with your own upload key (`./gradlew bundleRelease` plus a `signingConfig`).

## Pair with your Mac

1. On the Mac, open Counterpart → Add a phone. It shows a QR code (a `scantomake://pair?…` link).
2. On the phone, open Counterpart → Continue → point the camera at the code. Or tap **Look on This Wi-Fi** to pair
   nearby (both screens show the same 6-digit code; click Allow on the Mac), or paste the link.
3. Phone and Mac must be on the same Wi-Fi (or both on Tailscale). Turn off a VPN or "Private DNS" if pairing can't
   reach the Mac.

## What's in it

| Folder (`app/src/main/java/com/scantomake/counterpart/`) | What |
|---|---|
| `pairing/` | Pairing links v1/v2 and the old JSON invitation, the pairing record, address rules, pinning (certificate or public key), nearby pairing (Bonjour + 6-digit code), pairing/check/refresh |
| `net/` | OkHttp transport with exactly the iPhone app's pinning: pinned host and port, no redirects, size limits |
| `api/` | The phone API (`/v1/objects`, printing, camera, settings, events), the data model, status words, uploads |
| `app/` | Application object, app state, Keystore-encrypted storage, notifications, background event checks |
| `ui/` | Compose screens: Welcome, Find your Mac, Home, New, Project, Print, Printing, Printers, Settings |
| `scan/` | Scanning: ARCore capture (Depth API where the phone has it), timed-photo fallback |

## How it talks to the Mac (same protocol as iOS)

Everything in `pairing/`, `net/` and `api/` is a port of `packages/CounterpartKit` (Swift), file by file. The wire is
documented in `docs/protocols/objects-api.md` and `docs/protocols/events.md`. In short: HTTPS to the companion the Mac
app runs (self-signed, so **pinned**: v2 links pin the SHA-256 of the certificate's SubjectPublicKeyInfo, v1 the whole
certificate; Tailscale `*.ts.net` uses normal trust), `Authorization: Bearer <token>` + `X-Scan-Device: <deviceId>`
on every request, a 30-day credential the app renews when under 20 days are left, and `GET /v1/events` long polls.

## Scanning (first version) and what the Mac receives

Android phones have no LiDAR and no Object Capture, so the phone can't make the `scan.usdz` the iPhone makes. Instead
it records a **walk-around set of photos** and sends them as capture frames
(`POST /v1/objects/<id>/capture?name=0001.jpg`). An ARCore capture also sends **capture-camera v1**
(`POST …/capture-camera`): for every saved frame, the SHA-256 of the exact saved bytes, the saved size, the CPU-image
intrinsics carried into saved pixels (snapshotted per frame, through the saver's rotation), the frame timestamp, the
tracking state and the physical camera centre in metres. It then starts with a capture manifest
(`cameraMetadataRequired` for AR; `scaleQualificationRequired` for every Android capture), but only after the host's
`/healthz` reports `reconstructionReviewV1` — an older host gets an update instruction, never a silent downgrade.
Finishing a scan waits (off the UI thread) until every frame and its metadata are actually saved. The recorded
frames stay on the phone after sending, so any step can be sent again; capture frames are always re-sent rather
than skipped by name. The computer rebuilds the model from the photos (Apple photogrammetry on a Mac,
`tools/linux-reconstruct` on Linux) and touches it up as usual.

When a rebuild can't prove which part is the object or how big it is, the project opens a **reconstruction review**
instead of a generic question: the app loads the actual preview mesh (`GET …/reconstruction-preview.stl?reviewId=…`,
stride-decimated for rendering only), lets you turn and zoom it, draws the suggested/chosen part or an adjustable
crop box on it (or the side to measure), and sends the explicit answer bound to the review's hashes
(`POST …/reconstruction`). Best Guess, words and photos are hidden while a review is open — the companion refuses
them for it.

- With **ARCore** (Google Play Services for AR) the camera's motion tracking decides when you've moved far enough for
  the next frame (every 4 cm or 10°), a ring shows which sides you've covered, and where the phone supports the
  **Depth API** (depth from motion) it tells you whether you're too near or too far. Frames are the sharpest CPU image
  the camera offers. The coverage ring's anchor is on-screen guidance only; it is never sent as evidence
  (`objectAnchor: null`).
- Without ARCore the camera takes a photo every 1.5 s while you walk around. Plain photos carry no camera metadata
  or scale: the host qualifies scale explicitly, so expect to measure one side in reconstruction review.
- Depth is **not** sent to the Mac: the Mac only takes depth as lossless `NNNN.depth.plist` files paired with
  `NNNN.heic` frames (an AVFoundation format, from the iPhone's LiDAR). Sending ARCore depth would need a Mac change.
- Needs at least 20 frames; 40–80 all the way around (and a second, higher lap) is better. Rebuilding from photos
  needs macOS 27 on the Mac (the Mac says so if it can't).

Most jobs don't need a scan at all: describe the part ("a clip for my Shure SM7B onto a 25 mm pole"); the Mac looks
up published sizes, and photos with the printable calipers in them show the rest.

## Notifications

The iPhone app gets notifications through CloudKit, which the Mac writes; Android has no CloudKit. So the phone reads
the Mac's own event log (`GET /v1/events`) and shows the Mac's words:

- while the app is open, a long poll keeps every screen current (no banners, like iOS);
- while a print or a design runs and you leave the app, a small foreground service ("Following your Mac") keeps the
  long poll going, so halfway / done / paused arrive within seconds, and shows the running project's line;
- otherwise a background check every 15 minutes (Android's minimum).

All of this needs the phone to reach the Mac (same Wi-Fi or Tailscale). Away from both, notifications arrive when
it can reach the Mac again. A push relay (Firebase Cloud Messaging from the Mac or `services/relay`) would fix that,
but needs a Mac-side change and an FCM project; not done.

## Share Diagnostics (#799)

Settings → Help → **Share Diagnostics…** makes `Counterpart Android Diagnostics <yyyy-mm-dd>.zip` in the cache and opens the share sheet
(FileProvider, `cache/Diagnostics/`). It holds `about.txt`, `connection.json` (the pairing's shape: no token, pin, device id or address,
only each address's kind), `request-errors.json` (the last 50 failed requests, kept in memory by `api/RecentFailures`; Android keeps
no log file), `captures.json` (the scans on the phone, without their pictures) and `notes.txt`. Everything goes through
`app/Redaction.kt` (written for the phone after the review of #813's redactor found leaks; its rules are listed at the top of the file).
A file name the ZIP can't take, or a source that can't be read, gets a line in `notes.txt` and the export carries on.
The companion's own log and the printer software come from the computer's Export Diagnostics.

## What's verified, and what isn't

Verified here (a Linux machine, no phone, no Mac):

- `./gradlew assembleDebug` builds; `lintDebug` reports no errors (warnings are newer-library-version notices).
- Client/contract checks pass, including **all 324 pairing-link vectors** from `packages/contracts/fixtures`, the nearby-pairing
  v1 vector, the certificate/public-key pins of the CounterpartKit fixtures (checked against Java's own certificate
  parser too), pairing/check/refresh flows, scopes, refusals, uploads, the print body, and every sample in
  `counterpart-v1.json` and `objects.json`.
- The protocol code was ported line by line from CounterpartKit.

Not verified (needs a real phone and the Mac):

- Pairing over real TLS with the Mac's certificate; nearby pairing (Android NSD resolving `_scantomake._tcp`).
- Any end-to-end flow: making a project, uploads, printing, pause/stop, camera, notifications.
- ARCore scanning, and whether the Mac's photogrammetry rebuilds good models from Android frames.
- Screens on real devices (layout, dark theme, insets), the QR scanner, photo picker and camera.

## Not done yet (compared with the iPhone app)

- No general 3D model viewer: the project shows the Mac's renders (PNG). The one turnable model is the
  reconstruction review preview, which exists so the person can check the actual rebuilt mesh before answering.
- No live camera stream: Printing shows a camera snapshot every 3 s (the snapshot route every companion has).
- Blender/Fusion setup, AI model settings and the device list still need Android settings UI.
- No widgets or Live-Activity equivalent beyond the ongoing "Following your Mac" notification.
- No iCloud pairing (Android can't read the owner's iCloud); QR, link and nearby pairing only.
- Queued changes while the Mac is working (iOS `CorrectionQueue`) aren't kept; send the change after the pass ends.
- Not localised; English only, like the iPhone app.

## Notes for maintainers (and Claude)

- **Protocol first.** When the Mac or CounterpartKit changes the wire, change the Kotlin port the same way and keep the
  names alike (`PairingLink.kt` ↔ `PairingLink.swift`, `CompanionClient.kt` ↔ `CompanionClient.swift`, …).
- **Shared fixtures.** Tests read `packages/contracts/fixtures/*` and `packages/CounterpartKit/Tests/.../Fixtures/*`
  straight from the repo (`Support.kt` `repoRoot`). Add a vector there and all three implementations must agree.
- **Security rules that must not loosen:** pins are checked on every TLS handshake on the exact host and port; the
  address, pin and address list come from the invitation, never the Mac's reply; redirects are never followed; the
  token never leaves `PairingStore`/the request headers; the pairing record is encrypted with a Keystore key and kept
  out of backups.
- Words shown to people come from the Mac (`status.text`, event titles) or from `ProjectWords`, as on iOS.
- Bundle id is `com.scantomake`, like the iPhone app's.
- Library versions are from late 2024 (AGP 8.7, Kotlin 2.0, Compose BOM 2024.12); lint lists newer ones. Updating is
  safe but wasn't done here.
