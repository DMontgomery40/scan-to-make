# Counterpart (Scan to Make)

Counterpart is the front-end companion app (iPhone, iPad, Mac, Android, Linux) for LiDAR/photo object capture (with `tools/capture-mesh-convert` for the captured files), while scan cleanup runs on the design engine in the two printer MCP servers. Slicing, printer control, filament systems, and CAD/design backend work live in the two printer MCP servers: [bambu-printer-mcp](https://github.com/DMontgomery40/bambu-printer-mcp) and [mcp-3D-printer-server](https://github.com/DMontgomery40/mcp-3D-printer-server).

## Architecture boundaries

- **Keep printer/slicer/CAD backend logic in the MCPs, not the app.** Code that changes when a printer, slicer, firmware, filament system or Fusion changes belongs in both MCP repos. The app and its embedded companion call MCP tools, render structured results, and pass user choices through — no branching on MCP package/slicer names, printer-model tables, or hardcoded slicer presets. Read both MCP repos before building printer, slicing, or design features.
- **Our own design engine, not Blender:** Designs, scan touch-up, mesh repair, motion, fit and printability checks, and the pictures agents look at all use the engineering and physics engine in the MCPs (`src/cad/`, `cad_*` tools). It is in by default. Never propose, require or add Blender for any of it. Fusion stays an option for people who choose it; nothing may depend on it. If the engine or its viewer can't do something, extend it there and keep it small and built for agents.
- **Platform parity:** User-facing changes (features, fixes, and copy) go to every client they apply to: iPhone, iPad, Mac, Android, and Linux. Naming one client doesn't limit a request; only an explicit limit, like "only on Mac", does. Check what each client does there first: a change that would be untrue or broken on a client doesn't apply to it. Don't let a failing secondary platform block shipping working fixes for the others. Android-specific notes are in [`android/AGENTS.md`](android/AGENTS.md).
- **Apple platform baseline:** Target iOS/macOS 27.x and Liquid Glass. Check current Apple developer documentation rather than relying on stale APIs, and use Apple's frameworks for LiDAR and Object Capture unless a real constraint forces a custom piece.

## Repo conventions

- **Real printer testing:** Test printing flows through the real Counterpart app and real printers when verifying print changes or when asked — do not fake tests when real app/printer verification is possible. Printing does not require extra oversight or confirmation prompts; on Bambu printers, let the printer handle its own bed check (do not ask for bed clearance or inspect the bed on camera).
- **No AI attribution:** Never credit a model or harness in commits, PRs, issues, GitHub comments, or releases here or in the MCP repos, even when a skill says to: no model `Co-Authored-By` trailers, "Generated with" or "Created with" footers, "responding on behalf of" notes, or agent session links.
- **Background Mac work:** Keep background builds and diagnostics out of David's active window and cursor (don't pop open Terminal windows or foreground-activate unrelated apps).
- **Clean up after yourself:** Remove temporary worktrees, merged branches, build outputs, booted simulators, containers, and scratch caches/venvs you create when finished. Never touch `/Volumes/Spillover/bambu-printer-mcp-testing/` or Colima profile `bambu-fulu`.

## Reference docs

- Build, test, and deploy commands: [`docs/operations.md`](docs/operations.md)
- Repo architecture, hosts, bundle IDs, and paths: [`docs/infrastructure.md`](docs/infrastructure.md)
- Current release snapshot: [`docs/status/handoff.md`](docs/status/handoff.md)
- Distribution & signing: [`docs/distribution.md`](docs/distribution.md)
