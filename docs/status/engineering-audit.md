# Counterpart design and physics audit

29 December 2026. This review used source inspection, analytic examples, synthetic measurements and actual CAD exports. It included both printer MCPs and the shared Counterpart companion. It did not include a physical print, load test or printer trial.

## A useful counterexample

The phone stand looks identical in all three cases below. The example carries a [249 g phone](https://support.apple.com/en-us/148591). One load case adds a 1.5 N press. The calculation keeps the geometry, payload and each printed piece’s centre of mass fixed and varies only the effective density of the print.

| Assumed density | Printed mass | Result under the modelled cases |
| --- | ---: | --- |
| Solid PLA reference, 1.24 g/cm³ | 93.87 g | Stays upright under the press |
| 0.80 g/cm³ | 60.56 g | Stays upright under the press |
| 0.60 g/cm³ | 45.42 g | Tips under the press |

For this geometry (after flaring the lower neck so both hooks start fully on the back panel rather than in mid-air), the estimated lower boundary is **51.01 g** (51.35 g on the pre-flare neck). The calculation cannot tell where the slicer puts material. A different distribution of walls, infill or ballast moves the centre of mass. Sliding and twisting still need friction evidence. To reproduce the scenarios, run `phone_stand` unchanged, then add a `material_densities` entry for PLA to `PURPOSE` with each hypothetical density and label its source as a sensitivity case. These are hypothetical effective densities. The infill percentage alone cannot determine the printed mass.

## What the regression tests challenge

The test names below refer to the `tests` directory of either printer MCP. The two engines use the same calculations.

| Challenge | Expected behaviour | Test file |
| --- | --- | --- |
| Move a 6 mm bore from +7 to −7 mm while preserving volume and bounds. | Reject the STL paired with the unchanged STEP. Check the printable components separately from the merged preview. | `cad-mesh-regions.test.mjs`, `cad-project-3mf.test.mjs` |
| Move a plate’s bore 2 mm only in the installed view. | Reject the changed plate. The same plate rotated by 37° passes. The two shapes have the same volume, area and bounds before rotation. | `cad-purpose.test.mjs` |
| Push one cube corner through the opposite face or overlap two closed shells. | Detect the surface crossing even when edge counts, winding and signed volume look plausible. | `cad-mesh-regions.test.mjs` |
| Round a 0.29996 mm gap to 0.3 mm or set a 4 mm clearance above a 3 mm air gap. | Compare unrounded dimensions. A requested clearance cannot create support. | `cad-bodies.test.mjs` |
| Support a 40 × 40 mm roof with one 2 × 2 mm post. | Flag the remaining unsupported area. Review actual slice toolpaths for bridge and overhang behaviour. | `cad-manufacturability.test.mjs` |
| Move two 0.03 mm shims through each other between clear end positions. | Subdivide the path. Report unresolved intervals if a bound or search budget prevents a decision. | `cad-motion.test.mjs` |
| Close a jaw to the exact solid height of its spring with zero extra margin. | Reject coil bind and withhold the 9 N estimate. One millimetre past solid also fails. The example mount now leaves 3.59 mm nominal clearance at the stop. | `cad-motion.test.mjs`, `cad-examples.test.mjs` |
| Let two weights touch each other 57 mm above a part. Omit the magnets from a declared catch. | Trace a contact path to the part or its support. Identify missing hardware and reaction surfaces. | `cad-purpose.test.mjs` |
| Put a 50 × 40 × 0.16 mm shim under a 100 × 80 mm base. | Count only 2,000 mm² on the desk. With a 300 g load 44 mm off-centre, the computed margin goes from +15.2 to −9.8 mm. The base may rock onto another edge. | `cad-purpose.test.mjs` |
| Apply a vertical load on an 8 × 20 mm foot to a 10 × 40 mm bar. | Use 160 mm² of contact. Removing a 2 × 8 mm through-hole leaves 144 mm². Reject a gap, a side face or a pressure field that needs tension. | `cad-purpose.test.mjs` |
| Compress the 8 mm dimension of a 40 mm bar by 10%. | Reject the linear result even though the displacement looks small relative to the diagonal. Check the softer end of the modulus range too. | `cad-structural.test.mjs` |
| Give a soft core or a flexible root a much stiffer neighbour. | Check local shear and mixed material combinations. Two uniform endpoint calculations can both miss excess strain. | `cad-response.test.mjs`, `flexure.test.mjs` |
| Unload and reload a jaw. Every requested force is positive. | Check for a tensile reaction between readings. Once a one-sided contact opens, later bilateral calculations cannot establish grip. | `cad-response.test.mjs` |
| Request the S7 PLA fit for a 0° print, zero minimum stress, 10 Hz and one million cycles. | Select the 6.70 MPa amplitude from that test. The 11.38 MPa value belongs to fully reversed loading. Withhold the fitted amplitude at 30 Hz. Neither value is a safe working limit. | `service-evidence.test.mjs` |
| Pull near a corner of a magnetic joint while the external shear passes through the centre. | The shear alone suggests a coefficient of 0.20. Balancing the moment about the pressure centre requires at least 0.43. Reject 0.30 and leave full contact feasibility unresolved above the bound. | `magnetic-assemblies.test.mjs` |
| Offset magnetic pairs so both ends of the withdrawal stroke need less than 0.2 N. | The intermediate pull exceeds 0.35 N. Reject the release target and identify the peak as sampled. | `magnetic-assemblies.test.mjs` |
| Put magnets in stock and request a child-accessible closure. | Exclude magnetic options from the shortlist. For a flush, tool-free release, check recessed access. High-cycle and shear requirements add explicit life and load-path checks. | `architecture-inventory.test.mjs` |
| Add a second TPU grade to the inventory of a printer with one shared nozzle. | Keep the feasible single-grade recipe with different wall thicknesses. A rigid and flexible seam still needs its two materials. Count a tool accepting either filament diameter only once. | `printed-joint-recipes.test.mjs`, `architecture-inventory.test.mjs` |
| Try nesting the divided organizer trays by just 1 mm. | The divider intersects the second tray’s floor by 142.5 mm³. The open version clears at this depth. | `cad-examples.test.mjs` |
| Round the cable clip tips after setting the opening angle. | Measure the finished solids. The original 3.6 mm request produced 4.08 mm. The corrected default is 4.6 mm for a 5 mm cable, or 0.2 mm nominal travel per lip. | `cad-examples.test.mjs` |

### Second-pass audit additions

| Challenge | Expected behaviour | Test file |
| --- | --- | --- |
| Apply `safety_factor = 2` to a magnetic joint where gravity pushes the lid into its seat while an imposed load pulls it open. | Keep stabilizing dead load unfactored (`1.0×`) while scaling imposed load (`2.0×`) so safety factors never inflate stabilizing gravity into a false pass. | `pass2-engineering-audit.test.mjs`, `magnetic-assemblies.test.mjs` |
| Interpolate a pull curve of 10 N at 0 mm and 2 N at 2 mm to an intermediate 1 mm gap against a 4 N opening load. | Because dipole pull decays convexly, bracket the gap conservatively as `[2, 6] N` rather than linearly interpolating 6 N, and report a shortfall. | `pass2-engineering-audit.test.mjs`, `magnets.test.mjs` |
| Hang a 300 g weight 500 mm out from a 60 × 38 mm vertical VHB pad, or run `spring_grip_mount` on its original 60 × 38 mm pad. | Integrate tensile cleavage/peel stress analytically over the bonded triangles and combine with shear in the 57 cm²/kg static area screen; widen `spring_grip_mount` to 108 × 38 mm (offset `pad_x = 18` to clear the `aim` sweep). | `pass2-engineering-audit.test.mjs`, `cad-purpose.test.mjs`, `cad-examples.test.mjs` |
| Hang a brick 30 mm off a single 10 mm ledge (`len(rests) == 1`), or push a part 5 mm into `world:wall`. | Evaluate CoM support on single resting contacts instead of bypassing them, and reject bidirectional penetration into world surfaces. | `pass2-engineering-audit.test.mjs`, `cad-purpose.test.mjs` |
| Measure a 20 mm unsupported bridge over air or a shallow 5° continuous overhang. | Recover un-eroded bridge polygons (reporting >= 19.5 mm instead of losing 0.7 mm to morphological erosion) and cluster shallow overhang bands. | `pass2-engineering-audit.test.mjs`, `cad-manufacturability.test.mjs` |
| Feed G-code with 0.0005 mm `G2`/`G3` micro-arcs, `M620..M621` purge moves, variable-layer-height interleaved weaves, transverse sparse infill, or a body floating at `Z = 0.20 mm`. | Avoid 360° micro-arc wraparound and false purge bridges, preserve interleaved weave transitions, downgrade transverse infill to `sensitivity_only` with an explicit flag, and detect low-Z floating bodies (`plate_mm = 0.15`). | `pass2-engineering-audit.test.mjs`, `slicer/manufacturing-check.test.mjs`, `beam-evidence.test.mjs`, `section-probe.test.mjs`, `floating-regions.test.mjs` |
| Mark a CAD run `final: true` while `bodies` reports `below_bed`, unseated `above_bed`, `severed`, or `print_in_place` with `fused` parts. | Refuse final selection and set `ready: false` / `final_refused` in both MCPs' `cad-engine` while accepting seated stacked bodies (`rests_on`); Counterpart enforces `ready` and `final_refused`. | `cad-engine.test.mjs`, `services/companion/tests/pass2-gates.test.mjs` |
| Inspect cookbook bed geometry, spring kinks, and material metadata. | Replace overhanging circular bed fillets with 45° bed chamfers and flat contact strips (`broom_grip`, `desk_edge_cable_holder`, `threaded_jar`, `desk_clamp_hook`, `hinged_box`, `swept_hook`, `wall_hook`, `spring_grip_mount`), use exact `G1` tangent transitions on `trigger_capo`'s hairpin, keep `plant_pot` rim transitions <= 45°, fix `Generic PC`/`PA-CF`/`PE-CF` densities, and exclude `0.2 mm` nozzles on abrasive PLA Glow/Galaxy/Metal. | `pass2-engineering-audit.test.mjs`, `cad-examples.test.mjs`, `cad-materials.test.mjs` |

## Independent checks

The two servers include the same seeded tests. Run `tests/cad-reference.test.mjs` with the pinned runtime for the stability, relaxation and STEP cases, and `tests/printed-joint-recipes.test.mjs` for inventory. Each comparison uses a separate calculation or a transformation with a known result.

- An independent line-of-action and tilt calculation checked 1,500 rectangular supports with varied dimensions, load angles, centres of mass and acceleration. The engines agreed on all 906 unstable cases and all 594 stable cases. The set included 500 cases within 0.01 mm of tipping.
- Both engines agreed with a separate search over 26,460 combinations of joint, stock, tools and independent paths. The test tries every nonempty subset of six spools. It assigns each selected spool to a different tool. Unknown tool data can leave a route possible and unverified.
- In 2,000 synthetic relaxation histories, a separate numerical calculation found 38 cases where checking only the requested readings missed a negative reaction between them. Both engines found all 38.
- The installed-shape check accepted 96 independently exported rigid transformations of the same STEP geometry. Moving only the bore failed the check.

## What the user should see

In the [companion contract](../protocols/mcp-contract.md), `valid` describes checked geometry. `ready` means the model cleared the applicable blocking requirements. Review the unresolved findings, assumptions and check scope as well. A preview can be available for editing while the printable project is withheld. A resumed pass must only return files named by its selected receipts. The companion tests cover an older model left on disk, changed evidence, missing printable parts and measurements from a different spool. In a Material Lab regression, the answer omits that a requested 365-day hold exceeds the recorded PCTG creep data. Counterpart restores the limitation from the tool receipt beside the answer.

## Reproducing the checks

From either printer MCP checkout, export `CAD_PYTHON` to the Python executable in its verified CAD runtime. In Bash or Zsh, the following selection exercises the counterexamples above. The full CAD suite also covers collision, recovery, export, measurement and rendering.

```sh
npm run build
CAD_TEST_PYTHON="$CAD_PYTHON" CAD_RENDER_PYTHON="$CAD_PYTHON" \
node --test --test-concurrency=2 \
  tests/cad-{bodies,design-checks,examples,manufacturability,mesh-regions,motion,pass,project-3mf,purpose,reference,response,structural}.test.mjs \
  tests/{architecture-inventory,flexure,magnetic-assemblies,magnets,printed-joint-recipes,service-evidence}.test.mjs
```

For the full confined run, set `CAD_DATA_DIR` to the verified installation directory that contains `runtime/`. Run the cookbook separately so it has the engine to itself.

```sh
CAD_E2E_DATA_DIR="$CAD_DATA_DIR" node --test --test-concurrency=1 \
  tests/cad-{real,project-3mf,assembly,view}.test.mjs
CAD_COOKBOOK_DATA_DIR="$CAD_DATA_DIR" node --test tests/cad-examples.test.mjs
```

The companion’s Material Lab tests use `PRINTER_HANDOFF_BAMBU_ENTRY` and `PRINTER_HANDOFF_MCP_3D_ENTRY` to reach the corresponding built servers over stdio. Tests that require missing runtimes or fixtures report a skip.

## Where calculations stop

- For sustained tape loads the screen uses the area guidance in [3M’s 5930 data sheet, page 4](https://multimedia.3m.com/mws/media/2366476O/3m-vhb-tape-5930.pdf#page=4). The short-duration guidance cannot establish sustained capacity, peel performance or bond preparation.
- For the spring mount, the [Lee Spring LCM060C 13 catalogue entry](https://www.leespring.co.uk/sites/default/files/2020-01/Compression_Springs_Lee_Spring_UK_Eng.pdf#page=51) gives a 35 mm free length and 9.91 mm solid height. With the revised 13.5 mm stop tube, the spring uses 85.7% of available deflection (`stroke_used_percent`) and leaves 3.59 mm before coil bind (`above_solid_mm`). The 7.92–12.62 N estimates assume a constant spring rate. Verify the actual working range, assembly tolerances and grip.
- For the clicker, [Qiu, Lang and Slocum, equation 46](https://bdml.stanford.edu/twiki/pub/Main/PerchingPapers/bistable_beams.pdf#page=5) gives an ideal strain estimate of 1.80% including the axial term. The printed frame, stops and shuttle affect the real mechanism. Check the force through the stroke and both unloaded positions before claiming bistability.
- Mesh comparisons have finite sampling and tolerance. A clean result cannot exclude every tiny feature, coplanar defect or collision along an unresolved path.
- The linear displacement calculation uses declared supports and material properties. It does not predict breaking load, fatigue, creep or layer separation. Physical testing needs the actual orientation, material, process, temperature and service duration.
