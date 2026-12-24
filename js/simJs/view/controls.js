// ============================================================================
// controls.js — All user-input handling: main thrust slider, center gimbal
// CW/ACW buttons, 4x4 octaweb vertical sliders, RCS 8-direction + rotation
// buttons, wind panel, merge-diagram interactions, panel toggles.
// ============================================================================

let simRunning = false;
let simPaused = false;
let timeWarp = 1; // physics-time multiplier (1 = real time)
// ---------------------------------------------------------------------------
// Touch/mouse "hold to increase, release to snap back to 0" helper.
// ---------------------------------------------------------------------------
function bindHoldControl(el, onChange, opts = {}) {
  const rate = opts.rate || 1.5; // units/sec while held
  const max = opts.max !== undefined ? opts.max : 1;
  const min = opts.min !== undefined ? opts.min : 0;
  let holding = false;
  let value = min;
  let rafId = null;
  
  function loop(ts, lastTs) {
    if (!holding) return;
    const dt = lastTs ? (ts - lastTs) / 1000 : 0;
    value = Math.min(max, value + rate * dt);
    onChange(value);
    rafId = requestAnimationFrame((t) => loop(t, ts));
  }
  
  function start(e) {
    e.preventDefault();
    holding = true;
    rafId = requestAnimationFrame((t) => loop(t, null));
  }
  
  function end(e) {
    holding = false;
    if (rafId) cancelAnimationFrame(rafId);
    value = min;
    onChange(value);
  }
  
  el.addEventListener('touchstart', start, { passive: false });
  el.addEventListener('mousedown', start);
  ['touchend', 'touchcancel', 'mouseup', 'mouseleave'].forEach(ev => el.addEventListener(ev, end));
}

// ---------------------------------------------------------------------------
// Peripheral (outer-ring) throttle groups — already generic: a group is
// just a list of engine angles (see vehicle.js's defaultPairGroups(), which
// derives them from the active engine layout's mergeTopology), so this
// works unchanged for any ring size.
// ---------------------------------------------------------------------------
// PHASE 1: `value` here is still the UI's 0..1 fraction (the user's mental
// model doesn't change) — converted to a commanded mass flow rate (kg/s)
// using a representative engine from the group before it crosses the
// worker boundary. Every engine in one group shares a thruster type (a
// merge group is always drawn from one side's peripheral ring), so any
// member's maxMassFlowRate is the right conversion factor for the whole
// group.
function setGroupThrottle(group, value) {
  const rep = getEngine(group.angles[0]);
  const maxFlow = rep ? (rep.maxMassFlowRate || 0) : 0;
  WorkerBridge.send({ type: 'setGroupThrottle', angles: group.angles, value: value * maxFlow });
}

// PHASE 2: primary-engine throttle. "Primary" = whatever the active engine
// layout marks role:'center' (today always exactly one — the octaweb's core
// engine — but this filters rather than assumes a single match, so a future
// layout with more than one center-role slot works without changes here).
// PHASE 1: same fraction-to-mass-flow conversion as setGroupThrottle above.
function setCenterThrottle(value) {
  const rep = ENGINES.find(e => e.isCenter);
  const maxFlow = rep ? (rep.maxMassFlowRate || 0) : 0;
  WorkerBridge.send({ type: 'setCenterThrottle', value: value * maxFlow });
}

// PHASE 2: shared gimbal target. Every gimbal-capable engine the active
// layout declares (ENGINES.filter(e => e.gimbal) — NOT just the center one)
// moves together off one commanded angle. This is only valid when the
// layout opts into a single shared slider via
// CONFIG.ENGINE_LAYOUT.capabilities.sharedGimbalSlider; a layout with
// independently-steerable gimbal engines (sharedGimbalSlider:false) would
// need its own per-engine gimbal UI, which doesn't exist yet — so that case
// fails loudly here instead of silently moving the wrong engines.
function setCenterGimbalTarget(deg) {
  const layout = CONFIG.ENGINE_LAYOUT;
  if (!layout || !layout.capabilities || !layout.capabilities.sharedGimbalSlider) {
    console.warn('setCenterGimbalTarget: no shared gimbal slider.');
    return;
  }
  WorkerBridge.send({ type: 'setGimbal', deg });
}

// ---------------------------------------------------------------------------
// RCS button bindings — each of the 8 directions + CW/ACW
// ---------------------------------------------------------------------------
function bindRCSButton(el, key) {
  function on(e) { e.preventDefault();
    WorkerBridge.send({ type: 'rcs', key, on: true });
    el.classList.add('active'); }
  
  function off() { WorkerBridge.send({ type: 'rcs', key, on: false });
    el.classList.remove('active'); }
  el.addEventListener('touchstart', on, { passive: false });
  el.addEventListener('mousedown', on);
  ['touchend', 'touchcancel', 'mouseup', 'mouseleave'].forEach(ev => el.addEventListener(ev, off));
}

// ---------------------------------------------------------------------------
// Merge circle diagram (SVG octagon + center)
// ---------------------------------------------------------------------------
let selectedForMerge = [];

function angleGroupOf(angle) {
  return mergeState.groups.find(g => g.angles.includes(angle)) || null;
}

function handleEngineDotClick(angle) {
  const group = angleGroupOf(angle);
  if (!group) return;
  const idx = selectedForMerge.indexOf(group.name);
  if (idx >= 0) { selectedForMerge.splice(idx, 1); }
  else {
    selectedForMerge.push(group.name);
    if (selectedForMerge.length === 2) {
      mergeGroups(selectedForMerge[0], selectedForMerge[1]);
      selectedForMerge = [];
      renderMergeDiagram();
      renderOctaSliders();
      return;
    }
  }
  renderMergeDiagram();
}

// ---------------------------------------------------------------------------
// Panel visibility + pause-on-open behavior
// ---------------------------------------------------------------------------
function togglePanel(id) {
  const el = document.getElementById(id);
  const opening = el.style.display === 'none' || el.style.display === '';
  el.style.display = opening ? 'block' : 'none';
  
  // Recompute desired pause state from the ACTUAL DOM — not from a chain of
  // increments. Any panel marked data-pause-sim="true" that is currently
  // visible means physics should be paused. Sending the resulting state
  // (rather than "toggle") keeps main-thread and worker in lock-step even
  // if a panel is closed some other way (programmatically, page reload).
  const anyOpen = Array.from(document.querySelectorAll('[data-pause-sim="true"]'))
    .some(p => p.style.display === 'block');
  const wantPaused = anyOpen;
  
  if (wantPaused !== simPaused) {
    simPaused = wantPaused;
    WorkerBridge.send({ type: wantPaused ? 'pauseSim' : 'resumeSim' });
    updateStatusBar();
  }
}

// ---------------------------------------------------------------------------
// Wind panel
// ---------------------------------------------------------------------------
function bindWindPanel() {
  const enabledCb = document.getElementById('windEnabled');
  const speedInp = document.getElementById('windSpeed');
  const dirInp = document.getElementById('windDir');
  
  if (!enabledCb || !speedInp || !dirInp) {
    console.warn('bindWindPanel: one or more wind controls missing', { enabledCb: !!enabledCb, speedInp: !!speedInp, dirInp: !!dirInp });
    return;
  }
  
  enabledCb.addEventListener('change', (e) => {
    wind.enabled = e.target.checked;
    WorkerBridge.send({ type: 'setWind', enabled: wind.enabled });
  });
  
  speedInp.addEventListener('input', (e) => {
  wind.speed = parseFloat(e.target.value) || 0;
  // Show both units — sim physics runs in m/s, but km/h is the
  // familiar "wind speed" number most people have an intuition for.
  // 1 m/s = 3.6 km/h.
  const kmh = wind.speed * 3.6;
  document.getElementById('windSpeedLabel').textContent =
    wind.speed.toFixed(0) + ' m/s (' + kmh.toFixed(0) + ' km/h)';
  WorkerBridge.send({ type: 'setWind', speed: wind.speed });
});
  
  dirInp.addEventListener('input', (e) => {
    wind.directionDeg = parseFloat(e.target.value) || 0;
    document.getElementById('windDirLabel').textContent = wind.directionDeg.toFixed(0) + '°';
    WorkerBridge.send({ type: 'setWind', directionDeg: wind.directionDeg });
  });
}

// ---------------------------------------------------------------------------
// Camera controls
// ---------------------------------------------------------------------------
const camera = { follow: true, zoom: 25, planetZoom: 1, followBodyIndex: 0, mode: 'local', followPadId: null, atmo: true };

function bindCameraControls() {
  document.getElementById('btnFollow').addEventListener('click', () => {
    camera.mode = 'local';
    camera.follow = true;
    document.getElementById('btnFollow').classList.add('active');
    document.getElementById('btnFree').classList.remove('active');
  });
  
  document.getElementById('btnFree').addEventListener('click', () => {
    camera.mode = 'planet';
    document.getElementById('btnFree').classList.add('active');
    document.getElementById('btnFollow').classList.remove('active');
    // Auto-enable trajectory on planet view — unless the user has explicitly
    // toggled the trajectory checkbox at any point this session. Once they
    // manually turn it off, we respect that and never auto-enable again.
    if (!window._trajectoryUserOverride) {
      const trajCb = document.getElementById('toggleTrajectory');
      if (trajCb && !trajCb.checked) {
        trajCb.checked = true;
        if (typeof showTrajectory !== 'undefined') showTrajectory = true;
        if (typeof WorkerBridge !== 'undefined') {
          WorkerBridge.send({ type: 'setTrajectoryEnabled', enabled: true });
        }
      }
    }
  });
  
  const sel = document.getElementById('followBodySelect');
  if (sel) {
    sel.addEventListener('change', (e) => {
      const raw = e.target.value || '';
      if (raw.startsWith('pad:')) {
        // Landing pad — camera follows pad, control stays on active body.
        camera.followPadId = raw.slice(4);
        camera.followBodyIndex = state.activeBodyIndex;
        camera.follow = true;

      } else {
        camera.followPadId = null;
        camera.followBodyIndex = parseInt(raw, 10) || 0;
        camera.follow = true;
      }
      // Don't touch btn active classes — mode didn't change.
    });
  }
  
  // --- HOLD TO ZOOM ---
    function bindZoomButton(el, dir) {
      let holding = false;
      let rafId = null;
      let lastTs = null;

      function loop(ts) {
        if (!holding) return;
        const dt = lastTs ? (ts - lastTs) / 1000 : 0;
        lastTs = ts;

        if (camera.mode === 'planet') {
          if (!Number.isFinite(camera.planetZoom)) camera.planetZoom = 1;
          if (dir > 0) camera.planetZoom *= Math.pow(2, dt * 1.5);
          else camera.planetZoom /= Math.pow(2, dt * 1.5);
          // Extended range: planetZoom < 1 = zoom out beyond fit (needed for GTO
      // orbits, lunar-distance views). planetZoom > 1 = zoom in. Range
      // 0.1–5000 gives 10× zoom out + 5000× zoom in.
      camera.planetZoom = Math.max(0.1, Math.min(5000, camera.planetZoom));
        } else {
          if (dir > 0) camera.zoom *= Math.pow(2, dt * 0.7);
          else camera.zoom /= Math.pow(2, dt * 0.7);
          camera.zoom = Math.max(0.01, Math.min(25, camera.zoom));
        }

        rafId = requestAnimationFrame(loop);
      }

      function start(e) {
        e.preventDefault();
        holding = true;
        lastTs = null;
        rafId = requestAnimationFrame(loop);
      }

      function end() {
        holding = false;
        if (rafId) cancelAnimationFrame(rafId);
      }

      el.addEventListener('touchstart', start, { passive: false });
      el.addEventListener('mousedown', start);
      ['touchend', 'touchcancel', 'mouseup', 'mouseleave'].forEach(ev => el.addEventListener(ev, end));
    }

    const btnIn = document.getElementById('btnZoomIn');
    if (btnIn) {
      const newIn = btnIn.cloneNode(true);
      btnIn.parentNode.replaceChild(newIn, btnIn);
      bindZoomButton(newIn, 1);
    }

    const btnOut = document.getElementById('btnZoomOut');
    if (btnOut) {
      const newOut = btnOut.cloneNode(true);
      btnOut.parentNode.replaceChild(newOut, btnOut);
      bindZoomButton(newOut, -1);
    }
}

// H3a: repopulate the follow-body dropdown when the body list changes
// (separation adds a body). Called from main.js on separation.
function refreshFollowBodySelect() {
  const sel = document.getElementById('followBodySelect');
  if (!sel) return;
  const current = sel.value;
  const bodyOpts = state.bodies.map((b, i) => {
    let label;
    // Use state.activeBodyIndex (source of truth), NOT b.isActive (legacy
    // stale flag — set once at boot, never updated on Take Control). Bug:
    // "Active" label stuck on original body 0 after switching.
    if (i === state.activeBodyIndex) label = 'Active';
    else if (b.payloadBody && b.payloadBody.record) label = 'Payload: ' + b.payloadBody.record.name;
    else if (b.fairingHalf && b.fairingHalf.record) label = 'Fairing ' + (b.fairingHalf.side > 0 ? 'R' : 'L');
    else if (b.members && b.members.length && b.members[0].name) label = b.members[0].name;
    else label = 'Body ' + i;
    return `<option value="${i}">${label}</option>`;
  }).join('');
  // Landing pads — view-only camera targets (control stays on active body).
  let padOpts = '';
  if (typeof CONFIG !== 'undefined' && Array.isArray(CONFIG.LANDING_PADS)) {
    padOpts = CONFIG.LANDING_PADS
      .filter(p => p && p.enabled !== false)
      .map(p => `<option value="pad:${p.id}">${p.isASDS ? '\u2693' : '\u{1F6EC}'} ${p.name || p.id}</option>`)
      .join('');
  }
  sel.innerHTML = bodyOpts + padOpts;
  if (typeof camera !== 'undefined' && camera.followPadId) {
    const padVal = 'pad:' + camera.followPadId;
    if (sel.querySelector(`option[value="${padVal}"]`)) sel.value = padVal;
    else if (sel.querySelector(`option[value="${current}"]`)) sel.value = current;
    else sel.value = String(state.activeBodyIndex);
  } else {
    if (sel.querySelector(`option[value="${current}"]`)) sel.value = current;
    else sel.value = String(state.activeBodyIndex);
  }
}

function bindLegsControl() {
  const btn = document.getElementById('btnLegs');
  if (!btn || btn.closest('.tb-group')?.style.display === 'none') return;
  btn.addEventListener('click', () => {
    if (!legs.deployed) {
      const safety = legDeploySafety();
      if (!safety.ok) {
        flashLegsWarning(safety.ascending ? 'Ascending &#9888;' : 'Too fast &#9888;');
        return;
      }
    }
    WorkerBridge.send({ type: 'legs', deployed: !legs.deployed });
    updateLegsButton();
  });
}

// ---------------------------------------------------------------------------
// Grid fin controls — deploy toggle + F/B deflection hold buttons.
//
// Deploy toggle: mirrors the leg button — checks current state and
// commands the opposite. If any fin is still stowed, "deploy" fires;
// if all are deployed, "stow" fires.
//
// Deflection buttons: hold to slew F/B control toward a deflection angle
// (±30° range in this UI), release snaps back to 0. Physics's rate
// limiter (updateGridFins) is what actually moves the angle; the button
// only commands the target. Lock rule (control = 0 when not deployed)
// is enforced physics-side, so pressing these while stowed does nothing
// — no UI-level gate needed.
// ---------------------------------------------------------------------------
function bindGridFinControls() {
  const deployBtn = document.getElementById('btnDeployGridFins');
  if (deployBtn) deployBtn.addEventListener('click', () => {
    if (_guideActive) return;
    const b = state.bodies[state.activeBodyIndex];
    if (!b || !b.gridFins) return;
    const stowed = (b.gridFins.L.deploy !== 0 ||
      b.gridFins.R.deploy !== 0 ||
      b.gridFins.FB.deploy !== 0);
    WorkerBridge.send({ type: 'gridFinsDeploy', deployed: stowed });
  });
  
  // Hold-button range reads the fin type's own maxControlDeg. Physics
// clamps anyway, but matching the UI envelope keeps the button from
// running into a dead zone (still ramping when the actuator has
// already hit its physical limit).
const _gfMaxControlDeg = () => {
  const b = state.bodies && state.bodies[state.activeBodyIndex];
  const bm = b && b.members && b.members[0];
  const t = (bm && bm.gridFinTypeId && typeof getComponentType === 'function') ?
    getComponentType(bm.gridFinTypeId) : null;
  return (t && t.typeConstants && Number.isFinite(t.typeConstants.maxControlDeg)) ?
    t.typeConstants.maxControlDeg : 45;
};

// Sign flip fix: canvas rotation is CW-positive (y-down), so a positive
// controlDeg rotates the strip CW on screen. ACW button must send
// negative, CW button positive. Earlier signs were inverted.
const acw = document.getElementById('gridFinACW');
if (acw) bindHoldControl(acw, (v) => {
  WorkerBridge.send({ type: 'gridFinsControl', controlDeg: -v * _gfMaxControlDeg() });
}, { max: 1, rate: 1.2 });

const cw = document.getElementById('gridFinCW');
if (cw) bindHoldControl(cw, (v) => {
  WorkerBridge.send({ type: 'gridFinsControl', controlDeg: +v * _gfMaxControlDeg() });
}, { max: 1, rate: 1.2 });
}

// ---------------------------------------------------------------------------
// Start / Stop / Reset
// ---------------------------------------------------------------------------


function bindSimControls() {
  document.getElementById('btnStart').addEventListener('click', () => {
    simRunning = true;
    simPaused = false;
    WorkerBridge.send({ type: 'start' });
    updateStatusBar();
  });
  
  document.getElementById('btnStop').addEventListener('click', () => {
    simRunning = false;
    WorkerBridge.send({ type: 'stop' });
    updateStatusBar();
  });
  
  document.getElementById('btnReset').addEventListener('click', () => {
  simRunning = false;
  simPaused = false;
  
  // Stop any running guide BEFORE resetting physics. The guidance
  // worker keeps its own _activeGuide + mission state; without this,
  // the guide stays "active" with a stale mid-mission phase, and
  // clicking Start Guide again returns early (startGuide sees
  // _activeGuide === name and no-ops). Physics resets but the guide
  // appears permanently frozen.
  if (typeof GuidanceBridge !== 'undefined' && GuidanceBridge.ready) {
    GuidanceBridge.send({ type: 'guidanceCommand', action: 'stop' });
  }
  
  WorkerBridge.send({ type: 'reset', alt: 0 });
  if (typeof window !== 'undefined' && window._renderWorker) {
    window._renderWorker.postMessage({ type: 'trailReset' });
  }
  renderMergeDiagram();
  // Defer slider rebuild until the next physics snapshot has landed —
  // calling it synchronously here reads stale (or empty) engines off
  // the main-thread mirror and crashed at t=0 post-reset.
  setTimeout(() => {
    renderOctaSliders();
    updateStatusBar();
  }, 100);
});
  
  // ---- Separate stage ----
  const sepBtn = document.getElementById('btnSeparate');
  if (sepBtn) sepBtn.addEventListener('click', () => {
    WorkerBridge.send({ type: 'separate' });
    refreshFollowBodySelect();
    updateStatusBar();
  });
  
  // ---- Take control of another body ----
const tcBtn = document.getElementById('btnTakeControl');
if (tcBtn) tcBtn.addEventListener('click', () => {
  const idx = (typeof camera !== 'undefined' && Number.isFinite(camera.followBodyIndex)) ?
    camera.followBodyIndex : state.activeBodyIndex;
  // If guidance is running, do NOT shut down the previous active body's
  // engines — guidance is flying it and would immediately re-fire next
  // tick anyway. The take-control is only a human FOCUS change, not a
  // pilot handover. Physics worker respects keepEnginesAlive.
  const guideRunning = document.body.classList.contains('guide-active');
  WorkerBridge.send({ type: 'takeControl', idx, keepEnginesAlive: guideRunning });
  // Re-render phase panel for new active body (per-body view once bodyTag lands)
  if (typeof window.__rerenderPhaseTrack === 'function') {
    setTimeout(function(){ try { window.__rerenderPhaseTrack(); } catch(e){} }, 50);
  }
  if (typeof camera !== 'undefined') {
    camera.followBodyIndex = idx;
    camera.follow = true;
    // DON'T change camera.mode — preserve planet/local view.
  }
  updateLegsButton();
  updateStatusBar();
  refreshFollowBodySelect();
});
  
  // ---- Split fairing ----
  const fairBtn = document.getElementById('btnSplitFairing');
  if (fairBtn) fairBtn.addEventListener('click', () => {
    WorkerBridge.send({ type: 'splitFairing' });
    refreshFollowBodySelect();
    updateStatusBar();
  });
  
  // ---- Release payload ----
  const plBtn = document.getElementById('btnReleasePayload');
  if (plBtn) plBtn.addEventListener('click', () => {
    WorkerBridge.send({ type: 'releasePayload' });
    refreshFollowBodySelect();
    updateStatusBar();
  });
  // Emergency eject — independent of stage separation and normal payload
// release. Always available while the active body carries an attached
// payload; splits the fairing and ejects the cargo at high velocity.
const ejectBtn = document.getElementById('btnEjectPayload');
if (ejectBtn) ejectBtn.addEventListener('click', () => {
  WorkerBridge.send({ type: 'emergencyEject' });
});
  
    // Fast Forward button — replaces the old time-warp group. Runs the
  // simulation forward on the main thread with a matching guidance
  // pass, then teleports the physics worker to the final state.
  if (typeof FastForward !== 'undefined') FastForward.bind();
  }

function bindTimeWarp() {
  document.querySelectorAll('.warp-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      document.querySelectorAll('.warp-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const v = parseFloat(btn.dataset.warp) || 1;
      WorkerBridge.send({ type: 'warp', value: v });
    });
  });
}

// Guidance assumes a fixed physics tick cadence (dt = CONFIG.DT = 1/80).
// Warp > 1× can drop ticks on slower devices (the physics worker's 12 ms
// wall-clock budget clamps the number of substeps it can run per real
// frame), so guidance's predictions desync from reality and the control
// loop drifts. Lock warp to 1× whenever a guide is active. Called from
// onGuidanceStatus — the guidance worker already pushes a status ack on
// every start/stop, so this tracks run state automatically, including
// auto-stops on crash/halt.
function setWarpEnabled(enabled) {
  const btns = document.querySelectorAll('.warp-btn');
  btns.forEach(b => {
    b.disabled = !enabled;
    b.title = enabled ? '' : 'Guidance active — time warp locked to 1×';
  });
  if (!enabled) {
    const activeBtn = document.querySelector('.warp-btn.active');
    const currentVal = activeBtn ? (parseFloat(activeBtn.dataset.warp) || 1) : 1;
    if (currentVal !== 1) {
      document.querySelectorAll('.warp-btn').forEach(b => b.classList.remove('active'));
      const oneX = document.querySelector('.warp-btn[data-warp="1"]');
      if (oneX) oneX.classList.add('active');
      if (typeof WorkerBridge !== 'undefined') {
        WorkerBridge.send({ type: 'warp', value: 1 });
      }
    }
  }
}



function canSeparateNow() {
  if (_guideActive) return false;
  if (state.crashed) return false;
  const active = state.bodies[state.activeBodyIndex];
  if (!active || !active.members || active.members.length < 2) return false;
  
  // Bottom must be a booster (or legacy rocket). Above it, the immediate
  // member can be either a stage (legacy 3-member layout) or an
  // interstage (new 4-member layout) — the interstage is a structural
  // pass-through that gets discarded along with the booster.
  // A fairing/nose directly above the booster means there's no separable
  // upper stage to detach — that's Split Fairing / Release Payload's job.
  const BOTTOM_ROLES = { booster: 1, rocket: 1 };
  const ABOVE_ROLES = { stage: 1, interstage: 1 };
  const bottom = active.members[0];
  const above = active.members[1];
  return !!(bottom && above && BOTTOM_ROLES[bottom.stageRole] && ABOVE_ROLES[above.stageRole]);
}

function canSplitFairingNow() {
  if (_guideActive) return false;
  if (state.crashed) return false;
  const active = state.bodies[state.activeBodyIndex];
  if (!active || !Array.isArray(active.members)) return false;
  // Emergency-ejected bodies (fairing + payload flying as one shielded
  // unit) are the END of the ejection sequence — reopening the package
  // defeats its whole point. Explicit flag check covers the case where
  // the user Takes Control of the ejected body, which then becomes the
  // active body and would otherwise pass the fairing-present test below.
  if (active.emergencyEject) return false;
  // After a payload release (normal or emergency), splitting the fairing
  // is meaningless — there's no cargo left to expose.
  if (active.payloadReleased) return false;
  return active.members.some(m => m && m.stageRole === 'payloadSpace');
}

function canReleasePayloadNow() {
  if (_guideActive) return false;
  if (state.crashed) return false;
  const active = state.bodies[state.activeBodyIndex];
  if (!active || !Array.isArray(active.members)) return false;
  // Emergency-ejected bodies never offer the normal "expose the payload"
  // release sequence — they ARE the delivered package.
  if (active.emergencyEject) return false;
  if (active.payloadReleased) return false;
  // Fairing must still be OFF the stack — release is only valid after
  // Split Fairing.
  if (active.members.some(m => m && m.stageRole === 'payloadSpace')) return false;
  // The active body must still actually carry a payloadId.
  if (!active.payloadId) return false;
  return true;
}

function canTakeControlNow() {
  // Pad-view mode: camera is following a landing pad; control stays on the
  // active body. Take Control is disabled while a pad is being viewed.
  if (typeof camera !== 'undefined' && camera.followPadId) return false;
  const idx = (typeof camera !== 'undefined' && Number.isFinite(camera.followBodyIndex)) ?
    camera.followBodyIndex : state.activeBodyIndex;
  if (idx === state.activeBodyIndex) return false;
  const b = state.bodies[idx];
  if (!b) return false;
  // Any body can be taken control of — including free payloads, fairing
  // halves, ejected packages, and crashed stages. "Control" here just
  // means "become the active body so trajectory/telemetry/figure
  // panels switch to it". Bodies without engines / RCS / gimbals do
  // nothing when commanded, and crashed bodies reject all commands at
  // the physics layer (resolveTargetBody returns null) — the cockpit
  // becomes read-only for them.
  return true;
}

// ---------------------------------------------------------------------------
// Landing legs — simple deploy/stow toggle. Purely visual/control for now;
// not yet wired into any touchdown logic (that comes with the landing
// guidance phase later). The button label and pressed-state reflect the
// COMMANDED target immediately, while the legs themselves swing open/closed
// smoothly over ~2s (see physics.js updateLegs()).
// ---------------------------------------------------------------------------

// Legs can only be commanded to DEPLOY when the vehicle isn't climbing under
// power (still on/just off the pad during launch) and isn't moving faster
// than a safe deploy speed (e.g. during a fast reentry, before the entry/
// landing burn has slowed it down). Stowing is never restricted.
function legDeploySafety() {
  if (_guideActive) return { ok: false, ascending: false, tooFast: false };
  const r = Math.hypot(state.rx, state.ry);
  // A crashed body can't deploy or stow anything meaningful — its state
// is frozen by the halt system anyway. Treat as permanently blocked.
if (state.crashed) return { ok: false, ascending: false, tooFast: false };
  const ux = state.rx / r,
    uy = state.ry / r; // local "up" (radial) unit vector
  const vr = state.vx * ux + state.vy * uy; // + = ascending, - = descending
  
  // Ground-relative speed for the deploy-speed check: subtract Earth's
  // tangential rotation velocity at this position (~464 m/s at the
  // equator), same helper computeDragAero() already uses for atmosphere.
  // Without this, a rocket sitting still relative to the ground was being
  // measured at ~464 m/s inertial and instantly tripping "too fast".
  const sv = earthSurfaceVelocity(state.rx, state.ry);
  const relVx = state.vx - sv.vx;
  const relVy = state.vy - sv.vy;
  const speed = Math.hypot(relVx, relVy);
  
  const ascending = vr > 0.5; // small tolerance so sitting on the pad doesn't trip this
  const tooFast = speed > CONFIG.LEG_DEPLOY_MAX_SPEED;
  return { ok: !ascending && !tooFast, ascending, tooFast };
}

// Briefly flashes the legs button red with a reason instead of toggling it,
// then reverts to the normal deployed/stowed label.
function flashLegsWarning(text) {
  const btn = document.getElementById('btnLegs');
  if (!btn) return;
  clearTimeout(btn._legsWarnTimer);
  const prevBg = btn.dataset.prevBg !== undefined ? btn.dataset.prevBg : btn.style.background;
  btn.dataset.prevBg = prevBg;
  btn.innerHTML = `<span class="btn-ic">⚠️</span>${text}`;
  btn.style.background = '#5a1d1d';
  btn._legsWarnTimer = setTimeout(() => {
    btn.style.background = prevBg;
    updateLegsButton();
  }, 1300);
}

function updateLegsButton() {
  const btn = document.getElementById('btnLegs');
  if (!btn) return;
  if (legs.deployed) {
    btn.classList.add('active');
    btn.innerHTML = '<span class="btn-ic">🦿</span>Stow Legs';
  } else {
    btn.classList.remove('active');
    btn.innerHTML = '<span class="btn-ic">🦿</span>Deploy Legs';
  }
}

function updateStatusBar() {
  const dot = getEl('statusDot');
  const txt = getEl('statusText');
  dot.className = 'status-dot';
  if (state.crashed) { dot.classList.add('crashed');
    txt.textContent = 'CRASHED'; }
  else if (state.landed) { dot.classList.add('landed');
    txt.textContent = 'LANDED'; }
  else if (simPaused) { dot.classList.add('paused');
    txt.textContent = 'PAUSED'; }
  else if (simRunning) { dot.classList.add('running');
    txt.textContent = 'RUNNING'; }
  else { txt.textContent = 'STOPPED'; }
  
  const t = state.simTime;
  const mm = Math.floor(t / 60).toString().padStart(2, '0');
  const ss = (t % 60).toFixed(1).padStart(4, '0');
  getEl('missionClock').textContent = `T+${mm}:${ss}`;
}


// ---------------------------------------------------------------------------
// P4-C4: Fueling availability + panel + Full/Off quick throttle
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Throttle UI sync — reads from the state mirror (updated by the worker
// snapshot ~60 fps). Pass an explicit value to override for optimistic UI
// (e.g. when MAX/OFF buttons are clicked).
// ---------------------------------------------------------------------------
function syncThrottleUI(overrideValue) {
  const b = state.bodies && state.bodies[state.activeBodyIndex];
  if (!b || !b.engines) return;
  
  // PHASE 1: engine state is a mass flow rate (kg/s) now, so the display
  // percent is that flow divided by this engine's own max flow — the UI's
  // "percent of max" meaning is unchanged, only the underlying unit is.
  b.engines.filter(e => !e.isCenter).forEach(e => {
    const maxFlow = e.maxMassFlowRate || 1;
    const flow = (e.targetMassFlowRate !== undefined ? e.targetMassFlowRate : e.massFlowRate) || 0;
    const val = (overrideValue !== undefined) ?
      Math.round(overrideValue * 100) :
      Math.round((flow / maxFlow) * 100);
    const input = document.querySelector(`.vslider[data-angle="${e.angleDeg}"]`);
    const label = document.getElementById('val-eng-' + e.angleDeg);
    if (input) input.value = val;
    if (label) label.textContent = val + '%';
  });
  
  const c = b.engines.find(e => e.isCenter);
  if (c) {
    const maxFlow = c.maxMassFlowRate || 1;
    const flow = (c.targetMassFlowRate !== undefined ? c.targetMassFlowRate : c.massFlowRate) || 0;
    const val = (overrideValue !== undefined) ?
      Math.round(overrideValue * 100) :
      Math.round((flow / maxFlow) * 100);
    const slider = document.getElementById('centerThrustSlider');
    const valEl = document.getElementById('centerThrustValue');
    if (slider) slider.value = val;
    if (valEl) valEl.textContent = val + '%';
  }
}

// ---------------------------------------------------------------------------
// Quick MAX / OFF throttle buttons.
// ---------------------------------------------------------------------------
function bindQuickThrottle() {
  const full = document.getElementById('btnFullThrottle');
  const off = document.getElementById('btnEngineOff');
  
  // PHASE 1: MAX sends Infinity rather than a single kg/s figure — engines
  // on this vehicle can be heterogeneous thruster types (different maxes),
  // and the worker's clampMassFlowCommand() resolves Infinity down to
  // each engine's own max cleanly. OFF's 0 needs no conversion at all.
  if (full) full.addEventListener('click', () => {
    WorkerBridge.send({ type: 'setAllThrottle', value: Infinity });
    syncThrottleUI(1);
  });
  if (off) off.addEventListener('click', () => {
    WorkerBridge.send({ type: 'setAllThrottle', value: 0 });
    syncThrottleUI(0);
  });
}

// ---------------------------------------------------------------------------
// Fueling availability + panel.
// ---------------------------------------------------------------------------

// Bottom member's tank capacity (kg). Engines only exist on the bottom
// member (buildEnginesForRecord is called on members[0] only), so only
// that tank is ever consumed during flight. All fueling UI — slider,
// percentage, mass readout — is relative to this, NOT to the whole
// stack, because refueling is a booster-tank operation and the stage's
// tank stays at whatever load it was built with.
function _activeBottomMemberMaxFuel() {
  const b = state.bodies && state.bodies[state.activeBodyIndex];
  if (!b || !b.members || !b.members.length) return 0;
  if (typeof memberMaxFuel === 'function') {
    return memberMaxFuel(b.members[0], b.members[1] || null);
  }
  return 0;
}

function canFuelNow() {
  if (state.crashed) return false;
  const r = Math.hypot(state.rx, state.ry);
  const alt = r - CONFIG.EARTH_RADIUS;
  
  // Surface-relative speed, NOT inertial. Inertial speed on the pad is
  // ~465 m/s (Earth's rotation) — comparing against 0.5 would never pass.
  const sv = (typeof earthSurfaceVelocity === 'function') ?
    earthSurfaceVelocity(state.rx, state.ry) : { vx: 0, vy: 0 };
  const speedRel = Math.hypot(state.vx - sv.vx, state.vy - sv.vy);
  
  const b = state.bodies && state.bodies[state.activeBodyIndex];
  const enginesOff = b && b.engines ?
    b.engines.every(e => (e.targetMassFlowRate || 0) < 0.001 && (e.massFlowRate || 0) < 0.001) :
    true;
  
  const nearPad = Math.abs(state.rx) < 30;
  return alt < 1.5 && speedRel < 0.5 && enginesOff && nearPad;
}

function _fmtKg(kg) {
  return (kg >= 1000) ? (kg / 1000).toFixed(1) + ' t' : Math.round(kg) + ' kg';
}

function _fmtKN(n) {
  return (n / 1000).toFixed(0) + ' kN';
}

function bindFuelPanel() {
  const btn = document.getElementById('btnFuelPanel');
  const slider = document.getElementById('fuelSlider');
  if (!btn || !slider) return;
  
  btn.addEventListener('click', () => {
    const panel = document.getElementById('fuelPanel');
    const opening = !panel || panel.style.display !== 'block';
    if (opening) {
      const b = state.bodies && state.bodies[state.activeBodyIndex];
      // Slider and percentage are relative to the BOTTOM MEMBER's tank
      // capacity, not the whole stack — refueling only touches the
      // booster's own tank (engines only exist there).
      const bottomMax = _activeBottomMemberMaxFuel();
      const bottomFuel = (b && Array.isArray(b.memberFuel) && Number.isFinite(b.memberFuel[0])) ?
        b.memberFuel[0] :
        (b ? (b.fuelMass || 0) : 0);
      const pct = bottomMax > 0 ?
        Math.round((bottomFuel / bottomMax) * 100) :
        0;
      slider.value = pct;
      document.getElementById('fuelPercentLabel').textContent = pct + '%';
      if (panel) panel.style.display = 'block';
      btn.classList.add('active');
      updateFuelPanelReadouts();
    } else {
      if (panel) panel.style.display = 'none';
      btn.classList.remove('active');
    }
  });
  
  slider.addEventListener('input', (e) => {
    if (!canFuelNow()) return;
    const pct = parseFloat(e.target.value);
    const bottomMax = _activeBottomMemberMaxFuel();
    const val = bottomMax * (pct / 100);
    // setBottomFuel only writes memberFuel[0], leaving every stage tank
    // above the booster at its built load. Previously setFuelMass
    // distributed proportional to capacity, so both booster and stage
    // ended up at whatever percentage the slider showed.
    WorkerBridge.send({ type: 'setBottomFuel', value: val });
    document.getElementById('fuelPercentLabel').textContent = Math.round(pct) + '%';
    updateFuelPanelReadouts();
  });
}

function updateFuelPanelReadouts() {
  const panel = document.getElementById('fuelPanel');
  if (!panel || panel.style.display !== 'block') return;
  
  const b = state.bodies && state.bodies[state.activeBodyIndex];
  if (!b) return;
  
  const geom = (typeof geometryOf === 'function') ? geometryOf(b) : { M: 0 };
  const engines = b.engines || [];
  const maxThrust = engines.reduce((s, e) => s + e.Fmax, 0);
  const g0 = (typeof G0 !== 'undefined') ? G0 : 9.80665;
  const weight = geom.M * g0;
  const twr = weight > 0 ? maxThrust / weight : 0;
  
  const set = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
// Show the BOTTOM member's own tank — that's the only one that
// actually drains during flight, so it's the number the pilot cares
// about here. Total mass below still reflects the whole stack
// (including the stage's full tank), which is correct.
const bottomFuel = (Array.isArray(b.memberFuel) && Number.isFinite(b.memberFuel[0])) ?
  b.memberFuel[0] :
  (b.fuelMass || 0);
set('fuelReadMass', _fmtKg(bottomFuel));
set('fuelReadTotal', _fmtKg(geom.M));
set('fuelReadThrust', _fmtKN(maxThrust));
set('fuelReadWeight', _fmtKN(weight));
  
  const twrEl = document.getElementById('fuelReadTWR');
  if (twrEl) {
    twrEl.textContent = twr.toFixed(2);
    twrEl.style.color = twr < 1 ? 'var(--danger)' : (twr < 1.2 ? 'var(--yellow)' : 'var(--green)');
  }
  const warn = document.getElementById('fuelWarn');
  if (warn) warn.style.display = (twr < 1) ? 'block' : 'none';
}

function updateFuelAvailability() {
  const btn = getEl('btnFuelPanel');
  if (!btn) return;
  const can = canFuelNow();
  const visible = btn.style.display !== 'none';
  if (can && !visible) btn.style.display = '';
  else if (!can && visible) {
    btn.style.display = 'none';
    const panel = getEl('fuelPanel');
    if (panel && panel.style.display === 'block') panel.style.display = 'none';
    btn.classList.remove('active');
  }
  updateFuelPanelReadouts();
}


// ---------------------------------------------------------------------------
// Guidance-active lock.
//
// When a guide is running, the human UI must not touch anything that
// affects physics. Guidance has its own target-body tracking and would
// get into a tug-of-war with any human command; it also doesn't respect
// the "active body" concept (which the human Take Control manipulates),
// so letting the human change bodies would point guidance's commands at
// the wrong vehicle.
//
// Enabled: view-only controls, Start/Stop/Reset, Fast Forward,
//          follow / zoom / Take Control.
// Disabled: separation, fairing, legs, payload, wind/fuel/engines panels,
//           atmosphere/slosh/IMU toggles.
// Hidden: bottom pilot cluster (throttle sliders + RCS buttons + gimbal).
//
// The only way to regain control is the Abort Guidance button, which
// stops the guide cleanly.
// ---------------------------------------------------------------------------
let _guideActive = false;
function setGuidanceActive(active) {
  const next = !!active;
  if (next === _guideActive) return;
  _guideActive = next;
  document.body.classList.toggle('guide-active', _guideActive);
  
  // Sim-affecting buttons.
  const disables = [
  'btnLegs', 'btnDeployGridFins', 'gridFinACW', 'gridFinCW',
  'btnSeparate', 'btnSplitFairing', 'btnReleasePayload',
  'btnEjectPayload', 'btnWindPanel', 'btnFuelPanel', 'btnMergePanel',
  'btnDeployASDS',
];
  disables.forEach(id => {
    const el = document.getElementById(id);
    if (el) el.disabled = _guideActive;
  });
  
  // Physics-affecting toggles.
  ['toggleAtmosphere', 'toggleSlosh', 'toggleImu'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.disabled = _guideActive;
  });
  
  // Right-toolbar guidance controls: can't switch guide mid-mission,
  // can't double-start.
  const guideSel = document.getElementById('guideSelect');
  if (guideSel) guideSel.disabled = _guideActive;
  const guideStart = document.getElementById('btnGuideStart');
  if (guideStart) guideStart.disabled = _guideActive;
  
  // Abort button — visible only while a guide is running.
  const abortBtn = document.getElementById('btnGuideAbort');
  if (abortBtn) abortBtn.style.display = _guideActive ? '' : 'none';
}

// Abort — the ONLY way to release the human lock while a guide is
// running. Sends the guide a stop command; the sim itself keeps
// flying (physics runs regardless), only the autonomous controller
// is detached.
function abortGuidance() {
  if (typeof GuidanceBridge === 'undefined' || !GuidanceBridge.ready) return;
  GuidanceBridge.send({ type: 'guidanceCommand', action: 'stop' });
}

// Called by onGuidanceStatus every time the guidance worker pushes
// a status update, so the lock state always tracks the actual guide.
function _syncGuidanceLock(status) {
  const active = !!(status && status.active);
  setGuidanceActive(active);
}

// ============================================================================
// Right toolbar — guidance selection + start/stop.
// ============================================================================
function _bindRecordMissionButton() {
  const btn = document.getElementById('btnRecordMission');
  if (!btn) return;
  if (btn.dataset.wired) return;
  btn.dataset.wired = '1';
  btn.addEventListener('click', function () {
    if (typeof window.captureCurrentMissionRecord !== 'function') {
      if (typeof window.showASDSToast === 'function') window.showASDSToast('⚠ Recorder not loaded', false);
      return;
    }
    window.captureCurrentMissionRecord().then(function (rec) {
      if (!rec || rec.error) {
        if (typeof window.showASDSToast === 'function') window.showASDSToast('⚠ ' + (rec ? rec.error : 'no data'), false);
        return;
      }
      if (typeof saveMissionRecordWithPolicy !== 'function') return;
      var res = saveMissionRecordWithPolicy(rec);
      if (typeof window.showASDSToast === 'function') {
        if (res.action === 'saved') {
          window.showASDSToast('✓ Recorded: ' + rec.phases.length + ' phases' +
            (rec.partial ? ' (partial)' : ' (complete)') +
            (rec.currentPhase ? ' · ' + rec.currentPhase : ''), true);
        } else {
          window.showASDSToast('ℹ ' + (res.reason || 'skipped'), true);
        }
      }
    }).catch(function (e) {
      if (typeof window.showASDSToast === 'function') window.showASDSToast('⚠ ' + e.message, false);
    });
  });
}

function bindGuidanceToolbar() {
  const toolbar = document.getElementById('rightToolbar');
  const toggle = document.getElementById('rightToolbarToggle');
  const sel = document.getElementById('guideSelect');
  const startBtn = document.getElementById('btnGuideStart');
  const stopBtn = document.getElementById('btnGuideStop');
  
  if (!toolbar || !toggle || !sel || !startBtn || !stopBtn) {
    console.warn('bindGuidanceToolbar: some elements missing');
    return;
  }
  
  // Open by default so the user sees the new panel immediately.
  toolbar.classList.add('open');
  toggle.textContent = '›';
  // Sync hidden #guideSelect options with the registered guides at boot,
// so a newly-added guide (e.g. leoInsertionV3) is selectable via the
// right-toolbar Start even before the config modal is opened.
try {
  const allGuides = ((typeof Guidance !== 'undefined' && Guidance.listGuides) ?
    Guidance.listGuides() : []).filter(g =>
    !(typeof GUIDE_HIDDEN_FROM_UI !== 'undefined' && GUIDE_HIDDEN_FROM_UI.has(g)));
  if (allGuides.length) {
    const existing = new Set(Array.from(sel.options).map(o => o.value));
    allGuides.forEach(g => {
      if (!existing.has(g)) {
        const opt = document.createElement('option');
        opt.value = g;
        opt.textContent = g;
        sel.appendChild(opt);
      }
    });
    if (!allGuides.includes(sel.value)) {
      sel.value = allGuides.includes('leoInsertionV3') ? 'leoInsertionV3' : allGuides[0];
    }
  }
} catch (e) { console.warn('guideSelect sync failed', e); }
  toggle.addEventListener('click', () => {
    toolbar.classList.toggle('open');
    toggle.textContent = toolbar.classList.contains('open') ? '›' : '‹';
  });
  
  startBtn.addEventListener('click', () => {
  const name = sel.value;
  if (!name) { alert('Select a guidance first'); return; }
  
  // Gate 1 — stack type compatibility (declarative check).
  const stackType = (typeof getActiveStackType === 'function') ? getActiveStackType() : null;
  if (stackType && typeof isGuideCompatibleWithStackType === 'function' &&
    !isGuideCompatibleWithStackType(name, stackType)) {
    alert('Guide "' + name + '" is not compatible with this stack type ("' + stackType + '").\n' +
      'Switch to a compatible stack or pick another guide.');
    return;
  }
  
  // Gate 2 — must have an applicable preset for this stack type. A guide
  // can be nominally compatible yet have no user preset tuned for the
  // CURRENT stack — starting without one would run code defaults and
  // silently mis-tune the flight. Require at least one applicable
  // preset (default-preset for the guide counts).
  if (stackType && typeof getPresetsForGuideAndStack === 'function') {
    const applicable = getPresetsForGuideAndStack(name, stackType);
    if (!applicable.length) {
      alert('No preset for "' + name + '" on this stack type ("' + stackType + '").\n' +
        'Open the Guidance System modal and save a preset for this stack first.');
      return;
    }
  }
  
  if (typeof GuidanceBridge === 'undefined' || !GuidanceBridge.ready) {
    console.warn('[guidance toolbar] guidance worker not ready yet');
    return;
  }
  GuidanceBridge.send({ type: 'guidanceCommand', action: 'start', guideName: name });
});
  
    stopBtn.addEventListener('click', () => {
    if (typeof GuidanceBridge === 'undefined') return;
    GuidanceBridge.send({ type: 'guidanceCommand', action: 'stop' });
  });
  
  // Abort Guidance — prominent top-bar button, visible only while
  // a guide is running.
  const abortBtn = document.getElementById('btnGuideAbort');
  if (abortBtn) abortBtn.addEventListener('click', abortGuidance);
  _bindRecordMissionButton();

  // Toggle Mission Phases panel visibility (class + !important CSS)
  const phaseBtn = document.getElementById('btnTogglePhaseTrack');
  if (phaseBtn) {
    phaseBtn.addEventListener('click', () => {
      const tb = document.getElementById('guidePhaseTrack');
      if (!tb) {
        console.warn('[PhaseTrack] element not found');
        return;
      }
      const nowHidden = tb.classList.toggle('user-hidden');
      window._userHidPhaseTrack = nowHidden;
      console.log('[PhaseTrack] user-hidden =', nowHidden);
    });
  }
  }

// ---------------------------------------------------------------------------
// Farewell sequence — driven by the CURRENT guidance phase, not by
// transition detection. This makes it robust against:
//   - fast-forward (phases can jump, transitions aren't observed)
//   - missed throttled status pushes
//   - the user landing in the middle of the sequence
//
// Message table (keyed by phase + trimDone):
//   DONE                              "GOING FOR FINAL BURN…"        (persistent)
//   SUICIDE_COAST, !trimDone          "JUST ADJUSTING MY FINAL DESTINATION…"
//   SUICIDE_COAST, trimDone           "GOOD BYE !"                    (8 s fade)
//   any other phase                   (hidden)
//
// We latch on the message KEY (not on phase-delta). When the key
// changes, we swap the display; when it doesn't, we leave it alone so
// the auto-hide timer isn't reset every status push.
//
// Every message shows the headline on one line, and "~ stage-name" on
// the next line.
// ---------------------------------------------------------------------------
let _farewellLastKey = '';
let _farewellHideTimer = null;

function _farewellEl() {
  let el = document.getElementById('farewellMsg');
  if (!el) {
    el = document.createElement('div');
    el.id = 'farewellMsg';
    document.body.appendChild(el);
  }
  return el;
}

function _showFarewell(html, autoHideMs) {
  const el = _farewellEl();
  el.innerHTML = html;
  // Force reflow so the show transition re-fires if the element was
  // hidden milliseconds before.
  el.classList.remove('show');
  void el.offsetWidth;
  el.classList.add('show');
  if (_farewellHideTimer) { clearTimeout(_farewellHideTimer); _farewellHideTimer = null; }
  if (autoHideMs && autoHideMs > 0) {
    _farewellHideTimer = setTimeout(() => {
      el.classList.remove('show');
      _farewellHideTimer = null;
    }, autoHideMs);
  }
}

function _hideFarewell() {
  const el = document.getElementById('farewellMsg');
  if (!el) return;
  el.classList.remove('show');
  if (_farewellHideTimer) { clearTimeout(_farewellHideTimer); _farewellHideTimer = null; }
}

// Find the stage body's name, regardless of which body is active.
// Scans the body list for a non-crashed body whose bottom member is a
// 'stage' role; falls back to the active body's first member name;
// finally falls back to a generic string.
function _farewellStageName() {
  try {
    const bodies = (state && state.bodies) ? state.bodies : [];
    for (let i = 0; i < bodies.length; i++) {
      const b = bodies[i];
      if (!b || !Array.isArray(b.members) || !b.members.length) continue;
      const m0 = b.members[0];
      if (m0 && m0.stageRole === 'stage' && m0.name && !b.crashed) {
        return m0.name;
      }
    }
    const a = bodies[state.activeBodyIndex];
    if (a && Array.isArray(a.members) && a.members.length && a.members[0].name) {
      return a.members[0].name;
    }
  } catch (e) { /* fallthrough */ }
  return 'the stage';
}

function _esc(s) {
  return String(s).replace(/[<>&"]/g, c =>
    ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
}

// Build the message body: headline on top, "~ name" below on its own line.
function _farewellHtml(headline) {
  const name = _farewellStageName();
  return _esc(headline) + '<br>' +
    '<span class="fw-bracket">~</span>' +
    '<span class="fw-name">' + _esc(name) + '</span>';
}

function _driveFarewell(status) {
  // Guide not running — clear everything.
  if (!status || !status.active) {
    _hideFarewell();
    _farewellLastKey = '';
    return;
  }
  // Prefer suicidePhase when set: the suicide block writes it as soon as
  // it's active and never clears it, so it survives the END transition
  // (where _v3CurrentPhase() returns '?' because missionPhase went to
  // 'END'). Without this fallback, the GOOD BYE branch — which needs
  // phase === 'SUICIDE_COAST' + trimDone — is unreachable: the tick
  // trimDone first becomes true, missionPhase is already 'END'.
  const curPhase = status.suicidePhase || status.phase || '';
  const curTrimDone = !!status.suicideTrimDone;
  
  // Message table — one entry per guidance phase of the suicide sequence.
  // Every message auto-hides after 5 s. Phase transitions replace the
  // current message immediately (rather than waiting for the timer).
  //
  //   DONE            → "MISSION SUCCESSFUL"
  //   SUICIDE_ROTATE  → "JUST ADJUSTING FOR FINAL BURN…"
  //   SUICIDE_BURN    → "GOING FOR FINAL BURN…"
  //   SUICIDE_COAST   → "JUST ADJUSTING FINAL DESTINATION…" (or "GOOD BYE !"
  //                     if trim already converged on entry)
  //
  // Any other phase (ASCENT, MECO, STAGE_BURN, etc.) → key stays null →
  // element hidden.
  let key = null;
  let headline = null;
  const AUTO_HIDE_MS = 5000;
  
  if (curPhase === 'DONE') {
    key = 'DONE';
    headline = 'MISSION SUCCESSFUL';
  } else if (curPhase === 'SUICIDE_ROTATE') {
    key = 'ADJUST_BURN';
    headline = 'JUST ADJUSTING FOR FINAL BURN…';
  } else if (curPhase === 'SUICIDE_BURN') {
    key = 'FINAL_BURN';
    headline = 'GOING FOR FINAL BURN…';
  } else if (curPhase === 'SUICIDE_COAST') {
    if (curTrimDone) {
      key = 'BYE';
      headline = 'GOOD BYE !';
    } else {
      key = 'ADJUST_DEST';
      headline = 'JUST ADJUSTING FINAL DESTINATION…';
    }
  }
  
  if (key !== _farewellLastKey) {
    _farewellLastKey = key;
    if (headline) _showFarewell(_farewellHtml(headline), AUTO_HIDE_MS);
    else _hideFarewell();
  }
}

// ---------------------------------------------------------------------------
// Phase-checkpoint timeline — right toolbar.
//
// Rows are built once per guide sequence; on each status push, only the
// per-row state class and the time labels are updated. That keeps the
// active-row's pulse animation alive instead of restarting it on every
// status tick (status pushes arrive at ~8 Hz).
// ---------------------------------------------------------------------------
function _fmtHMS(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '--:--:--';
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return String(h).padStart(2, '0') + ':' +
         String(m).padStart(2, '0') + ':' +
         String(ss).padStart(2, '0');
}

let _phaseTrackLastSeq = null;
let _phaseTrackRows = {}; // phase name -> row element

// ══════ Per-body panel: curated labels + cross-role phases ══════
// English display names derived from phase codes. Snake_case → Title Case
// with a small acronym allowlist kept uppercase (MECO, RCS, etc.).
// No custom curated labels — every phase in phaseLog shows its own name.
const _KEEP_UPPER = new Set(['MECO', 'RCS', 'IMU', 'TWR', 'GNC', 'GNCV1', 'ASDS', 'LEO', 'GPS', 'PID']);
function _displayPhaseName(ph) {
  if (!ph) return '';
  return ph.split(/[\s_]+/).map(function(w) {
    const up = w.toUpperCase();
    if (_KEEP_UPPER.has(up)) return up;
    return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
  }).join(' ');
}
const _PHASE_CROSS_ROLE = {
  'SEPARATION': ['booster', 'stage'],
};
const _PHASE_KNOWN_ROLE = {
  // Booster sub-phases
  'Liftoff': 'booster',
  'MECO': 'booster',
  'FLIP': 'booster',
  'BOOSTBACK_BURN': 'booster',
  'PRE_ENTRY_STEER': 'booster',
  'ENTRY_BURN': 'booster',
  'POST_ENTRY_STEER': 'booster',
  'LANDING_BURN_ALIGN': 'booster',
  'LANDING_BURN': 'booster',
  'TOUCHDOWN_COMPLETE': 'booster',
  // Stage sub-phases
  'ORBIT BURN': 'stage',
  'APOGEE TRIM': 'stage',
  'COAST': 'stage',
  'CIRCULARIZE': 'stage',
  'PAYLOAD DEPLOY': 'stage',
  'DEORBIT': 'stage',
  'MISSION COMPLETE': 'stage',
  'IMPACT': 'stage',
  // Fairing sub-phases
  'Fairing Release': 'fairing',
  'Chute Deploy': 'fairing',
  'Ocean Splash': 'fairing',
  // Payload
  'Payload Release': 'payload',
};

function _renderPhaseTrack(status) {
  const host = document.getElementById('guidePhaseList');
  const trackBox = document.getElementById('guidePhaseTrack');
  if (!host || !trackBox) return;
  
  if (!status || !status.active) {
    if (!trackBox.classList.contains('user-hidden')) trackBox.style.display = 'none';
    _phaseTrackLastSeq = null;
    _phaseTrackRows = {};
    return;
  }
  if (!trackBox.classList.contains('user-hidden')) {
    trackBox.style.display = '';
  }
  
  // Active-row match uses the DISPLAY name (phaseDisplay) — the sequence
// and log the worker sent are already in display-space, so comparing
// against the raw phase would leave every row unhighlighted whenever
// a rename/merge map is configured.
// ══════ Per-body filter (v3+ bodyTag) ══════
  // Active role determines which phases show:
  //   Take Control booster  → only bodyTag='booster' rows
  //   Take Control stage    → only bodyTag='stage' rows
  //   Take Control fairing  → only bodyTag='fairing' rows
  //   Take Control payload  → only bodyTag='payload' rows
  // ASCENT excluded per user (redundant — LIFTOFF toast already marks T+0).
  // Legacy fallback: if NO bodyTag exists on any phaseLog entry (v2/pre-
  // commit-1), show full unfiltered list (minus ASCENT) so old records
  // still render cleanly. v3 records filter as designed.
  const _activeIdx = state.activeBodyIndex || 0;
  const _activeBody = state.bodies && state.bodies[_activeIdx];
  let _activeRole = 'stage';
  if (_activeBody) {
    if (_activeBody.payloadBody) _activeRole = 'payload';
    else if (_activeBody.fairingHalf) _activeRole = 'fairing';
    else if (_activeBody.members && _activeBody.members[0]) {
      if (_activeBody.members[0].stageRole === 'booster') _activeRole = 'booster';
    }
  }
  
  const curPhase = status.phaseDisplay || status.phase || null;
  // Booster role: ASCENT maps to Liftoff for active-row highlighting
  const _curPhaseForClass = (curPhase === 'ASCENT' && _activeRole === 'booster') ? 'Liftoff' : curPhase;
  let _rawSeq = (Array.isArray(status.phaseSequence) && status.phaseSequence.length)
    ? status.phaseSequence.slice()
    : (curPhase ? [curPhase] : []);
  
  // Clone phaseLog to avoid mutating snapshot; inject synthetic entries
  const _logPre = Object.assign({}, status.phaseLog || {});
  // Each fairing half has its own chute and splashdown times.
  const _half = state.bodies[state.activeBodyIndex];
  const _ofHalf = (list, live, b, idx) => list.filter(e => {
    if (!e || !['CHUTE_DEPLOY', 'FAIRING_SPLASHDOWN', 'SPLASHDOWN'].includes(e.name)) return true;
    const side = b && b.fairingHalf && b.fairingHalf.side;
    if (e.side != null && side != null) return e.side === side; // left/right half
    return live && e.bodyId ? !!b && e.bodyId === b.id : e.bodyIdx === idx; // older records
  });
  const _mine = (l, live) => _activeRole === 'fairing' ? _ofHalf(l, live, _half, state.activeBodyIndex) : l;
  const _events = _mine(status.events || [], true);
  // Mission record carries fairing/payload times in EVENTS, not phases
  // (the record has zero bodyTag:"fairing" phase entries), so the phase
  // lookup below can never supply them. This is the fallback source.
  const _recEvents = _mine((window.__currentMissionRecord &&
    Array.isArray(window.__currentMissionRecord.events))
    ? window.__currentMissionRecord.events : [], false);
  // Returns { t, predicted } or null. Live status wins; record = predicted.
  // Multiple events can share a name (two fairing halves each deploy a
  // chute + splash down). Prefer the one tagged with this body index;
  // guidance events do not carry bodyIdx yet, so today this falls back
  // to the first occurrence. Becomes exact once bodyIdx is emitted.
  function _evtFor(names, bodyIdx, bodyId) {
    const want = Array.isArray(names) ? names : [names];
    // LIVE events (this run): bodyIdx is the stable key; bodyId is a valid
    // secondary signal because ids are assigned at spawn and never change
    // within a single run. Either matching is a genuine hit.
    const pickLive = function (list) {
      let byId = null, fb = null;
      for (let i = 0; i < list.length; i++) {
        const e = list[i];
        if (!e || want.indexOf(e.name) < 0 || !Number.isFinite(e.t)) continue;
        if (Number.isInteger(bodyIdx) && e.bodyIdx === bodyIdx) return { t: e.t, predicted: false };
        if (bodyId && e.bodyId === bodyId && !byId) byId = { t: e.t, predicted: false };
        if (!fb) fb = { t: e.t, predicted: false };
      }
      return byId || fb;
    };
    // RECORD events (a previous run): bodyIdx ONLY. Record bodyIds were
    // generated from Date.now()/Math.random() at capture time and can never
    // equal the ids of the current run, so bodyId must NOT take part in
    // record matching (per Alpha's contract).
    const pickRecord = function (list) {
      let fb = null;
      for (let i = 0; i < list.length; i++) {
        const e = list[i];
        if (!e || want.indexOf(e.name) < 0 || !Number.isFinite(e.t)) continue;
        if (Number.isInteger(bodyIdx) && e.bodyIdx === bodyIdx) return { t: e.t, predicted: true };
        if (!fb) fb = { t: e.t, predicted: true };
      }
      return fb;
    };
    return pickLive(_events) || pickRecord(_recEvents);
  }
  function _evt(name) {
    return _events.find(function(e){ return e && e.name === name && Number.isFinite(e.t); });
  }
  
  // Synthetic phases from events (not tracked as phases by agent)
  // Always inject synthetic phases for active role (pending when event
  // hasn't fired yet, so user sees upcoming phases, not empty panel).
  if (_activeRole === 'booster') {
    if (!_logPre['Liftoff']) {
      const _asc = _logPre['ASCENT'];
      // Liftoff takes ASCENT's timing (ASCENT is filtered out for booster).
      // If ASCENT hasn't fired yet, pending with T+00:00:00 placeholder.
      _logPre['Liftoff'] = _asc
        ? { startT: _asc.startT, endT: _asc.endT, bodyTag: 'booster', __synthetic: true }
        : { startT: 0, endT: null, bodyTag: 'booster', __synthetic: true, __pending: true };
      if (_rawSeq.indexOf('Liftoff') < 0) _rawSeq = ['Liftoff'].concat(_rawSeq);
    }
  }
  if (_activeRole === 'fairing') {
    // Interval-chaining: each fairing phase spans until the NEXT event
    // fires LIVE. The currently-running phase keeps endT=null so the
    // generic active/next/zoom/T+/T- machinery picks it up.
    const _fairingSeq = [
      { name: 'Fairing Release', events: ['FAIRING_DEPLOY'] },
      { name: 'Chute Deploy',    events: ['CHUTE_DEPLOY'] },
      { name: 'Ocean Splash',    events: ['FAIRING_SPLASHDOWN', 'SPLASHDOWN'] }
    ];
    const _hits = [];
    for (let _fi = 0; _fi < _fairingSeq.length; _fi++) {
      _hits.push({ name: _fairingSeq[_fi].name, hit: _evtFor(_fairingSeq[_fi].events, _activeIdx) });
    }
    for (let _fi = 0; _fi < _hits.length; _fi++) {
      const _cur = _hits[_fi];
      const _next = _hits[_fi + 1];
      if (_logPre[_cur.name]) continue;
      const _curFiredLive  = !!(_cur.hit && !_cur.hit.predicted);
      const _nextFiredLive = !!(_next && _next.hit && !_next.hit.predicted);
      const _isTerminal = (_fi === _hits.length - 1);
      if (_curFiredLive) {
        let _endT;
        if (_isTerminal) { _endT = _cur.hit.t; }
        else if (_nextFiredLive) { _endT = _next.hit.t; }
        else { _endT = null; }   // still running -> active
        _logPre[_cur.name] = {
          startT: _cur.hit.t, endT: _endT,
          bodyTag: 'fairing', __synthetic: true,
          __predicted: false, __pending: false
        };
      } else if (_cur.hit) {
        _logPre[_cur.name] = {
          startT: _cur.hit.t, endT: null,
          bodyTag: 'fairing', __synthetic: true,
          __predicted: true, __pending: true
        };
      } else {
        _logPre[_cur.name] = {
          startT: null, endT: null,
          bodyTag: 'fairing', __synthetic: true,
          __pending: true
        };
      }
      if (_rawSeq.indexOf(_cur.name) < 0) _rawSeq.push(_cur.name);
    }
  }
  if (_activeRole === 'payload') {
    if (!_logPre['Payload Release']) {
      const _hit = _evtFor(['PAYLOAD_RELEASE'], _activeIdx);
      const _firedLive = !!(_hit && !_hit.predicted);
      _logPre['Payload Release'] = _firedLive
        ? { startT: _hit.t, endT: _hit.t, bodyTag: 'payload', __synthetic: true, __predicted: false, __pending: false }
        : (_hit
            ? { startT: _hit.t, endT: null, bodyTag: 'payload', __synthetic: true, __predicted: true, __pending: true }
            : { startT: null, endT: null, bodyTag: 'payload', __synthetic: true, __pending: true });
      if (_rawSeq.indexOf('Payload Release') < 0) _rawSeq.push('Payload Release');
    }
  }
  
  // Filter via 3-tier: cross-role → entry.bodyTag → static role map.
  // Static map handles future phases (not yet in phaseLog) so user sees
  // upcoming phases from sim start, not empty panel.
  let seq = _rawSeq.filter(ph => {
    if (ph === 'ASCENT') return false;
    if (_PHASE_CROSS_ROLE[ph] && _PHASE_CROSS_ROLE[ph].indexOf(_activeRole) >= 0) return true;
    const entry = _logPre[ph];
    if (entry && entry.bodyTag) return entry.bodyTag === _activeRole;
    const knownRole = _PHASE_KNOWN_ROLE[ph];
    return knownRole === _activeRole;
  });
  const seqKey = _activeRole + '|' + seq.join('|') + '|' + (_activeRole === 'fairing' && _half && _half.fairingHalf ? _half.fairingHalf.side : '');
  
  // Header reflects active role
  try {
    const _tEl = trackBox.querySelector('.gpt-title');
    if (_tEl) _tEl.textContent = 'MISSION PHASES \u2014 ' + _activeRole.toUpperCase();
  } catch (e) {}
  
  // Empty-state guard (fairing/payload currently have no tagged phases)
  if (!seq.length) {
    host.innerHTML = '<div class="gpt-empty">No phases captured for ' + _activeRole + ' yet.</div>';
    const _cntEl = document.getElementById('guidePhaseCount');
    if (_cntEl) _cntEl.textContent = '0/0';
    _phaseTrackLastSeq = seqKey;
    _phaseTrackRows = {};
    return;
  }
  
  // Rebuild DOM only when the sequence changes (guide switch / restart).
  if (seqKey !== _phaseTrackLastSeq) {
    _phaseTrackLastSeq = seqKey;
    _phaseTrackRows = {};
    host.innerHTML = '';
    seq.forEach((ph, i) => {
      const row = document.createElement('div');
      row.className = 'gp-row future';
      row.dataset.phase = ph;
      const firstLine = (i === 0) ?
        '<div class="gp-line-in" style="background:transparent;"></div>' :
        '<div class="gp-line-in"></div>';
      const lastLine = (i === seq.length - 1) ?
        '<div class="gp-line-out" style="background:transparent;"></div>' :
        '<div class="gp-line-out"><div class="gp-line-fill"></div><div class="gp-dur-label"></div></div>';
      row.innerHTML = `
        <div class="gp-time">
          <div class="gp-tabs"></div>
          <div class="gp-trel"></div>
        </div>
        <div class="gp-dotcol">
          ${firstLine}
          <div class="gp-dot"></div>
          ${lastLine}
        </div>
        <div class="gp-name"><div class="gp-name-text"></div><div class="gp-live"></div></div>`;
      row.querySelector('.gp-name-text').textContent = _displayPhaseName(ph);
      host.appendChild(row);
      _phaseTrackRows[ph] = row;
    });
  }
  
  const log = _logPre;
  const simTime = status.simTime || 0;
  // Phase zoom: find currently-active phase (has startT, no endT) and the
  // one immediately after. Only these two get 'zoomed' styling + live
  // counters + progress fill. All others stay normal.
  let _curRowPhase = null, _nextRowPhase = null;
  for (let _i = 0; _i < seq.length; _i++) {
    const _ph = seq[_i];
    const _e2 = _logPre[_ph];
    if (!_e2 || _e2.__pending) continue;
    const _isActive = (_e2.endT === null || _e2.endT === undefined) && Number.isFinite(_e2.startT);
    if (_isActive) {
      _curRowPhase = _ph;
      _nextRowPhase = seq[_i + 1] || null;
      break;
    }
  }
  const _curEntry = _curRowPhase ? _logPre[_curRowPhase] : null;
  const _nextEntry = _nextRowPhase ? _logPre[_nextRowPhase] : null;
  const _curStart = _curEntry && !_curEntry.__pending && Number.isFinite(_curEntry.startT) ? _curEntry.startT : null;
  let _nextStart = null;
  if (_nextEntry && Number.isFinite(_nextEntry.startT) && (!_nextEntry.__pending || _nextEntry.__synthetic)) {
    _nextStart = _nextEntry.startT;
  } else if (_nextRowPhase) {
    const _recG = window.__currentMissionRecord;
    if (_recG && _recG.phases) {
      const _predG = _recG.phases.find(p => p.name === _nextRowPhase);
      if (_predG && Number.isFinite(_predG.startT)) _nextStart = _predG.startT;
    }
  }
  const _curElapsed = _curStart != null ? Math.max(0, simTime - _curStart) : null;
  const _nextIn = _nextStart != null ? Math.max(0, _nextStart - simTime) : null;
  const _curDur = _curStart != null && _nextStart != null && _nextStart > _curStart ? (_nextStart - _curStart) : null;
  const _progress = _curStart != null && _nextStart != null && _nextStart > _curStart
    ? Math.min(1, Math.max(0, (simTime - _curStart) / (_nextStart - _curStart)))
    : 0;
  let doneCount = 0;
  
  seq.forEach(ph => {
  const row = _phaseTrackRows[ph];
  if (!row) return;
  const entry = log[ph];

  // ---- Pending DEORBIT countdown ----
  // During the post-deploy dwell (SUICIDE_DELAY_AFTER_DEPLOY_S), the
  // DEORBIT row hasn't started yet (no log entry), but we know exactly
  // when it will: deployCmdSimTime + suicideDelayS. Render that row in
  // a special "pending" state — top shows current mission T+, bottom
  // shows T- countdown to when the phase actually begins.
  const isPending =
    (ph === 'DEORBIT') &&
    !entry &&
    Number.isFinite(status.suicidePendingStartS) &&
    status.simTime < status.suicidePendingStartS;

  if (isPending) {
    const remainS = status.suicidePendingStartS - status.simTime;
    row.className = 'gp-row pending';
    const tabsEl = row.querySelector('.gp-tabs');
    const trelEl = row.querySelector('.gp-trel');
    if (tabsEl) tabsEl.textContent = 'T+' + _fmtHMS(status.simTime);
    if (trelEl) trelEl.textContent = '-' + _fmtHMS(remainS);
    return;
  }

  let cls;
  if (entry && entry.endT !== null && entry.endT !== undefined) {
    cls = 'done'; doneCount++;
  } else if (ph === _curPhaseForClass) {
    cls = 'active';
  } else {
    cls = 'future';
  }
    
    const wasActive = row.classList.contains('active');
    // Always assign; CSS transitions handle the same-state no-op cheaply.
    row.className = 'gp-row ' + cls;
    
    const tabsEl = row.querySelector('.gp-tabs');
    const trelEl = row.querySelector('.gp-trel');
    const liveEl = row.querySelector('.gp-live');
    const fillEl = row.querySelector('.gp-line-fill');
    const durEl = row.querySelector('.gp-dur-label');

    const _isCur = (ph === _curRowPhase && _curRowPhase !== null);
    const _isNext = (ph === _nextRowPhase && _nextRowPhase !== null);
    if (_isCur) row.classList.add('zoomed', 'cur');
    else if (_isNext) row.classList.add('zoomed', 'next');

    // Reset live/fill/dur (only set when zoomed)
    if (liveEl) liveEl.textContent = '';
    if (fillEl) fillEl.style.setProperty('--progress', '0');
    if (durEl) durEl.textContent = '';

    // Prediction lookup — fills top/bottom with predicted values for
    // phases that haven't started yet, using the SAME 2-line format as
    // actual data. Predicted numbers render slightly dimmer (via CSS)
    // to hint "not actual yet". Once the phase starts, actual wins.
    const _rec = window.__currentMissionRecord;
    const predicted = (_rec && _rec.phases && !_rec.partial)
      ? _rec.phases.find(p => p.name === ph)
      : null;

    if (_isCur) {
      // Current phase: start T+ on left, live elapsed on right, fill+dur set.
      tabsEl.textContent = _curStart != null ? 'T+' + _fmtHMS(_curStart) : '';
      tabsEl.className = 'gp-tabs';
      trelEl.textContent = '';
      trelEl.className = 'gp-trel';
      if (liveEl && _curElapsed != null) liveEl.textContent = '+' + _fmtHMS(_curElapsed);
      if (fillEl && _progress > 0) fillEl.style.setProperty('--progress', _progress.toFixed(4));
      if (durEl && _curDur != null) durEl.textContent = _fmtHMS(_curDur);
      if (_curDur == null) row.classList.add('no-total');
    } else if (_isNext) {
      // Next phase: start T+ on left, T- countdown on right.
      tabsEl.textContent = _nextStart != null ? 'T+' + _fmtHMS(_nextStart) : '';
      tabsEl.className = 'gp-tabs';
      trelEl.textContent = '';
      trelEl.className = 'gp-trel';
      if (liveEl) liveEl.textContent = _nextIn != null ? 'T-' + _fmtHMS(_nextIn) : 'T-\u2014';
    } else if (entry && entry.__predicted && Number.isFinite(entry.startT)) {
      // Known from the mission record but not fired yet — predicted styling,
      // and NO elapsed counter (it hasn't started).
      tabsEl.textContent = 'T+' + _fmtHMS(entry.startT);
      tabsEl.className = 'gp-tabs gp-tabs-pred';
      trelEl.textContent = '';
      trelEl.className = 'gp-trel gp-trel-pred';
    } else if (entry && entry.__pending) {
      // Genuinely unknown. startT used to be 0 here, which rendered as
      // T+00:00:00 plus a live simTime-0 elapsed that just kept counting.
      tabsEl.textContent = 'T+\u2014';
      tabsEl.className = 'gp-tabs gp-tabs-pred';
      trelEl.textContent = '';
      trelEl.className = 'gp-trel';
    } else {
      // Normal phases — original layout (start T+ + duration)
      if (entry && Number.isFinite(entry.startT)) {
        tabsEl.textContent = 'T+' + _fmtHMS(entry.startT);
        tabsEl.className = 'gp-tabs';
      } else if (predicted) {
        tabsEl.textContent = 'T+' + _fmtHMS(predicted.startT);
        tabsEl.className = 'gp-tabs gp-tabs-pred';
      } else {
        tabsEl.textContent = '';
        tabsEl.className = 'gp-tabs';
      }

      if (entry && entry.endT !== null && entry.endT !== undefined) {
        trelEl.textContent = '+' + _fmtHMS(entry.endT - entry.startT);
        trelEl.className = 'gp-trel';
      } else if (entry && Number.isFinite(entry.startT)) {
        trelEl.textContent = '+' + _fmtHMS(Math.max(0, simTime - entry.startT));
        trelEl.className = 'gp-trel';
      } else if (predicted) {
        trelEl.textContent = '+' + _fmtHMS(predicted.endT - predicted.startT);
        trelEl.className = 'gp-trel gp-trel-pred';
      } else {
        trelEl.textContent = '';
        trelEl.className = 'gp-trel';
      }
    }

    // Scroll the newly-active row into view, but only on the transition.
    if (cls === 'active' && !wasActive && typeof row.scrollIntoView === 'function') {
      row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  });
  
  const countEl = document.getElementById('guidePhaseCount');
  if (countEl) countEl.textContent = doneCount + '/' + seq.length;
}


// Called by workerBridge.js whenever the guidance worker pushes a status
// update (or an immediate ack from a guidanceCommand). Updates the right
// toolbar's live readout.
function _syncMissionRecordSession(status) {
  const curActive = !!(status && status.active);
  const prevActive = !!window.__prevGuideActiveForRecord;
  
  // Guide just started
  if (curActive && !prevActive) {
    const stk = (typeof getActiveStack === 'function') ? getActiveStack() : null;
    const guideSel = document.getElementById('guideSelect');
    // Guide name resolution — visible <select> first (simulation.html),
    // __activePreset second (GCM modal / tester2), status.active third
    // (worker push arg). Closes cross-page parity when guideSelect
    // doesn't exist (guidance-tester2.html single-thread context).
    const _guideName = (guideSel && guideSel.value)
      || (window.__activePreset && window.__activePreset.guideName)
      || (status && status.active)
      || '';
    if (stk && _guideName && typeof startGuideSession === 'function') {
      // Phase 1 — pass the preset context if user selected one via GCM
      // modal AND it matches the current guide + stack. Mismatch (stale
      // window.__activePreset from a previous guide/stack) → baseline
      // default so we don't misattribute a run.
      const _ap = window.__activePreset;
      const _valid = _ap && _ap.guideName === _guideName && _ap.stackId === stk.id;
      // Fallback to baseline default when no explicit preset was selected.
      // Starting that way uses the guide's code-default constants, which
      // ARE the baseline preset — so binding to default:<guideName> is
      // semantically correct AND lets the recorded-data panel find it
      // (panel filters by exact presetId match).
      let _pid, _pname;
      if (_valid) {
        _pid = _ap.id;
        _pname = _ap.name;
      } else {
        _pid = 'default:' + _guideName;
        const _def = (typeof getGuideDefaultPreset === 'function')
          ? getGuideDefaultPreset(_guideName) : null;
        _pname = _def ? _def.name : '';
      }
      startGuideSession(stk.id, _guideName, _pid, _pname);
      // Seconds the sim ran before guidance was engaged (0 for a clean start).
      window.__guideSession.lateBy = state.simTime >= 2 ? state.simTime : 0;
    }
    // Round 3 — fetch mission record for prediction overlay. Reset drift
    // flag so this guide sequence starts fresh. comboKey promise resolves
    // asynchronously (config fetch via GuidanceBridge); after resolve,
    // store record and trigger immediate re-render so predictions appear
    // without waiting for next status tick.
    window.__currentMissionRecord = null;
    if (window.__guideSession && window.__guideSession.comboKeyPromise) {
      window.__guideSession.comboKeyPromise.then(function (key) {
        const rec = (typeof window.getMissionRecord === 'function')
          ? window.getMissionRecord(key) : null;
        const _d = (window.__guideSession && window.__guideSession.lateBy) || 0;
        if (rec && _d) {
          // Shift a COPY of the predictions; the stored record stays as is.
          const c = JSON.parse(JSON.stringify(rec));
          (c.phases || []).forEach(p => { if (Number.isFinite(p.startT)) p.startT += _d; if (Number.isFinite(p.endT)) p.endT += _d; });
          (c.events || []).forEach(e => { if (Number.isFinite(e.t)) e.t += _d; });
          window.__currentMissionRecord = c;
        } else window.__currentMissionRecord = rec;
        if (rec) {
          console.log('[missionRecords] prediction loaded:', rec.comboKey,
            '(' + rec.phases.length + ' phases, ' +
            (rec.partial ? 'partial' : 'complete') + ')');
          if (typeof window.showASDSToast === 'function') {
            window.showASDSToast('\u2139 Prediction loaded \u2014 ' +
              rec.phases.length + ' phases (' +
              (rec.partial ? 'partial' : 'complete') + ')', true);
          }
          if (window.__lastGuideStatus) {
            try { _renderPhaseTrack(window.__lastGuideStatus); } catch (e) {}
          }
        } else {
          console.log('[missionRecords] no prediction for comboKey:', key);
          // Distinguish "no record at all" from "record exists but stale
          // (physics version mismatch)" — the latter is silent hide per
          // user decision #4, but the user still deserves a hint at
          // session start so they know why predictions aren't showing.
          let _reason = 'first run for this config';
          try {
            const _all = loadMissionRecords();
            const _match = _all.find(r => r.comboKey === key);
            if (_match && isRecordStale(_match)) {
              _reason = 'record stale (physics version mismatch)';
            }
          } catch (e) {}
          if (typeof window.showASDSToast === 'function') {
            window.showASDSToast('\u2139 No prediction \u2014 ' + _reason, true);
          }
        }
      }).catch(function (e) {
        console.warn('[missionRecords] prediction fetch failed:', e);
      });
    }
  } else if (!curActive && prevActive) {
    if (typeof endGuideSession === 'function') endGuideSession();
    window.__currentMissionRecord = null;
  }
  
  // Capture start hash + FULL snapshot at first valid tick after guide start.
  // ROBUSTNESS: capture ONLY when state is clean — single body, simTime near
  // zero, body has members (booster stack). Prevents reset-transition window
  // where simTime=0.0125 but bodies still stale from previous run (post-reset
  // one-snapshot lag).
  if (curActive && window.__guideSession && window.__guideSession.startT === null) {
    const _bodies = state.bodies || [];
    const _body = _bodies[0];
    const _isCleanStart = _body &&
      _body.members && _body.members.length > 0 &&
      _bodies.length === 1 &&
      state.simTime > 0 && state.simTime < 2.0 &&
      typeof missionStateHash === 'function';
    
    if (_isCleanStart) {
      window.__guideSession.startT = state.simTime;
      window.__guideSession.startHash = missionStateHash(_body, state.simTime, 0);
      window.__guideSession.startSnapshot = {
        t: state.simTime,
        bodyId: _body.id,
        bodyRole: _body.members[0] ? (_body.members[0].stageRole || 'rocket') : 'unknown',
        rx: _body.rx, ry: _body.ry,
        vx: _body.vx, vy: _body.vy,
        theta: _body.theta, omega: _body.omega,
        fuel: (_body.memberFuel && _body.memberFuel[0]) || 0,
        engines: (_body.engines || []).map(function (e) {
          return { id: e.id, mf: e.massFlowRate, gimbal: e.gimbalDeg };
        }),
      };
      console.log('[missionRecords] clean start captured: t=' + state.simTime.toFixed(4) +
                  ' body=' + (_body.id || '?') + ' role=' + (_body.members[0].stageRole || 'rocket'));
    }
  }
  
  // Auto-save on terminal transition — either runResult flips to
  // 'success' OR phase enters DONE/END (whichever fires first).
  // Second path is FALLBACK for when agent's runResult state machine
  // lags DONE by up to 120s waiting for payload-clear distance
  // threshold — inference in captureCurrentMissionRecord upgrades the
  // record to "complete" based on terminal events.
  const prevResult = window.__prevRunResult;
  const curResult = status && status.runResult;
  const prevPhase = window.__prevGuidePhase;
  const curPhase = status && status.phase;
  const isTerminalPhase = (curPhase === 'DONE' || curPhase === 'END');
  const enteredTerminal = isTerminalPhase && prevPhase !== curPhase;
  const becameSuccess = (prevResult === 'in-progress' && curResult === 'success');
  const shouldAutoSave = (becameSuccess || enteredTerminal) && !window.__autoSavedForSession;
  
  if (shouldAutoSave &&
      typeof window.captureCurrentMissionRecord === 'function' &&
      typeof saveMissionRecordWithPolicy === 'function') {
    window.__autoSavedForSession = true;
    window.captureCurrentMissionRecord().then(function (rec) {
      if (!rec || rec.error) {
        window.__autoSavedForSession = false;
        return;
      }
      var res = saveMissionRecordWithPolicy(rec);
      if (res.action === 'saved' && typeof window.showASDSToast === 'function') {
        var _inferred = rec._debug && rec._debug.inferredSuccess === true;
        var _tag = rec.success === true
          ? (_inferred ? '✓ Auto-saved (inferred): ' : '✓ Auto-saved: ')
          : rec.success === false
            ? '⚠ Auto-saved (failed): '
            : '⏸ Auto-saved (partial): ';
        var _peakTag = (Array.isArray(rec.peaks) && rec.peaks.length)
          ? ' \u00b7 ' + rec.peaks.length + ' peaks' : '';
        window.showASDSToast(_tag + rec.phases.length + ' phases' + _peakTag, rec.success !== false);
      }
    }).catch(function (e) {
      window.__autoSavedForSession = false;
      console.warn('[missionRecords] auto-save fail', e);
    });
  }
  // failed → skip (per user decision #3)
  
  window.__prevGuideActiveForRecord = curActive;
  window.__prevGuidePhase = curPhase;
  if (curResult) window.__prevRunResult = curResult;
}


// ─────────────────────────────────────────────────────────────────────
// Special-event toast system. Fires a queue-drained toast for events
// user cares about during mission (MECO, Fairing Split, Payload Deploy,
// Touchdown, etc). Works for both live play and FF catch-up (events
// queued at same tick, drained at 1.2s intervals). Skips historical
// events (t <= lastToastedT) to prevent re-firing on every status push.
// Auto-hooks into onGuidanceStatus below. Zero config needed — when
// agent ships LIFTOFF / MAX_Q / LANDING_BURN events, toasts auto-fire.
// ─────────────────────────────────────────────────────────────────────
(function(){
  const SPECIAL = {
    'LIFTOFF':            { label: 'LIFTOFF' },
    'MAX_Q':              { label: 'MAX Q' },
    'MECO':               { label: 'MECO' },
    'FAIRING_DEPLOY':     { label: 'FAIRING SPLIT' },
    'PAYLOAD_RELEASE':    { label: 'PAYLOAD DEPLOY' },
    'LANDING_BURN':       { label: 'LANDING BURN' },
    'TOUCHDOWN_COMPLETE': { label: 'TOUCHDOWN' },
    'IMPACT':             { label: 'IMPACT' },
    'DEORBIT_COMPLETE':   { label: 'DEORBIT' },
  };
  let _lastT = 0;
  let _lastSim = -1;
  let _queue = [];
  let _busy = false;
  // One-shot latch: which SPECIAL events already toasted this mission.
  // Cleared on guide stop and on sim-reset detection, same as _lastT.
  let _seenOneShots = {};
  function _fmtT(t) {
    const m = Math.floor(t / 60).toString().padStart(2, '0');
    const s = (t % 60).toFixed(1).padStart(4, '0');
    return 'T+' + m + ':' + s;
  }
  function _fmtHMSEvent(tSec) {
    if (!Number.isFinite(tSec) || tSec < 0) tSec = 0;
    const s = Math.floor(tSec);
    const hh = String(Math.floor(s / 3600)).padStart(2, '0');
    const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
    const ss = String(s % 60).padStart(2, '0');
    return 'T+' + hh + ':' + mm + ':' + ss;
  }
  function _showEventToast(label, tSec) {
    const host = document.getElementById('eventToastHost');
    if (!host) return;
    const box = document.createElement('div');
    box.className = 'event-toast';
    const lbl = document.createElement('div');
    lbl.className = 'et-label';
    lbl.textContent = label;
    const time = document.createElement('div');
    time.className = 'et-time';
    time.textContent = _fmtHMSEvent(tSec);
    box.appendChild(lbl);
    box.appendChild(time);
    host.appendChild(box);
    setTimeout(function(){
      box.classList.add('leaving');
      setTimeout(function(){
        if (box.parentNode) box.parentNode.removeChild(box);
      }, 350);
    }, 2200);
  }
  function _drain() {
    if (_busy || !_queue.length) return;
    _busy = true;
    const ev = _queue.shift();
    _showEventToast(ev.label, ev.t);
    setTimeout(function(){ _busy = false; _drain(); }, 1400);
  }
  window._checkSpecialEventsToasts = function(status) {
    if (!status || !status.active) { _lastT = 0; _lastSim = -1; _seenOneShots = {}; return; }
    const simTime = Number(status.simTime) || 0;
    if (simTime < _lastSim - 5) { _lastT = 0; _seenOneShots = {}; }   // reset detected
    _lastSim = simTime;
    if (!Array.isArray(status.events)) return;
    status.events.forEach(function(e){
      if (!e || !e.name || !Number.isFinite(e.t)) return;
      if (e.t <= _lastT) return;
      _lastT = e.t;
      const cfg = SPECIAL[e.name];
      if (!cfg) return;
      // One-shot per mission: LIFTOFF, MAX_Q, MECO etc should toast once.
      // Duplicate agent emissions (known bug in LIFTOFF/MAX_Q) would spam.
      // Allow IMPACT and TOUCHDOWN_COMPLETE to re-fire (multi-body events).
      if (!_seenOneShots) _seenOneShots = {};
      const _ONESHOT = { LIFTOFF:1, MAX_Q:1, MECO:1, FAIRING_DEPLOY:1, PAYLOAD_RELEASE:1, LANDING_BURN:1, DEORBIT_COMPLETE:1 };
      if (_ONESHOT[e.name] && _seenOneShots[e.name]) return;
      _seenOneShots[e.name] = true;
      _queue.push({ label: cfg.label, t: e.t });
      _drain();
    });
  };
})();


// Public helper — re-renders phase track from current status. Used by
// Take Control to switch panel to newly-controlled body's phase view
// (once agent ships bodyTag on phaseLog, this filters by active role).
window.__rerenderPhaseTrack = function() {
  try {
    if (typeof _renderPhaseTrack === 'function' && window.__lastGuideStatus) {
      _renderPhaseTrack(window.__lastGuideStatus);
    }
  } catch (e) { /* noop */ }
};

function onGuidanceStatus(status) {
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
  
  window.__lastGuideStatus = status;
  
  // Special-event toasts (Liftoff / Max Q / MECO / Fairing / Payload / Landing / Touchdown)
  if (typeof window._checkSpecialEventsToasts === 'function') {
    try { window._checkSpecialEventsToasts(status); } catch (e) { console.warn('[toast-events]', e); }
  }
  
  // Sync the guidance-active lock every time we hear from the worker.
  // Idempotent — the function bails if the state hasn't changed.
  _syncGuidanceLock(status);
  _renderPhaseTrack(status);
  _syncMissionRecordSession(status);
  // Farewell sequence — driven by phase transitions. Fires the
  // "GOING FOR FINAL BURN" / "JUST ADJUSTING" / "GOOD BYE" messages
  // during the suicide-burn flow.
  _driveFarewell(status);

  // Warp lock — guidance is active → force 1× and disable warp buttons.
  // Auto-syncs on every status ack (start, stop, and any auto-stop).
  setWarpEnabled(!(status && status.active));
  
  if (!status || !status.active) {
    set('guideStatusText', 'STOPPED');
    set('guideStatusTicks', '—');
    return;
  }
  set('guideStatusText', 'RUNNING');
set('guideStatusTicks', String(status.ticks || 0));



}





// ============================================================================
// Guidance System modal — open/close, guidance dropdown, preset dropdown,
// constants form (important-on-top), Apply / Reset / Export / Paste / Save.
//
// Reads live config from the guidance worker via GuidanceBridge (promise
// helpers added in workerBridge.js), renders fields locally, and writes
// back on Apply. Presets come from guidancePresets.js (main thread only).
//
// State is intentionally session-scoped: the modal always re-fetches on
// open, so a page refresh naturally restores code defaults with no extra
// bookkeeping.
// ============================================================================
function bindGuidanceConfigModal() {
  const backdrop    = document.getElementById('gcmBackdrop');
  if (!backdrop) { console.warn('[gcm] modal backdrop not found — wiring skipped'); return; }

  const btnOpen     = document.getElementById('btnGuideConfig');
  const btnClose    = document.getElementById('gcmClose');
  const guideSel    = document.getElementById('gcmGuideSelect');
  const presetSel   = document.getElementById('gcmPresetSelect');
  const configNote  = document.getElementById('gcmConfigNote');
  const fieldsHost  = document.getElementById('gcmFieldsHost');
  const noConfigEl  = document.getElementById('gcmNoConfig');

  // sub-panels
  const pastePanel  = document.getElementById('gcmPastePanel');
  const pasteText   = document.getElementById('gcmPasteText');
  const pasteErr    = document.getElementById('gcmPasteError');
  const pasteConfirm= document.getElementById('gcmPasteConfirm');
  const pasteCancel = document.getElementById('gcmPasteCancel');

  const savePanel   = document.getElementById('gcmSavePanel');
  const saveName    = document.getElementById('gcmSaveName');
  const saveDesc    = document.getElementById('gcmSaveDesc');
  const saveTags    = document.getElementById('gcmSaveTags');
  const saveErr     = document.getElementById('gcmSaveError');
  const saveConfirm = document.getElementById('gcmSaveConfirm');
  const saveCancel  = document.getElementById('gcmSaveCancel');

  // footer actions
  const btnReset    = document.getElementById('gcmReset');
  const btnPaste    = document.getElementById('gcmPasteBtn');
  const btnExport   = document.getElementById('gcmExportBtn');
  const btnSave     = document.getElementById('gcmSaveBtn');
  const btnApply    = document.getElementById('gcmApply');

  // ----------------------------------------------------------------
// Local state
// ----------------------------------------------------------------
let _activeGuide = ''; // currently displayed guide
let _referenceConstants = null; // schema + Reset source (nested)
let _currentValues = null; // mirror of field values (nested)
let _renderToken = 0; // async guard for rapid guide switches
// (Description lookup function _fieldTitle defined below makeFieldRow.)

  // ----------------------------------------------------------------
  // Helpers
  // ----------------------------------------------------------------
  function clone(v) { return JSON.parse(JSON.stringify(v)); }
  // Key-order independent copy, for comparing two constants bags.
  function _stableKeys(v) {
    if (Array.isArray(v)) return v.map(_stableKeys);
    if (v && typeof v === 'object') {
      const o = {};
      Object.keys(v).sort().forEach(k => { o[k] = _stableKeys(v[k]); });
      return o;
    }
    return v;
  }

  // Bottom-center toast, self-created on first use.
  let _toastEl = null, _toastTimer = null;
  function toast(msg) {
    if (!_toastEl) {
      _toastEl = document.createElement('div');
      _toastEl.id = 'gcmToast';
      document.body.appendChild(_toastEl);
    }
    _toastEl.textContent = msg;
    _toastEl.classList.add('show');
    if (_toastTimer) clearTimeout(_toastTimer);
    _toastTimer = setTimeout(() => _toastEl.classList.remove('show'), 2800);
  }

  // Report / error box under the Paste and Save panels. kind: 'error' | 'ok' | 'warn'.
  function showNote(el, text, kind) {
    el.textContent = text;
    el.style.display = '';
    if (kind === 'error') {
      el.style.background = ''; el.style.borderColor = ''; el.style.color = '';
    } else {
      const c = kind === 'ok' ? '#5fd08a' : '#f0b429';
      el.style.background = 'rgba(95,208,138,0.08)';
      el.style.borderColor = c; el.style.color = c;
      if (kind === 'warn') el.style.background = 'rgba(240,180,41,0.08)';
    }
  }

  // Clipboard write that still works on pages where navigator.clipboard is
  // missing or refuses (non-secure context, permissions).
  function copyText(text, okMsg) {
    const legacy = () => {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (e) {}
      document.body.removeChild(ta);
      toast(ok ? okMsg : 'Copy failed - select the text manually');
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => toast(okMsg), legacy);
    } else legacy();
  }

  // Is the current guide active in the sim? (_guideActive is the same
  // module-scope flag controls.js already maintains via onGuidanceStatus.)
  function isGuideActive() {
    return typeof _guideActive !== 'undefined' && _guideActive;
  }

  // ----------------------------------------------------------------
  // Dropdowns
  // ----------------------------------------------------------------
    function populateGuideDropdown() {
  const _allRaw = (typeof Guidance !== 'undefined' && Guidance.listGuides) ?
    Guidance.listGuides() :
    [];
  const all = _allRaw.filter(g =>
    !(typeof GUIDE_HIDDEN_FROM_UI !== 'undefined' && GUIDE_HIDDEN_FROM_UI.has(g)));
  const withCfg = (typeof Guidance !== 'undefined' && Guidance.listGuidesWithConfig) ?
    new Set(Guidance.listGuidesWithConfig()) :
    new Set();
  // NOTE: unfiltered here on purpose. The modal is where presets get
  // SAVED for a stack — filtering by stack type would prevent saving a
  // preset for a guide the user wants to enable on this stack later.
  // The START gate (bindGuidanceToolbar) is the real compatibility check.
  guideSel.innerHTML = all.length ?
    all.map(g => {
      const statusLabel = (typeof Guidance.getGuideStatusLabel === 'function') ?
        (Guidance.getGuideStatusLabel(g) || '') :
        '';
      const parts = [];
      if (statusLabel) parts.push(statusLabel);
      if (!withCfg.has(g)) parts.push('no tunable constants');
      const suffix = parts.length ? ' — ' + parts.join(' · ') : '';
      return `<option value="${g}">${g}${suffix}</option>`;
    }).join('') :
    '<option value="">(no guides registered)</option>';
}

  // Safe apside label — never asserts apo/peri ordering. A preset with
  // apside1 < apside2 or vice versa is fine: guidance derives apo=max,
  // peri=min internally. We just display both verbatim.
  function _apsideLabelForPreset(p) {
    const c = p && p.constants;
    if (!c || !c.insertion) return '';
    const a1 = Number.isFinite(c.insertion.TARGET_APSIDE1_ALT_KM) ? c.insertion.TARGET_APSIDE1_ALT_KM : null;
    const a2 = Number.isFinite(c.insertion.TARGET_APSIDE2_ALT_KM) ? c.insertion.TARGET_APSIDE2_ALT_KM : null;
    const legacy = Number.isFinite(c.insertion.TARGET_ORBIT_ALT_KM) ? c.insertion.TARGET_ORBIT_ALT_KM : null;
    const v1 = a1 != null ? a1 : legacy;
    const v2 = a2 != null ? a2 : legacy;
    if (v1 == null && v2 == null) return '';
    if (v1 === v2) return 'apside1=' + v1 + ' apside2=' + v1 + ' km (circular)';
    return 'apside1=' + v1 + ' apside2=' + v2 + ' km';
  }

  function populatePresetDropdown(guideName) {
  if (typeof getAllPresetsForGuide !== 'function') {
    presetSel.innerHTML = '<option value="">— presets module unavailable —</option>';
    presetSel.disabled = true;
    return;
  }
  // Filter by active stack type — only presets tuned for THIS stack
  // are shown. Legacy presets without a stackType are tolerated (any
  // stack) so old user presets don't vanish.
  const stackType = (typeof getActiveStackType === 'function') ? getActiveStackType() : null;
  const list = (stackType && typeof getPresetsForGuideAndStack === 'function') ?
    getPresetsForGuideAndStack(guideName, stackType) :
    getAllPresetsForGuide(guideName);
  if (!list.length) {
    presetSel.innerHTML = stackType ?
      '<option value="">— no presets for stack type "' + stackType + '" —</option>' :
      '<option value="">— no presets —</option>';
    presetSel.disabled = true;
    return;
  }
  presetSel.disabled = false;
  presetSel.innerHTML = '<option value="">— select a preset —</option>' +
    list.map(p => {
      const c = p.constants || {};
      const ins = c.insertion || {}, asc = c.ascent || {};
      const meco = Number.isFinite(asc.MECO_TARGET_BOOSTER_FUEL_KG) ? asc.MECO_TARGET_BOOSTER_FUEL_KG : null;
      const legacy = Number.isFinite(ins.TARGET_ORBIT_ALT_KM) ? ins.TARGET_ORBIT_ALT_KM : null;
      const a1 = Number.isFinite(ins.TARGET_APSIDE1_ALT_KM) ? ins.TARGET_APSIDE1_ALT_KM : legacy;
      const a2 = Number.isFinite(ins.TARGET_APSIDE2_ALT_KM) ? ins.TARGET_APSIDE2_ALT_KM : legacy;
      const parts = [p.name];
      if (meco != null) parts.push(meco + ' kg');
      if (a1 != null && a2 != null) {
        // Output labels: derive apo/peri from max/min (safe — no assumption
        // about apside1 vs apside2 ordering).
        const apo = Math.max(a1, a2), peri = Math.min(a1, a2);
        parts.push(apo === peri ? 'apo/peri ' + apo + ' km (circular)'
                                : 'apo ' + apo + ' / peri ' + peri + ' km');
      }
      return `<option value="${p.id}">${p.isDefault ? '◆ ' : '★ '}${parts.join(' • ')}</option>`;
    }).join('');
  presetSel.value = '';
}

  // ----------------------------------------------------------------
  // Field rendering
  // ----------------------------------------------------------------
  // A "leaf path" is a dotted key leading to a scalar in the reference.
  // Nested objects are rendered as their own collapsible section.
  // Description lookup — pulls from guideConstantDescriptions.js if
// loaded. Returns '' when no description exists, so title attribute
// just falls back to the path.
function _fieldTitle(guideName, path) {
  const map = (typeof GUIDE_CONSTANT_DESCRIPTIONS !== 'undefined' &&
    GUIDE_CONSTANT_DESCRIPTIONS[guideName]) ? GUIDE_CONSTANT_DESCRIPTIONS[guideName] : {};
  const desc = map[path];
  return desc ? (path + ' — ' + desc) : path;
}

function makeFieldRow(path, reference, values) {
  const refVal = getByPath(reference, path);
  const curVal = getByPath(values, path);
  const leafType = typeof refVal;
  const title = _fieldTitle(_activeGuide, path);
  
  const row = document.createElement('div');
  row.className = 'gcm-field-row';
  row.dataset.path = path;
  
  const lbl = document.createElement('label');
  lbl.textContent = path.split('.').pop();
  lbl.title = title;
  row.appendChild(lbl);

    let input;
    if (leafType === 'boolean') {
      input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = !!curVal;
      input.addEventListener('change', () => {
        setByPath(_currentValues, path, !!input.checked);
      });
    } else if (leafType === 'string') {
      input = document.createElement('input');
      input.type = 'text';
      input.value = curVal != null ? String(curVal) : '';
      input.addEventListener('input', () => {
        setByPath(_currentValues, path, input.value);
      });
    } else {
      input = document.createElement('input');
      input.type = 'number';
      input.step = 'any';
      input.value = Number.isFinite(curVal) ? curVal : '';
      if (refVal === null) input.placeholder = 'null';
      input.addEventListener('input', () => {
        if (refVal === null && input.value.trim() === '') {
          setByPath(_currentValues, path, null);
          input.classList.remove('gcm-invalid');
          return;
        }
        const v = parseFloat(input.value);
        if (Number.isFinite(v)) {
          setByPath(_currentValues, path, v);
          input.classList.remove('gcm-invalid');
        } else {
          input.classList.add('gcm-invalid');
        }
      });
    }
      input.dataset.path = path;
  input.title = title;
  row.appendChild(input);
  return row;
  }

  function renderFields(guideName, values, reference) {
    fieldsHost.innerHTML = '';
    _currentValues = clone(values);

    const important = (typeof getGuideImportantFields === 'function')
      ? getGuideImportantFields(guideName)
      : [];
    const importantSet = new Set(important);

    // ---- Important section (if any) ----
    if (important.length) {
      const section = document.createElement('div');
      section.className = 'gcm-section is-important';
      const header = document.createElement('div');
      header.className = 'gcm-section-header no-toggle';
      header.innerHTML = '<span>Important</span>';
      section.appendChild(header);
      const body = document.createElement('div');
      body.className = 'gcm-section-body';
      let any = false;
      important.forEach(path => {
        const refV = getByPath(reference, path);
        if (refV === undefined) {
          console.warn('[gcm] important field not in schema:', guideName, path);
          return;
        }
        any = true;
        body.appendChild(makeFieldRow(path, reference, values));
      });
      if (any) {
        section.appendChild(body);
        fieldsHost.appendChild(section);
      }
    }

    // ---- Remaining fields, grouped by top-level key ----
    const rootScalars = [];
    const objectGroups = [];
    for (const k in reference) {
      if (importantSet.has(k)) continue;
      const v = reference[k];
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
        objectGroups.push(k);
      } else {
        rootScalars.push(k);
      }
    }

    if (rootScalars.length) {
      const section = document.createElement('div');
      section.className = 'gcm-section';
      const header = document.createElement('div');
      header.className = 'gcm-section-header';
      header.innerHTML = '<span>Root</span><span class="gcm-section-chevron">▾</span>';
      header.addEventListener('click', () => {
        section.dataset.collapsed = (section.dataset.collapsed === '1') ? '0' : '1';
      });
      const body = document.createElement('div');
      body.className = 'gcm-section-body';
      rootScalars.forEach(k => body.appendChild(makeFieldRow(k, reference, values)));
      section.appendChild(header);
      section.appendChild(body);
      fieldsHost.appendChild(section);
    }

    objectGroups.forEach(gk => {
      const subRef = reference[gk];
      const section = document.createElement('div');
      section.className = 'gcm-section';
      const header = document.createElement('div');
      header.className = 'gcm-section-header';
      header.innerHTML = `<span>${gk}</span><span class="gcm-section-chevron">▾</span>`;
      header.addEventListener('click', () => {
        section.dataset.collapsed = (section.dataset.collapsed === '1') ? '0' : '1';
      });
      const body = document.createElement('div');
      body.className = 'gcm-section-body';

      for (const ck in subRef) {
        const childPath = gk + '.' + ck;
        if (importantSet.has(childPath)) continue;
        const cv = subRef[ck];
        if (cv !== null && typeof cv === 'object' && !Array.isArray(cv)) {
          // Depth-3 subgroup — inline header spanning the grid, then
          // its scalar children below it.
          const subHead = document.createElement('div');
          subHead.style.gridColumn = '1 / -1';
          subHead.style.fontSize = '10.5px';
          subHead.style.color = 'var(--dim)';
          subHead.style.letterSpacing = '0.6px';
          subHead.style.textTransform = 'uppercase';
          subHead.style.marginTop = '6px';
          subHead.textContent = ck;
          body.appendChild(subHead);
          for (const gck in cv) {
            const deepPath = childPath + '.' + gck;
            if (importantSet.has(deepPath)) continue;
            body.appendChild(makeFieldRow(deepPath, reference, values));
          }
        } else {
          body.appendChild(makeFieldRow(childPath, reference, values));
        }
      }
      section.appendChild(header);
      section.appendChild(body);
      fieldsHost.appendChild(section);
    });
  }

  // ----------------------------------------------------------------
  // Read / apply field values
  // ----------------------------------------------------------------
  // Read every rendered input back into a nested object shaped like
  // `_referenceConstants`. Returns { ok:false, path } on the first
  // invalid number entry.
  function readCurrentValues() {
    const out = clone(_referenceConstants);
    const inputs = fieldsHost.querySelectorAll('input[data-path]');
    for (let i = 0; i < inputs.length; i++) {
      const inp = inputs[i];
      const path = inp.dataset.path;
      const refVal = getByPath(_referenceConstants, path);
      if (typeof refVal === 'boolean') {
        setByPath(out, path, !!inp.checked);
      } else if (typeof refVal === 'string') {
        setByPath(out, path, String(inp.value));
      } else if (refVal === null) {
        // null-typed reference (e.g. TARGET_IMPACT_EF_DEG). Blank input is
        // a VALID state — preserves the null that means "use fallback".
        // Only non-blank non-numeric input is invalid.
        if (inp.value.trim() === '') {
          setByPath(out, path, null);
        } else {
          const v = parseFloat(inp.value);
          if (!Number.isFinite(v)) return { ok: false, path };
          setByPath(out, path, v);
        }
      } else {
        const v = parseFloat(inp.value);
        if (!Number.isFinite(v)) return { ok: false, path };
        setByPath(out, path, v);
      }
    }
    return { ok: true, values: out };
  }

  // Push a nested values bag into every rendered input.
  function applyValuesToFields(values) {
    _currentValues = clone(values);
    const inputs = fieldsHost.querySelectorAll('input[data-path]');
    for (let i = 0; i < inputs.length; i++) {
      const inp = inputs[i];
      const path = inp.dataset.path;
      const refVal = getByPath(_referenceConstants, path);
      const v = getByPath(values, path);
      inp.classList.remove('gcm-invalid');
      if (typeof refVal === 'boolean') inp.checked = !!v;
      else if (typeof refVal === 'string') inp.value = v != null ? String(v) : '';
      else inp.value = Number.isFinite(v) ? v : '';
    }
  }

  // ----------------------------------------------------------------
  // Load a guide into the modal
  // ----------------------------------------------------------------
  async function loadGuide(guideName) {
    _activeGuide = guideName;
    pastePanel.style.display = 'none';
    savePanel.style.display = 'none';
    pasteErr.style.display = 'none';
    saveErr.style.display = 'none';

    const token = ++_renderToken;

    if (typeof GuidanceBridge === 'undefined' || !GuidanceBridge.ready) {
      fieldsHost.innerHTML = '';
      noConfigEl.style.display = '';
      noConfigEl.textContent = 'Waiting for guidance worker…';
      configNote.textContent = '—';
      presetSel.innerHTML = '<option value="">—</option>';
      presetSel.disabled = true;
      return;
    }

    let liveConfig = null;
    try {
      liveConfig = await GuidanceBridge.requestGuideConfig(guideName);
    } catch (e) {
      console.error('[gcm] requestGuideConfig failed', e);
    }
    // Guard against a slower request resolving after a newer one started.
    if (token !== _renderToken) return;

    if (!liveConfig) {
      fieldsHost.innerHTML = '';
      noConfigEl.style.display = '';
      noConfigEl.textContent = 'This guidance has no tunable constants.';
      configNote.textContent = '—';
      presetSel.innerHTML = '<option value="">—</option>';
      presetSel.disabled = true;
      return;
    }

    const defPreset = (typeof getGuideDefaultPreset === 'function')
      ? getGuideDefaultPreset(guideName)
      : null;
    _referenceConstants = defPreset ? clone(defPreset.constants) : clone(liveConfig);

    populatePresetDropdown(guideName);
    noConfigEl.style.display = 'none';
    // Pre-fill liveConfig against the current reference schema. A preset or
    // liveConfig saved against an OLDER schema will have missing keys for
    // constants added since (LANDING_BURN_V_TD_MARGIN_M, BOOSTER_SEP_*,
    // PAYLOAD_DEPLOY_OPEN_DELAY_S, ...). Without this fill, those inputs
    // render blank and the Apply button disables — the "reset fixes it"
    // symptom is just because reset uses the complete reference bag.
    let _loadValues = liveConfig;
    if (typeof validateConstantsCompat === 'function') {
      const _c = validateConstantsCompat(liveConfig, _referenceConstants);
      if (_c.warnings && _c.warnings.length)
        console.warn('[gcm] compat fill on load:', _c.warnings);
      _loadValues = _c.constants;
    }
    renderFields(guideName, _loadValues, _referenceConstants);

    configNote.textContent = isGuideActive()
      ? 'A guide is running. Edits apply on the next Start.'
      : 'Values apply on the next Start of the guide. Edits are session-only — a page refresh restores code defaults.';
  }

  // ----------------------------------------------------------------
  // Open / close
  // ----------------------------------------------------------------
  function openModal() {
    backdrop.style.display = 'flex';
    populateGuideDropdown();
    // Preserve the currently-selected sim guide if it exists in the list.
    const simSel = document.getElementById('guideSelect');
    const wanted = (simSel && simSel.value
      && guideSel.querySelector(`option[value="${simSel.value}"]`))
      ? simSel.value
      : (guideSel.options[0] ? guideSel.options[0].value : '');
    if (wanted) {
      guideSel.value = wanted;
      loadGuide(wanted);
    }
  }
  function closeModal() {
    backdrop.style.display = 'none';
  }

  // ----------------------------------------------------------------
  // Event wiring
  // ----------------------------------------------------------------
  if (btnOpen) btnOpen.addEventListener('click', openModal);
  btnClose.addEventListener('click', closeModal);
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) closeModal(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && backdrop.style.display === 'flex') closeModal();
  });

  // Modal's guide dropdown is the single source of truth for "which guide
// is active". Mirror it to the hidden #guideSelect so the toolbar's
// Start button, fastForward.js, and boot-time sync all see the same
// selection.
guideSel.addEventListener('change', () => {
  const hidden = document.getElementById('guideSelect');
  if (hidden && guideSel.value) {
    const hasOpt = Array.from(hidden.options).some(o => o.value === guideSel.value);
    if (!hasOpt) {
      const opt = document.createElement('option');
      opt.value = guideSel.value;
      opt.textContent = guideSel.value;
      hidden.appendChild(opt);
    }
    hidden.value = guideSel.value;
  }
  loadGuide(guideSel.value);
});

  // Preset selection — fills fields only, no auto-apply.
  presetSel.addEventListener('change', () => {
    const id = presetSel.value;
    if (!id) { window.__activePreset = null; return; }
    if (typeof getPresetById !== 'function' || typeof validateConstantsStrict !== 'function') return;
    const p = getPresetById(id);
    if (!p || !p.constants) { window.__activePreset = null; return; }
    // Phase 1 — track selected preset for record binding. Persists across
    // guide starts until user clears / changes preset. startGuideSession
    // reads this (via _syncMissionRecordSession) to include presetId in
    // comboKey + record metadata.
    window.__activePreset = {
      id: p.id,
      name: p.name,
      guideName: p.guideName,
      stackId: p.stackId,
      stackName: p.stackName,
      stackType: p.stackType || '',
    };
    // Compat (not strict) so a preset saved against an older schema still
    // fills every field. Missing -> filled from default (warning in console);
    // extra -> dropped (warning); only type mismatches on existing keys fall
    // back to default — the strict "missing key" rejection is gone.
    const v = (typeof validateConstantsCompat === 'function')
      ? validateConstantsCompat(p.constants, _referenceConstants)
      : validateConstantsStrict(p.constants, _referenceConstants);
    if (!v.ok) {
      toast('Preset incompatible: ' + v.error);
      return;
    }
    const compat = v.constants || p.constants;
    if (v.warnings && v.warnings.length)
      console.warn('[gcm] compat fill on preset load:', v.warnings);
    applyValuesToFields(compat);
    const filled = (v.warnings && v.warnings.some(w => /Missing|Invalid/.test(w)));
    toast('Loaded preset "' + p.name + '"' + (filled ? ' (missing fields filled from defaults)' : '') + ' (not applied yet)');
  });

  // Reset to code defaults
  btnReset.addEventListener('click', () => {
    if (!_referenceConstants) return;
    applyValuesToFields(_referenceConstants);
    toast('Fields reset to code defaults (not applied yet)');
  });

  // Export current field values as JSON
  btnExport.addEventListener('click', () => {
    const r = readCurrentValues();
    if (!r.ok) { toast('Invalid value at ' + r.path); return; }
    copyText(JSON.stringify(r.values, null, 2), 'Copied constants JSON to clipboard');
  });

  // Paste JSON sub-panel
  btnPaste.addEventListener('click', () => {
    pastePanel.style.display = '';
    savePanel.style.display = 'none';
    pasteErr.style.display = 'none';
    pasteText.value = '';
    pasteText.focus();
  });
  pasteCancel.addEventListener('click', () => {
    pastePanel.style.display = 'none';
    pasteErr.style.display = 'none';
  });
  pasteConfirm.addEventListener('click', () => {
    if (!_referenceConstants) return;
    // Smart import: repairs sloppy JSON, converts types, fills gaps from the
    // defaults and tells exactly what it did. Rejects only when nothing
    // usable is left - and then says why.
    const res = smartImportConstants(pasteText.value, {
      guideName: _activeGuide,
      reference: _referenceConstants,
    });
    if (!res.ok) { showNote(pasteErr, res.error, 'error'); return; }
    applyValuesToFields(res.constants);
    if (res.meta && res.meta.name && res.meta.guideName === _activeGuide) {
      // Pasted a whole preset record: remember its name for "Save as preset".
      try { saveName.dataset.suggest = res.meta.name; } catch (e) {}
    }
    const notes = (res.details || []).concat(res.notes || []);
    if (notes.length) {
      // Keep the panel open so the report can be read; fields are already filled.
      showNote(pasteErr, res.summary + '\n- ' + notes.join('\n- '), 'warn');
      console.warn('[gcm] paste report:', res);
      toast('Fields filled - see the notes in the paste box (not applied yet)');
    } else {
      pasteErr.style.display = 'none';
      pastePanel.style.display = 'none';
      toast('Fields filled from pasted JSON (not applied yet)');
    }
  });

  // Save as preset sub-panel
  btnSave.addEventListener('click', () => {
  savePanel.style.display = '';
  pastePanel.style.display = 'none';
  saveErr.style.display = 'none';
  saveName.value = saveName.dataset.suggest || '';
  delete saveName.dataset.suggest;
  saveDesc.value = '';
  saveTags.value = '';
  // Show which stack this preset will be bound to (feedback — the user
  // needs to know the preset is stack-specific before hitting Save).
  let stackLine = document.getElementById('gcmSaveStackLine');
  if (!stackLine) {
    stackLine = document.createElement('div');
    stackLine.id = 'gcmSaveStackLine';
    stackLine.style.fontSize = '11.5px';
    stackLine.style.color = 'var(--dim, #6b7d9c)';
    stackLine.style.margin = '2px 0 8px';
    stackLine.style.fontFamily = 'var(--font-mono, monospace)';
    saveName.parentNode.insertBefore(stackLine, saveName);
  }
  let stkInfo = '(no active stack)';
  if (typeof getActiveStack === 'function') {
    const stk = getActiveStack();
    if (stk) {
      const stkType = (typeof getActiveStackType === 'function') ? getActiveStackType() : (stk.sequence || 'custom');
      stkInfo = stk.name + '  [' + stkType + ']';
    }
  }
  stackLine.textContent = 'Stack: ' + stkInfo;
  saveName.focus();
});
  saveCancel.addEventListener('click', () => {
    savePanel.style.display = 'none';
    saveErr.style.display = 'none';
  });
  saveConfirm.addEventListener('click', () => {
    if (!_referenceConstants) return;
    const name = saveName.value.trim();
    if (!name) {
      showNote(saveErr, 'Name is required.', 'error');
      return;
    }
    if (typeof isPresetNameTaken === 'function' && isPresetNameTaken(_activeGuide, name)) {
      showNote(saveErr, 'A preset named "' + name + '" already exists for this guide. Pick another name (or delete the old one on the presets page).', 'error');
      return;
    }
    const r = readCurrentValues();
    if (!r.ok) {
      showNote(saveErr, 'Invalid value at ' + r.path + ' - enter a number.', 'error');
      return;
    }
    if (typeof addUserPreset !== 'function') {
      showNote(saveErr, 'Preset storage unavailable.', 'error');
      return;
    }
    let stackId = '', stackName = '', stackType = '';
if (typeof getActiveStack === 'function') {
  const stk = getActiveStack();
  if (stk) {
    stackId = stk.id;
    stackName = stk.name;
    stackType = (typeof getActiveStackType === 'function')
      ? (getActiveStackType() || '')
      : (stk.sequence || '');
  }
}
const tags = saveTags.value.split(',').map(s => s.trim()).filter(Boolean);
const rec = addUserPreset({
  name,
  description: saveDesc.value.trim(),
  guideName: _activeGuide,
  stackId,
  stackName,
  stackType,
  tags,
  constants: r.values,
});
    if (!rec) {
      showNote(saveErr, 'Save failed: ' + ((typeof getPresetStorageError === 'function' && getPresetStorageError()) || 'unknown storage error') , 'error');
      return;
    }
    populatePresetDropdown(_activeGuide);
    savePanel.style.display = 'none';
    toast('Preset "' + rec.name + '" saved');
  });

  // Apply — writes to live config via worker bridge. Takes effect on the
  // next Start if the guide is currently running.
  btnApply.addEventListener('click', async () => {
    if (!_referenceConstants) return;
    const r = readCurrentValues();
    if (!r.ok) { toast('Invalid value at ' + r.path); return; }

    if (typeof GuidanceBridge === 'undefined' || !GuidanceBridge.ready) {
      toast('Guidance worker not ready.');
      return;
    }
    try {
      const ok = await GuidanceBridge.setGuideConfig(_activeGuide, r.values);
      if (!ok) { toast('Apply failed — see console.'); return; }
      // Mission records bind to the selected preset. If the fields were
      // edited after choosing it, the run no longer IS that preset.
      let _unbound = false;
      if (window.__activePreset && typeof getPresetById === 'function') {
        const ap = getPresetById(window.__activePreset.id);
        const same = ap && ap.constants && typeof validateConstantsCompat === 'function' &&
          JSON.stringify(_stableKeys(validateConstantsCompat(ap.constants, _referenceConstants).constants)) ===
          JSON.stringify(_stableKeys(r.values));
        if (!same) { window.__activePreset = null; presetSel.value = ''; _unbound = true; }
      }
      if (_unbound) { toast('Applied. Values differ from the chosen preset, so this run will not be recorded under it.'); return; }
      toast(isGuideActive()
        ? 'Applied. Takes effect on next Start.'
        : 'Applied.');
    } catch (e) {
      console.error('[gcm] apply failed', e);
      toast('Apply failed: ' + e.message);
    }
  });
}


