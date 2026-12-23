# Counterpart (Scan to Make)

Counterpart is the front-end companion app (iPhone, iPad, Mac, Android, Linux) for LiDAR/photo object capture and scan cleanup (`tools/scan-repair`, `tools/scan-correct`, `tools/capture-mesh-convert`). Slicing, printer control, filament systems, and CAD/design backend work live in the two printer MCP servers: [bambu-printer-mcp](https://github.com/DMontgomery40/bambu-printer-mcp) and [mcp-3D-printer-server](https://github.com/DMontgomery40/mcp-3D-printer-server).

## Architecture boundaries

- **Keep printer/slicer/CAD backend logic in the MCPs, not the app.** Code that changes when a printer, slicer, firmware, filament system, Blender, or Fusion changes belongs in both MCP repos. The app and its embedded companion call MCP tools, render structured results, and pass user choices through — no branching on MCP package/slicer names, printer-model tables, or hardcoded slicer presets. Read both MCP repos before building printer, slicing, or design features.
- **Platform parity:** Keep user-facing features working across iPhone, iPad, Mac, Android, and Linux. Don't let a failing secondary platform block shipping working fixes for the others. Android-specific notes are in [`android/AGENTS.md`](android/AGENTS.md).
- **Apple platform baseline:** Target iOS/macOS 27.x and Liquid Glass. Check current Apple developer documentation rather than relying on stale APIs, and use Apple's frameworks for LiDAR and Object Capture unless a real constraint forces a custom piece.

## Hard boundaries

- **No agent/user memories:** Do not write rules or instructions to agent memory files (`~/.claude/projects/*/memory/`, `~/.codex/memories/`, `~/.claude/rules/`, etc.).
- **Physical printer safety:** Never start a physical print autonomously, and never stop, pause, or resume a real printer outside Counterpart's UI. On Bambu printers, let the printer handle its own bed check — do not ask for bed clearance or inspect the bed on camera.
- **No AI attribution:** Never add model `Co-Authored-By` trailers, "Generated with" footers, or agent session links to commits, PRs, or releases here or in the MCP repos.
- **Don't disrupt the Mac desktop:** Keep background work out of David's active window and cursor (no popping open Terminal windows or foreground-activating apps).
- **Clean up after yourself:** Remove temporary worktrees, merged branches, build outputs, booted simulators, containers, and scratch caches/venvs you create when finished. Never touch `/Volumes/Spillover/bambu-printer-mcp-testing/` or Colima profile `bambu-fulu`.

## Reference docs

- Build, test, and deploy commands: [`docs/operations.md`](docs/operations.md)
- Repo architecture, hosts, bundle IDs, and paths: [`docs/infrastructure.md`](docs/infrastructure.md)
- Current release snapshot: [`docs/status/handoff.md`](docs/status/handoff.md)
- Product spec & UI parity: [`docs/design/overhaul/PRD.md`](docs/design/overhaul/PRD.md)
- Distribution & signing: [`docs/distribution.md`](docs/distribution.md)
