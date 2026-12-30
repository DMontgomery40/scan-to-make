# TPU & FFF Elastomer Data Audit for Printer MCP Physics Engines

**Scope:** Primary public data for Bambu Lab TPU grades (`85A`, `90A`, `95A HF`, `TPU for AMS` / `68D`), independent FFF elastomer test datasets, flexible camera-case service conditions, and usability against the shared `src/cad/` physics engines in `../bambu-printer-mcp` and `../mcp-3D-printer-server` (verified identical via `diff -rq`).

---

## 1. Bambu Lab Official TDS Data (Primary PDFs)

All four V1.0 Technical Data Sheets were read directly from Bambu Lab's Shopify CDN:
- **TPU 85A:** [Bambu_TPU_85A_Technical_Data_Sheet.pdf](https://cdn.shopify.com/s/files/1/0645/5876/0155/files/Bambu_TPU_85A_Technical_Data_Sheet_a7233668-497b-487f-af8a-3adb49fafaa1.pdf)
- **TPU 90A:** [Bambu_TPU_90A_Technical_Data_Sheet.pdf](https://cdn.shopify.com/s/files/1/0645/5876/0155/files/Bambu_TPU_90A_Technical_Data_Sheet_582bf8f6-1f0a-474c-aeda-9e72af3689dc.pdf)
- **TPU 95A HF:** [Bambu_TPU_95A_HF_Technical_Data_Sheet.pdf](https://cdn.shopify.com/s/files/1/0584/7236/6216/files/Bambu_TPU_95A_HF_Technical_Data_Sheet.pdf)
- **TPU for AMS (68D):** [Bambu_TPU_for_AMS_Technical_Data_Sheet.pdf](https://cdn.shopify.com/s/files/1/0584/7236/6216/files/Bambu_TPU_for_AMS_Technical_Data_Sheet.pdf)

| Property (Method, Units) | TPU 85A | TPU 90A | TPU 95A HF | TPU for AMS (68D) |
| :--- | :--- | :--- | :--- | :--- |
| **Density** (ISO 1183, g/cm³) | 1.18 | 1.24 | 1.22 | 1.26 |
| **Melt Index** (210 °C / 2.16 kg, g/10 min) | 8.76 ± 2.6 | 9.36 ± 2.6 | 36.5 ± 2.6 | 21.8 ± 0.3 |
| **Melting Temp** (DSC 10 °C/min, °C) | 177 | 180 | 183 | 183 |
| **Tg / Vicat / HDT** (DSC / ISO 306 / ISO 75) | N/A | N/A | N/A | N/A |
| **Saturated Water Absorption** (25 °C, 55% RH) | 0.67% | 0.61% | 1.08% | 1.20% |
| **Young's Modulus XY** (ISO 527, MPa) | 6.8 ± 0.7 | **5.3 ± 0.7** *(see note 1)* | 9.8 ± 0.7 | 1190 ± 0.4 *(note 2)* |
| **Young's Modulus Z** (ISO 527, MPa) | 5.2 ± 0.6 | **4.4 ± 0.6** *(see note 1)* | 7.4 ± 0.6 | 600 ± 0.5 *(note 2)* |
| **Tensile Strength XY** (ISO 527, MPa) | 12.0 ± 0.8 | 12.5 ± 0.8 | 27.3 ± 0.8 | 22.4 ± 0.6 |
| **Tensile Strength Z** (ISO 527, MPa) | 10.5 ± 0.6 | 10.1 ± 0.6 | 22.3 ± 0.6 | 11.2 ± 0.5 (50% XY) |
| **Elongation at Break XY** (ISO 527, %) | > 700 | > 650 | > 650 | > 650 |
| **Elongation at Break Z** (ISO 527, %) | > 350 | > 350 | > 480 | **31** (>20× drop) |
| **Bending Modulus & Strength** (ISO 178) | N/A | N/A | N/A | N/A |
| **Charpy Impact XY** (ISO 179 unnotched, kJ/m²) | 124.3 | 124.2 | 123.2 | 124.3 |
| **Charpy Impact Z** (ISO 179 unnotched, kJ/m²) | 88.5 | 87.3 | 86.3 | **9.6 ± 0.3** (-92%) |
| **Nozzle Sizes Listed** (mm) | **0.6, 0.8** *(no 0.4)* | 0.4, 0.6, 0.8 | 0.4, 0.6, 0.8 | 0.4, 0.6, 0.8 |
| **Max Overhang / Max Bridge** (TDS print guide) | ~40° / 10 mm | ~40° / 10 mm | ~55° / 20 mm | ~70° / 20 mm |
| **Specimen Print Conditions** (100% infill) | 225 °C / 35 °C / 34 mm/s | 225 °C / 35 °C / 34 mm/s | 230 °C / 35 °C / 140 mm/s | 230 °C / 35 °C / 130 mm/s |
| **Pre-Test Conditioning** | Dried 70 °C, 12 h | Dried 70 °C, 12 h | Annealed+dried 70 °C, 12 h | Annealed+dried 70 °C, 12 h |

### Critical TDS Anomalies & Uncertainties
1. **85A vs. 90A modulus inversion:** TPU 90A reports *lower* Young's modulus (5.3 ± 0.7 MPa XY / 4.4 ± 0.6 MPa Z) than softer TPU 85A (6.8 ± 0.7 MPa XY / 5.2 ± 0.6 MPa Z). Likely an ISO 527 low-strain chord-fit artifact on soft elastomers, formulation difference, or TDS error. Do not use TDS modulus alone to rank 85A vs. 90A stiffness.
2. **Suspiciously tight 68D modulus tolerances:** `1190 ± 0.4 MPa` and `600 ± 0.5 MPa` (<0.1% RSD) are unrealistic for FFF population scatter (typically ±5–15%); treat as single-run repeatability or typo.
3. **Oven-conditioned 100% infill bias:** All four TDS specimens were printed at 100% infill and conditioned at 70 °C for 12 h—even though the same footnote warns *not* to anneal TPU prints due to part deformation. As-printed thin-walled parts (2–4 perimeters, partial infill, ambient moisture) will differ materially.
4. **Missing physics inputs across all 4 sheets:** No stress-strain curves, no Poisson's ratio ($\nu$), no bending/flexural modulus, no creep/stress-relaxation, no friction ($\mu$), no shrinkage/tolerance, no Shore test dwell standard (1 s vs. 15 s), and no temperature-derating curve (`Tg`/`HDT`/`Vicat` all `N/A`).

---

## 2. Independent FFF Elastomer Test Datasets

| Domain | Primary Sources & Methods | Quantitative Findings & Units | Key Uncertainties |
| :--- | :--- | :--- | :--- |
| **Stress-strain & hyperelasticity** | Reppel & Weinberg (2018), *Technische Mechanik* 38(1):104–112 ([doi:10.24352/UB.OVGU-2018-010](https://doi.org/10.24352/UB.OVGU-2018-010)), uniaxial tension on FFF NinjaFlex (~85A); MDPI *Polymers* TPU-95A TNM/FEA ([doi:10.3390/polym18212752](https://doi.org/10.3390/polym18212752)); Bazina et al. (2026), *Actuators* 15(1):22 ([doi:10.3390/act15010022](https://doi.org/10.3390/act15010022)), FFF TPU 85A Ogden fit. | Nonlinear elastomeric J-curve past ~5–10% strain. Low-strain effective modulus ~6–10 MPa (85A–95A); Neo-Hookean holds only to ~20–30% strain; Mooney-Rivlin (2–5 param) or 2nd/3rd-order Ogden needed for large stretch. Effective printed $\nu \approx 0.36$ reported for porous/actuated FFF TPU 85A vs. bulk elastomer $\nu \approx 0.48\text{–}0.499$. | Strain-rate sensitivity, Mullins softening on cycles 1–5, and filament-specific chemistry prevent transferring hyperelastic constants across brands without a uniaxial curve. |
| **Directional strength (XY vs. Z & raster)** | Hohimer et al. (2017), *Proc. SPIE* 10165 ([doi:10.1117/12.2259810](https://doi.org/10.1117/12.2259810)), FDM TPU across raster angle, nozzle temp, and air gap; Bambu TDS V1.0 above. | With negative air gap (slight over-extrusion) and soft TPU ($T_g \approx -40^\circ\text{C}$), XY raster anisotropy can approach near-isotropy; positive air gap reintroduces strong directional loss. Across layers (Z/XY): Bambu soft TPUs retain ~81–88% UTS and ~50–74% elongation, but **68D drops to 50% UTS, 5% elongation (31% vs >650%), and 8% Charpy impact**. | Interlayer bond depends strongly on fan speed, layer time, and moisture; thin walls (1–2 mm) cool faster than ISO 527 bars. |
| **Creep, stress relaxation & hysteresis** | Fernández et al. (2021), *Polymers* 13(14):2365 ([doi:10.3390/polym13142365](https://doi.org/10.3390/polym13142365)), relaxation modulus $E(t)$ + generalized Maxwell FEM; *Additive Manufacturing* compression relaxation ([doi:10.1016/j.addma.2020.101783](https://doi.org/10.1016/j.addma.2020.101783), 600 s holds at 0.2–0.4 strain); *Polym. Eng. Sci.* creep ([doi:10.1002/pen.26486](https://doi.org/10.1002/pen.26486)). | Rapid initial stress relaxation (substantial decay in the first 2–5 s to 600 s) plus persistent viscoelastic creep under static preload. Wall thickness dominates $E(t)$; poor infill/wall design drops effective relaxation modulus to a small fraction of dense TPU. | Long-term (weeks–months) room-temp and warm (40–70 °C) snap-lip retention decay datasets for Bambu TPUs do not exist publicly. |
| **Flex & bending** | Bambu TDS (ISO 178 `N/A`); *Progress in Additive Manufacturing* ([doi:10.1007/s41096-023-00693-0](https://doi.org/10.1007/s41096-023-00693-0)); Fernández et al. ([doi:10.3390/polym13142365](https://doi.org/10.3390/polym13142365)). | Standard ISO 178 3-point bending fails to yield/break soft TPUs (specimens deflect past span limits). Bending stiffness scales with $E_{\text{eff}} t^3$ and is dominated by perimeter wall count rather than sparse infill. | Effective flexural stiffness of 1.5–2.5 mm printed walls must be measured via cantilever/button-deflection coupon, not inferred from ISO 527 alone. |
| **Friction (CoF)** | *Future Transportation* 5(4):184 ([doi:10.3390/futuretransp5040184](https://doi.org/10.3390/futuretransp5040184)) & *Polymers* 18(5):630 ([doi:10.3390/polym18050630](https://doi.org/10.3390/polym18050630)), dry ball-on-disc FFF TPU 82A vs. 100Cr6 steel. | Dry $\bar{\mu}$ varies non-monotonically with infill compliance: **0.465** (100% infill), **1.002** (50% gyroid, $\mu_{\max}\approx 1.057$), **0.504** (10% infill). Harder 95A–68D grades typically fall lower (~0.4–0.6) than soft 85A (~0.8–1.2) on smooth counterfaces. | Strongly dependent on counterface (anodized aluminum, painted magnesium, glass, polycarbonate, dry/wet skin), raster direction, normal load, and surface sebum/dust. |
| **Shrinkage & tolerance** | FFF TPU shrinkage/accuracy literature & slicer calibration benchmarks; Prusa/Bambu FFF fit guidance. | Linear thermal shrinkage ~**0.4–1.4%** (typical baseline 0.5–0.8%), low warp vs. ABS. Practical FFF TPU dimensional tolerance: **±0.3 to ±0.5 mm** (<80 mm features), up to **±0.5–1.0 mm** on large spans or soft-filament stretch/die-swell. | Filament stretching in extruder gears and moisture-induced foaming often exceed pure thermal shrinkage; caliper measurement itself compresses soft walls. |

---

## 3. Actual Service Conditions for a Flexible Camera Case

| Condition | Typical Operating / Test Target | Material & Design Implications |
| :--- | :--- | :--- |
| **Transit drop / impact** | **1.22 m (48 in)** onto rigid surface, 26-drop sequence (6 faces, 12 edges, 8 corners) per **MIL-STD-810H Method 516.8 Proc. IV**. | Requires corner energy absorption (3–4 mm corners or internal air/gyroid cells) AND lip retention that does not peel/roll off under oblique impact. Soft 85A/90A absorbs shock well but rolls off easily without a stiffer 95A HF / 68D rim. |
| **Button actuation** | Bare tactile/shutter switches ~**2.0–4.5 N** (sweet spot ~3 N). | Solid 2 mm TPU walls spike actuation >6 N ("mushy"). Requires thinned membranes (**0.6–0.8 mm**) or slotted living-hinge button islands; capacitive/dial controls need open cutouts. |
| **Snap-fit lip retention & installation** | Front/bezel lip **1.0–1.2 mm** proud of screen; lens bezel **0.5–1.0 mm** proud; perimeter interference **~0.2–0.4 mm** (or slight stretch). | Installation briefly drives local lip strain to **10–30%+** (well past linear elasticity); continuous holding preload triggers viscoelastic stress relaxation over weeks/months. |
| **Thermal environment** | Camera operating **0–40 °C**; direct sun / parked car cabin **65–70 °C**. | Bambu TDS lists `HDT`/`Vicat` as `N/A` and warns oven temps (~70 °C) visibly deform TPU prints. Sustained lip preload at 50–70 °C will accelerate creep/loosening. |
| **Moisture, skin oil & UV** | Sweat/rain (hydrolysis), hand sebum/sunscreen, outdoor UV. | Bambu TDS states *"Resistant to most kinds of oil and grease"*, *"Not resistant to acid/alkali/some organic solvents"*, and does **not** disclose polyester vs. polyether or aromatic vs. aliphatic chemistry (polyester hydrolyzes in humid sweat; aromatic yellows under UV). |
| **Ports, lens & strap/tripod loads** | Cable/SD/battery door clearances + tripod/lanyard pull (10–30 N static/jerk). | Soft 85A/90A stretches and tears at thin lanyard eyelets; 68D has weak Z-axis tear/impact (9.6 kJ/m² Z vs. 124.3 XY), so strap loops must load in XY, not across Z layers. |

---

## 4. Usability in Both Printer MCP Physics Engines

Both `../bambu-printer-mcp/src/cad/` and `../mcp-3D-printer-server/src/cad/` share the exact same engine (`structural.py`, `structural_binding.py`, `purpose.py`, `motion.py`, `manufacturability.py`).

| Engine Module & Mechanism | What Is Usable Now (From Public Data) | What Is Blocked / Invalidated | Needs Empirical Test? |
| :--- | :--- | :--- | :--- |
| **`purpose.py` — Mass & density (`DENSITY`, `FILAMENT`)** | **Directly usable.** Exact Bambu TDS densities (`tpu-85a: 1.18`, `tpu-90a: 1.24`, `tpu-95a-hf: 1.22`, `tpu-ams`/`tpu-68d`: `1.26` g/cm³) are already encoded. | Foaming TPUs excluded; partial infill mass is approximate. | No (except infill mass check via slicer). |
| **`structural.py` — Static displacement (`structural-screen/1`)** | **Narrowly usable for small-strain screening only** (e.g., 68D rigid spine/rim deflection, or initial tangent stiffness of a button bridge at <5% diagonal displacement). Must supply wide `modulus_range_mpa` covering Z–XY and infill, `modulus_basis='effective'` if infill <100%, and `temperature.modulus_valid_c` explicitly bounded to ~20–25 °C. | **4 hard engine limits:** (1) `poisson_ratio` hard-capped at **`0.45`** (`structural.py:213`) vs. solid elastomer $\nu \approx 0.48\text{–}0.499$ (triggers `bad-request`); (2) `SMALL = 0.05` refuses displacement >5% of part diagonal (`displacement-too-large`); (3) linear isotropic elasticity only—no hyperelastic J-curve, no XY/Z orthotropy, no stress/tear/safety factor; (4) no creep, impact/drop, or contact lift-off (`support-would-lift`). | **Yes:** effective as-printed modulus for 85A/90A/95A HF (resolving 85A vs. 90A inversion) and button-bridge force-deflection. |
| **`purpose.py` — Friction & equilibrium (`FRICTION = 0.4`)** | Hardcoded `FRICTION = 0.4` (`purpose.py:151`) is a conservative lower bound for dry TPU resting on smooth metal/wood. | Not material-aware; cannot model high-friction TPU insertion drag ($\mu \approx 0.5\text{–}1.0+$), wet/sebum drop in $\mu$, or elastomeric squeeze/retention (`purpose.py:878`: *"no squeeze is assumed"*). | **Yes:** slip/insertion force against actual camera chassis finish (anodized Al, leatherette, glass). |
| **`motion.py` — Installation & clearance (`CLEAR_MM = 0.2`)** | Rigid-body clearance checks for cutouts (lens barrel, ports, battery door swing). | Explicitly rigid-body only (`motion.py:1238`); cannot simulate stretching a TPU bezel over a camera body. Also default `0.2 mm` clearance is tighter than typical FFF TPU tolerance (±0.3–0.5 mm). | **Yes:** perimeter fit-ring / corner snap-over coupon on actual camera. |
| **`manufacturability.py` — Overhang & bridge screen** | Flags gross unsupported roofs/cantilevers. | `_material_thresholds` lumps all TPU with PETG/ABS at `bridge_mm: 15.0` (`manufacturability.py:16`), which is **too permissive for Bambu TPU 85A/90A** (TDS max bridge **10 mm**, max overhang **~40°**), while slightly conservative for 95A HF / 68D (20 mm). | **Yes** if camera port/window bridges exceed 10 mm in 85A/90A. |

---

## 5. Minimal Empirical Tests Needed Before Production Camera Case

Because public TDS + literature cannot close the gap for thin-walled FFF TPU case mechanics, run four small printed coupons on the target printer/spool (dried 70 °C / 8 h):
1. **Perimeter fit & lip-peel ring (10 mm tall frame slice):** Measures actual X/Y shrinkage + die-swell offset, installation stretch effort, and pull-off/peel force against the real camera body finish (replaces unknown CoF + interference + hyperelastic lip stretch).
2. **Button-bridge coupon (0.6 / 0.8 / 1.0 mm membrane & slotted island):** Measures actuation force (N) with a small force gauge or known weights to hit the 2–4.5 N tactile band.
3. **Thermal creep check (fit ring mounted on dummy block at 50–60 °C for 24–48 h):** Measures permanent set and post-heat lip retention loss (absent from all Bambu TDS and `structural.py`).
4. **Multi-shore / Z-layer peel strip (if combining 68D rim + 85A/90A/95A skin):** Verifies chemical fusion across the Shore interface and confirms strap/lanyard loops do not load 68D across Z layers.
