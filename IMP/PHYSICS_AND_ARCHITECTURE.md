# ARCHITECTURE — Physics, Vehicle Modeling & System Isolation

This document defines the physical environment, vehicle–environment interactions, derived-mass hardware architecture, and multi-threaded execution model of **Project Falcon 9**.

Every subsystem is designed around one principle: **mission outcomes must emerge from physical laws and hardware limits, never from scripted flight paths or hardcoded vehicle profiles.**

---

## 1. Execution & Isolation Architecture

To prevent guidance algorithms from ever peeking at ground-truth physics internals—and to keep deterministic 80 Hz simulation decoupled from browser rendering—the simulator splits work across dedicated Web Workers.

| Thread / Worker | Responsibility | Scope & Isolation Boundary |
|---|---|---|
| **Physics Worker** (`physics.worker.js`) | Runs the 80 Hz RK4 integrator, aerodynamics, propellant slosh, actuator limits, staging, and ground contact for every body. | Owns authoritative simulation state (`state.bodies`). Treats guidance commands identically to human cockpit inputs via one `dispatchCommand()` choke point. |
| **Guidance Worker** (`guidance.worker.js`) | Runs autonomous flight software (`leoInsertionV3`, `orbitalMissionGNCV1`), IMU noise injection (`imu.js`), and vehicle state estimation (`derivation.js`). | **Hard scope isolation:** deliberately omits `config.js`, `fleet.js`, `componentLibrary.js`, and `physics.js` from `importScripts`. Any accidental read of physics internals throws an immediate `ReferenceError`. |
| **Trajectory Worker** (`trajectory.worker.js`) | Computes forward ballistic/orbital trajectory predictions asynchronously. | Runs off the physics tick budget so heavy propagation never stalls the 12.5 ms physics step. |
| **Main Thread** | Canvas rendering, telemetry HUD, and user input. | **Not in the GNC control loop.** Once bootstrapped, physics and guidance communicate directly over a dedicated `MessageChannel`. |

### Control-Loop Timing & Memory Optimization
1. **Deterministic 1-Tick Pipeline:** `physicsStep(dt)` → `buildSnapshot()` → `Guidance.onSnapshot(snap)` → outbound commands over `MessageChannel` → FIFO sync acknowledgment → next physics tick. Because commands arrive before the ack, tick $N$'s decision acts deterministically on tick $N+1$.
2. **Zero-Copy Hot Telemetry (`stateBuffer.js`):** Per-tick numeric telemetry (positions, velocities, attitude, fuel, engine mass flow, thrust, gimbal angles) is packed into a double-buffered **`Float64Array`** and ping-ponged to the main thread via **Transferable Objects** instead of structured-cloned JSON.
3. **Hot-Loop Caching:** Reusing per-tick aerodynamic evaluation (`computeDragAero` + `computeGridFinAero`) across the four RK4 substeps reduced total tick cost by **~26%** (substep displacement over 12.5 ms shifts dynamic pressure by less than 0.1%). Component lookups use an $O(1)$ ID map (`_libraryById`) alongside per-record mass and aerodynamic caches (`_bdmCache`, `_sdmCache`, `_aeroProfileCache`, `_gfpCache`).

---

## 2. Simulated World & Environment

The world is a planar (2D) inertial slice of a rotating, spherical Earth. Integration is performed strictly in the **Earth-centered inertial (ECI) frame** to eliminate fictitious-force bookkeeping; Earth-fixed quantities and air-relative velocities subtract surface rotation explicitly.

| Parameter | Simulator Value | Physical Reference |
|---|---|---|
| Earth mean radius ($R_E$) | `6,371,000 m` | IUGG mean radius |
| Gravitational parameter ($\mu = GM$) | `3.986004418e14 m³/s²` | WGS84 / IAU standard |
| Sidereal rotation rate ($\omega_E$) | `7.2921159e-5 rad/s` | Sidereal day (`86,164.09 s`) |
| Pad inertial speed ($\omega_E R_E$) | `464.6 m/s` | ~465 m/s equatorial boost |
| Fixed physics timestep (`DT`) | `1/80 s` (`0.0125 s`) | 80 Hz deterministic RK4 |

### Gravity & Co-Rotating Atmosphere
* **Inverse-Square Gravity:** $\vec{g} = -\frac{GM}{r^2}\hat{r}$. Orbit is never scripted—a body with sufficient tangential velocity naturally remains in free fall around Earth.
* **U.S. Standard Atmosphere 1976 (0–1,000 km):**
  * **0–86 km:** Seven standard geopotential temperature layers ($H = \frac{r_0 h}{r_0 + h}$, $r_0 = 6,356,766\text{ m}$). Pressure follows exact hydrostatic integration and density follows the ideal-gas law ($\rho = P / RT$, $R = 287.053\text{ J/(kg·K)}$).
  * **86–1,000 km:** Log-linear density and kinetic temperature interpolation from tabulated US76 upper-atmosphere profiles (extrapolated above 1,000 km).
  * **Speed of Sound:** $a = \sqrt{\gamma R T}$ ($\gamma = 1.4$), ensuring Mach number and atmospheric density stay mutually consistent.
* **Co-Rotating Air & Wind:** Air velocity in the inertial frame is $\vec{v}_{\text{air}} = \vec{v}_{\text{wind}} + (\vec{\omega}_E \times \vec{r})$, so a vehicle on the pad feels zero phantom headwind while inheriting the full ~465 m/s eastward launch boost.

---

## 3. Data-Driven Vehicle Builder & Falcon 9 Block 5 Calibration

A core design rule of the codebase is **no branching on vehicle or component IDs**. `componentLibrary.js` defines reusable hardware types (thruster datasheets, engine ring topologies, materials, propellants, grid fins, legs, parachutes), while `fleet.js` assembles stacks (`Booster → Interstage → Upper Stage → Fairing`) that reference those types.

### Derived Mass & Inertia Pipeline
Dry mass, wet mass, center of mass (CoM), and moment of inertia ($I$) are **never hardcoded** on booster, interstage, stage, or fairing records. They are derived from physical geometry and material properties, then rebuilt every physics tick via the parallel-axis theorem as propellant drains, legs swing out, grid fins deploy, or stages separate:

* **Propellant & Tank Shell:** $V_{\text{tank}} = \pi (W/2)^2 H_{\text{tank}}$; $m_{\text{fuel}} = V_{\text{tank}} \rho_{\text{prop}}$; $m_{\text{shell}} = V_{\text{tank}} \cdot f_{\text{shell}} \cdot \rho_{\text{metal}}$.
* **Engines:** Derived from thrust and datasheet TWR ($m_{\text{eng}} = F / (\text{TWR} \cdot g_0)$); nozzle bell height and exit diameter auto-scale from configured mass flow rate.
* **Grid Fins & Legs:** Derived from lattice cell fill ratio (`Ti-6Al-4V`, `4,430 kg/m³`) and strut structural volume (`carbon-composite`, `1,600 kg/m³`).

### Falcon 9 Block 5 Calibration & Validation

| Hardware / Property | Simulator (Derived) | Real Falcon 9 Block 5 Reference |
|---|---|---|
| **Propellant** | Sub-cooled RP-1/LOX (`1,138 kg/m³`) | Densified RP-1/LOX |
| **Airframe / Fairing / Fins** | Al-Li (`2,700`) / Carbon (`1,600`) / Ti-6Al-4V (`4,430 kg/m³`) | Al-Li 2195 / CFRP / Cast Titanium |
| **Booster Dimensions & Mass** | 39.7 m hull (+ 1.5 m bells = 41.2 m), Ø 3.7 m; **~22.2 t** dry, **~411 t** prop | ~41.2 m, Ø 3.7 m; ~22.2 t dry, ~411 t prop |
| **Booster Propulsion** | 9× all-gimbal **Merlin 1D+** (`306 kg/s`, Isp 282 SL / 311 vac) → **~846 kN** SL (~7.6 MN total) | ~845 kN SL per engine (~7.6 MN total), all 9 gimbal |
| **Interstage** | 6.5 m carbon-composite band, 30 kN N₂ pneumatic pushers | ~6.5 m composite band housing MVacD nozzle |
| **Upper Stage** | 10.1 m hull (+ 3.7 m MVacD bell nested inside interstage); **~4.0 t** dry, **~107.7 t** prop | ~4.0 t dry, ~107.5 t prop |
| **Upper Stage Propulsion** | 1× **MVacD** (`288 kg/s`, Isp 348 vac) → **~983 kN** vac | ~981 kN vac, 348 s Isp |
| **Fairing & Recovery** | 13.1 m × 5.2 m bulged clamshell (**~1,900 kg**, 0.9 m stage overlap), 25 m chutes @ 1,500 m AGL | ~1,900 kg, 13.1 m × 5.2 m |
| **Recovery Hardware** | 4× carbon legs (**~2,100 kg**), 4× Ti grid fins (**~70 kg/fin**) | < 2,100 kg legs, ~70 kg/fin |

> **Mission-Level Validation:** Cross-checking simulated ascent event timings (Max-Q, MECO, SECO) and LEO payload performance against SpaceX flight telemetry and the *Falcon 9 User's Guide* confirmed realistic $\Delta v$ budgets and independently surfaced the ~1,000 kg operational payload safety margin built into published user-guide figures.

---

## 4. Vehicle–Environment Interactions

### 4.1 Propulsion, Back-Pressure & Real Actuators
* **Live Nozzle Back-Pressure:** Thrust is computed directly from mass flow rate and pressure-dependent exhaust velocity:
  $$F = \dot{m} \cdot V_e(P_a), \qquad V_e(P_a) = \max\left(1,\; V_{e,\text{vac}} - k_{\text{atm}} P_a\right)$$
  The rocket equation is never evaluated as a shortcut—it emerges organically from integrating $\dot{m}\,dt$ alongside gravity, drag, and steering losses.
* **Turbopump Spool & Throttle Floor:** Both Merlin 1D+ and MVacD enforce a **39% combustion-stability throttle floor** (which makes hovering impossible during landing) and finite startup/shutdown spool transients (**3.0 s** startup, **2.0 s** shutdown).
* **Acceleration-Limited Gimbals:** Guidance commands angular acceleration $\alpha$ (not instant angle). Physics integrates rate and angle within thruster limits ($\pm 8^\circ$, $40^\circ/\text{s}$, $200^\circ/\text{s}^2$). Torque is taken about the **live shifted CoM** $(x_{\text{CoM}}, y_{\text{CoM}})$, so lateral propellant slosh directly fights the gimbal.
* **RCS with Delta-Sigma PWM:** Four corner cold-gas pods ($V_e = 700\text{ m/s}$). Pure rotation cancels net linear force; lateral translation continuously fires the shorter-arm pod while **delta-sigma PWM duty-cycling** the longer-arm pod so $F_{\text{top}} d_{\text{top}} = F_{\text{bot}} d_{\text{bot}}$ (zero residual torque).

### 4.2 Aerodynamics & Lattice Grid Fins
* **Mach-Dependent & Free-Molecular Drag:** Hull drag uses $C_d = C_{d,\text{ref}} \cdot f(M)$ interpolated with a monotone-preserving **Fritsch–Carlson PCHIP** cubic curve (transonic wave-drag peak $1.55\times$ near Mach 1.1) and smoothstep-blends between 90 km and 160 km into free-molecular satellite drag ($C_{d,\text{FM}} = 2.2$). Effective area blends from circular nose-on area ($\pi R^2$) to side planform ($W \times H$) via $|\sin\alpha|$.
  * *Orbital decay check:* A 5,000 kg / 10.75 m² body at 400 km loses ~3.3 m semi-major axis per orbit (~52 m/day), matching the analytical rate (3.8 m) once the 12% co-rotating atmosphere velocity offset is accounted for.
* **Moving Center of Pressure & Hull Lift:** Normal force combines **Barrowman linear potential flow** ($C_{N\alpha} = 2.0$ on tapered nose/fairing members, CP at $0.466\,L$) with **Allen–Perkins viscous crossflow** ($C_{d,c} = 1.2$ on every member's planform, CP at mid-height). Normal force enters both rotational torque (weathercocking) and linear acceleration (hull lift during high-AoA booster reentry). Engine bells are included as a virtual negative-$y$ member for broadside drag.
* **3-Mechanism Lattice Grid Fin Model:** Airspeed (including rigid-body $\omega \times r$ rotational damping) is resolved into each fin's local `(span, chord, thickness)` axes:
  1. **Perforated face blockage:** transitions from wall solidity $\sigma$ at zero incidence to solid-plate drag ($C_{d,\text{face}} = 1.25$) as cells close.
  2. **Cell-wall cascade lift:** normal-force slope $C_{N\alpha} = 3.0/\text{rad}$, saturating at lattice stall (~24°).
  3. **Edge-on frame drag** ($C_{d,\text{edge}} = 1.15$), Mach transonic choking / Prandtl–Glauert scaling, and lee-side hull wake shielding (down to 12% load).

### 4.3 Propellant Slosh (Abramson / NASA SP-106) & Gravity-Gradient Torque
* **Two-Way Coupled Fuel Slosh:** Models the first antisymmetric lateral slosh mode ($\lambda_1 = 1.841$) on the active bottom tank, substepped 4× per tick:
  $$\omega_n = \sqrt{\frac{g_{\text{eff}}\,\lambda_1}{R}\tanh\!\left(\frac{\lambda_1 h}{R}\right)}, \qquad m_1 = m_{\text{liq}}\frac{\tanh(\lambda_1 h/R)}{\lambda_1 h/R}$$
  driven by the tank's measured proper axial acceleration $g_{\text{eff}}$ (high thrust stiffens slosh; free-fall drops $g_{\text{eff}} \to 0$). Damping sums laminar wall boundary-layer viscosity ($\zeta_{\text{wall}} = 0.83/\sqrt{\text{Re}}$ with shallow-fill correction, $\approx 2.5 \times 10^{-4}$ on a full booster) plus geometric baffle damping ($\zeta_{\text{baffle}} = 0.125\,N(1 - r_{\text{frac}}) = 0.10$ for 4 baffles). Wall contact is smoothly bounded via $x_{\text{eff}} = R\tanh(x_{\text{raw}}/R)$. Two-way coupling shifts lateral CoM ($x_{\text{CoM}}$) and conserves angular momentum ($\Delta\omega = -\Delta L / I$, where $L = -m_1 y_{\text{rel}} \dot{x}_{\text{eff}}$), reproducing post-maneuver vehicle whip-back.
* **Gravity-Gradient Torque:** $\tau_{gg} = -\frac{3}{2}\frac{GM}{r^3}I\sin(2\beta)$ (~390 N·m peak in LEO), evaluated fresh at every RK4 substage—the dominant attitude disturbance during long orbital coasts.

### 4.4 Multi-Body Staging, Parachutes & Ground Contact
* **Two-Phase Staging & Release:** Requesting stage separation or payload deploy first commands engine shutdown and waits for thrust to spool below 0.5% before detaching, preventing bodies from spawning inside active plumes. Pneumatic pushers apply a `2.5 m/s²` tailward pulse for `1.0 s` to the discarded booster; normal payload release applies a `3.0 m/s` nose-axis kick. Every detached body (booster, fairing halves, payload) runs the exact same physics pipeline.
* **Pad-Aware Rigid Contact:** After RK4 integration, base corners, base center, nose tip, and dynamically extended leg tips (`_legTipExtension`) are tested against Earth radius plus any elevated landing platform (e.g., 2 m ASDS deck height). Sustained contact applies Baumgarte partial position correction, pad friction, and hold-down clamp stiffness ($\omega \to -\omega_E$), transitioning resting bodies into a co-rotating Earth-fixed sleep state. Touchdown requires legs $\ge 90\%$ deployed, $v_y \le 5\text{ m/s}$, $v_x \le 2.5\text{ m/s}$, $|\theta| \le 12^\circ$, and $|\omega| \le 0.15\text{ rad/s}$.

---

## 5. Deliberate Simplifications & 3D 6-DOF Boundary

Every simplification in the 2D engine was chosen so computational effort stays focused on end-to-end mission GNC rather than effects that do not alter planar ascent/recovery mechanics:

| Simplification (2D Engine) | Rationale | Planned 3D 6-DOF Upgrade |
|---|---|---|
| **2D planar motion (3-DOF)** | Launch, orbital insertion, boostback, and landing all occur primarily in the pitch plane. | Full 6-DOF quaternion attitude, 3×3 inertia tensor, yaw/roll coupling, orbital inclination. |
| **Spherical Earth, 2-body gravity** | $J_2$ oblateness and third-body perturbations act over days, negligible over a ~15-minute launch/recovery. | WGS84 ellipsoid + $J_2$ zonal harmonic. |
| **Single averaged RP-1/LOX tank** | Captures exact total propellant mass, tank volume, $\Delta v$, and primary slosh mode without separate LOX/RP-1 bulkheads. | Separate LOX and RP-1 tank CoM tracking. |
| **Rigid airframe** | Structural bending modes are airframe-specific; flight mechanics depend on bulk mass, CoM, and inertia. | Remains rigid-body in 6-DOF v1. |
| **Generic slender-body $C_d(M)$ & US76** | Captures transonic max-Q drag rise and realistic LEO density without proprietary CFD wind-tunnel tables. | Extended with 3D directional aero and wind-shear profiles. |
