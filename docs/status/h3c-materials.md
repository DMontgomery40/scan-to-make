# Printing with the materials you have

Engineering snapshot · 29 December 2026 · Counterpart development builds

**Start with the loaded and saved spools, the tools actually available and the part's job.** Public evidence can often settle a choice of material, orientation, wall design or process. The biggest residual uncertainties are the specific contact surfaces, local toolpaths, moisture and conditioning, layer adhesion, time under load and the dimensions achieved on this particular setup.

For a normal design, Counterpart uses that evidence immediately. The user can also ask an engineering question without creating or printing anything. A useful example is “How does replacing the central 2 mm of a 6 mm thick ASA beam with TPU change its deflection under a 10 N end load, if it is 20 mm wide, projects 80 mm indoors and prints flat? What if the bond slips?” Compare the homogeneous section, the composite with full shear transfer and the case where the insert cannot transfer shear. Report deflection separately from failure load. The bending calculation alone cannot rate the joint.

## Where the evidence lives

The two printer servers own the same materials, calculations, process plans, recipes and reference geometry. Counterpart passes the current selection and observations and shows the result on each client. The [protocol](../protocols/mcp-contract.md) describes the boundary. In each printer checkout, see `docs/ENGINEERING.md` for runnable questions and `docs/printed-beams.md` for joints and source archives.

| Decision | Use now | Measure only if it could change the answer |
| --- | --- | --- |
| Which spools and tools can do the job? | Current trays, external feeds, library spares, printer capabilities and slicer profiles. Match diameter, nozzle type, available paths and common thermal window. | Unidentified tooling, a particular insert or stock condition that changes the proposed construction. |
| Which way should the load run? | Directional stiffness, strength and impact tests for the named grade, build axis, test method and treatment. Check bending, shear, failure mode and service temperature separately. | A test in the weak direction, a representative sparse section, an unusual chamber history, or sustained loading near a limit. |
| Will it fit, grip, slide or recover? | Clearances, interference, hard stops, geometry checks and a specified surface pair. Friction capacity needs normal force. Free clearance alone provides none. | Finished dimensions, normal preload and breakaway or sliding force at the actual load, surface and dwell. |
| Will a seam hold? | Mechanical captures, matched inserts, shear keys, peel moments, release direction and the real seating gap. Check both directions and all retained components. | Actual pull, peel, contact loss, flexible pull-through, tolerances and life of a cycle-loaded latch. |
| What finish will the user see? | Process-specific trials for clarity, diffusion, sheen, directional ironing, color mixing and tool changes. Verify the sliced roads at the intended feature. | Optical haze, transmission, gloss and color on the actual wall, face, lighting, grade and lot. |

A missing exact sheet should produce the best labeled estimate that applies. Keep unrelated grades as comparison evidence, outside the user's design choices. If a property cannot be transferred, solve for the stiffness, clearance or load the part needs and show the assumptions. Indoor service is an ordinary assumption. Outdoor use of hygroscopic stock may justify a question about wet service. Ask only when the answer would change the result. The app can relay choices and a custom response via MCP elicitation.

## What changed when we checked the sources

- **Axis can reverse the comparison.** [Bambu ASA](https://store.bblcdn.com/ad7b08230c164e72856cffbe06bb7dc9.pdf) reports ISO 179 impact results of 41.0 kJ/m² in XY and 4.9 in Z. [Bambu PETG HF](https://store.bblcdn.com/ce12d65176a94f1086e6aefa238e62e2.pdf) reports 31.5 and 10.6. A [second PETG HF sheet](https://store.bblcdn.com/s6/default/20423d7f839c4a66b9712508549c68b4/Bambu_PETG_HF_TDS.pdf) with the same version label reports 7.6 in Z. Preserve the source hash. These are annealed, dried specimens. Neither number is a part's rated load.
- **Product identity matters.** [Bambu TPU for AMS](https://store.bblcdn.com/s6/default/eb5be21c22dd404094cff677bc0b0817/Bambu_TPU_for_AMS_Technical_Data_Sheet.pdf) is nominally 68D. A generic AMS-compatible TPU does not inherit 68D. The 75A, 2.85 mm path has distinct hardware requirements. Durometer and elongation do not supply a stress–strain curve.
- **The missing context can be in the test itself.** [3D-Fuel Pro PCTG](https://cdn.shopify.com/s/files/1/0027/5339/6848/files/3D-Fuel_Pro_PCTG_TDS_9-2-25.pdf?v=1756827548) combines molded and printed evidence. Keep undirected figures separate. Distinguish Izod, Charpy, notched, unnotched, test temperature and units before comparing. Its reported light transmission cannot be applied to an arbitrary printed wall.
- **The slicer controls construction.** The [Bambu multi-material guide](https://wiki.bambulab.com/en/h2/manual/soft-and-hard-filament-multi-material-printing-guide) includes two working H2D project archives. Their straight, touching material regions become interleaved through [Studio's beam generator](https://github.com/bambulab/BambuStudio/blob/master/src/libslic3r/Interlocking/InterlockingGenerator.cpp). The [H3C showcase](https://bambulab.cn/zh-cn/h3c/showcase) illustrates additional uses. We inspected the original H2D files directly. The individual H3C MakerWorld project downloads were unavailable. An H3C transfer test with PETG Translucent and TPU 90A found 465 alternating interface cells with the feature enabled and none in the disabled control. This verifies deposited geometry. It supplies no measured pull strength.
- **Practitioner results matter.** [My Tech Fun](https://www.mytechfun.com/video/183) publishes test setups and measurements, including creep. [Bambu operators](https://forum.bambulab.com/t/how-to-print-with-translucent-filaments/128728) compare results on translucent filament. [Prusa's ironing guidance](https://help.prusa3d.com/article/ironing_177488) and [operator comparisons](https://www.reddit.com/r/BambuLab/comments/1jtgw5c/) inform surface trials. The source list, reported outcomes and translation into settings live in `src/slicer/process-plan.ts`. Keep reported printer, geometry, material, settings and conditions together. For an observed conflict, let the slicer explain what needs changing.

## Coverage and remaining risk

The local Studio 02.09.02.65 profile audit resolved 75 distinct H3C material IDs. The data contain 45 branded records with reference sheets and four alternate references, 30 generic material IDs, and 56 comparison records covering 49 other grade labels. Support materials and expanding foams have different purposes from structural stock. A custom library entry can be considered even if its supplier does not appear in these tables.

The H3C slice matrix checked **474 profile and hardware combinations** across 0.2, 0.4, 0.6 and 0.8 mm nozzles. It comprised 249 standard routes, 219 high-flow routes and 6 TPU 2.85 routes. On the test geometry, 420 passed without an advisory and 54 reported a PETG grid crossing advisory. The 108 alternate infill runs passed. These are offline slices on supported configurations. They do not show that any specific owner has all those tools or that every filament combination can print together.

We hid a grade, its other editions and any shared source before predicting its result from eligible peers. Of 747 eligible property/axis cases, 522 had an estimate and 273 of those fell inside the remaining published spread. The spread is descriptive. A similar product can land outside it.

| Held-out property | Cases with predictions | Error on predicted cases |
| --- | ---: | ---: |
| Flat flexural modulus | 54 of 70 | 14.86% median absolute error |
| Upright flexural modulus | 35 of 54 | 23.89% median absolute error |
| Flat bending strength | 51 of 66 | 10.61% median absolute error |
| Flat notched impact | 35 of 51 | 51.47% median absolute error |
| Upright notched impact | 0 of 5 | No eligible peers |
| Heat deflection at 0.45 MPa | 51 of 66 | 10.94 °C mean absolute error |

A different experiment hid an interior temperature while retaining other temperatures for that same material and test setup. Median absolute error was 4.38% for 52 modulus values, with a worst miss of about 84%. For 134 withheld creep observations the mean absolute displacement error was 0.080 mm and the worst miss was 2.52 mm. On the unflagged fatigue subset, 50 of 73 cases yielded a comparison, with a median factor of 1.24 and worst factor of 4.12. Test points in one series are correlated. These numbers describe the source records. They do not guarantee transfer to a new print.

## How to narrow an important uncertainty

Open Filament Library → Material Lab. Choose only the test relevant to the decision. The optional engineering workflow has 15 protocols for repeated observations, including calipers, force gauges, scales and Shore A or D. One bar can check several things. A user with a suitable gauge or a comparable printed section can enter measurements directly. Record instrument uncertainty, units, specimen and service conditions. Enabling measurements lets matching observations inform later designs. A different printer, spool, nozzle, axis or condition should leave the stored measurement available for its original context.

The [MicroDuck study](microduck-metrology.md) includes a 30 g worked example, independent displacement measurements, a hardware validation plan and primary sources. Keep robot telemetry and fixtures in MicroDuck. Published motion training and a good grasping controller cannot identify an unknown polymer from the simulated motion.

## Reproduce the checks

Build the app services and both printer servers. From the app checkout with sibling printer repositories, use Node 24 and a new output directory.

```sh
export EVIDENCE_DIR="$(mktemp -d)"
bambu="$(cd ../bambu-printer-mcp && pwd)"
generic="$(cd ../mcp-3D-printer-server && pwd)"
for test in grade temperature service; do
  node "$bambu/scripts/material-validation/$test-holdout.mjs" "$bambu" "$generic" || exit 1
done
node services/companion/scripts/verify-material-lab.mjs "$PWD" "$bambu" "$generic"
```

The last check uses synthetic measurements and the real stdio interfaces of both backends. It checks persistence, matching and six exclusion cases. For real Studio checks, set `PRINTER_HANDOFF_BAMBU_ENTRY` to the built Bambu entry point, `H3C_STUDIO_EXECUTABLE` to the Studio executable and optionally `H3C_CAD_TEST_DATA_DIR` to a provisioned CAD data directory. Run `node --test services/companion/tests/plate-studio.test.mjs`. This uses generated rack reports and blocks printer transport. It checks mixed tools, independent layer heights, model-slot clarity and a single Studio slice across client reopening and service restarts.

### Which tool laid the material?

[An owner’s working and rejected H3C slices](https://github.com/maziggy/bambuddy/issues/3987) show the difference a hotend declaration can make. The diameter alone cannot identify a standard versus a 2.85 mm TPU feed. Check the physical rack, the selected plate's assignments, and which logical tools actually extrude. A plate using ASA should not get a PETG grid warning because an unused PETG profile is present.

Each printer repository contains `scripts/material-validation/studio-rack.mjs`. Set `BAMBU_STUDIO_PATH` to the installed Studio executable and `BAMBU_PROFILES_ROOT` to its profiles directory. Run from the app checkout after building both servers.

```sh
node "$bambu/scripts/material-validation/studio-rack.mjs" > "$EVIDENCE_DIR/bambu-rack.jsonl"
node "$generic/scripts/material-validation/studio-rack.mjs" > "$EVIDENCE_DIR/generic-rack.jsonl"
```

Each run makes nine fresh Studio slices, compares tool use with the original assignments and records the export diagnostics. See `deposited` for the materials in the toolpaths, `codes` for manufacturing findings and `diagnostics` for messages from Studio. Only the printer can report the installed tools and live spools. A successful export does not qualify the physical combination.
