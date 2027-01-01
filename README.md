<p align="center"><img src="docs/brand/counterpart-icon-1024.png" alt="" width="96" height="96"></p>

# Counterpart

> **Thank you, [Alexey Cluster (`ClusterM`)](https://github.com/ClusterM), the [open-bamboo-networking contributors](https://github.com/ClusterM/open-bamboo-networking), [Software Freedom Conservancy's Project Baltobu](https://f.sfconservancy.org/baltobu), [FULU Foundation](https://www.fulu.org/), [Louis Rossmann](https://www.youtube.com/@rossmanngroup), and the [OrcaSlicer-bambulab contributors](https://github.com/FULU-Foundation/OrcaSlicer-bambulab).** We stand with open-source developers, the right to repair, and your right to control hardware you own. On Bambu Lab printers, Counterpart lets you choose **Open Bamboo Networking** in printer Connection settings to print over an open-source drop-in networking library without Bambu Studio, Bambu Connect, or Bambu Cloud. If Open Bamboo Networking helps you, please consider [supporting the project](https://github.com/ClusterM/open-bamboo-networking#support-the-developer-and-the-project).

**Make the part that fits.** Scan an object, describe what you need in plain words, or paste a link to a published model. Counterpart tailors the part to your printer, your tooling, and your materials on your own Mac or Linux computer, shows you the exact sliced preview on your iPhone, iPad, or Android phone, and prints it through your printer's open-source MCP server.

User guides and downloads live at [counterpart.dtmont.com](https://counterpart.dtmont.com/), with step-by-step setup in [Set up Counterpart](https://counterpart.dtmont.com/beta.html), everyday help in [Counterpart Help](https://counterpart.dtmont.com/help.html), and deep hardware and material workflows in the [Engineering and Personalization Guide](https://counterpart.dtmont.com/engineering.html).

<p align="center">
  <img src="site/public/screens/mac-print-sheet.webp" alt="Counterpart on the Mac showing the Print sheet with loaded spools and What will print" width="460">
  <img src="site/public/screens/bed-screws-done-640.webp" alt="Live Bambu Lab P1S camera view of blue-grey printed parts finishing on the build plate" width="380">
</p>

Counterpart was previously named Scan to Make. Internal identifiers such as bundle IDs and folders like `~/Library/Application Support/Scan to Make` keep the earlier name for compatibility.

## One request, tailored to your printer

Everyday parts stay effortless. You can ask for a desk hook, a replacement battery door, or a cable clip in one sentence without measuring anything or learning CAD. Under the hood, two people asking for the exact same object get genuinely different designs shaped around their actual setup.

- **Printer envelope and hardware.** Plans footprints, split joints, chamber assumptions, and independent toolpaths for the exact machine you select, from a 180 mm open-frame Bambu Lab A1 mini to an enclosed CoreXY P1S or X1C, dual-nozzle H2D, 9-dock H3C toolchanger, or Prusa, Klipper, OctoPrint, Duet, Repetier, and Creality printers.
- **Available tooling and nozzles.** Reads live nozzle diameters (0.2, 0.4, 0.6, and 0.8 mm), Standard and High Flow docks within current slicer rules, dedicated soft-TPU routes, and shared-nozzle changers versus independent toolheads (without implying automatic mixed-diameter slicing on H3C or Prusa XL). Under **Settings › Printers › Filament Library › Material Lab › Nozzles and toolheads**, record installed or spare hardware your printer cannot report — such as a spare 0.2 mm stainless nozzle or a 0.6 mm hardened High Flow hotend — working even when Engineering measurements is toggled off so routine designs skip unnecessary tooling questions.
- **Loaded spools and Filament Library.** Uses both currently loaded trays and your saved spare spools (`sparesOnHand`), keeping verified grade datasheets separate from generic slicer recipes and stating uncertainty honestly.
- **Design intent, mechanics, and finishes.** Sizes snap-fits, flexures, clearances, thermal ceilings, multi-material thermal fusion or mechanical interlocks, and requested finishes (`processIntent`), then verifies overhangs, bridges, and printability on a real slice.
- **Consequential questions only when needed.** Ordinary indoor designs proceed directly without rain or weather prompts, tooling surveys, or forced measurements. When a hidden angle needs a photo, Counterpart asks for a close-up or lets you choose Best guess. When a consequential unknown would change the part, Counterpart asks one short multiple-choice question with a write-in box where your written answer takes precedence.
- **Joining printed parts, magnets, and rigid-flex joints.** Compares seam routes before geometry so printed shoulders, rails, or keys carry sideways load while magnets provide closing preload, or integral latches and retainers hold assemblies without magnets. Weighs serviceable post-install hardware against enclosed magnets captured mid-print, emits verified automatic assembly guides and layer pauses on supported new designs with enclosed magnets while leaving imported files untouched, places optional manual layer stops under **Advanced** in the Print sheet, and matches rigid-flex and multi-hardness moving joints against five structured joint patterns on independently fed tools with mechanical end captures and zero assumed chemical bond.
- **Optional Material Lab measurements.** Off by default for zero beginner friction. Open **Settings › Printers › Filament Library › Material Lab** and switch on **Engineering measurements** to print local specimens across fifteen bench protocols (dimensional fit, outside widths and openings gauge, bending stiffness, printed beam on two supports for matched `EI` and `kGA`, working force, tension at working strain, Shore A and D, effective density using your planned perimeters and infill, static and sliding friction, creep under load with `Elapsed s, Deflection mm, Fixed load N`, force relaxation with `Elapsed s, Force N, Fixed travel mm`, and paired two-material layer transfer). Explicit loaded-spool linking uses only a stable reported tag (never inferred from colour or name), **Start new spool** retires the old identity and links while keeping history, optional test-project selection records the planned setup without proving a completed print, complete **Match future designs** setups enable reuse only when printer, spool, optional partner, hardware, test, load, and conditions match, and partial records stay as **History only**.

## Engineering Q&A, in Counterpart or standalone

**In Counterpart (all clients, even with Engineering measurements off).** Open **Filament Library › Material Lab › Engineering question** on Mac, iPhone, iPad, Android, or Linux, enter a prompt in **Describe the part, load or finish**, and choose **Ask about this setup**. Counterpart checks your selected printer, spools, and recorded nozzles with your chosen AI (no project or test print required), displaying plain-text answers, separate assumptions, expandable **Engine results**, and follow-up choices with a **Your own answer** write-in when a consequential unknown matters.

**Standalone from any MCP client (no app required).** Engineers can also run [bambu-printer-mcp](https://github.com/DMontgomery40/bambu-printer-mcp) (`1.1.148+`) or [mcp-3D-printer-server](https://github.com/DMontgomery40/mcp-3D-printer-server) (`1.2.117+`) directly over stdio via `npx -y bambu-printer-mcp` or `npx -y mcp-3d-printer-server` from any MCP client, and call the `cad_materials` tool with no Counterpart app, printer credentials, slicer, CAD design pass, or bench test required.

**Worked example (`cad_materials` with `beam` and `section`).** On a 64 mm × 12 mm × 4 mm rectangular `Bambu ASA` cantilever hook arm carrying a 2 N tip load, replacing the middle 50% (2 mm) with a centered `Bambu PET-CF` core contributes only 12.5% of the bending moment of inertia and reduces bending deflection by 18.1%, from 1.422 mm (sheet spread 1.332 to 1.526 mm) to 1.164 mm (1.096 to 1.243 mm), while nominal outer skin stress falls from 4.00 MPa to 3.28 MPa. Asking `beam` about `Bambu TPU 95A HF` returns `unknown` because it refuses to convert Shore hardness into a bending modulus, while `section` with caller-supplied soft-core moduli (`E = 40 MPa`, `G = 14 MPa`) quantifies added shear compliance (0.159 mm on a 50% core, 1.780 mm total, and 0.185 mm on a 75% core, 2.609 mm total). Both `estimate` and `beam` default to `exposure: "indoor"` while supporting explicit `"dry"` and `"wet"` conditioning, and `section` supports eccentric axial tension through `load_line_mm`. These screening figures assume a straight, dense, clamped beam at catalog sheet conditioning (80 °C annealed and dried for 12 h), short-term linear response, and a bonded core, excluding curved-root stress concentration, peel, and creep.

Named standalone operations include `help`, `catalog`, `lookup`, `estimate`, `screen`, `architecture`, `coupling`, `magnet`, `flexure`, `beam`, `section`, `tension`, `elastica`, `fit`, `expansion`, `sliding`, `friction`, `contact`, `history`, `curve`, `coupon`, `transfer`, `interface`, `service`, `process`, and `palette`, alongside pass and lab keys `inventory`, `compatibility`, `stock`, `lab`, and `decision` (31 keys total). Complete examples and schemas live in `docs/ENGINEERING.md` inside each printer server checkout.

## Current release

The current downloadable release is **2.0 Beta 14** (`v2.0-beta.14`), paired with `bambu-printer-mcp 1.1.151` and `mcp-3d-printer-server 1.2.119`. It adds per-client **Reasoning level** selection (`Default`, `Low`, `Medium`, `High`, `Extra high`) for AI model jobs, first-class **OpenRouter** API key support on Mac and Linux, and **Open Bamboo Networking (`open_bamboo_networking`)** route selection across Mac, iPhone, iPad, Android, and Linux, building on Beta 13's built-in design and scan-cleanup engine (auto-installed, removable with Take Out), in-app **Engineering question** Q&A and installed or spare hardware records under **Filament Library › Material Lab** (both available even with Engineering measurements off), fifteen optional Material Lab bench protocols, standalone `cad_materials` engineering Q&A from any MCP client, seam architecture with verified magnetic assembly guides and pauses for enclosed magnets plus **Advanced** manual stops, the five-pattern rigid-flex joint playbook, consequential multiple-choice and write-in design questions, structured `design_checks` verification readouts, `processIntent` finish planning, cached preview and slice reuse, Print Together for 2 to 64 projects on supported Bambu Lab models, and H3C mixed-material slicing.

## Printer identity, precision, safety, and AI retention

Counterpart uses the printer serial number when available to associate measurements with the machine that produced the specimen. This supports precision, accuracy, material integrity, and safety. Two printers of the same model can produce different clearances, stiffness, and layer adhesion, so a calibration from the wrong machine can make a part seem stronger or tighter than it is.

If no serial is available, Counterpart uses the configured printer identity. Check it after a machine swap, especially when reusing a network address. Match the physical spool, nozzle, process, orientation, conditioning, and load history before relying on a reading. Repeat measurements show precision, checking a known reference helps assess accuracy, and critical parts require validation under their actual service conditions.

A hosted AI provider may receive printer identifiers, including serial numbers, in tool results, diagnostic text, or project context. **If your organization restricts retention of printer serial numbers, use a provider and project approved for Zero Data Retention (ZDR).** Confirm coverage for the model, endpoint, tools, and logging path you use. A subscription alone does not establish ZDR, and a provider still processes requests under ZDR. If a provider must never receive a serial number, use a fully local model with local tools and no cloud fallback, or remove identifiers before transmission.

Check [OpenAI API data controls](https://developers.openai.com/api/docs/guides/your-data/) and [Anthropic commercial retention terms](https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data) for eligibility and exceptions. See [NIST on measurement traceability](https://www.nist.gov/metrology/metrological-traceability) for calibration and uncertainty.

## How it fits together

| Part | What it does | Where |
|---|---|---|
| **iPhone and iPad app** | Projects, requests (words, photos, LiDAR scans, links), design questions, 3D and AR inspection, printing, Live Activity, and widgets on iOS 27 and iPadOS 27. | [`apps/mobile/`](apps/mobile/) |
| **Mac app** | Menu bar extra and main window for projects, Print sheet, Filament Library, and Settings on macOS 27. Runs the companion service. | [`apps/mac/`](apps/mac/) |
| **Android and Linux apps** | Walk-around photo scanning, project requests, and printing on Android, plus full desktop companion host on Ubuntu 26.04. | [`android/`](android/), [`apps/linux/`](apps/linux/) |
| **Companion** | Local HTTPS API, pairing, projects, design passes using the printer MCP design engine (or optional Fusion), Material Lab storage, and printing. | [`services/companion/`](services/companion/), [`services/project/`](services/project/) |
| **Printer handoff** | Lays flat, slices, inspects, and prints through the printer MCP server while relaying any printer questions. | [`services/printer-handoff/`](services/printer-handoff/) |
| **Printer MCP servers** | Every printer, slicer, and CAD engine action runs through [bambu-printer-mcp](https://dmontgomery40.github.io/bambu-printer-mcp/) (Bambu Lab) or [mcp-3D-printer-server](https://dmontgomery40.github.io/mcp-3D-printer-server/) (OctoPrint, Klipper, Duet, Repetier, PrusaLink, Creality, Bambu Lab). | [bambu-printer-mcp](https://github.com/DMontgomery40/bambu-printer-mcp), [mcp-3D-printer-server](https://github.com/DMontgomery40/mcp-3D-printer-server) |
| **Shared packages** | Wire contracts (zod) and the Swift client, models, and copy shared across Apple apps. | [`packages/contracts/`](packages/contracts/), [`packages/CounterpartKit/`](packages/CounterpartKit/) |
| **Scan tools** | USDZ conversion, capture checks, and Mac or Linux reconstruction. | [`tools/`](tools/) |
| **Live Activity relay** | Cloudflare Worker signing print Live Activity pushes with the app's APNs key. | [`services/relay/`](services/relay/) |
| **Docs site** | Source for counterpart.dtmont.com, including the landing page, Setup, Help, Engineering Guide, and Changelog. | [`site/`](site/) |

Counterpart designs and cleans up scans with its own built-in engine inside the printer MCP servers. Autodesk Fusion stays optional for people who prefer to work in Fusion.

## Documentation map

- **User guides.** Landing page ([`site/public/index.html`](site/public/index.html)), platform setup ([`site/public/beta.html`](site/public/beta.html)), Help guide ([`site/public/help.html`](site/public/help.html)), Engineering and Personalization Guide ([`site/public/engineering.html`](site/public/engineering.html)), and Changelog ([`site/public/changelog.html`](site/public/changelog.html)).
- **Operating and architecture.** Build, test, and deploy commands live in [`docs/operations.md`](docs/operations.md), and hosts, bundle IDs, and paths live in [`docs/infrastructure.md`](docs/infrastructure.md).
- **Protocols.** Phone HTTPS API ([`objects-api.md`](docs/protocols/objects-api.md)), events and notifications ([`events.md`](docs/protocols/events.md)), Mac control socket ([`local-control.md`](docs/protocols/local-control.md)), settings ([`settings.md`](docs/protocols/settings.md)), MCP contract ([`mcp-contract.md`](docs/protocols/mcp-contract.md)), and CloudKit ([`cloudkit.md`](docs/protocols/cloudkit.md)).
- **Release status and brand.** Current release snapshot in [`docs/status/handoff.md`](docs/status/handoff.md) and app icon assets in [`docs/brand/`](docs/brand/).

## Checks

Run the local verification gate from the repository root.

```sh
/usr/local/bin/python3 scripts/ci_local.py --changed-only --base origin/main
```

Run the docs site static and WCAG AA contrast check directly.

```sh
node site/check.mjs
```

## Licence

Counterpart is free software licensed under the GNU General Public License, version 3 ([`LICENSE`](LICENSE)). The open-source printer MCP servers it works with, [bambu-printer-mcp](https://github.com/DMontgomery40/bambu-printer-mcp) and [mcp-3D-printer-server](https://github.com/DMontgomery40/mcp-3D-printer-server), are licensed under GPL-2.0. Third-party components keep their own licences in `THIRD_PARTY_NOTICES` and the app's About screen.
