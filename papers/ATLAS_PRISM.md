# ATLAS PRISM — Deterministic Trajectory & Booster Recovery Optimization

**Atlas Prism** (`atlas-prism/`) is the offline, browser-based optimization suite for **Project Falcon 9**. Rather than relying on simplified proxy equations or machine-learning approximations, Atlas Prism runs the **exact 80 Hz RK4 physics and GNC engine** headlessly across parallel Web Workers—guaranteeing bit-identical determinism between what the optimizer scores and what flies in the live simulator.

The suite operates as a two-stage pipeline:
1. **SERENO FLUX** (`sereno-flux.html`) — optimizes ascent and orbital insertion `(MECO, G, T, AoA bias, circularization lead)` for any target orbit and payload.
2. **LB NOVA-6** (`lb-nova6.html`) — takes the optimized ascent profile `(MECO, G, T)` and solves for optimal booster recovery in either **RTLS** or **ASDS** mode.

> **Scope:** Physics and environment live in [`papers/SYSTEM_ARCHITECTURE.md`](SYSTEM_ARCHITECTURE.md). Flight software lives in [`papers/ORBITAL_GUIDANCE.md`](ORBITAL_GUIDANCE.md) and [`papers/LANDBACK_GUIDANCE.md`](LANDBACK_GUIDANCE.md).

---

## 1. Core Design: Integer Lattice & Determinism

Every parameter search in Atlas Prism operates on a quantized **integer lattice** (`{ Gi, Tn, bi, li, meco }`) and converts to floating-point values only at the simulation boundary:

| Parameter | Physical Control Variable | Hardware Quantum (Least Count) |
|---|---|---|
| `Gi` | `PUSH_MAX_GIMBAL_DEG` (gravity-turn kick) | `0.01 deg` |
| `Tn` | `PUSH_T_S` (kick duration) | `0.000125 s` |
| `bi` | `STAGE_BURN_AOA_BIAS_DEG` (upper-stage loft/pitch) | `0.0001 deg` |
| `li` | `CIRC_TRIGGER_LEAD_S` (circularization ignition lead) | `0.0125 s` (1 physics tick at 80 Hz) |
| `meco` | `MECO_TARGET_BOOSTER_FUEL_KG` (booster fuel reserve) | `1 kg` |

> **Plain-English intuition:** Computers have tiny floating-point rounding quirks (`0.1 + 0.2 = 0.30000000000000004`), and a real rocket computer runs on discrete ticks (`1/80 s`). By forcing the optimizer to search only whole-number steps—like whole ticks and whole kilograms—two identical runs always produce bit-for-bit identical results, and the optimizer never wastes time testing sub-tick numbers the flight computer can't actually execute.

---

## 2. Engine 1 — SERENO FLUX (Orbital Ascent & Insertion)

SERENO FLUX spins up a multi-threaded **`WorkerPool`** (`worker-sim.js`) running `leoInsertionV3` and narrows a massive 5-dimensional search space down to a single optimal mission through three sequential stages:

```text
+--------------------+     +--------------------+     +--------------------+
| OPT-MECO X5 (A-D)  | --> |   ZETA-HELIX 1R    | --> |   CONVO-LEAD E3    |
| Coarse map + joint |     | Parallel N-point   |     | 1-tick circ lead   |
| + bias windows     |     | bias leaderboard   |     | fine-tuning        |
+--------------------+     +--------------------+     +--------------------+
```

### Stage 1: `OPT-MECO X5` (Phases A–D)
* **Phase A (Coarse Map):** Evaluates a 455-point grid (`7 MECO x 5 bias (-3 deg..+3 deg) x 13 G`) across all workers to map where feasible trajectories exist.
* **Phase B (Joint Search):** Refines the best `(MECO, G)` neighbourhood.
* **Phase C (Feasible Band Trace):** Traces the exact feasible `bias` window for each `G` using a fast coast-entry classifier (`COAST_WAIT`) so dead trajectories are rejected early without simulating the full orbit.
* **Phase D (Full Verification):** Verifies top candidates through full end-to-end missions (`SEPARATED_AXIAL -> COAST_HOLD -> tuneLead -> FULL`).
* **Continuous Time–Fuel Trade-Off (`ideal` in `[0, 1]`):** A continuous slider lets the mission designer weight the search between **`0` (minimum time to payload deploy)** and **`1` (minimum fuel / maximum booster reserve)**.

### Stage 2: `ZETA-HELIX 1R` (Parallel Bias Landscape Scan)
Takes a verified `(MECO, G)` window from OPT-MECO—deliberately extending both ends by `+/- 0.15 deg` (`ZETA_BIAS_EXTEND_DEG`) so a good trajectory just past the cheap classifier's edge is never missed—and dispatches `N` evenly-spaced bias evaluations in parallel. Valid missions are ranked on a live leaderboard with `bias -> score` charts.

### Stage 3: `CONVO-LEAD E3` (1-Tick Lead Search & Score-Your-Own)
Locks `(MECO, G, T, bias)`, locates the exact apside-crossing edge, builds the valid release-time window, and runs full-mission evaluations across every 1-tick (`0.0125 s`) circularization lead in that window to pick the global best. Includes a **Score a Custom Lead** mode that benchmarks a user-entered lead directly against the optimizer's best.

> **Plain-English intuition:** Searching 5 rocket parameters all at once by brute force would take millions of simulations. SERENO FLUX works like zooming in on Google Maps: **OPT-MECO** finds the right city (`MECO` and `G`), **ZETA-HELIX** scans the best street (`bias`), and **CONVO-LEAD** picks the exact house number (the exact 1/80th-second tick to ignite the circularization burn).

### Hard Flight-Envelope Guards & Pseudo-Huber Scoring
Every candidate must pass strict physical safety limits before it can be scored; any violation receives a `1e6` hard-fail penalty:
* **Structural & Trajectory Limits:** `Max Q <= 31 kPa`, `Max G <= 6.02 g`, `vrEnd >= 0`, `vrMin >= -2 m/s` (prevents upper stage from dipping back into the atmosphere).
* **Upper-Stage Fuel Margin:** Residual propellant must land inside `[100, 200] kg` (or `[500, 600] kg` when controlled suicide-burn deorbit is enabled).

Valid runs are ranked (lower = better) using a **pseudo-Huber orbital penalty** plus time and fuel weights:
$$J(\epsilon) = 250 \cdot k \cdot \left(\sqrt{1 + \left(\frac{\epsilon}{k}\right)^2} - 1\right), \qquad k = 1, \quad \epsilon = \frac{|\text{err}|}{0.3\text{ km}}$$
$$\text{Score} = J(\epsilon_{\text{apo}}) + J(\epsilon_{\text{peri}}) + W_{\text{ecc}} + 0.1 \cdot t_{\text{deploy}} - 0.01 \cdot m_{\text{booster\_fuel}}$$

> **Plain-English intuition:** Why use a **pseudo-Huber** curve instead of a plain squared error? Near the bullseye (small errors), it behaves like a smooth bowl ($x^2$), giving the optimizer a gentle, precise slope to lock onto sub-metre accuracy. Far from the bullseye (large errors), it flattens into a straight line ($|x|$) so one bad orbit doesn't explode the numbers and distort the search.

---

## 3. Engine 2 — LB NOVA-6 (Booster Landback Optimizer)

Once SERENO FLUX locks in `(MECO, G, T)`, **LB NOVA-6** optimizes `orbitalMissionGNCV1` booster recovery across both **RTLS** and **ASDS** missions.

### 3.1 One-Time Mid-Flight Snapshot Reuse (`INIT`)
Simulating liftoff through boostback takes 20–60 seconds of wall time—yet the landing parameters (`ENTRY_BURN_IMPACT_TARGET_M`, `LANDING_BURN_ALT_KM`, or ASDS ship position) have **zero effect** before Entry Burn begins.

`INIT` flies Ascent -> `SEPARATED_AXIAL` (`saSnap`) -> `ENTRY_BURN` (`ebSnap`) **once**, deep-cloning both the physics state and the guidance block state. Every subsequent evaluation restores `ebSnap` directly and simulates only the final ~130 seconds (`ENTRY_BURN -> TOUCHDOWN`).

> **Plain-English intuition:** Instead of re-watching the first 7 minutes of a movie every time you want to tweak the ending, LB NOVA-6 hits "Save Game" right at Entry Burn. Every test reloads that save file and only flies the last 2 minutes—making the optimizer dramatically faster on normal laptop hardware.

### 3.2 Landing-Burn Altitude Plateau Finder
Before optimizing downrange accuracy, LB NOVA-6 sweeps `LANDING_BURN_ALT_KM` from high to low (breaking early as soon as a high-`vy` crash occurs, since lower altitudes will also crash), refines the feasible band with golden-section search, and selects the **middle of the tied-best plateau**:
* **Too low:** Engine hits `F_max` saturation (`satFrac`) and runs out of braking distance -> crash.
* **Too high:** Engine hits the `39%` `F_min` throttle floor (`minFrac`) and stalls above the ground -> bounce/crash.
* Picking the **midpoint of the tied-best span** maximizes safety margin away from both failure cliffs (ignoring fuel/time noise).

### 3.3 Landing Score & Hard Safety Limits
Any breach of the touchdown envelope (`|x| > 42.5 m`, `|vx| > 2.5 m/s`, `|vy| > 5 m/s`, `|theta| > 12 deg`, `|omega| > 8.6 deg/s`, `hop > 100 mm`) is a `1e6` hard fail. Valid landings minimize:
$$S = \frac{|x|}{1.0} + \frac{v_x^2}{0.5} + \frac{\omega^2}{4.0} + \text{deadbands}(\theta,\; v_y,\; \text{hop},\; \text{mean tilt},\; \text{final approach})$$
Fuel and mission time are deliberately omitted so tiny run-to-run noise never outranks centimetre-level pad accuracy.

### 3.4 Why ASDS Converges Faster (and With Guarantee) Than RTLS
Both modes start with **Phase 1 (Exponential Walk on `dr`)**: because every crash scores a flat `1e6`, score gives zero direction in a fail region. Using the **signed downrange offset (`dr`)** provides a true gradient even when crashing, exponentially stepping until `dr` flips sign and brackets the zero crossing.

In **Phase 2**, the two modes diverge based on the physics of their search landscapes:

| Mode | What Moves | Landscape Physics | Phase 2 Algorithm | Typical Convergence |
|---|---|---|---|---|
| **ASDS** | Droneship position (`setASDSPosition`) | Linear V-shape: moving the ship does not alter the booster's flight path, so `dr` is linear with ship position and tilt/approach noise is constant. | Bracketed Secant (Brent-style) on `dr` using the last two evaluations | ~5–6 evals to `0.05–0.15 m` (~3x faster, guaranteed) |
| **RTLS** | Entry-burn aim bias (`ENTRY_BURN_IMPACT_TARGET_M`) | Coupled feedback loop: changing bias alters Entry Burn, atmospheric drag, Post-Entry grid-fin glide, and Landing Burn tilt—`dr` is non-linear. | Golden-Section Search on `score` (shrinks bracket by `0.618x` per eval) | ~15–20 evals; can meander in the tilt/approach noise floor near the minimum with no global guarantee if unbracketed |

> **Plain-English intuition:** In **ASDS**, the rocket's path is fixed and you are just sliding a floating boat under where it falls—if you miss by 100 metres east, you slide the boat 100 metres east and nail it in 5 tries. In **RTLS**, the concrete pad can't move, so you have to tweak the rocket's entry aim and let 45 km of air, grid fins, and landing-burn steering react to it—which is why RTLS needs a slower, more cautious search.

### 3.5 RTLS -> ASDS Fuel Margin Advisory
After an RTLS search completes, LB NOVA-6 inspects the best successful landing's remaining propellant. If the landing margin drops below **`1,000 kg`**, it automatically flags the mission as low-margin and recommends switching to **ASDS** to eliminate the boostback propellant penalty.

---

## 4. End-to-End Optimization Proof (320 x 320 km, 12 t Payload)

Running **SERENO FLUX** (`ideal = 0.5`) followed by **LB NOVA-6** on the Falcon 9 Block 5 stack produced a strictly superior mission compared to the original hand-tuned baseline:

| Parameter | Author Baseline (Hand-Tuned) | Atlas Prism (SERENO FLUX + LB NOVA-6) | Impact |
|---|---|---|---|
| `MECO_TARGET_BOOSTER_FUEL_KG` | `52,612 kg` | `61,333 kg` | `+8,721 kg` extra booster propellant reserve for RTLS |
| `STAGE_BURN_AOA_BIAS_DEG` | `1.2000 deg` | `2.7796 deg` | Re-shaped upper-stage trajectory to compensate for earlier MECO |
| `CIRC_TRIGGER_LEAD_S` | `8.9875 s` | `1.9125 s` | Tightened circularization timing to 1-tick accuracy |
| `LANDING_BURN_ALT_KM` | `2.00 km` | `2.47 km` | Centered on the altitude safety plateau |
| `ENTRY_BURN_IMPACT_TARGET_M` | `-825.00 m` | `-752.76 m` | Converged RTLS touchdown onto `LZ-1` |