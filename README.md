# Project Falcon 9 — Autonomous GNC & Trajectory Optimization Research Simulator

A deterministic, multi-threaded orbital flight simulator, autonomous Guidance, Navigation & Control (GNC) suite, and offline trajectory optimizer modeled and calibrated against the **SpaceX Falcon 9 Block 5**.

Built to investigate real launch-vehicle flight mechanics end-to-end: from pad liftoff through orbital insertion, controlled upper-stage deorbit, and autonomous first-stage recovery (**RTLS** and **ASDS**) without scripted trajectories or physics shortcuts.

<!-- ![Mission Demo](assets/demo.gif) -->

---

## Core Research Findings & Benchmarks

| Benchmark | Result | Engineering Driver |
|---|---|---|
| **Orbital Insertion Floor** | **0.9 m** apo–peri split (320 × 320 km, 12 t payload) | Reduced from 26 m by eliminating 4 stacked errors: 10× tighter RCS trim deadband, payload-frame apex prediction, honest nose-axis eject kick, and exact Kepler $\omega_{\text{tgt}}$ feedforward. |
| **Autonomous RTLS Touchdown** | **~0.2 m** downrange, **0.25°** tilt, **0.0000 mm** hop | Solved underactuated 2-input (thrust + gimbal) → 6-state landing via Center of Percussion ($z = x - \ell\theta$), 3:1 cascaded loops, 8 m no-hover throttle fade, and mass-adaptive $V_{\text{TD}}$. |
| **ASDS vs. RTLS Optimization** | ASDS: **0.05–0.15 m** in ~5–6 evals (guaranteed) | ASDS moves the ship against a linear ballistic impact point (bracketed secant on `dr`); RTLS tunes an entry-burn bias inside a coupled aero/GNC feedback loop (golden-section on composite score). |
| **Vehicle & Flight Validation** | Derived masses within **~0.5%** of F9 Block 5 | All dry/wet masses derived from tank volumes, materials, and engine TWR; mission event timings cross-checked against SpaceX launches, identifying the ~1,000 kg payload margin in the Falcon 9 User's Guide. |

---

## Technical Papers (`papers/`)

All equations, control laws, modeling trade-offs, and solver architectures live in four dedicated papers:

| Paper | Focus |
|---|---|
| **[`papers/SYSTEM_ARCHITECTURE.md`](papers/SYSTEM_ARCHITECTURE.md)** | Simulated world & vehicle–environment physics (80 Hz RK4, rotating Earth, US76 atmosphere, Mach-dependent PCHIP drag, Barrowman + Allen-Perkins aero, lattice grid fins, NASA SP-106 propellant slosh), derived-mass F9 Block 5 builder, and strict physics–guidance Web Worker isolation. |
| **[`papers/ORBITAL_GUIDANCE.md`](papers/ORBITAL_GUIDANCE.md)** | Autonomous pad-to-orbit GNC (`leoInsertionV3` & upper-stage branch of `orbitalMissionGNCV1`), bell-clearance staging, spool- and kick-compensated burns, net-zero-force RCS, the **26 m → 0.9 m** precision analysis, and the computed steep deorbit window (`600 km` depth). |
| **[`papers/LANDBACK_GUIDANCE.md`](papers/LANDBACK_GUIDANCE.md)** | Autonomous booster recovery (`returnHomeV3`) for both **RTLS** and **ASDS**: forward-simulated flip braking, boostback, Entry Burn disturbance cancellation, Post-Entry grid-fin glide with disturbance observer, and the underactuated Landing Burn architecture. |
| **[`papers/ATLAS_PRISM.md`](papers/ATLAS_PRISM.md)** | Deterministic offline optimization suite over an integer lattice: **SERENO FLUX** (`OPT-MECO X5` → `ZETA-HELIX 1R` → `CONVO-LEAD E3`, continuous `0–1` time–fuel trade-off) and **LB NOVA-6** (`ebSnap` snapshot reuse, altitude plateau finder, ASDS vs. RTLS convergence). |

---

## System Overview

### 1. Zero-Shortcut Physics & Strict GNC Isolation
* **Real Actuator & Propellant Physics:** Thrust emerges from $\dot{m} \cdot V_e(P_a)$ with ambient-pressure nozzle loss and turbopump spool transients (`3.0 s` startup / `2.0 s` shutdown). Gimbals and titanium lattice grid fins are acceleration-limited actuators. Propellant slosh follows Abramson / NASA SP-106 with two-way CoM and angular-momentum coupling.
* **True Flight-Software Boundary:** `guidance.worker.js` runs in an isolated Web Worker scope with zero access to `physics.js` or `CONFIG`. It receives snapshots through an optional IMU noise layer, derives its own mass/aero estimates, and sends actuator commands directly to `physics.worker.js` over a `MessageChannel`.

### 2. Autonomous Dual-Body Mission (`orbitalMissionGNCV1`)
After booster MECO and bell-clearance-gated stage separation, two independent GNC pipelines fly concurrently:
* **Upper Stage:** AoA-biased ascent burn → RCS apogee trim → net-zero-force coast → spool- and kick-compensated circularization → payload-frame apex deployment → fuel-bounded steep deorbit (`rp = R - 600 km`).
* **Booster:** 7-phase autonomous return (**Flip → Boostback → Pre-Entry → Entry Burn → Post-Entry Steer → Align → Landing Burn**) supporting both **RTLS** and dynamic ocean-zone **ASDS** deployment.

### 3. Deterministic Mission & Recovery Optimization (`atlas-prism/`)
* **SERENO FLUX:** Multi-worker parameter sweep (`OPT-MECO X5` → `ZETA-HELIX 1R` → `CONVO-LEAD E3`) over quantized `(MECO, G, T, AoA bias, circ lead)` under hard flight-envelope limits (`Max Q ≤ 31 kPa`, `Max G ≤ 6.02 g`) and pseudo-Huber orbital scoring.
* **LB NOVA-6:** Captures a single mid-flight physics + guidance snapshot at Entry Burn (`ebSnap`), finds the safest landing-burn ignition altitude plateau (balancing $F_{\max}$ saturation against $F_{\min}$ hover-stall), optimizes RTLS bias or ASDS ship placement, and flags low-margin RTLS missions (`< 1,000 kg` remaining) for ASDS switchover.

---

## Core Repository Map

> *Only core simulation, GNC, optimization, and documentation modules are listed below. Auxiliary UI pages, visualizers, stylesheets, and non-core files live under `misc/` and `archive/`.*

```text
Project-Falcon-9/
├── README.md                       # Project overview & benchmarks
├── simulation.html                 # Live flight simulator
├── guidance-tester2.html           # Headless-parity GNC calibration bench
├── papers/
│   ├── SYSTEM_ARCHITECTURE.md      # Physics, environment, vehicle model & worker isolation
│   ├── ORBITAL_GUIDANCE.md         # Pad-to-orbit GNC, 0.9 m deploy floor & steep deorbit
│   ├── LANDBACK_GUIDANCE.md        # 7-phase RTLS & ASDS autonomous booster recovery
│   └── ATLAS_PRISM.md              # SERENO FLUX & LB NOVA-6 optimization engines
├── js/
│   ├── componentLibrary.js         # Hardware physics specs (Merlin 1D+, MVacD, grid fins, legs, materials)
│   ├── fleet.js                    # Derived-mass vehicle records (F9 Block 5) & stack validation
│   ├── config.js                   # Earth, atmosphere, slosh & mission physical constants
│   ├── guideConfigDefaults.js      # Hand-tuned baseline vs. SERENO FLUX / LB NOVA-6 presets
│   └── simJs/
│       ├── core/                   # 80 Hz RK4 physics, US76 atmosphere, aero, grid fins, slosh, RCS
│       ├── guidance/               # Modular GNC blocks, derivation mirror, net-zero-force RCS, IMU
│       └── threads/                # Isolated physics, guidance & trajectory Web Workers + Float64Array buffers
├── atlas-prism/
│   ├── standard/                   # SERENO FLUX (ascent/orbit) & LB NOVA-6 (booster landback) engines
│   └── lib/                        # Worker pool, integer lattice, bootstrapper & deterministic sim hook
└── misc/                           # Supporting tools, internal notes & auxiliary assets
```

---

## Running Locally

Web Workers require serving over HTTP rather than `file://`:

```bash
python3 -m http.server 8000
```

Open `http://localhost:8000/simulation.html` (or `/atlas-prism/index.html` for the optimizers).

---

## Active Research Direction

* **2D Planar → 3D 6-DOF Migration:** Extending the physics core, quaternion attitude dynamics, 3-axis aerodynamic/slosh coupling, and GNC architecture into a lightweight 3D WebGL engine optimized for low-spec hardware.
