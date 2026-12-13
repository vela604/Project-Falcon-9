# Atlas Prism — Trajectory & Booster Recovery Optimizer

Offline, browser-based deterministic optimization suite for **Project Falcon 9**. Runs the exact 80 Hz RK4 physics and GNC engine headlessly across Web Workers—ensuring bit-identical parity between optimizer scores and live flight.

> **Full Technical Paper:** For algorithms, integer-lattice quantization, pseudo-Huber scoring, snapshot reuse, and ASDS vs. RTLS convergence analysis, see **[`../papers/ATLAS_PRISM.md`](../papers/ATLAS_PRISM.md)**.

---

## Layout

```text
atlas-prism/
├── index.html                  # Atlas Prism hub
├── standard/
│   ├── sereno-flux.html        # Ascent & orbital insertion optimizer (leoInsertionV3)
│   ├── lb-nova6.html           # Booster RTLS / ASDS recovery optimizer (orbitalMissionGNCV1)
│   └── styles/                 # Engine-specific stylesheets
├── lib/                        # Worker pool, integer lattice, bootstrapper, sim hook & scoring
└── tests/
    └── mock.js                 # Node determinism & primitive unit tests
```

---

## Running Locally

Serve the repository root over HTTP (required for Web Workers):

```bash
python3 -m http.server 8000
```

Then open `http://localhost:8000/atlas-prism/index.html` (or launch `standard/sereno-flux.html` / `standard/lb-nova6.html` directly).

---

## Verification Tests

```bash
cd atlas-prism/tests
node mock.js
```

Exits `0` on `ALL PASS`. Real-sim convergence is verified in the browser.
