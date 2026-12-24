<p align="center"><img src="docs/brand/counterpart-icon-1024.png" alt="" width="96" height="96"></p>

# Counterpart

**Make the part that fits.** Scan it, describe it, or paste a link. Counterpart makes the part on your own Mac or Linux
computer, shows it to you on your iPhone, iPad or Android phone, and prints it through your printer's own MCP. Docs and
Help: https://counterpart.dtmont.com/

<p align="center">
  <img src="site/public/screens/iphone-print.jpg" alt="Counterpart on iPhone: the Print sheet" width="220">
  <img src="site/public/screens/mac-what-will-print.jpg" alt="Counterpart on the Mac: the Print sheet with What will print" width="520">
</p>

The app was called Scan to Make; internal identifiers (bundle ids, folders such as `~/Library/Application Support/Scan to
Make`) keep the old name.

## Printer-tailored mechanical engineering & physics

Counterpart does not generate generic meshes and leave printability to guesswork. Every design pass reads the target
printer's real hardware capabilities, loaded spools, and your **Filament Library** (`sparesOnHand`) through the printer
MCP, then engineers the part around real mechanics and manufacturing constraints before verifying the actual slice:

- **Printer-specific hardware targeting:** Plans bed footprints, nozzle widths, enclosures, and toolpaths for the exact
  machine you choose — from a compact 180 mm open-frame Bambu Lab A1 mini to an enclosed CoreXY P1S/X1C, dual-nozzle
  H2D, 9-dock H3C toolchanger (with in-rack AMS-3H soft-TPU bypass, dedicated 2.85 mm TPU285 dock, and PLA Palette
  CMYKW optical colour mixing), or Prusa Nextruder, Klipper, and OctoPrint printers.
- **Compliant-mechanism & beam mechanics:** Sizes flexures, clips, and snap-fits for working vs. hard-stop flexural
  strain bands, clip-in and thumb-release forces in Newtons, static-friction grip, continuous in-plane wall-loop fiber
  routing instead of weak Z-axis interlaminar bonds, and creep / stress-relaxation margins.
- **Polymer, elastomer & thermal checks:** Accounts for glass-transition ($T_g$) and heat-deflection (HDT) ceilings,
  tensile modulus, elongation at break, and Charpy impact toughness; distinguishes Shore 68D structural TPU through
  95A/90A/85A/75A soft elastomers; and chooses multi-shore polyurethane thermal fusion vs. mechanical dovetail, T-slot,
  or stepped lap interlocks for dissimilar materials.
- **Function-driven tolerances & volumetric fit checks:** Assigns per-interface clearances by function (drop-in, slip
  fit, friction grip, snap-over, crush ribs), runs volumetric interference and minimum-gap checks against scans and
  published envelopes, and verifies overhang layer-step trigonometry and bridge anchorage in the final slice.

## How it fits together

| Part | What it does | Where |
|---|---|---|
| **iPhone and iPad app** | Projects, the request (words, photos, LiDAR scans, links), questions from the Mac, checking the model in 3D and AR, printing, Live Activity and widgets. Own layouts for iPad and iPhone Duo. iOS 27. | [`apps/mobile/`](apps/mobile/) |
| **Mac app** | Menu bar extra and main window: projects, the Print sheet, Settings (printers, AI, phones, notifications). Runs the companion. macOS 27. | [`apps/mac/`](apps/mac/) |
| **Companion** | The Mac's service: pairing, the phone's HTTPS API, projects and passes (Claude Code with Blender, or Fusion), events, printing through the printer MCPs. | [`services/companion/`](services/companion/), [`services/project/`](services/project/) |
| **Printer handoff** | Lays flat, slices, inspects and prints through the printer's MCP server, relaying the server's own questions. | [`services/printer-handoff/`](services/printer-handoff/) |
| **Printer MCP servers: the printing backend** | Counterpart has no slicer or printer code of its own; every printer action is a tool call to [bambu-printer-mcp](https://dmontgomery40.github.io/bambu-printer-mcp/) (Bambu Lab) or [mcp-3D-printer-server](https://dmontgomery40.github.io/mcp-3D-printer-server/) (OctoPrint, Klipper, Duet, Repetier, PrusaLink, Creality, Bambu Lab). Fix printer behaviour in the MCP, in both when it applies to both. | [docs](https://dmontgomery40.github.io/bambu-printer-mcp/), [repo](https://github.com/DMontgomery40/bambu-printer-mcp); [docs](https://dmontgomery40.github.io/mcp-3D-printer-server/), [repo](https://github.com/DMontgomery40/mcp-3D-printer-server) |
| **Shared code** | Wire contracts (zod) and the Swift client, models and words both apps use. | [`packages/contracts/`](packages/contracts/), [`packages/CounterpartKit/`](packages/CounterpartKit/) |
| **Scan tools** | USDZ conversion, Blender repair and measurement, close-up-guided correction, Mac reconstruction. | [`tools/`](tools/) |
| **Live Activity relay** | A Cloudflare Worker that signs the print Live Activity's pushes with the app's APNs key. | [`services/relay/`](services/relay/) |
| **Docs site** | counterpart.dtmont.com: the landing page and the Help guide the app links to. | [`site/`](site/) |

**Blender and Autodesk Fusion are optional.** Print an existing model that needs no changes, or reprint a project, without either app. Blender supports scan cleanup and model editing; Fusion supports parametric design and changes. Only workflows that use one of those tools need it installed and set up.

## Docs

- **Operating & architecture:** build, test, and deploy commands in [`docs/operations.md`](docs/operations.md);
  architecture, hosts, and paths in [`docs/infrastructure.md`](docs/infrastructure.md).
- **Protocols:** the phone's API ([`objects-api.md`](docs/protocols/objects-api.md)), events and notifications
  ([`events.md`](docs/protocols/events.md)), the Mac app's control socket ([`local-control.md`](docs/protocols/local-control.md)),
  settings ([`settings.md`](docs/protocols/settings.md)) and CloudKit ([`cloudkit.md`](docs/protocols/cloudkit.md)).
- **Status:** current release snapshot in [`docs/status/handoff.md`](docs/status/handoff.md).
- **Brand:** [`docs/brand/`](docs/brand/): the app icon and the mark.

## Checks

The local gate runs the same jobs as CI (hosted runners aren't available):

```sh
/usr/local/bin/python3 scripts/ci_local.py --changed-only --base origin/main
```

The docs site has its own: `node site/check.mjs`.

## Licence

Counterpart is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License, version 3 ([`LICENSE`](LICENSE)). The printer software it works with, [bambu-printer-mcp](https://github.com/DMontgomery40/bambu-printer-mcp) and [mcp-3D-printer-server](https://github.com/DMontgomery40/mcp-3D-printer-server), is GPL-2.0. Third-party components keep their own licences (`THIRD_PARTY_NOTICES` and the app's About screen).
