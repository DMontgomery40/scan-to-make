# Measuring printed parts with MicroDuck

Updated 2026-12-29. This study uses public telemetry, source code and calculations. No robot or physical coupon was tested. See the [full material audit](h3c-materials.md) for the engine and printer coverage.

## Answer

| Question | Robot alone | Use instead | Before arrival |
|---|---|---|---|
| Cantilever bending | Not credible uncalibrated, even at 1 N. Calibrated accuracy is unknown; the gate below tests it | Dead weights and a side photo: about 6% on modulus for a 3 mm beam | Yes, if you supply a measured modulus |
| Fit | No | Go/no-go clearance ladder, good to about its step size; calipers pressed lightly, since they squash soft TPU | Nominal geometry only; print error must be measured |
| Friction | No | Tilt board: about ±0.03 per reading | No. Friction is an input to the simulators, not a result |

The robot may still be useful for cycling parts or for grip pass/fail tests. Both are expectations, not findings; neither needs it to be a gauge.

Labels: **[S]** read in a source, **[D]** derived here, **[A]** assumption, **[U]** unverified.

## What the robot logs

- **[S]** `robotctl monitor --json --hz 50` records [the whole state stream](https://github.com/pollen-robotics/microduck/blob/40f02ee9a4d21d5dd97a4194ff83a688341cf137/docs/robot/cheatsheet.md#L105): joint angles, targets, velocities, currents, IMU, odometry and sensor poses.
- **[S]** Current is a magnitude with [its sign dropped](https://github.com/pollen-robotics/microduck/blob/40f02ee9a4d21d5dd97a4194ff83a688341cf137/duck-ipc-proto/src/lib.rs#L5814-L5832). Pollen calls it the robot's only measure of external force. No force or tactile sensor appears in the [published specs](https://pollen-robotics.com/microduck/press-kit/), which are marked provisional.
- **[S]** Servos are [XL330-M288](https://emanual.robotis.com/docs/en/dxl/x/xl330-m288/): 4096 counts per turn, 1 mA current units.
- **[S]** Rhoban's bench work found that the XL330 senses [supply current, not motor current](https://github.com/Rhoban/bam/blob/842902d5d331fa1f2ab010a7111b887f9daecc60/docs/identification/current_limit.rst). At stall it therefore grows with torque squared and is weak at small loads.
- **[D]** `targets − joints` is the better force signal. The position loop is [proportional only](https://github.com/pollen-robotics/microduck/blob/40f02ee9a4d21d5dd97a4194ff83a688341cf137/duck-control/src/bus.rs#L742-L743), so the error is a signed torque proxy.

### Check against a real robot log

Pollen publishes [real 50 Hz logs](https://huggingface.co/datasets/pollen-robotics/SLAM_JJ_Salon_with_GT/tree/e09e9f5e48db40baf059c157a12d804c033b6509) from one alpha robot. I analysed session s2 (12,195 frames) **[D]**:

- The mouth was commanded to −5.0° throughout and sat near −0.8°, which is consistent with a stop or sustained resistance. The actuator model would imply about 0.7 N at the tip before friction. This is an inferred scenario. What was in the beak, if anything, is not stated.
- In quiet windows the mouth reading did not move by one count, and its current was 22 mA with 0.6–0.7 mA standard deviation. So a static hold is quiet. Repeatability after re-approaching a position is untested, and so is force accuracy.
- Across all joints at rest, current fitted `15 mA + 0.0012 × error²` (error in mrad, R² 0.95). A straight line fitted nearly as well (0.93), so this supports the squared model but does not prove it.

In separate replays of s2 and s3, 851 of 12,194 and 235 of 22,354 successive timestamp differences were zero or negative. Another 635 and 187 gaps exceeded 50 ms. Reject discontinuities and use the recorded clock for each uninterrupted hold. Both logs lack a synchronized reference load.

## Bill and contact

- **[S]** The CAD has separate soft parts, `jaw_soft` and `soft_mouth_top`. Pollen's [walk](https://github.com/pollen-robotics/microduck_rl/blob/5cb94acc14fdaeca0e0e2b20e076b18761db0aaf/src/mjlab_microduck/robot/microduck/robot_walk.xml) and [ground-contact](https://github.com/pollen-robotics/microduck_rl/blob/5cb94acc14fdaeca0e0e2b20e076b18761db0aaf/src/mjlab_microduck/robot/microduck/robot_groundcontact.xml) models draw both but give neither a collision shape. The all-collisions model adds a collision shape for the upper pad only, not the lower one.
- **[U]** Material and hardness. "TPU" is a [replica builder's inference](https://github.com/fanhao375/microduck-replica/blob/d3f69351eb7c9ba2ea595735294c9109d6a25a73/docs/%E6%9C%BA%E6%A2%B0%E9%87%87%E8%B4%AD%E6%B8%85%E5%8D%95.md) from part names; it says Pollen did not label the material.
- **[S, local]** The local MicroDuck checkout at `195fc90` with working changes reports a 0.600 mm neutral gap between the soft CAD surfaces. It also says pad hardness and friction are uncalibrated (`output/continuation/stock-jaw-contract.md`).
- **[S, local]** The same repo warns that the [community beak liner](https://github.com/llama/microduck-beak-throw/blob/410ed2249d62cd7aa4c642cd2c4e9b56f9a0cbfd/hardware/liner/README.md) is not stock hardware. The liner's author calls it a reference print, not a guaranteed fit.

## First measurements with the app's specimens

Keep the test geometry, settings, units, measured curves and selection rules in the two printer backends. The app should display the same protocols on every client. Keep joint indexing, timing and motion control in the robot project. A file of synchronized, independently referenced holds can cross that boundary. No robot or simulator needs to be installed to design a part.

For a first check, use **one existing specimen**. Print a copy for the active spool and process. The usual tools can resolve most ordinary questions before the robot arrives.

| Question | Specimen in Material Lab | Minimum useful observation |
|---|---|---|
| Can the print hold a dimension? | Outside widths and openings | Cooled inside and outside errors for this axis and print recipe. Record compliance under the calipers. |
| Will this section bend too far? | Bending under weights, or Printed beam on two supports for a sparse part | Reference force and independent travel at a stated time. Use a second span to expose shear or fixture compliance. |
| Will the joint still grip after sitting? | Force relaxation | Force at the same imposed displacement over the relevant dwell. Repeat after recovery. |
| Will two surfaces stick or slide? | Static friction or Sliding friction | Test the intended contact pair, orientation, finish and load. Test the bill only if its surface is the intended counterpart. |
| Is one grade or region harder? | Shore A or Shore D | Use the proper durometer and the same scale, support and timing for both. A small robot contact patch does not reproduce the measurement. |

For a scale with a **50 g capacity**, weigh the complete hanger and small known masses separately from the rig, within its rated range. Use the total suspended mass in each measurement. Do not put the robot or the reaction fixture on a pocket scale. The scale display resolution alone says little about force uncertainty. A compliant printed strip can need much less load than a stiff one.

**Worked planning example [D].** With the 70 × 12 × 1.6 mm strip, clamp the holed end to x = 16 mm. Load at x = 66 mm, zero under self-weight and measure at the load point. A total mass of 30 g gives 0.2942 N. The following are bending-only calculations for a dense XY strip using the engine's selected published test data. They exclude shear, fixture motion, creep and print variation. The ranges vary only the published modulus. Drying, annealing, load history and layer direction matter.

| Grade | Calculated travel | Range from reported modulus |
|---|---:|---:|
| Bambu PLA Basic | 1.09 mm | 1.03–1.15 mm |
| Bambu PETG HF | 1.46 mm | 1.38–1.55 mm |
| Bambu ASA | 1.56 mm | 1.46–1.67 mm |
| Bambu PA6-CF | 0.55 mm | 0.52–0.58 mm |

A 0.1 mm shift can reverse the ASA and PETG order here. Measure repeat scatter, a rigid blank for fixture drift, actual thickness at several sections and a supported reference length. Reproduce the calculation with a `cad_materials` call, changing only the grade for the other rows.

```json
{"beam":{"grade":"Bambu ASA","axis":"xy","width_mm":12,"thickness_mm":1.6,"span_mm":50,"force_n":0.2941995}}
```

For an elastomer, start with the 2.4 mm soft strip and a much smaller load. Increase only within reversible travel and instrument resolution. Use measured loading and unloading curves when motion is large. A simulation can find a promising span, displacement and camera resolution, while the physical comparison establishes what transfers to the printed spool. The example below uses a separate strip dimension to study an actuator's sensitivity.

## Worked example for the robot

### Reference coupon

100% infill TPU 95A, 40 mm free length, 10 mm wide, 3 mm thick.

- **[S]** UltiMaker lists [62.6 ± 1.7 MPa flexural (XY) and 55.1 ± 2.4 MPa (YZ)](https://um-support-files.ultimaker.com/materials/2.85mm/tds/TPU-95A/TDS-TPU95A-V2.01-250915.pdf). Other brands and settings will differ.
- **[A]** I used 60 MPa, with a range of 45–67 MPa.
- **[D]** `k = E b h³ / 4L³` = 0.063 N/mm (0.047–0.071). A load of 0.1 N (10.2 g) bends it 1.58 mm (1.42–2.11).
- **[D]** Counterpart's own engine (`src/cad/structural.py`, bambu-printer-mcp `42012ce`) gave 1.57 mm (1.37–2.16) in 4 s. At 0.2 N it refused, because the range exceeded its small-displacement limit.

That run used the earlier small-deflection calculation. Check creep and support friction separately. For larger travel, the engineering engine also offers an elastica solver and measured loading branches.

### Bench error **[D]**

| Source | Assumed error | Effect on modulus |
|---|---|---|
| Thickness, 3 mm | ±0.05 mm | 5% (15% if ±0.1 mm on a 2 mm beam) |
| Free length, 40 mm | ±0.3 mm | 2.3% |
| Deflection | ±2% | 2% |
| Load | ±1% | 1% |
| **Combined** | | **about 6%** (15% for the 2 mm case) |

Report stiffness `k` first: it needs no thickness measurement. Clamp slip, creep, moisture and temperature are extra. Printed TPU is [viscoelastic, and wall thickness matters more than other infill choices](https://pmc.ncbi.nlm.nih.gov/articles/PMC8309542), so fix the read time. I found no usable relaxation percentage for printed 95A **[U]**.

### Robot error at the bill tip

Uses a 59 mm hinge-to-tip radius measured from the CAD mesh **[D]**.

| Item | Size at tip | Basis |
|---|---|---|
| Encoder step | 0.09 mm | 4096 counts per turn |
| Gear play | 2.1 mm total | [±1° training assumption](https://github.com/pollen-robotics/microduck_rl/blob/5cb94acc14fdaeca0e0e2b20e076b18761db0aaf/README.md#backlash-variants), not a measurement **[A]** |
| Position loop stiffness | 0.16 N/mm | Derived at gain 200 and 7.4 V |
| Force per encoder step | 0.014 N | Resolution is not the limit |
| Fixed gear friction | 0.16–0.22 N | Two published XL330 fits: [Isaac Lab](https://github.com/isaac-sim/IsaacLab/blob/87b9fde6dc7f680c82ca34e1e5418889eb23f5e3/source/isaaclab_assets/isaaclab_assets/robots/microduck.py), [BAM](https://github.com/Rhoban/bam/blob/842902d5d331fa1f2ab010a7111b887f9daecc60/bam/params/xl330/m6.json) |
| Load-dependent friction | 23–27% of motor torque, plus 8–25% of external torque | Same fits, at standstill |

At a standstill these friction models allow a wide range of motor torque for the same load. **A true 0.2 N could read as anything from 0 to 0.6 N, and a true 1 N as 0.6–1.7 N (Isaac Lab fit) or 0.4–1.9 N (BAM fit)**, depending on how the position was approached. Averaging loading and unloading should shrink this, but that is untested. Body sway adds more error unless the head is fixtured.

**Other sensors do not rescue it.**

- **Depth:** ST rates the VL53L8CX at [±11–12 mm, in the dark, from 20 to 200 mm in 8×8 mode](https://www.st.com/resource/en/datasheet/vl53l8cx.pdf). Pollen's [mapping post](https://pollen-robotics.com/microduck/blog/microduck-slam/) names the VL53L5CX and reports a 3° mounting discrepancy. Which part ships is **[U]**.
- **Camera:** [1920 × 1080, 62° or 85° wide](https://github.com/pollen-robotics/microduck/blob/40f02ee9a4d21d5dd97a4194ff83a688341cf137/mediad/src/sensor.rs#L101-L154) depending on the board. That is 0.13–0.19 mm per pixel at 200 mm **[D]**, before blur and lens error. Shipped camera and close focus are **[U]**.

### Friction

- **[S]** Printed TPU 95A sliding on a steel ball gave [0.50–0.81](https://doi.org/10.3390/technologies14090536), depending on infill, and rose with distance. A 98A grade ranged from [0.371 to 1.174](https://doi.org/10.3390/polym17192716) across infill levels.
- These are sliding values against a ball. I found no reliable static value for printed TPU on PLA or PETG. Do not carry these numbers over to a fit or grip.

## Simulation fidelity

- **[S]** NVIDIA's [Isaac Lab model](https://github.com/isaac-sim/IsaacLab/blob/87b9fde6dc7f680c82ca34e1e5418889eb23f5e3/source/isaaclab_assets/isaaclab_assets/robots/microduck.py) covers 14 joints. Its source says the mouth servo is not modelled, so it cannot simulate a bill squeeze as supplied.
- **[S]** It applies one XL330 fit to every joint. Pollen's newer model uses a separate [metal-gear fit on five joints](https://github.com/pollen-robotics/microduck_rl/blob/5cb94acc14fdaeca0e0e2b20e076b18761db0aaf/src/mjlab_microduck/robot/microduck_constants.py#L175-L176).
- **[S]** Foot friction is drawn from [0.7–1.3](https://github.com/isaac-sim/IsaacLab/blob/87b9fde6dc7f680c82ca34e1e5418889eb23f5e3/source/isaaclab_tasks/isaaclab_tasks/contrib/microduck/flat_env_cfg.py#L230-L236) for robust walking. It is not a measured material property.
- **[S]** NVIDIA's [Jetson demo](https://github.com/NVIDIA-AI-IOT/Microduck-with-Jetson/tree/38ff56860f17774df2b0a96eb1a92da6d57a4b5c) targets perception and control. I found no force or contact validation in it.
- **[S]** MuJoCo has [deformable bodies](https://mujoco.readthedocs.io/en/stable/modeling.html#deformable-objects) and Newton lists [soft-body solvers](https://newton-physics.github.io/newton/stable/solvers/index.html). The stock MicroDuck models I read do not use them.
- **[S]** The best servo fit has [14.3 mrad mean position error](https://github.com/Rhoban/bam/blob/842902d5d331fa1f2ab010a7111b887f9daecc60/docs/identification/current_limit.rst) on held-out motions. That is metal-gear trajectory error, not mouth accuracy.

**Grasping shows the gap.** Pollen's [grasp v2](https://huggingface.co/pollen-robotics/microduck-object-grasp-v2) held 95 of 100 in one simulated test. On a real robot [it held 20 of 34, and v3 held 8 of 26](https://huggingface.co/pollen-robotics/microduck-object-grasp-v3), although v3 did better on long objects in simulation. Real objects differed between sessions, so this is a warning, not a controlled comparison.

## Useful forks and add-ons

| Project | Useful for | Limit |
|---|---|---|
| [HD-1910 replica, sim-to-real notes](https://github.com/thejerrycheng/microduck_replication_feetech/blob/5729a07ab85ab6abc1abff67a23c75703bc96932/docs/SIM2REAL.md) | Measured loop timing, voltage and sensor quantisation | Different servos; floor friction and backlash not measured |
| [Same project, friction audit](https://github.com/thejerrycheng/microduck_replication_feetech/blob/5729a07ab85ab6abc1abff67a23c75703bc96932/docs/friction/NOTES.md) | Reports that sole friction below 1.0 had no effect, because Newton took the larger of two values | Their Isaac setup; not reproduced here. Pollen's own config sets foot priority |
| [Dukki, J288 bench tests](https://github.com/lachlanhurst/dukki/blob/889d3ad7a3d381e258b0a792caa97122c5b641fe/docs/j288-testing.md) | A 100 mm arm on a kitchen scale: the right calibration pattern | Different servo |
| [Beak throw](https://github.com/llama/microduck-beak-throw/tree/410ed2249d62cd7aa4c642cd2c4e9b56f9a0cbfd) | Editable TPU liner and a hardware checklist | Author states it is not validated on hardware |
| [Fanhao replica](https://github.com/fanhao375/microduck-replica/tree/d3f69351eb7c9ba2ea595735294c9109d6a25a73) | Real build logs, including sole material swaps | Different servos; says its friction is unmeasured |

I read the cited documents, not every fork in full.

## Optional validation across three thicknesses

**Now, without the robot**

1. Print three solid TPU coupons flat from one spool: 60 × 10 mm, 3, 4 and 5 mm thick. Clamp 20 mm, leaving 40 mm free. Record settings, drying and temperature.
2. Measure thickness at five points. Hang three known weights at the tip, keeping deflection under 5 mm. Photograph side-on with a ruler in the beam's plane, 60 s after each load change. Read both while adding and while removing weight, and repeat three times.
3. Fit `k`. Fit the modulus on the 4 mm coupon, then predict the other two. **If either prediction misses by more than 15%, one modulus is not enough** for this print recipe.
4. For friction, tilt a low, flat coupon on the real mating material until it slides, ten times, with fresh and used faces. `μ = tan(angle)`; 1° is about 0.02–0.035.
5. For fit, print a clearance ladder and record caliper size and go/no-go. Add a scale if insertion force matters.

**When the robot arrives**

Use a fixed, measured contact point and a suitable force transducer with independent overload protection. Establish the available load and motion range on a fixture before contact with the robot. Record approach and withdrawal at the same poses. Isolated control of the stock jaw in this fixture is unverified.

## Can the robot serve as a gauge?

The offline evaluator lives in `research/bill-calibration/` in the MicroDuck repository. It accepts recorded measurements and runs without a robot connected. Its README includes the commands, log schema, checks against public telemetry, and the distinction between simulated data and bench calibration. Keep the optional hardware adapter there. The app and both printer services work without it.

Hide the reference results. Press each coupon ten times in random order, both loading and unloading, with a 60 s dwell. Estimate force from `targets − joints` using a calibration made on other parts. Measure the specimen displacement independently at the load point. Use the projected joint kinematics as a second reading, accounting for compliance of the pad and fixture. Use the force–displacement slope over several loads within the same branch. Compare loading with loading and unloading with unloading, so TPU hysteresis is not mistaken for gear friction.

**Pass only if all three hold:**

- all three stiffnesses are ranked correctly;
- each is within 15% of its dead-weight value;
- repeat variation is 5% or less for each.

**Prediction (a judgement, not a result):** it ranks the coupons correctly but fails the 15% test on the 3 mm coupon, whose load at 3 mm is only about 0.19 N. If it fails, stop using robot-derived force. Keep the robot only for cycling or grip pass/fail, with an external scale for force.

The 15% and 5% limits are proposed decision thresholds, not published standards.

## Still unverified

- Bill material, hardness and friction; mouth servo gear type.
- Real gear play and force accuracy on a production robot.
- Shipped camera and depth sensor versions.
- The relationship between reference-log hardware and specific production units.
