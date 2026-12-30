# Counterpart design and physics audit

29 December 2026. This review used source inspection, analytic examples, synthetic measurements and actual CAD exports. It included both printer MCPs and the shared Counterpart companion. It did not include a physical print, load test or printer trial.

## A useful counterexample

The phone stand in the cookbook used to pass. At a solid 93.87 g it stayed upright, and the report added that it would tip below 51.01 g. Bambu Studio's stock 0.20 mm profile slices that same model at 44.3 g on an X1C and 44.1 g on an A1. The version most people would print was the version that tipped.

The engine now weighs a light everyday slice as well as the solid model. It assumes 0.8 mm of shell and 15% infill, which came within about 8% of eight real slices. If a part only stands because it is heavy, `ready` stays false and the report gives the mass it needs. The stand has a deeper foot and slices at 48.4 g. In the modelled cases it stays upright on the phone's weight alone.

The model cannot tell where the slicer puts material, and sliding still needs friction evidence.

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
| Round the cable clip tips after setting the opening angle. | Measure the finished solids. The original 3.6 mm request produced 4.08 mm. The mouth now follows the cable size and is 4.7 mm for a 5 mm cable, or 0.15 mm travel per lip and about 2% strain. | `cad-examples.test.mjs` |

### Second-pass audit additions

| Challenge | Expected behaviour | Test file |
| --- | --- | --- |
| Apply `factor = 2` to a magnetic joint where gravity pushes the lid into its seat while an imposed load pulls it open. | Keep stabilizing dead load unfactored (`1.0×`) while scaling imposed load (`2.0×`) so safety factors never inflate stabilizing gravity into a false pass. | `pass2-engineering-audit.test.mjs`, `magnetic-assemblies.test.mjs` |
| Interpolate a pull curve of 10 N at 0 mm and 2 N at 2 mm to an intermediate 1 mm gap against a 4 N opening load. | Because dipole pull decays convexly, bracket the gap conservatively as `[2, 6] N` rather than linearly interpolating 6 N, and report a shortfall. | `pass2-engineering-audit.test.mjs`, `magnets.test.mjs` |
| Hang a 300 g weight 500 mm out from a 60 × 38 mm vertical VHB pad, or run `spring_grip_mount` on its original 60 × 38 mm pad. | Integrate tensile cleavage/peel stress analytically over the bonded triangles and combine with shear in the 57 cm²/kg static area screen; widen `spring_grip_mount` to 108 × 38 mm (offset `pad_x = 18` to clear the `aim` sweep). | `pass2-engineering-audit.test.mjs`, `cad-purpose.test.mjs`, `cad-examples.test.mjs` |
| Hang a brick 30 mm off a single 10 mm ledge (`len(rests) == 1`), or push a part 5 mm into `world:wall`. | Evaluate CoM support on single resting contacts instead of bypassing them, and reject bidirectional penetration into world surfaces. | `pass2-engineering-audit.test.mjs`, `cad-purpose.test.mjs` |
| Measure a 20 mm unsupported bridge over air or a shallow 5° continuous overhang. | Recover un-eroded bridge polygons (reporting >= 19.5 mm instead of losing 0.7 mm to morphological erosion) and cluster shallow overhang bands. | `pass2-engineering-audit.test.mjs`, `cad-manufacturability.test.mjs` |
| Feed G-code with 0.0005 mm `G2`/`G3` micro-arcs, `M620..M621` purge moves, variable-layer-height interleaved weaves, transverse sparse infill, or a body floating at `Z = 0.20 mm`. | Avoid 360° micro-arc wraparound and false purge bridges, preserve interleaved weave transitions, downgrade transverse infill to `sensitivity_only` with an explicit flag, and detect low-Z floating bodies (`plate_mm = 0.15`). | `pass2-engineering-audit.test.mjs`, `slicer/manufacturing-check.test.mjs`, `beam-evidence.test.mjs`, `section-probe.test.mjs`, `floating-regions.test.mjs` |
| Mark a CAD run `final: true` while `bodies` reports `below_bed`, unseated `above_bed`, `severed`, or `print_in_place` with `fused` parts. | Refuse final selection and set `ready: false` / `final_refused` in both MCPs' `cad-engine` while accepting seated stacked bodies (`rests_on`); Counterpart enforces `ready` and `final_refused`. | `cad-engine.test.mjs`, `services/companion/tests/pass2-gates.test.mjs` |
| Inspect cookbook bed geometry, spring kinks, and material metadata. | Replace overhanging circular bed fillets with 45° bed chamfers and flat contact strips (`broom_grip`, `desk_edge_cable_holder`, `threaded_jar`, `desk_clamp_hook`, `hinged_box`, `swept_hook`, `wall_hook`, `spring_grip_mount`), use exact `G1` tangent transitions on `trigger_capo`'s hairpin, keep `plant_pot` rim transitions <= 45°, fix `Generic PC`/`PA-CF`/`PE-CF` densities, and exclude `0.2 mm` nozzles on abrasive PLA Glow/Galaxy/Metal. | `pass2-engineering-audit.test.mjs`, `cad-examples.test.mjs`, `cad-materials.test.mjs` |

### Third-pass audit additions

All of these are in `pass3-engineering-audit.test.mjs` in both printer servers. Seventeen of its 18 tests fail on the code before this pass.

| Challenge | Expected behaviour |
| --- | --- |
| Hold a disc magnet against a steel plate. | The ideal formula reads 23–34% above twelve ratings published by supermagnete.de. With a contact allowance, the weak end of the estimate stays at or below all twelve ratings (within a 0.5% tolerance), while four upper endpoints exceed the listed ratings. |
| Use a named magnet grade in a warm place. | Lower the weak end by Arnold's reversible coefficient. Treat 60 °C as the limit for plain N52 and N55. |
| Ask whether an indoor nylon arm is stiff enough. | Use damp specimens as well as dried ones. When a grade has only dried data, a pass becomes `check_conditions`. |
| Load a Z-printed PLA Silk arm to 28.8 MPa while it stays inside its travel limit. | Compare root stress with the published 21 ± 5 MPa and say that it can break first. |
| Screw a hook to a wall with no screw hole, or put both screws at the bottom. | Ask for the hole. Report the pull on the most loaded screw, 167 N for an 8 kg bag on that hook. |
| Draw a pot partly inside the wall, or press a 22 mm bearing into a 21.2 mm PLA bore. | Refuse both. |
| Describe a dish for car keys. | Treat it as furniture. It does not need crash or dashboard-heat checks. |
| Print a 2° to 10° underside, a round hole, and a small closed room. | Flag the slope over its whole length, pass the hole, and give the room's true width. |
| Slice a 10 mm hole through 20 mm of plastic, or a wide table top. | Measure the gap to supported material. The old check reported path length, up to 7,664 mm for the table. |
| Slice an 8-wall flange, a block floating 0.3 mm from its neighbour, and an 80° vase. | Report the flange as a hanging ledge, refuse the block, and flag the vase. |
| Change the size of the hinged box, jar, cable clip or capo. | The lid clears the box or the size is refused, the jar thread engages by about 207°, and the capo spring keeps its length when bent. |

The toolpath changes were compared on 268 real slices of known shapes. A 20 mm bridge reads 19.8–20.1 mm and a 3 mm lip reads 3.02 mm.

### Review of the third pass

Three fresh reviewers then attacked the third pass and the code around it. They proved 26 more defects, ten of them in the third pass's own changes. All 26 are fixed. Checking those fixes on other bed sizes then exposed two faults in prime tower and plate placement, also fixed. The tests are in `pass3-review-audit.test.mjs` and `slicer/cli-profile-safety.test.mjs`, and each fails on the code before the fix.

| Challenge | Expected behaviour |
| --- | --- |
| Slice plate 2 of a two-plate, two-colour project in Bambu Studio. | Keep the layout and return plate 2. Studio used to pack everything onto plate 1, and the empty plate 2 was reported as a success. Real slices of plate 1, plate 2 and both now come out right on an A1 mini, X1C, H2D and H2C, each with its own prime tower. |
| Slice a two-colour project on an A1 mini. | Keep the prime tower on the 180 mm bed. Studio's default spot is off it, so these slices used to fail. |
| Edit one setting of a custom filament on a two-nozzle printer. | Change only that setting. The X2D's second nozzle used to lose its 3 mm retraction. |
| Drive a self-tapping screw, melt in a heat-set insert, or push hardware into TPU. | Accept them. The new press-fit check had refused all three. |
| Hang an offset load on several screws. | Use the rigid-plate bolt-group rule. Three layouts match hand calculations of 54.88, 42.06 and 27.27 N. |
| Slice a 12° or 15° slope, or a short arm held at one end. | Ask for a review. The first version of the new toolpath check passed them. A 20° slope and a 30 mm round hole still pass. Bambu Studio warns about the same arms. |
| Rate dried nylon, or a hot magnet of unknown grade. | Do not take dried strength for strength in a room. Stop an unknown grade at 60 °C. |
| Touch up a scan of a box, a ball, a pencil point or a ring on a turntable. | Keep its size, close the ring's underside as a ring and leave the turntable out. |
| Measure a scanned object that stands on something flat. | Name the flat piece as a possible support when it cannot be told apart from the object. |
| Hold a ball in a socket. | Count the socket as retention only if its mouth is smaller than the ball. |

### Follow-up audit pass

Independent code reviews of the third pass found and fixed another 22 issues across both MCPs (`pass4-cad-audit.test.mjs`, `pass4-slicer-audit.test.mjs`): layered beams preserve per-layer strength/humidity checks and actual skin-modulus stress; screw pull-out includes pressing and worst-direction shock loads and restricts anchor/wall exemptions to real fasteners; standalone magnetic coupling shares grade temperature ceilings and requires matched test temperatures for local readings; vehicle-qualified mounts (`car door`, `car seat`, `truck bed`) stay vehicle parts; soft material elsewhere no longer exempts rigid bearing seats; lower slopes cannot hide unrelated overhead cantilevers; `cad_run` body blockers set `ready: false`; scan repair checks coplanarity before bridging opposite rims; turntable removal shifts profile heights by `h - cut`; large 580–600 strand bridges always sample each clipped midpoint and flag budget overflow as `partial`; `effect_plate_temp` is extracted from `CONFIG_BLOCK`; H3C High Flow provenance reads the compiled variant and bounds scaled MVS; incomplete multi-plate or zero-G-code slices fail before caching; standalone processes preserve `curr_bed_type` overrides; explicit `arrange: false` fits plates to the target bed; saved cross-printer multi-plate projects (such as X1C 2-plate projects sliced for H2D or A1 mini) relocate plates and recompute unreachable per-plate prime towers; `sliceCacheKey` hashes only file-valued arguments; and remote slicing validates capabilities before recording recipes.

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
  tests/{architecture-inventory,flexure,magnetic-assemblies,magnets,pass2-engineering-audit,pass3-engineering-audit,pass3-review-audit,printed-joint-recipes,service-evidence}.test.mjs
```

For the full confined run, set `CAD_DATA_DIR` to the verified installation directory that contains `runtime/`. Run the cookbook separately so it has the engine to itself.

```sh
CAD_E2E_DATA_DIR="$CAD_DATA_DIR" node --test --test-concurrency=1 \
  tests/cad-{real,project-3mf,assembly,view}.test.mjs
CAD_COOKBOOK_DATA_DIR="$CAD_DATA_DIR" node --test tests/cad-examples.test.mjs
```

The companion’s Material Lab tests use `PRINTER_HANDOFF_BAMBU_ENTRY` and `PRINTER_HANDOFF_MCP_3D_ENTRY` to reach the corresponding built servers over stdio. Tests that require missing runtimes or fixtures report a skip.

## Where calculations stop

- Two magnets touching each other are reported at the ideal value. That matches laboratory pulls of 3 mm pairs within 8%, but [supermagnete](https://www.supermagnete.de/eng/faq/What-is-the-difference-between-the-combination-magnet-magnet-and-magnet-iron) says such a pair holds the same as one magnet on iron, which the engine puts about a quarter lower. The report says so for gaps under 0.5 mm. Test a touching joint before relying on it.
- OrcaSlicer 2.4.0-dev's command line crashed (`SIGSEGV` in `PartPlate::invalidate_plate_name_texture`, guarded upstream in newer OrcaSlicer source) on the engine's two-plate, two-colour test project, before and after these fixes. Slice such projects in Bambu Studio.
- For sustained tape loads the screen uses the area guidance in [3M’s 5930 data sheet, page 4](https://multimedia.3m.com/mws/media/2366476O/3m-vhb-tape-5930.pdf#page=4). The short-duration guidance cannot establish sustained capacity, peel performance or bond preparation.
- For the spring mount, the [Lee Spring LCM060C 13 catalogue entry](https://www.leespring.co.uk/sites/default/files/2020-01/Compression_Springs_Lee_Spring_UK_Eng.pdf#page=51) gives a 35 mm free length and 9.91 mm solid height. With the revised 13.5 mm stop tube, the spring uses 85.7% of available deflection (`stroke_used_percent`) and leaves 3.59 mm before coil bind (`above_solid_mm`). The 7.92–12.62 N estimates assume a constant spring rate. Verify the actual working range, assembly tolerances and grip.
- For the clicker, [Qiu, Lang and Slocum, equation 46](https://bdml.stanford.edu/twiki/pub/Main/PerchingPapers/bistable_beams.pdf#page=5) gives an ideal strain estimate of 1.80% including the axial term. The printed frame, stops and shuttle affect the real mechanism. Check the force through the stroke and both unloaded positions before claiming bistability.
- Mesh comparisons have finite sampling and tolerance. A clean result cannot exclude every tiny feature, coplanar defect or collision along an unresolved path.
- The linear displacement calculation uses declared supports and material properties. It does not predict breaking load, fatigue, creep or layer separation. Physical testing needs the actual orientation, material, process, temperature and service duration.
