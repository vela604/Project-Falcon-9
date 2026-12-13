# ORBITAL GUIDANCE — Autonomous Pad-to-Orbit & Controlled Deorbit GNC

This document details the upper-stage autonomous flight software of **Project Falcon 9** (`leoInsertionV3` and the orbital branch of `orbitalMissionGNCV1`). Once launched, the vehicle flies from pad liftoff through staging, orbital insertion (circular or elliptical LEO), precision payload deployment, and controlled upper-stage disposal with zero manual commands.

> **Scope:** Booster recovery (`returnHomeV3`) runs in parallel after stage separation and is documented separately in [`papers/LANDBACK_GUIDANCE.md`](LANDBACK_GUIDANCE.md). Physics and worker-isolation contracts live in [`papers/SYSTEM_ARCHITECTURE.md`](SYSTEM_ARCHITECTURE.md).

---

## 1. Modular GNC Architecture

Rather than writing monolithic, rocket-specific autopilot scripts, orbital flight is composed from **three stateless, reusable guidance blocks** orchestrated by a thin mission layer (`guidance.js`). All vehicle properties (thrust, $V_e$, $\dot{m}_{\max}$, spool timings, gimbal acceleration limits, mass, CoM, and inertia) are derived at runtime from the vehicle state—so switching stacks or target orbits requires changing only the target apsides.

```text
                ┌──────────── Mission Layer (guidance.js) ────────────┐
                │  split detection · bell-clearance gate · fairing    │
                │  deploy · parallel booster handoff · deorbit window │
                └──────┬───────────────────┬──────────────────┬───────┘
                       ▼                   ▼                  ▼
                 ┌───────────┐       ┌───────────┐      ┌───────────┐
                 │  ascent   │       │ insertion │      │  suicide  │
                 │ pad → MECO│       │ S2 → orbit│      │  deorbit  │
                 └───────────┘       │  → deploy │      └───────────┘
                                     └───────────┘
```

### Universal 1-Tick Control Pipeline
Because `guidance.worker.js` reads the physics snapshot at tick $N$ and its command acts on tick $N+1$ (`DT = 1/80 s`), every attitude controller follows the same 5-step receding-horizon pipeline:

1. **One-Tick-Ahead Prediction:** Propagate $(\vec{r}, \vec{v}, \theta, \omega, g)$ forward by `dt` and re-derive mass properties, inertia $I_+$, and environmental torque at tick $N+1$. A 1-tick horizon matches the command lag exactly without multi-tick overshoot.
2. **Analytic AoA Rate:** Compute $\dot{\alpha}$ algebraically from air-relative velocity and acceleration rather than finite differences (which amplify float rounding by $1/\Delta t^2 = 6400\times$ at 80 Hz):
   $$\omega_{\text{AoA}} = \omega + \frac{v a_x - u a_y}{u^2 + v^2}$$
   The angular-acceleration term $\alpha_{\text{AoA}}$ is deliberately excluded so desired torque does not depend on the gimbal angle being solved for, preventing 1-tick sign-flip oscillations.
3. **Disturbance Cancellation:** Subtract known environmental disturbances ($\tau_{\text{drag}+}$ during ascent; $\tau_{\text{env}+} = \tau_{\text{drag}+} + \tau_{gg+}$ during upper-stage burn) from desired torque: $\tau_{\text{target}} = \tau_{\text{des}} - \tau_{\text{disturbance}}$.
4. **Torque-to-Gimbal Inversion:** Solve the exact sinusoid $\tau(g) = A\cos g + B\sin g = R_{\text{amp}}\sin(g + \phi)$ for the smaller-magnitude root, clamped to $\pm g_{\max}$. Because control is torque-based rather than angle-based, the same law adapts automatically to any engine count, throttle level, or shifting CoM.
5. **Acceleration-Limited Actuation:** Convert $g_{\text{req}}$ into an angular acceleration command $\alpha$ using a 2-tick Newtonian law with a saturation braking guard ($v_{\text{cap}} = 0.9\sqrt{2 a_{\max}|d|}$).

---

## 2. Ascent & Bell-Clearance Staging

### 2.1 Gravity Turn (`ascent` Block)
| Phase | Control Law | Exit Condition |
|---|---|---|
| `PRE_COAST` | Zero torque; vertical pad clearance | `INITIAL_COAST_S` (`4.9 s`) elapsed |
| `PUSH` | One full sine cycle of angular acceleration sized from peak gimbal authority ($\Delta\theta = \tau_{\text{peak}} T^2 / 2\pi I$), leaving **zero residual spin** | `PUSH_T_S` (`4.82 s`) elapsed |
| `COAST` | Zero torque; allows flight path to bend into gravity turn | $\text{AoA} \ge 0$ |
| `HOLD` / `COASTnAoADAMP` | PID on predicted $\text{AoA}_+$ with gated/clamped integrator ($|\text{AoA}| < 0.05^\circ$) and low-pass command filter ($\tau_c = 0.1\text{ s}$) to suppress low-airspeed Nyquist limit cycles | Fuel-triggered MECO |

* **Max-Q Throttle Bucket:** Throttles engines down to **70%** between `8 km` and `13 km` altitude to keep dynamic pressure inside structural limits (`Max Q ≤ 31 kPa`), then returns to 100%.
* **Spool-Compensated Fuel MECO:** Instead of cutting off on altitude or apogee, MECO fires at the exact tick where remaining propellant minus the linear shutdown ramp burn ($\frac{1}{2}\dot{m}\cdot t_{\text{spool}}$) equals `MECO_TARGET_BOOSTER_FUEL_KG` (e.g., `61,333 kg` in the SERENO FLUX RTLS profile).

### 2.2 Stage Separation & Bell-Clearance Interlock
After `cmdSeparate()` triggers two-phase engine shutdown and physical staging (`WAIT_SPLIT`), `SEPARATED_AXIAL` runs for `3.0 s`:
* Booster RCS fires tailward (`dn`) while upper-stage RCS fires forward (`up`).
* **Nozzle-Clearance Gate:** The mission layer tracks true axial clearance `(stage − booster)·up − discardedStackTop` against the upper stage's live derived MVacD nozzle height (`3.7 m` + `0.3 m` safety margin). The booster's separation tumble kick is strictly blocked until the interstage clears the engine bell, preventing nozzle recontact.
* **Parallel Mission Handoff:** At the end of `SEPARATED_AXIAL`, `orbitalMissionGNCV1` spawns an independent `returnHomeV3` instance for the booster while handing the upper stage to the `insertion` block. Fairing jettison runs independently once the stage crosses `80 km` altitude.

---

## 3. Upper-Stage Orbital Insertion (`insertion` Block)

### 3.1 `STAGE_BURN` — Seeded AoA Bias & Near-Side Targeting
* **Spool Wait & Zero-Spike Entry:** Attitude control stays idle until MVacD reaches 99% of full flow. On the first active tick, the AoA target seeds at current AoA (zero torque step) and ramps smoothly at `0.5 °/s` toward `STAGE_BURN_AOA_BIAS_DEG`. Holding a small non-zero AoA bias introduces a subtle normal thrust component that shapes the transfer orbit's eccentricity and coast duration.
* **Why Cutoff Targets `target_peri` (Not `target_apo`):** During ascent, the vehicle is near the near-side apside of its transfer orbit. Predicting post-spool apogee ($v' = v + \hat{n}\Delta v_{\text{spool}}$) and cutting off when $\text{apogee}' \ge \text{target\_peri}$ guarantees:
  1. **Short coast:** The transfer apogee sits minutes away rather than half an orbit away.
  2. **Monotone circularization:** The subsequent burn raises the opposite apside cleanly up to `target_apo` with zero risk of far-side overshoot. (For circular targets, `target_peri == target_apo`.)

### 3.2 Net-Zero-Force Coast & Circularization
1. **`RCS_BOOST` (Apogee Trim):** Once engine flow drops below `1 kg/s`, axial RCS trims any residual apogee error until it crosses zero. At the crossing, the block solves the vis-viva target speed at the burn apside:
   $$v_{\text{orb}} = \sqrt{GM\!\left(\frac{2}{r_{p,\text{tgt}}} - \frac{1}{a_{\text{tgt}}}\right)}$$
   and derives the exact inertial burn attitude $\theta_{\text{apo}}$ from the eccentricity vector $\vec{e}$.
2. **Two-Pass Net-Zero-Force Coast (`COAST_ROTATE` → `COAST_WAIT` → `COAST_ROTATE` → `COAST_HOLD`):** To prevent RCS attitude adjustments from drifting the orbit over long coasts, `guidercs.js` restricts attitude control to two balanced, zero-net-force thruster couples—prioritizing the ~40 m lateral lever arm (`TR.lat + BL.lat`) before engaging the ~2 m vertical 4-pod couple. A second re-alignment pass `90 s` before apogee removes gravity-gradient drift accumulated during free coast.
3. **`CIRCULARIZE`:** Ignites at $t_{\text{to\_apogee}} \le t_{\text{startup}} + \text{CIRC\_TRIGGER\_LEAD\_S}$ (using Kepler's equation for exact time-to-apogee). Throttle tapers smoothly from 100% down to the 40% floor over the final 5% of $v_{\text{orb}}$ for high cutoff resolution.

---

## 4. Payload Kick Pre-Compensation & Precision Analysis (26 m → 0.9 m)

### 4.1 Physical Payload-Kick Pre-Compensation
Real payload separation springs impart a physical velocity impulse along the stage's nose axis (`PAYLOAD_EJECT_KICK_MPS = 3.0 m/s`). Leaving this uncompensated would kick the satellite into a higher, eccentric orbit (~10 km apo–peri error).

The mission layer reads `PAYLOAD_EJECT_KICK_MPS` from environment hardware specs and injects it as `TARGET_BIAS_MPS` across two phases:
* **`CIRCULARIZE` Cutoff:** Fires early at $v_{\text{err}} \le \Delta v_{\text{spool}} + \Delta v_{\text{kick}}$, deliberately leaving the upper stage `3.0 m/s` slower than the target orbital speed.
* **`COAST_HOLD_2` Axial Trim:** After slewing to the nearer apside (minimizing coast time for elliptical orbits), live osculating elements compute $\Delta v_{\text{err}} = (v_{\text{tgt}} - v_{\text{live}}) - \Delta v_{\text{kick}}$. Axial RCS trims the stage to match that exact velocity deficit so that the `3.0 m/s` physical nose kick delivers the satellite directly onto the target orbit.

### 4.2 Eliminating the Simulation Floor (26 m → 0.9 m)
Real Falcon 9 missions typically see kilometer-scale orbital injection dispersion, so a 26 m simulation error initially looked "good enough." However, **an ideal simulator sets a hard floor that real hardware can never beat.** Investigating and eliminating four stacked error sources reduced the circular 320 km apo–peri split by **29×**:

| Iteration | Apo–Peri Split | Root Cause Discovered | Engineering Fix |
|---|---|---|---|
| **Baseline** | `26.0 m` | Axial RCS trim deadband (`0.001 m/s`) left `+0.0014 m/s` tangential overshoot ($\text{ecc} \approx 3.6 \times 10^{-7}$). | Tightened trim deadband 10× (`0.001 → 0.0001 m/s`) and full-duty band (`0.05 → 0.01 m/s`). |
| **Stage vs. Payload Apex** | `4.8 m` | Deploying at stage apex ($v_{r,\text{stage}} = 0$) ignored rigid-body offset $L$: the payload CM sits forward of the stage CM, tilting its local vertical by $L/r$ so it is still climbing ($v_{r,\text{pay}} \approx +0.0146\text{ m/s}$). | Predicted and triggered deployment at the **payload frame's own apex** (~2 s after stage apex). |
| **Physics Honesty** | `5.3 m` | Replacing an unrealistic velocity-aligned eject cheat with a true **nose-axis kick** exposed a `0.055°` PD steady-state attitude lag ($3\sin 0.055^\circ = 0.0029\text{ m/s}$ radial leak). | Kept the honest nose-axis kick and fixed the attitude lag directly. |
| **Kepler Feedforward** | **`0.9 m`** | Plain PD lags behind a continuously rotating orbital velocity vector ($\dot{\theta} \approx 0.066^\circ/\text{s}$); integral windup also fought the torque sum. | Added exact Keplerian target-rate feedforward $\omega_{\text{tgt}} = +\frac{GM\cdot h}{r^3 v^2}$ (valid for any eccentricity), raised `KP` (`5 → 15`), and set `KI = 0`. Attitude error at release dropped to **`0.0000°`**. |

The remaining `0.9 m` residual comes strictly from the `±0.0001 m/s` trim deadband and fixed `3.0 m/s` spring kick.

---

## 5. Computed Steep Deorbit Window (`DONE_DWELL` → `suicide`)

After payload deployment and solar-array/dish opening (`+5 s`), the upper stage coasts with all actuators off (`DONE_DWELL`). In `orbitalMissionGNCV1`, a fixed timer is replaced by an active **1 Hz computed deorbit trigger** (`_deorbitTriggerLB`) targeting the designated Earth-fixed remote resting zone (`120°–180° W` of launch meridian):

### Why Steep Reentry Beats Fuel Economy
A minimum-$\Delta v$ grazing deorbit (lowering perigee just below Earth's surface) produces a shallow entry angle ($\gamma \approx -0.86^\circ$) and a ~2,135 s coast skimming the upper atmosphere—accumulating massive drag uncertainty and uprange impact error.

Instead, the deorbit planner targets a deep virtual perigee (**`600 km` below Earth's surface**, `rpTarget = R - 600,000 m`):
* Steepens entry to $\gamma \approx -4.0^\circ$, cutting the coast to ~1,038 s and shortening the dense-atmosphere drag path by **~4.7×**.
* **60% Propellant Budget Clamping:** Computes required fuel via the rocket equation. If the 600 km burn exceeds **60% of remaining stage propellant**, the trigger dynamically clamps $\Delta v$ to the exact maximum the 60% budget allows:
  $$\Delta v_{\max} = V_e \ln\!\left(\frac{M}{M - 0.60\,m_{\text{fuel}}}\right)$$
  reserving the remaining 40% for retrograde attitude alignment and post-burn RCS impact trimming inside the `suicide` block.
* **Free Orbital Waiting:** Each second, `previewWindow()` propagates the candidate burn and checks whether predicted impact lands within a `2°` window just past the coarse margin (`0.5°`). If the window is not open—or has just passed—waiting in zero-actuator coast costs zero fuel and automatically catches the next orbit.

---

## 6. Reference Mission Baseline (320 × 320 km, 12 t Payload)

Comparison between the original hand-tuned preset and the **SERENO FLUX** optimized flight profile on the Falcon 9 Block 5 stack:

| Parameter | Author Baseline (Hand-Tuned) | SERENO FLUX Optimized (`scale = 0.5`) |
|---|---|---|
| `MECO_TARGET_BOOSTER_FUEL_KG` | `52,612 kg` | **`61,333 kg`** (+8.7 t extra booster margin for RTLS) |
| `PUSH_MAX_GIMBAL_DEG` / `PUSH_T_S` | `0.64°` / `4.82 s` | `0.64°` / `4.82 s` |
| `STAGE_BURN_AOA_BIAS_DEG` | `1.2000°` | `2.7796°` |
| `CIRC_TRIGGER_LEAD_S` | `8.9875 s` | `1.9125 s` |
| Payload Deploy Accuracy | ~0.9 m apo–peri split | ~0.9 m apo–peri split |
