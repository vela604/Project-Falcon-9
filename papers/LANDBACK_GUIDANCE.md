# LANDBACK GUIDANCE — Autonomous Booster Recovery (RTLS & ASDS)

This document details the autonomous first-stage booster recovery guidance (`returnHomeV3`) inside `orbitalMissionGNCV1`. After Main Engine Cut-Off (MECO) and stage separation, the booster executes a completely unscripted return—flipping around, cancelling outbound velocity (in RTLS), surviving atmospheric reentry, gliding onto target with titanium grid fins, and performing a precision hoverslam onto either a land pad (**RTLS**) or an ocean drone ship (**ASDS**)—while the upper stage inserts the payload into orbit in parallel.

> **Scope:** Upper-stage ascent, orbital insertion, and deorbit live in [`papers/ORBITAL_GUIDANCE.md`](ORBITAL_GUIDANCE.md). Physics, atmosphere, grid-fin aero, and worker isolation live in [`papers/SYSTEM_ARCHITECTURE.md`](SYSTEM_ARCHITECTURE.md).

---

## 1. Why Booster Recovery Is Hard

At `80 Hz` (`DT = 1/80 s`), `guidance.worker.js` reads the booster's state and commands four physical actuators: **main engines** (axial thrust), **gimbal** (swivelling thrust), **cold-gas RCS** (weak on/off jets for vacuum), and **grid fins** (aerodynamic steering in air). Three physical realities dictate every control law below:

1. **High Inertia:** A ~40 m cylinder resists fast rotation. Every attitude turn has to be planned ahead—waiting until you reach the target angle guarantees overshoot.
2. **Laggy & Binary Actuators:** Engines take `3.0 s` to spool up and `2.0 s` to spool down; cold-gas RCS is weak and on/off; gimbals and grid fins are acceleration-limited.
3. **Hovering Is Physically Impossible:** Even a single Merlin 1D+ at its **39% combustion-stability throttle floor** produces `~330 kN` of thrust, which is *greater* than the near-empty booster's landing weight (`~316 kN`). If the booster stops above the ground, the engine pushes it back up into the sky.

> **Plain-English intuition:** Imagine trying to park a 14-storey building vertically on a bullseye while falling at 780 km/h—using brakes that take 2 seconds to turn off and, even at their lightest setting, push you *upward* harder than gravity pulls you down. You only get one shot to hit zero speed at the exact centimetre your landing legs touch the concrete.

### The Core Philosophy: Predict, Then Act
Because the booster is too heavy and its actuators are too laggy to fix mistakes *after* they happen, every phase asks the same question every `1/80 s`: **"If I stop steering right now, where will I end up?"**—and acts early to drive that future prediction onto the target.

---

## 2. Parallel Mission Modes: RTLS vs. ASDS

At the end of `SEPARATED_AXIAL` (once the booster's interstage clears the upper stage's MVacD nozzle), `orbitalMissionGNCV1` spawns an independent `returnHomeV3` instance for the booster body while simultaneously running the upper stage's `insertion` block.

| Feature | **RTLS** (Return To Launch Site) | **ASDS** (Autonomous Spaceport Drone Ship) |
|---|---|---|
| **Landing Target** | Fixed ground pad (`LZ-1`/`2`/`3`, `42.5 m` radius, `0 m` deck height) | Dynamic ocean barge (`91 m` hull, `35 m` landing radius, **`2 m`** elevated deck) deployed via `"NAME,KM"` within validated ocean-zone bounds |
| **Boostback Burn** | **Full burn** (3 → 1 engines) to reverse outbound velocity back toward launch site | **Skipped** — booster rides its natural downrange ballistic arc to save propellant |
| **Entry Burn Aim** | Deliberately offset by tuned **`ENTRY_BURN_IMPACT_TARGET_M`** bias | Bias forced to **`0`**; RCS switches to retrograde `AoA = 180°` hold |
| **When Used** | High MECO fuel margin (e.g., 320 km LEO, `61.3 t` residual) | Heavy payloads / high-energy orbits where RTLS leaves `< 1,000 kg` landing reserve |

> **Plain-English intuition:** Returning to the launch pad (RTLS) costs a huge amount of fuel because the booster has to stop moving forward and fly backward. When a heavy payload leaves too little fuel in the tank, ASDS skips the turnaround burn completely and parks a floating barge downrange right underneath where the booster naturally wants to fall.

---

## 3. Mission Phase Overview (RTLS Reference Run)

| # | Phase | Start (`t`) | Engines | Gimbal | RCS | Grid Fins | Primary Job |
|---|---|---|---|---|---|---|---|
| 1 | `FLIP` | 139.9 s | Off | Off | **Rotates** | Stowed | Turn engines into the flight path |
| 2 | `BOOSTBACK` *(RTLS)* | 159.7 s | **3 → 1**, tapered | **Holds attitude** | Off | Stowed | Drive predicted impact point onto the pad |
| 3 | `PRE_ENTRY_STEER` | 199.2 s | Off | Off | **Paces & holds** | Deployed | Arrive at 90 km nose-into-airflow |
| 4 | `ENTRY_BURN` | 415.3 s | **3 engines**, full | **Cancels aero torque** | **Steers tilt** | Deployed, idle | Brake to 600 m/s & trim biased impact point |
| 5 | `POST_ENTRY_STEER` | 432.0 s | Off | Centred | Assists if needed | **Active steer** | Glide through air to shrink remaining error |
| 6 | `LANDING_BURN_ALIGN` | 506.2 s | Off | Centred | Off | Ramp to 0° | Settle into natural aero balance before ignition |
| 7 | `LANDING_BURN` | 520.6 s | **1 engine** (vertical) | **Lateral + attitude** | Off | **Torque assist** | Stop upright at `h = 0`, `x = 0`, `0 mm` hop |

---

## 4. Phase-by-Phase Control Laws

### 4.1 Phase 1 — `FLIP` (Turning Around Against Aerodynamic Torque)
Right after separation, the booster must rotate `~232°` using only weak cold-gas RCS (`~1.84 °/s²` angular acceleration). Even in thin upper air, aerodynamic weathervane torque reaches `~7 °/s²`—nearly **4× stronger** than the RCS jets.

* **Why naive bang-bang braking fails:** The textbook stopping angle $\theta_{\text{stop}} = \omega^2 / (2 a_{\text{RCS}})$ predicts braking should start with `93°` left. Because the air pushes *against* the brake, real effective deceleration drops to `~0.86 °/s²`—so naive braking overshoots wildly.
* **Forward-Simulated Braking:** Every tick, the controller simulates the entire braking manoeuvre forward step-by-step:
  $$\dot{\omega} = a_{\text{RCS}}(t) + a_{\text{air}}(\theta, t), \qquad \dot{a}_{\text{RCS}} = \frac{a_{\text{brake}} - a_{\text{RCS}}}{\tau_{\text{lag}}}$$
  * `a_air(θ, t)` is interpolated from a **72-angle aerodynamic torque table** rebuilt every `0.5 s`, plus predicted tables for `+8 s`, `+16 s`, and `+24 s` ahead as air density increases.
  * RCS gain and valve lag `τ_lag` are **identified online in flight** via least-squares regression of commanded torque vs. measured angular acceleration.
  * On the final braking tick, torque is solved analytically so $\omega$ hits exactly zero (`0.00°` overshoot in `19.8 s`).

> **Plain-English intuition:** Think of spinning a heavy door in a strong gust of wind using a weak motor. A simple formula assumes no wind, so you hit the brakes way too late and slam past your target. Instead, the controller runs a mini fast-forward simulation every 1/80th of a second—including how thick the air will get over the next 24 seconds—and hits reverse the *exact* instant the simulated stopping distance matches the angle left (in our run, starting to brake at `200°` to go instead of `93°`).

---

### 4.2 Phase 2 — `BOOSTBACK` *(RTLS Only)*
The booster cancels its outbound speed until its **predicted ground impact point** lands on the launch pad.

* **Earth-Fixed Ballistic Predictor:** Every tick, gravity is integrated forward (`1 s` steps, up to `2,500 s`) to surface impact, subtracting Earth's rotation during flight time:
  $$\phi_{\text{impact}} = \phi_{\text{inertial}} - \Omega t, \qquad e = (\phi_{\text{impact}} - \phi_{\text{pad}}) R_E$$
* **Spool-Compensated Staging & Cutoff:** Cuts from 3 engines to 1 centre engine at `err ≈ 0.18°`, linearly tapers throttle as error shrinks, and commands final cutoff when the *post-spool* velocity ($\vec{v} + \hat{n}\Delta v_{\text{spool}}$) predicts $e \le 0$.
* **Gimbal Attitude Lock:** Holds the nose on local horizontal via a spring-damper ($\tau_{\text{des}} = -I(0.5\theta_{\text{err}} + 1.2\omega)$, $\zeta = 0.85$) with environmental torque subtracted, inverting $\tau(\gamma) = A\cos\gamma + B\sin\gamma$ for gimbal angle $\gamma$. **The gimbal is frozen during engine spool-up** because tiny initial thrust $F$ makes $R = \sqrt{A^2 + B^2}$ tiny, which would command violent gimbal swings.
* **Result:** Impact error reaches **`0.0000°`** at cutoff (`t = 198.4 s`).

> **Plain-English intuition:** During boostback, you don't care where the rocket *is*—you care where it *will fall* 5 minutes from now. It's like throwing a dart while walking: you keep pushing until the predicted landing spot slides right onto the bullseye, switching from 3 engines down to 1 gently throttled engine near the end so you don't overshoot—and cutting off early because the engine still pushes for 2 seconds while shutting down.

---

### 4.3 Phase 3 — `PRE_ENTRY_STEER` (Paced Alignment)
Between `124 km` and `90 km`, the booster turns to face the oncoming Earth-relative airflow head-on ($\vec{v}_{\text{rel}} = \vec{v} - \vec{\Omega} \times \vec{r}$) so aerodynamic heating and twisting loads stay symmetric.

* **Paced Drift:** Propagates the coast forward (`0.5 s` steps) to `90 km` to predict the future airflow angle $\theta^*_{\text{future}}$ and remaining time $T_{\text{rem}}$, then commands a steady angular rate $\omega_{\text{des}} = \theta_{\text{err}} / T_{\text{rem}}$ using pure-torque RCS couples (zero trajectory disturbance).
* **Over-Damped Hold (`< 90 km`):** Switches to a heavily over-damped spring-damper ($\zeta \approx 2.8$) with target-rate feedforward $\omega_{\text{target}}$, handing off to Entry Burn at `60 km` with `-0.21°` attitude error.

> **Plain-English intuition:** If a meeting is 100 metres away and you have 100 seconds, you don't sprint at full speed and then slam on the brakes—you just walk steadily at 1 m/s. By pacing its turn to finish right at 90 km, the booster saves RCS gas and arrives dead-steady facing into the wind.

---

### 4.4 Phase 4 — `ENTRY_BURN` (Disturbance Cancellation & Pre-Compensated Bias)
At `60 km`, three engines fire at full throttle to slow the booster from supersonic down to `600 m/s` before dense air hits. At the same time (in RTLS), it must trim the landing point—even though aerodynamic torque here is far stronger than the RCS jets.

This is solved with a **two-actuator split**:
1. **Gimbal Cancels the Air:** The centre engine gimbal does *not* steer. It continuously commands $\tau_{\text{gimbal}} = -\tau_{\text{env}}$ (predicted one tick ahead), zeroing out the net aerodynamic twisting torque. To the weak RCS jets, the booster now behaves as if it were back in vacuum.
2. **Predictive RCS Steering:** With the air cancelled, RCS tilts the nose slightly so the engines' thrust vector nudges the impact point. Every tick, the controller computes velocity sensitivity $S = \partial e / \partial v_{\perp}$ numerically, estimates time-to-go $T = (v - 600)/(-\dot{v})$, and predicts the end-of-burn error *including the tilt accumulated while the RCS brakes its own spin*:
   $$s = e + \dot{e}\,T + (a_T S)\int_0^T \theta(t)\,dt$$
   Fires RCS whenever $\vert{}s\vert{} > 100\text{ m}$; otherwise damps spin to zero.

#### The Purpose of Entry-Burn Bias (`ENTRY_BURN_IMPACT_TARGET_M`)
Because Entry Burn predicts impact using a **vacuum (gravity-only)** propagator, aiming straight at the pad (`bias = 0`) ignores the `45 km` of thick atmospheric drag and grid-fin glide that happen *after* the burn. Subtracting a tuned bias ($e = (\phi_{\text{impact}} - \phi_{\text{pad}})R_E - b$, e.g., `b = -752.76 m`) pre-aims the booster so atmospheric drag and post-entry steering drop it right into the 2 km Landing Burn sweet spot.
* **Bias too high (too positive / overshooting):** Booster enters Post-Entry too far downrange; grid fins saturate against their `12°` AoA and torque limits; Landing Burn inherits high lateral error and speed (`vx`), hitting gimbal saturation and crashing off-pad or tilted.
* **Bias too low (too negative / undershooting):** Booster enters too short; trying to glide *forward* against atmospheric drag maxes out fin authority and leaves the booster chasing the pad during Landing Burn until it runs short or fails upright limits.

> **Plain-English intuition:** Imagine a friend trying to gently turn you around while a hurricane is shoving you—they can't. Now imagine you lean into the hurricane with the exact opposite force so it cancels out; suddenly their light tap turns you effortlessly. That's what the gimbal does for the RCS here. And the **bias** is just aiming slightly off-target on purpose because you already know the wind and drag over the next 45 km are going to push you onto the bullseye.

---

### 4.5 Phase 5 — `POST_ENTRY_STEER` (Grid-Fin Glide & Disturbance Observer)
From `44 km` down to `5 km` with engines off, the booster acts like a lifting body: tilting its angle of attack (AoA) creates a sideways aerodynamic force that shifts the landing point, while the **titanium grid fins** hold that chosen tilt.

1. **6-Second Model Sanity Check:** On entry, fins stay neutral for `6 s` while the controller verifies measured torque against its aerodynamic model before trusting closed-loop commands.
2. **Jacobian Sensitivity & Exponential Closure:** Computes impact velocity sensitivities ($S_x, S_y$), evaluates the aerodynamic Jacobian $J = \partial\dot{e}/\partial\theta$ by perturbing $\theta + 1^\circ$, and requests an angle change $\Delta\theta = (\dot{e}_{\text{des}} - \dot{e}_{\text{pred}})/J$ to close `63%` of the error every `40 s` ($\dot{e}_{\text{des}} = -e/40$), clamped to $|\Delta\theta| \le 6^\circ$, $|\alpha| \le 12^\circ$, and fin+RCS torque feasibility.
3. **Disturbance Observer ($\hat{d}$):** A heavily over-damped spring-damper ($\zeta = 1.34$) computes required fin torque:
   $$\tau_{\text{fin}} = \tau_{\text{cmd}} - H(\theta) - \hat{d}$$
   where $\hat{d}$ (clamped to `±150 kN·m`) tracks the smoothed gap between *measured* torque and *model-predicted* torque—learning unmodelled aerodynamic mismatch live in flight. Fin angle is inverted from a `-30°` to `+30°` tabulated torque curve (`40 °/s` max slew), with RCS topping up any deficit.

> **Plain-English intuition:** With engines off, the booster steers like a wingsuit flyer—tilting slightly into the wind makes the air push it sideways toward the pad. Because aerodynamic models are never 100% perfect in dense air, the **disturbance observer (`d̂`)** acts like a real-time reality check: if the air is twisting the rocket harder than expected, `d̂` measures the extra twist and automatically tells the grid fins to compensate for it.

---

### 4.6 Phase 6 — `LANDING_BURN_ALIGN` (`5 km → 2 km`)
At `5 km`, grid fins ramp smoothly back to `0°` (`3 °/s`), the gimbal centres, and RCS shuts off. Letting the booster weathervane into its natural aerodynamic equilibrium delivers a calm, low-spin state (`-0.17°` angle, `0.6 °/s` rate) into the final burn.

---

### 4.7 Phase 7 — `LANDING_BURN` (Solving the Underactuated 2-Input → 6-State Problem)
At `2.0 km` AGL, the booster is dropping at `~217 m/s` (`~780 km/h`) with lateral offset and sideways velocity (`~5–7 m/s`). With only **2 primary inputs** (centre-engine throttle $F$ and gimbal $\gamma$, plus grid-fin assist), the controller must simultaneously zero **6+ coupled states** ($\Delta h, \Delta x, v_r, v_t, \theta, \omega$) while overcoming aerodynamic forces—in roughly **21 seconds**.

This is solved through **four coupled control architectures**:

#### A. Channel Decoupling
* **Throttle ($F$)** owns the vertical axis ($\Delta h, v_r$).
* **Gimbal ($\gamma$ + grid-fin assist)** owns lateral position and attitude ($\Delta x, v_t, \theta, \omega$).

#### B. Vertical Channel: Error-Shrinking Flare ($K = 2$) & Last-Metre Physics
1. **Collapse $(\Delta h, v_r)$ into required deceleration:**
   $$a_{\text{need}} = \frac{v^2 - V_{\text{TD}}^2}{2h}$$
2. **Error-Shrinking Gain ($K = 2$):** Differentiating $a_{\text{need}}$ gives $\dot{a}_{\text{need}} = \frac{v}{h}(a_{\text{need}} - a)$—meaning any braking shortfall blows up faster as $h \to 0$ (7× faster at `10 m` than at `1,500 m`). Commanding:
   $$a_{\text{req}} = a_{\text{ref}} + K(a_{\text{need}} - a_{\text{ref}}), \qquad K = 2$$
   forces the mismatch $\delta = a_{\text{need}} - a_{\text{ref}}$ to shrink proportionally to height ($\delta \propto h^{K-1} = h$), vanishing cleanly at the ground without exciting engine lag.
3. **Direct Aero & Tilt Inversion:** Thrust directly cancels gravity, tilt cosine loss, and aerodynamic drag deceleration ($a_{\text{air}}$):
   $$F = \frac{M(a_{\text{req}} + g - a_{\text{air}})}{\cos\theta}$$
4. **Solving Three Real Last-Metre Failure Modes:**
   * **Eliminating the Touchdown Hop (`0.0000 mm`):** Cutting the engine at contact leaves a `2 s` linear thrust tail. If thrust is `450 kN` at contact (`134 kN` above weight), the shutdown tail lifts the booster `~2.3 cm` off its legs. **Fix:** Over the final `H_BLEND = 8 m`, reference throttle fades smoothly down to `F_min` (`39%`, `330 kN`). At touchdown, excess thrust is only `14 kN`, shrinking the hop to `2.5 µm` (measured **`0.0000 mm`**).
   * **Preventing Mid-Air Stall:** At `F_min`, a light booster still accelerates upward at $a_{\min} = F_{\min}/M - g \approx 0.43\text{ m/s}^2$. Targeting a tiny touchdown speed (`0.2 m/s`) lets the booster hit zero velocity *above* the pad and start climbing again. **Fix:** Mass-adaptive touchdown speed keeping a `0.2 m` stopping margin:
     $$V_{\text{TD}} = \text{clamp}\!\left(\sqrt{2\,a_{\min}\cdot 0.2\text{ m}},\; 0.3,\; 1.5\right)\text{ m/s}$$
   * **Leg-Tip Parity (`3.375 m`):** An earlier `0.31 m` mismatch between guidance and physics leg-extension formulas caused `2 m/s` hard landings because `v = √(2ah)` is steep near `h = 0`. Unifying both to exact hinge geometry (plus ASDS `2 m` deck height) restored planned `0.4–0.6 m/s` touchdowns.

> **Plain-English intuition:** Vertically, the booster uses the same car-braking formula you learn in Class 11 (`v² = 2ah`), recalculated 80 times a second. The clever part is the last 8 metres: because the engine takes 2 seconds to turn off and is stronger than gravity even at minimum throttle, the rocket deliberately throttles all the way down to minimum just before touching the pad, and aims to touch down at a gentle ~0.5 m/s instead of 0.0 m/s—so it lands dead-flat with **zero bounce** and never stalls mid-air.

#### C. Lateral Channel: The Center of Percussion Trick
Swivelling a rocket engine at the bottom creates a classic **non-minimum-phase conflict**:
1. Immediately, the angled thrust pushes the rocket sideways in the **wrong direction**.
2. A moment later, that same push twists the rocket to tilt, which pushes it in the **right direction**.

Controlling the Center of Mass ($x$) directly fights that wrong-way-first kick and goes unstable. Instead, the controller tracks the **Center of Percussion**—a point at distance $\ell = I / (cM) \approx 15\text{ m}$ from the CoM where the engine's direct sideways force and rotational kick cancel out to exactly zero:
$$z = x - \ell\,\theta \implies \ddot{z} = -g_{\text{net}}(\theta - \theta_0)$$
where $g_{\text{net}} = g_{\text{eff}} - k_q - \frac{S}{cM}$ is the true lateral gain left *after* aerodynamic drag and hull weathervane torque take their share. Whenever $g_{\text{net}} < 0.12\,g_{\text{eff}}$, the controller flags `[NO-AUTH]` and yields to the weathervane angle instead of fighting un-winnable aero loads.

> **Plain-English intuition:** Think of the "sweet spot" on a cricket bat or baseball bat: if the ball hits that exact spot, your hands feel zero sting because the sideways push and the twist cancel each other out. The booster has the exact same sweet spot about 15 metres from its centre of mass. By steering *that point* (`z`) onto the pad instead of the centre of mass (`x`), the engine's confusing "wrong-way-first" kick disappears completely—leaving a clean rule where tilt alone slides the rocket sideways.

#### D. Three Cascaded Loops (3:1 Time-Scale Separation) + Incremental Aero Cancellation
Four remaining states ($\Delta x, v_t, \theta, \omega$) collapse into one gimbal command through three nested loops separated in response speed by ~3:1 so they never oscillate against each other:

```text
  Position error z ──► [Outer Loop]  Target sliding speed ż_ref (3 safety caps)
                              │
                              ▼
  Speed error (ż_ref − ż) ──► [Middle Loop] Wanted accel a_des ──► Target tilt θ_des
                              │               (incremental inversion on measured z̈)
                              ▼
  Tilt & spin (θ, ω) ──► [Inner Loop, 3× faster] Wanted torque ──► Gimbal (60%) + Grid Fins (overflow)
```

1. **Outer Loop (Position → Target Sliding Speed):** Takes the smallest (safest) of three limits:
   $$\dot{z}_{\text{ref}} = -\text{sgn}(z)\min\!\Big(\underbrace{0.1\,|z|}_{\text{gentle pull}},\;\underbrace{\sqrt{2 a_B |z|}}_{\text{safe braking}},\;\underbrace{\min(2.0,\; 0.03 h + 0.1)}_{\text{near-ground speed cap}}\Big)$$
2. **Middle Loop (Speed → Target Tilt via Incremental Inversion):** Commands $a_{\text{des}} = 0.5(\dot{z}_{\text{ref}} - \dot{z})$, then computes required tilt using **measured acceleration $\ddot{z}_{\text{meas}}$**:
   $$\theta_{\text{des}} = \theta + \frac{\ddot{z}_{\text{meas}} - a_{\text{des}}}{g_{\text{net}}}$$
   Using *measured* $\ddot{z}$ instead of a pure aero prediction means wind gusts, mass errors, and 2nd-order aerodynamic surprises are absorbed automatically. Safeguards cap slew rate (`4 °/s`), respect gimbal hold limits, and shrink allowed tilt linearly toward the ground (`10°` high up → **`1.5°` at touchdown**—always prioritizing an upright landing over the last few centimetres of position).
3. **Inner Loop (Tilt & Spin → Gimbal + Grid Fins):** A fast spring-damper ($\ddot{\theta}_{\text{cmd}} = -1.0(\theta - \theta_{\text{des}}) - 1.6\omega$, $\zeta = 0.8$, ~3× faster than the speed loop) computes actuator torque while explicitly cancelling aerodynamic torque and off-centre CoM thrust torque:
   $$M_{\text{act}} = I\ddot{\theta}_{\text{cmd}} - \tau_{\text{env}} + x_{\text{CoM}}F$$
   The gimbal keeps **40% of its travel in reserve**; any torque above that threshold is handed off to the **grid fins** by inverting the tabulated fin-torque curve.

> **Plain-English intuition:** Think of steering a big ship: the **captain** (outer loop) looks far ahead and picks a slow target speed; the **navigator** (middle loop) checks how fast the ship is *actually* drifting right now—so unknown wind or air drag fixes itself automatically—and picks a gentle tilt angle (always straightening upright near the ground); and the **helmsman** (inner loop) moves the engine gimbal 3× faster to hold that tilt, calling the grid fins for backup whenever the gimbal starts getting close to its limit.

---

## 5. Verified Touchdown Performance

Results from the tuned Falcon 9 Block 5 RTLS landing on `LZ-1` (starting from `2.0 km` AGL, `217 m/s` descent):

| Touchdown Metric | Achieved | Safety Envelope Limit |
|---|---|---|
| **Position Error (`|x|`)** | **~0.2 m** | `42.5 m` (LZ-1) / `35.0 m` (ASDS) |
| **Lateral Speed (`|vx|`)** | **~0.26 m/s** | `2.5 m/s` |
| **Vertical Speed (`|vy|`)** | **0.4–0.6 m/s** *(mass-adaptive $V_{\text{TD}}$)* | `5.0 m/s` |
| **Tilt (`|θ|`)** | **~0.25°** | `12.0°` |
| **Spin Rate (`|ω|`)** | **~0.54 °/s** | `8.6 °/s` (`0.15 rad/s`) |
| **Post-Contact Hop** | **`0.0000 mm`** | `100 mm` |
