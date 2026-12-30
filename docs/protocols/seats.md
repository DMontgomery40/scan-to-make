# Together and the objects that fit a design

## Coordinates

The installed assembly and the scan use millimetres with +Z up. The origin of each matters.

- The **plate** is the printable STL or 3MF. Keep its layout, bodies, filament assignments and hashes intact. The **installed part** is the design engine's verified use pose. It contains only the components a user would see on the object. These frames can differ even when the bounding boxes happen to match.
- The **scan** uses world coordinates after USD transforms, `metersPerUnit` and the up axis. For a Y-up capture in metres the point (x, y, z) becomes (1000x, −1000z, 1000y). Preserve the original origin. In the MCP use `load_scan(name, source_units="m", up_axis="y", ground=False)` for the capture converter's OBJ. The grounded copy STL has a different origin.
- A seat places **one instance of the object being held**. A rack may show several copies. Several clamps on the same stand still show one stand. A whole-object replacement may declare `replacesScan: true` on its single seat so the surfaces do not flicker over one another.
- A component pose moves **one printed piece** of an older kit into its mounted position. It does not duplicate the scan. The MCP enumerates the connected pieces and applies one rigid transform per index. The original STL remains untouched.

## Seat transform

```json
{"name":"left","rotationDeg":[0,0,0],"translationMm":[-71.32,-26.04,1.75],
 "check":{"minimumGapMm":0,"interferenceMm3":379.67,"clear":false}}
```

Rotate around the fixed X, Y and Z axes in that order through the origin, then translate. For column vectors use Rz·Ry·Rx. The worker can send these same values as `rotation_deg` and `translation_mm` to `cad_check_fit`. An optional check reports what that tool measured. A visually plausible placement alone says nothing about forces, retention or clearance.

### A measured correction to the capture

An optional `sizeReference` contains `label`, `scanMm` and `measuredMm`. Use the same two landmarks on the capture and on the real object. The label (1–120 characters) and measurement must agree with the project's confirmed measurement. An accepted suggestion, a pocket dimension or a clearance target cannot supply it. The recorded scan span must agree too when available.

Each seat in a view must use the same reference. Apply the positive ratio `measuredMm / scanMm` about the scan origin before the rotation and translation. The converter and the engine's `load_scan(reference_mm=(scanMm, measuredMm), ground=False)` use the same convention. The accepted ratio is 0.5 to 2 inclusive. A recheck receives the earlier reference and must preserve it when placing the same scan. The original capture and printable geometry stay unchanged.

## New and saved designs

1. A fit pass with a scan reports seats for the installed geometry. An unchanged answer preserves verified placement. A new mesh or scan invalidates the old placement. The companion checks finite transforms, distinct seats, the two bounds and source identities. A rejected placement leaves the print available.
2. The companion queues current results and sealed revisions at startup and on access. It gives an opened project priority. Recovery uses stored geometry and local MCP readers. It can restore a missing inherited scan from the recorded source. It never runs a saved design script, spends a model turn in the background or creates another design to repair the view.
3. The MCP can verify a saved use STEP against the actual printable bodies, recover a single solid from a receipt or enumerate an old kit. A multi-body plate with no verified placement stays off Together until a placement is available. Keep the original scan and print accessible. The companion can identify a capture support for removal from the preview only.
4. Each `current/` or `versions/<id>/` gets its own derived `use.stl` and, when packable, `together.usdz`. The assembly record ties them to the exact printed model, scan, seats and preview recipe. Check for stale inputs again under the project lock before replacing derived media. Original print bytes, print history and project ordering stay intact. A missing or damaged scene can be rebuilt.
5. The iPhone, iPad and Mac prefer that one scene for interactive viewing. The same geometry supplies the companion poster for Android, Linux and size-limited clients. Older single-mesh placements can still draw the installed mesh with its own seats when the scene is unavailable. The **Your part** view continues to show the printable result. **What you scanned** keeps the original capture.

### Older projects and interrupted upgrades

A placement binds the exact scan, the printable file, the display mesh, the coordinate frame and the seats. An explicit matching model-frame placement can describe multiple bodies. A component inspection can reveal a kit where an older placement was tentative. An incomplete list must never turn into a partial assembly. If the reader is temporarily unavailable, keep usable older views and revisit unchecked layouts when it returns.

Changing from the printed frame to a recovered use frame needs evidence that the recorded coordinates carry across. Overlapping bounds alone are insufficient. An ambiguous placement stays available to the placement pass as prior evidence. A failed placement attempt on an earlier revision cannot invalidate a good current view. The archived and current revisions keep separate placements even when their print files match.

## User-requested placement

`POST /v1/objects/<id>/locate` or `objects.locate` starts an explicit placement pass. Omit the body for the current result, or select a sealed revision with `versionId`. **See it together** requests a missing placement. **Recheck Placement** sends `refresh: true` to revisit an existing placement. The pass receives the relevant scan, geometry and any enumerated components. It may return seats and, for a kit, `componentPoses`. A model file in the response fails the pass. Printing and active design work take precedence. A failed recheck preserves a good placement. A successful recheck returns the project to its prior state.

## Regression checks

Run `npm test` in `services/companion` with the capture converter's Python environment on PATH, or point `CAPTURE_TEST_PYTHON` to that interpreter. The tests in `tests/objects-together.test.mjs` create unrelated shapes at different origins with new IDs, pack them, reopen a saved library and read the served geometry back. They compare world coordinates, revision selection, poster inputs and print digests. Also run `tests/cad-assembly.test.mjs` in both MCPs and the shared gallery fixtures on the clients. New regression cases should vary geometry, identities and revision order so a project-specific workaround cannot satisfy them.
