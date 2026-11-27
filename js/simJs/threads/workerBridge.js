// [LATENCY TEST] on-screen overlay (no devtools needed)
(function () {
  const lines = { cmd: 'cmd latency: waiting…', snap: 'snap gap: waiting…' };
  let el = null;
  function fmt(hist, goodKey) {
    const keys = Object.keys(hist).sort((a, b) => a - b);
    let n = 0; keys.forEach(k => { n += hist[k]; });
    if (!n) return '(no data)';
    return keys.map(k => k + ':' + (100 * hist[k] / n).toFixed(1) + '%' + (k === goodKey ? '*' : '')).join('  ') + '  (n=' + n + ')';
  }
  window.__dbgShow = function (which, hist, simTime) {
    if (!el) {
  el = document.createElement('div');
  el.className = 'dbg-overlay';
  document.body.appendChild(el);
}
    if (which === 'cmd') lines.cmd = 'cmd latency (ticks)  ' + fmt(hist, '0') + (simTime ? '  t=' + simTime.toFixed(0) + 's' : '');
    else lines.snap = 'snap gap (ticks)    ' + fmt(hist, '1');
    el.textContent = lines.cmd + '\n' + lines.snap + '\n(* = ideal)';
  };
})();

// ============================================================================
// workerBridge.js — main thread side of the physics worker.
// Owns the worker handle, sends commands, and maintains a read-only
// `state` mirror that rendering code reads from as if nothing changed.
//
// OPTIMIZATION #1 (Step 3): the physics worker now sends the per-tick "hot"
// numeric fields (rx, ry, vx, vy, theta, omega, fuelMass, and each engine's
// massFlowRate/currentF/gimbalDeg) as a transferred Float64Array (`hotBuffer`)
// instead of inside the cloned `data.bodies` objects. This file decodes
// that buffer into state.bodies right after assigning the fresh "cold"
// bodies from the clone, then transfers the (now empty) buffer straight
// back to the worker so it can reuse it next tick — see stateBuffer.js for
// the layout and encode/decode helpers.
// ============================================================================

const WorkerBridge = {
  worker: null,
  ready: false,
  readyCallbacks: [],
  pendingMessages: [],
  
  init() {
    const _wBuildStampWB = (typeof window !== 'undefined' && window.__WORKER_BUILD_STAMP)
      || ('w_' + Date.now());
    try { if (typeof window !== 'undefined') window.__WORKER_BUILD_STAMP = _wBuildStampWB; } catch(_e){}
    this.worker = new Worker('js/simJs/threads/physics.worker.js?v=1794760395780' + _wBuildStampWB);
    this.worker.onmessage = (e) => {
      const msg = e.data;
      if (msg.type === 'state') {
        applyStateSnapshot(msg.data);
      } else if (msg.type === 'latDbg') {
        window.__dbgShow('cmd', msg.hist, msg.simTime);
      } else if (msg.type === 'bootError') {
  console.error('[bridge] PHYSICS WORKER BOOT FAILED:', msg.message);
  console.error('[bridge] stack:', msg.stack);
} else if (msg.type === 'fullState') {
  if (typeof FastForward !== 'undefined' && FastForward.onFullState) {
    FastForward.onFullState(msg.data);
  }
} else if (msg.type === 'asdsDeployed') {
  // Physics worker deployed an ASDS (guidance or other non-main source).
  // Mirror to main CONFIG + forward to render worker.
  if (!CONFIG.LANDING_PADS) CONFIG.LANDING_PADS = [];
  if (!CONFIG.LANDING_PADS.some(p => p.id === msg.pad.id)) {
    CONFIG.LANDING_PADS.push(msg.pad);
  }
  try {
    if (window._renderWorker) {
      window._renderWorker.postMessage({ type: 'addLandingPad', pad: msg.pad });
    }
  } catch (e) { console.warn('[bridge] asdsDeployed render forward failed', e); }
  if (typeof refreshFollowBodySelect === 'function') refreshFollowBodySelect();
  if (typeof forceRenderResync === 'function') forceRenderResync();
  console.log('[bridge] ASDS deployed via worker: ' + msg.pad.name + ' @ ' + msg.pad.arcOffsetM + ' m');
} else if (msg.type === 'asdsMoved') {
  const p = (CONFIG.LANDING_PADS || []).find(x => x.id === msg.pad.id);
  if (p) Object.assign(p, msg.pad);
  else if (!CONFIG.LANDING_PADS) CONFIG.LANDING_PADS = [msg.pad];
  else CONFIG.LANDING_PADS.push(msg.pad);
  try {
    if (window._renderWorker) {
      window._renderWorker.postMessage({ type: 'moveLandingPad', pad: msg.pad });
    }
  } catch (e) { console.warn('[bridge] asdsMoved render forward failed', e); }
  if (typeof refreshFollowBodySelect === 'function') refreshFollowBodySelect();
  if (typeof forceRenderResync === 'function') forceRenderResync();
  console.log('[bridge] ASDS moved via worker: ' + msg.pad.name + ' -> ' + msg.pad.arcOffsetM + ' m');
} else if (msg.type === 'asdsDeployFailed') {
  console.warn('[bridge] ASDS deploy rejected: ' + msg.error);
  if (typeof window.showASDSToast === 'function') window.showASDSToast('⚠ ' + msg.error, false);
} else if (msg.type === 'asdsMoveFailed') {
  console.warn('[bridge] ASDS move rejected: ' + msg.error);
  if (typeof window.showASDSToast === 'function') window.showASDSToast('⚠ ' + msg.error, false);
} else if (msg.type === 'pausedState') {
  if (typeof FastForward !== 'undefined' && FastForward.onPausedState) {
    FastForward.onPausedState(msg.data);
  }
} else if (msg.type === 'pausedStateError') {
  console.error('[bridge] pauseAndCapture failed:', msg.message);
  if (typeof FastForward !== 'undefined' && FastForward.onPausedState) {
    FastForward.onPausedState(null);
  }
}

else if (msg.type === 'replaceStateAck') {
  if (typeof FastForward !== 'undefined' && FastForward.onReplaceStateAck) {
    FastForward.onReplaceStateAck();
  }
} else if (msg.type === 'heavyEpochLeaseAck') {
  if (window.__heavyW1Coordinator && typeof window.__heavyW1Coordinator.onLeaseAcknowledgement === 'function') {
    window.__heavyW1Coordinator.onLeaseAcknowledgement(msg.status);
  }
} else if (msg.type === 'fullStateError') {
  console.error('[bridge] captureFullState failed:', msg.message);
  if (typeof FastForward !== 'undefined' && FastForward.onFullState) {
    FastForward.onFullState(null);
  }
} else if (msg.type === 'ready') {
        if (window.__heavyW1Coordinator && typeof window.__heavyW1Coordinator.observePhysicsReady === 'function') {
          window.__heavyW1Coordinator.observePhysicsReady(msg.heavyRoleStatus || { ok: false, errors: ['Physics worker omitted its W1 role status.'] });
        }
        if (msg.data) applyStateSnapshot(msg.data);
        this.ready = true;
        
        const q = this.pendingMessages;
        this.pendingMessages = [];
        q.forEach(m => this.worker.postMessage(m.msg, m.transfer || []));
        
        this.readyCallbacks.forEach(cb => { try { cb(); } catch (err) { console.error(err); } });
        this.readyCallbacks = [];
      }
    };
    this.worker.onerror = (err) => console.error('Physics worker error:', err);
  },
  
  // Normal send — queued until worker signals ready. `transfer` (optional)
  // matches postMessage's transfer-list argument — needed for the one-time
  // 'connectGuidance' port handoff (see workerBridge.js's
  // connectGuidanceToPhysics). Pre-existing callers all omit it, which is
  // equivalent to their previous no-transfer behavior.
  send(msg, transfer) {
    if (!this.worker) return;
    if (!this.ready) {
      this.pendingMessages.push({ msg, transfer });
      return;
    }
    this.worker.postMessage(msg, transfer || []);
  },
  
  // Bootstrap-only send — goes straight to the worker, bypassing the queue.
  // Used for the hydrate message itself: if hydrate went through send(), it
  // would sit in pendingMessages forever (worker can't signal ready until
  // it receives hydrate) — a deadlock.
  sendImmediate(msg) {
    if (this.worker) this.worker.postMessage(msg);
  },
  
  onReady(cb) {
    if (this.ready) cb();
    else this.readyCallbacks.push(cb);
  },
};

// ---- Optimization #1, Step 4: this hop's OWN double buffer, separate from
//      the one physics_worker.js<->this file use. Encoded fresh from
//      state.bodies (already fully decoded above) and sent to the render
//      worker on every non-structural tick; the render worker hands each
//      buffer straight back (see returnRenderHotBuffer below), same
//      ping-pong pattern as Step 2/3. ----
let renderHotBuffers = [createHotStateBuffer(), createHotStateBuffer()];

function returnRenderHotBuffer(buffer) {
  if (!buffer) return;
  if (renderHotBuffers.length >= 4) return; // cap — drop extras, GC will reclaim
  renderHotBuffers.push(new Float64Array(buffer));
}

// The render worker needs its OWN first-ever full clone before it can
// accept hot-buffer-only updates (it has nothing yet to decode into). This
// is tracked separately from prevCount/newCount below, because those are
// main thread's own body-count bookkeeping, which can already be non-zero
// by the time window._renderWorker first exists (the 'ready' snapshot is
// applied before the render worker is even created in main.js) — so
// newCount===prevCount can be true on the render worker's very first
// message, which would wrongly send it a hot-only buffer it can't use yet.
let renderWorkerHasBodies = false;

// Force the NEXT snapshot to send a full bodies clone to the render
// worker, even if body counts match. Needed after a fast-forward
// Continue — the FF run changed main-thread state.bodies structurally,
// but the worker's new state has the SAME count, so the naive
// `newCount !== prevCount` check skips the clone and the render worker
// keeps drawing the pre-FF shape. Exposed globally so fastForward.js
// can call it just before resume.
let _forceStructuralResync = false;
function forceRenderResync() {
  _forceStructuralResync = true;
  renderWorkerHasBodies = false;
}

// ---- localStorage keys the worker needs for its own loaders ----
const _WORKER_HYDRATE_KEYS = [
  'rocketSim.fleet.v1',
  'rocketSim.selectedId.v1',
  'rocketSim.stacks.v1',
  'rocketSim.selectedStackId.v1',
  'rocketSim.families.v1',
  'rocketSim.selectedFamilyId.v1',
  'rocketSim.componentLibrary.v1',
  'rocketSim.payloads.v1',
  'rocketSim.payloadSplitDone.v1',
  'rocketSim.assemblies.v1',
];

// ---- state mirror (mutated in place; physics.js's _makeState() proxies
//      on main thread read through to this via state.bodies[...]) ----
function applyStateSnapshot(snap) {
  // Fast-forward bypass. While FastForward is holding state, the main
  // thread owns `state` and the worker's snapshots — which keep firing
  // even when paused — must NOT clobber it. Drop them, but still return
  // the hot buffer so the pool doesn't starve.
  if (typeof FastForward !== 'undefined' &&
    typeof FastForward.isHoldingState === 'function' &&
    FastForward.isHoldingState()) {
    if (snap && snap.hotBuffer && WorkerBridge.worker) {
      const hotArr = new Float64Array(snap.hotBuffer);
      WorkerBridge.worker.postMessage({ type: 'returnHotBuffer', buffer: hotArr.buffer }, [hotArr.buffer]);
    }
    return;
  }
  
  const prevCount = state.bodies ? state.bodies.length : 0;
  
  state.activeBodyIndex = snap.activeBodyIndex;
  state.simTime = snap.simTime;
  state.halted = snap.halted;
  if (snap.lastForces) lastForces = snap.lastForces;
  state.bodies = snap.bodies;
  // ---- Optimization #1: fill in the hot numeric fields the buffer carries
  //      (they're absent from snap.bodies — see physics_worker.js's
  //      serializeForMain, which deliberately omits them). Must happen
  //      BEFORE anything below reads body.rx/vx/theta/etc — render,
  //      telemetry, the follow-body refresh, and the render-worker forward
  //      all rely on these being populated already.
  if (snap.hotBuffer) {
    const hotArr = new Float64Array(snap.hotBuffer);
    const decodeResult = decodeHotState(hotArr, state.bodies);
    if (!decodeResult.bodyCountMatches) {
      // The buffer's body count and state.bodies.length disagree — this
      // means a structural event (separation/fairing split/payload
      // release) landed on the SAME tick as this snapshot. Not a bug: the
      // next tick's cold snapshot + buffer will already agree again, since
      // both come from the same worker-side state right after the event.
      // Logged (rate-limited) purely so a *persistent* mismatch is visible.
      console.warn('[workerBridge] hot buffer body count mismatch this tick (expected during separation/staging events)', decodeResult);
    }
    // Hand the buffer straight back so the worker can reuse it next tick
    // instead of allocating a new one.
    if (WorkerBridge.worker) {
      WorkerBridge.worker.postMessage({ type: 'returnHotBuffer', buffer: hotArr.buffer }, [hotArr.buffer]);
    }
  }
  
  // Rebuild the follow-body dropdown whenever the body list changes
  // (separation, fairing split, payload release). Skipping when count
  // matches avoids running this 60×/s — the actual DOM rebuild only
  // happens on real changes.
  const newCount = state.bodies.length;
if (newCount !== prevCount &&
  typeof refreshFollowBodySelect === 'function' &&
  document.getElementById('followBodySelect')) {
  
  // If a body was added this tick carrying the emergencyEject flag,
  // switch the camera to it. The user pressed Emergency Eject precisely
  // to save the payload — leaving the camera on the now-fairing-less
  // active body would make the ejected unit look like it "vanished".
  // Same logic would apply to any future "auto-track the important
  // thing" event; today only emergency eject sets this flag.
  let autoFollowIdx = -1;
for (let i = prevCount; i < newCount; i++) {
  const b = state.bodies[i];
  // Auto-follow emergency-eject packages (save-the-payload event)
  // AND normal payload releases. Same rationale — the payload is the
  // mission-critical object and leaving the camera on the spent stage
  // means the user never sees it separate.
  if (b && (b.emergencyEject || b.payloadBody)) { autoFollowIdx = i; break; }
}
  if (autoFollowIdx >= 0 && typeof camera !== 'undefined') {
    camera.followBodyIndex = autoFollowIdx;
    camera.follow = true;
    camera.mode = 'local';
  }
  
  refreshFollowBodySelect();
}
  
  
  if (window._renderWorker) {
    const transfers = [];
    let fwdTraj = null;
    if (snap.trajectory) {
      fwdTraj = snap.trajectory;
      if (fwdTraj.pointsXy && fwdTraj.pointsXy.buffer) {
        transfers.push(fwdTraj.pointsXy.buffer);
      }
      if (fwdTraj.pointsXyEarthFixed && fwdTraj.pointsXyEarthFixed.buffer) {
        transfers.push(fwdTraj.pointsXyEarthFixed.buffer);
      }
    }

    const payload = {
  activeBodyIndex: snap.activeBodyIndex,
  simTime: snap.simTime,
  halted: snap.halted,
  trajectory: fwdTraj,
  lastForces: snap.lastForces,
  separationFlash: snap.separationFlash,
  lastPayloadRelease: snap.lastPayloadRelease,
  pusherPuff: snap.pusherPuff,
};
if (snap.pusherPuff) {
  console.log('[P3] bridge forwarding: id=' + snap.pusherPuff.id);
}
    // ---- Optimization #1, Step 4 ----
    // `newCount !== prevCount` (computed above) means a structural event
    // happened THIS tick (separation/fairing-split/payload-release) or this
    // is the very first snapshot ever — the render worker needs the new
    // object shapes/ids/engine lists, so send the full clone, same as
    // before this optimization. That's rare.
    //
    // Every other tick (the common case): only the hot numeric fields
    // changed, and the render worker already has the same body objects
    // from last time — send just a transferred buffer, it decodes in place.
    if (newCount !== prevCount || !renderWorkerHasBodies || _forceStructuralResync) {
  payload.bodies = state.bodies;
  renderWorkerHasBodies = true;
  _forceStructuralResync = false;
} else {
      let renderHotBuf = renderHotBuffers.pop();
      if (!renderHotBuf) {
        // Render worker hasn't returned a buffer yet — same rare fallback
        // as physics_worker.js's pool, not an error.
        renderHotBuf = createHotStateBuffer();
      }
      encodeHotState(renderHotBuf, state.bodies);
payload.hotBuffer = renderHotBuf.buffer;
transfers.push(renderHotBuf.buffer);

// Per-body fields that change at runtime but aren't in the hot-buffer
// schema (rcsCmd/lastRcs for RCS visuals; payloadOpenedAt for satellite
// unfolding). Sent every tick — small objects, cheap.
payload.rcsSync = state.bodies.map(b => ({
  rcsCmd: b.rcsCmd,
  lastRcs: b.lastRcs,
  payloadOpenedAt: b.payloadOpenedAt,
}));
}

    window._renderWorker.postMessage({ type: 'state', data: payload }, transfers);
  }
  
    // PHASE 3 — throttled to ~20 Hz internally; safe to call every tick.
  maybeForwardGuidanceSnapshot();
  
  // Fast-forward: if the panel is waiting for the worker to catch up
  // after a teleport (Revert or Continue), a full non-held snapshot
  // just landed — the state is real, so hide the modal.
  if (typeof FastForward !== 'undefined' &&
    typeof FastForward.onSnapshotApplied === 'function') {
    FastForward.onSnapshotApplied();
  }
  }

// ---- Boot: send initial hydrate from main-thread localStorage ----
function hydrateWorkerFromLocalStorage() {
  const keys = {};
  _WORKER_HYDRATE_KEYS.forEach(k => { keys[k] = localStorage.getItem(k); });
  const cacheToken = (typeof window !== 'undefined' && typeof window.__WORKER_BUILD_STAMP === 'string')
    ? window.__WORKER_BUILD_STAMP : null;
  WorkerBridge.sendImmediate({ type: 'hydrate', keys, cacheToken });
}

// ============================================================================
// PHASE 3 — GuidanceBridge: main-thread side of the guidance worker.
// Deliberately a near-duplicate of WorkerBridge's ready-queue pattern above
// (not a refactor to share code with it) — the two workers' lifecycles are
// independent by design: guidance can boot, hydrate, and go 'ready' on its
// own schedule regardless of where physics is in its own boot, and nothing
// here should make that appear coupled.
// ============================================================================
// ---------------------------------------------------------------------------
// Pending-request registry — correlates an outgoing get/setGuideConfig to
// its eventual response. Every request gets a monotonic integer id; the
// worker echoes it back; the matching Promise is resolved here.
//
// Promise rejection policy: reject on worker-reported failure OR on
// timeout. Timeout exists because a worker crash mid-request would
// otherwise leave the Promise pending forever, hanging any UI that
// awaits it.
// ---------------------------------------------------------------------------
const _GUIDE_CONFIG_REQ_TIMEOUT_MS = 4000;
let _guideConfigReqId = 0;
const _guideConfigPending = new Map();

function _issueGuideConfigRequest(msg) {
  return new Promise((resolve, reject) => {
    if (!GuidanceBridge.worker) { reject(new Error('guidance worker not created')); return; }
    const reqId = ++_guideConfigReqId;
    const timer = setTimeout(() => {
      _guideConfigPending.delete(reqId);
      reject(new Error('guide config request timed out'));
    }, _GUIDE_CONFIG_REQ_TIMEOUT_MS);
    _guideConfigPending.set(reqId, { resolve, reject, timer });
    GuidanceBridge.send({ ...msg, reqId });
  });
}

function _resolveGuideConfigRequest(reqId, payload) {
  const entry = _guideConfigPending.get(reqId);
  if (!entry) return;
  clearTimeout(entry.timer);
  _guideConfigPending.delete(reqId);
  entry.resolve(payload);
}

const GuidanceBridge = {
  worker: null,
  ready: false,
  readyCallbacks: [],
  pendingMessages: [],
  
  init() {
    const _wBuildStampWB2 = (typeof window !== 'undefined' && window.__WORKER_BUILD_STAMP)
      || ('w_' + Date.now());
    try { if (typeof window !== 'undefined') window.__WORKER_BUILD_STAMP = _wBuildStampWB2; } catch(_e){}
    this.worker = new Worker('js/simJs/threads/guidance.worker.js?v=1794760395780' + _wBuildStampWB2);
    this.worker.onmessage = (e) => {
      const msg = e.data;
      if (msg.type === 'snapDbg') {
        window.__dbgShow('snap', msg.hist);
      } else if (msg.type === 'bootError') {
        console.error('[bridge] GUIDANCE WORKER BOOT FAILED:', msg.message);
        console.error('[bridge] stack:', msg.stack);
      } else if (msg.type === 'workerError') {
        console.error('[bridge] guidance worker runtime error:', msg.message, msg.stack);
      } else if (msg.type === 'guidanceState') {
        if (typeof FastForward !== 'undefined' && FastForward.onGuidanceState) {
          FastForward.onGuidanceState(msg.data);
        }
      } else if (msg.type === 'guideStatus') {
  // Global cache — recorder and any other main-thread script can
  // read the last-known guide status without re-plumbing
  // workerBridge callbacks. Without this, the numerical side would
  // need to duplicate the entire worker-message flow.
  window.__lastGuideStatus = msg.status;
  if (typeof onGuidanceStatus === 'function') onGuidanceStatus(msg.status);
} else if (msg.type === 'guideConfigResponse') {
        _resolveGuideConfigRequest(msg.reqId, {
          ok: !!msg.ok,
          values: msg.values || null,
        });
      } else if (msg.type === 'ready') {
        this.ready = true;
        const q = this.pendingMessages;
        this.pendingMessages = [];
        q.forEach(m => this.worker.postMessage(m.msg, m.transfer || []));
        this.readyCallbacks.forEach(cb => { try { cb(); } catch (err) { console.error(err); } });
        this.readyCallbacks = [];
      }
    };
    this.worker.onerror = (err) => console.error('Guidance worker error:', err);
    this.worker.postMessage({ type: 'hydrate' });
  },
  
  // Normal send — queued until worker signals ready. `transfer` (optional)
  // matches postMessage's own transfer-list argument, for the one-time
  // 'connectPhysicsPort' port handoff (see main.js).
  send(msg, transfer) {
    if (!this.worker) return;
    if (!this.ready) {
      this.pendingMessages.push({ msg, transfer });
      return;
    }
    this.worker.postMessage(msg, transfer || []);
  },
  
  onReady(cb) {
    if (this.ready) cb();
    else this.readyCallbacks.push(cb);
  },
  
  // -------------------------------------------------------------------------
  // Config API — Promise-based helpers. Callers await these:
  //
  //   const values = await GuidanceBridge.requestGuideConfig('leoInsertionV2');
  //   const ok     = await GuidanceBridge.setGuideConfig('leoInsertionV2', vals);
  //
  // requestGuideConfig resolves to a deep-cloned values object, or null
  // if the guide has no config API. setGuideConfig resolves to true/false.
  // Both reject on worker timeout.
  // -------------------------------------------------------------------------
  requestGuideConfig(name) {
    return _issueGuideConfigRequest({ type: 'getGuideConfig', name })
      .then(res => res.ok ? res.values : null);
  },
  setGuideConfig(name, values) {
    return _issueGuideConfigRequest({ type: 'setGuideConfig', name, values })
      .then(res => res.ok);
  },
};

// ---- Snapshot forwarding: throttled to ~20 Hz by wall clock. Called from
// applyStateSnapshot() below, which runs at full physics-tick rate — this
// function is what actually gates it down. Deliberately NOT reusing the
// render worker's hot-buffer machinery: guidance's snapshot needs to be a
// plain structured-clone object (imu.js's measure() reads/returns plain
// objects), not a Float64Array layout. Per-body projection is fuller than
// "trimmed" now implies (see Issue 1 below) — kept the same delivery
// mechanism, just a richer payload per tick.
let _lastGuidanceSnapshotAt = 0;
// 0 disables wall-clock throttling. Physics worker fires ~80 Hz on its
// own clock; forward every snapshot 1-to-1 so guidance ticks exactly
// track physics ticks. Any nonzero throttle here runs on the MAIN
// thread's wall clock, which is independent of the physics tick clock —
// the mismatch was duplicating and skipping snapshots (diagnostic
// showed roughly half of comparisons were 0-tick or 2-tick gaps rather
// than clean 1-tick ones).
const GUIDANCE_SNAPSHOT_INTERVAL_MS = 0;

// Filter to one forward per ACTUAL physics step. The physics worker
// posts a snapshot every workerLoop iteration, but an iteration may
// contain 0 physicsSteps (accumulator hasn't reached DT yet) or 2-3
// (catching up after a slow loop). Forwarding every loop iteration
// makes guidance tick at loop rate — sometimes with duplicate
// simTimes, sometimes collapsing multiple physicsSteps into one tick.
// Guidance's internal dt is always CONFIG.DT (1/80 s), so its
// numerical derivatives (dQ, rate integrations) computed against a
// collapsed or duplicated snapshot are wrong by 2-3×. Skipping
// forwards whose simTime hasn't advanced keeps the tick rate matched
// to actual physics steps — matching the fast-forward worker, which
// ticks guidance exactly once per physicsStep.
let _lastForwardedSimTime = -1;

function maybeForwardGuidanceSnapshot() {
  if (!GuidanceBridge.ready) return;
  if (state.simTime === _lastForwardedSimTime) return;
  _lastForwardedSimTime = state.simTime;
  const now = (typeof performance !== 'undefined') ? performance.now() : Date.now();
  if (GUIDANCE_SNAPSHOT_INTERVAL_MS > 0 &&
    now - _lastGuidanceSnapshotAt < GUIDANCE_SNAPSHOT_INTERVAL_MS) return;
  _lastGuidanceSnapshotAt = now;
  
  // isActive below reflects state.activeBodyIndex — the physics worker's
  // single source of truth — NOT the body's own `isActive` field. Derived
  // on purpose: the two are always equal in the current code, and if they
  // ever diverge, the index is authoritative. See Issue D in the Phase 3
  // fixes round-2 prompt.
  const bodies = state.bodies.map((b, i) => ({
  rx: b.rx, ry: b.ry, vx: b.vx, vy: b.vy, theta: b.theta, omega: b.omega,
  // IMU accelerometer — body-frame, proper (non-gravitational) accel
  ax: b.accelX || 0, ay: b.accelY || 0,
  Q_Pa: b.q_Pa || 0,
  _inheritPeaksFrom: b._inheritPeaksFrom,
  _inheritPeakQ: b._inheritPeakQ,
  // Body-own geometry + dry mass. Used by guidance's fallback path for
  // member-less bodies (fairing halves, ejected packages, released
  // payloads) — same numbers physics's own _bodyHeightOf/_bodyWidthOf/
  // currentGeometry fallback path reads.
  height: b.height,
  width: b.width,
  dryMass: b.dryMass,
  // Cryogenic tank level
  fuelMass: b.fuelMass,
  // Discrete status flags (set by physics on events)
  crashed: !!b.crashed,
  landed: !!b.landed,
  isActive: i === state.activeBodyIndex,
  isDiscarded: !!b.isDiscarded,
  settled: !!b.settled,
  emergencyEject: !!b.emergencyEject,
  payloadId: b.payloadId || null,
  payloadReleased: !!b.payloadReleased,
  // Needed by insertion block's DONE-phase payload monitor. Without this
  // the block never sees a payload body spawn, its payload-clear check
  // stays false forever, and the 120 s confirm timeout fires instead.
  payloadBody: b.payloadBody || null,
  members: b.members || [],
  // Per-member fuel — parallel array to members[]. Guidance's own
  // derivation.js reads this so its mass model matches physics's
  // per-tank distribution exactly (especially after separation, when
  // the stage's tank is no longer a proportional share of a lump).
  memberFuel: Array.isArray(b.memberFuel) ? b.memberFuel.slice() : [],
  // Landing gear position sensor
  legs: b.legs ? { deployed: !!b.legs.deployed, progress: b.legs.progress || 0 } : null,
  // Slosh — physically a nav-filter estimate derived from IMU residuals,
  // not a direct measurement; passed through clean for now.
  slosh: b.slosh ? { offset: b.slosh.offset || 0, velocity: b.slosh.velocity || 0 } : null,
  // Engine flow meter + gimbal LVDT (per engine)
  engines: (b.engines || []).map(e => ({
        id: e.id,
        angleDeg: e.angleDeg,
        x: e.x,
        y: e.y,
        isCenter: e.isCenter,
  gimbal: e.gimbal,
  Ve: e.Ve,
  maxMassFlowRate: e.maxMassFlowRate,
  massFlowRate: e.massFlowRate,
  currentF: e.currentF,
  gimbalDeg: e.gimbalDeg,
  targetGimbalDeg: e.targetGimbalDeg,
  targetGimbalRateDegS: e.targetGimbalRateDegS,
  // Gimbal accel model: actual rate state + pending alpha cmd + this engine's actuator limits.
  gimbalRateActDegS: e.gimbalRateActDegS,
  targetGimbalAccelDegS2: e.targetGimbalAccelDegS2,
  gimbalMaxDeg: e.gimbalMaxDeg,
  gimbalRateDegS: e.gimbalRateDegS,
  gimbalAccelDegS2: e.gimbalAccelDegS2,
  startupDurationS: e.startupDurationS,
  shutdownDurationS: e.shutdownDurationS,
})),
    rcsCmd: b.rcsCmd || null,
    rcsDuty: b.rcsDuty || null,
    gridFins: b.gridFins || null,
    pods: (typeof buildPodEntries === 'function') ? buildPodEntries(b) : [],
  }));
// Wind — from ground uplink (meteorological data), not an onboard
// sensor, but available to the rocket at every tick.
const windSnapshot = (typeof wind !== 'undefined') ? {
  enabled: !!wind.enabled,
  speed: wind.speed || 0,
  directionDeg: wind.directionDeg || 0,
} : { enabled: false, speed: 0, directionDeg: 0 };
GuidanceBridge.send({
  type: 'snapshot',
  data: {
    simTime: state.simTime,
    activeBodyIndex: state.activeBodyIndex,
    halted: !!state.halted,
    wind: windSnapshot,
    bodies,
  },
});
}

// ---- One-time handoff: give physics and guidance the two ends of a single
// MessageChannel so guidance can post commands straight to physics without
// main thread relaying every one (see physics_worker.js's 'connectGuidance'
// and guidance.worker.js's 'connectPhysicsPort' handlers). Called once both
// workers have signalled ready — see main.js.
function connectGuidanceToPhysics() {
  const channel = new MessageChannel();
  WorkerBridge.send({ type: 'connectGuidance' }, [channel.port1]);
  GuidanceBridge.send({ type: 'connectPhysicsPort' }, [channel.port2]);
}

// ---------------------------------------------------------------------------
// Guidance stack data — one-time handoff at boot.
//
// Raw ingredients only. The member records are sent as-is (functions
// stripped since they can't survive structured clone) and every hardware
// type those members reference is included, also as-is. Environment
// constants are snapshotted from CONFIG so guidance has everything it
// needs without importing config.js (which is not in its worker scope).
//
// Guidance derives everything itself from these — dry mass, COM, I,
// fuel distribution, slosh fractions — using its own reimplementation of
// the same formulas. Nothing is pre-computed on this side.
//
// Sent exactly once, right after guidance signals ready. The stack doesn't
// change mid-session; user must reload to switch stacks.
// ---------------------------------------------------------------------------
function _stripFns(obj) {
  return JSON.parse(JSON.stringify(obj, (k, v) => (typeof v === 'function' ? undefined : v)));
}

function _collectStackDataForGuidance() {
  const members = (typeof ACTIVE_STACK_MEMBERS !== 'undefined' && ACTIVE_STACK_MEMBERS) || [];
  const typeIds = new Set();
  members.forEach(m => {
    if (m.engineTypeId) typeIds.add(m.engineTypeId);
    if (m.recoveryTypeId && m.hasRecovery !== false) typeIds.add(m.recoveryTypeId);
    if (m.rcsTypeId) typeIds.add(m.rcsTypeId);
    if (m.bodyMetalTypeId) typeIds.add(m.bodyMetalTypeId);
    if (m.legsMetalTypeId) typeIds.add(m.legsMetalTypeId);
    if (m.payloadSpaceTypeId) typeIds.add(m.payloadSpaceTypeId);
    if (m.payloadSpaceMetalTypeId) typeIds.add(m.payloadSpaceMetalTypeId);
    if (m.fuel && m.fuel.typeId) typeIds.add(m.fuel.typeId);
    if (m.engineThrusters) {
      Object.keys(m.engineThrusters).forEach(gk => {
        const g = m.engineThrusters[gk];
        if (g && g.thrusterTypeId) typeIds.add(g.thrusterTypeId);
      });
    }
    if (m.rcsThruster && m.rcsThruster.thrusterTypeId) typeIds.add(m.rcsThruster.thrusterTypeId);
    if (m.payloadSpace && m.payloadSpace.typeId) typeIds.add(m.payloadSpace.typeId);
    if (m.payloadSpace && m.payloadSpace.metalTypeId) typeIds.add(m.payloadSpace.metalTypeId);
      if (m.chuteTypeId) typeIds.add(m.chuteTypeId);
  // Grid-fin hardware types — needed by derivation.js's inlined grid-fin
  // mass formula (it reads typeConstants + metal density from these).
  if (m.gridFinTypeId) typeIds.add(m.gridFinTypeId);
  if (m.gridFinMetalTypeId) typeIds.add(m.gridFinMetalTypeId);
  });
  const types = {};
  
  typeIds.forEach(id => {
    if (typeof getComponentType !== 'function') return;
    const t = getComponentType(id);
    if (t) types[id] = _stripFns(t);
  });
  
  // Pre-resolve every per-member derived value that derivation.js needs
// but cannot reach: leg geometry + one-leg volume live inside a type's
// frame.hingeGeometry()/structuralVolume() FUNCTIONS (stripped on the
// structured clone into the guidance worker), and the grid-fin total
// mass lives in fleet.js's computeGridFinMass(). Shipping the resolved
// numbers once at handoff keeps guidance's mass model locked to physics
// without needing a second inlined reimplementation that could drift.
const memberDerived = {};
members.forEach(m => {
  if (!m || !m.id) return;
  const out = {};
  
  // Legs — resolve via the type's own functions, at THIS record's
  // own tank dimensions (matching massProps.js's tankH/tankW inputs).
  if (m.hasRecovery !== false && m.recoveryTypeId &&
    typeof getComponentType === 'function') {
    const rt = getComponentType(m.recoveryTypeId);
    if (rt && rt.capabilities && rt.capabilities.deploysOnVehicle &&
      rt.frame && typeof rt.frame.hingeGeometry === 'function' &&
      typeof rt.frame.structuralVolume === 'function') {
      const legH = (m.fuel && Number.isFinite(m.fuel.tankHeight)) ?
        m.fuel.tankHeight :
        (Number.isFinite(m.height) ? m.height : 0);
      const legW = (m.fuel && Number.isFinite(m.fuel.tankWidth)) ?
        m.fuel.tankWidth :
        (Number.isFinite(m.width) ? m.width : 0);
      const geo = rt.frame.hingeGeometry(legH);
      const oneLegVolume = rt.frame.structuralVolume(legH, legW);
      if (geo && Number.isFinite(geo.hingeY) &&
        Number.isFinite(geo.legLength) &&
        Number.isFinite(geo.maxSweepRad) &&
        Number.isFinite(oneLegVolume)) {
        out.legs = {
          hingeY: geo.hingeY,
          legLength: geo.legLength,
          maxSweepRad: geo.maxSweepRad,
          legCount: rt.frame.legCount || 4,
          oneLegVolume,
        };
      }
    }
  }
  
  // Grid fins — total mass from fleet.js's own computeGridFinMass.
  if (m.hasGridFins && typeof computeGridFinMass === 'function') {
    const gf = computeGridFinMass(m);
    if (gf && Number.isFinite(gf.totalMass) && Number.isFinite(gf.perFinMass)) {
      out.gridFins = {
        totalMass: gf.totalMass,
        perFinMass: gf.perFinMass,
        finCount: gf.finCount,
      };
    }
  }
  
  memberDerived[m.id] = out;
});
  
  // Stack payload mass — guidance needs it to include cargo in its own
  // COM computation once the fairing is on.
  let stackPayloadMass = 0;
  if (typeof getActiveStack === 'function' && typeof getPayload === 'function') {
    const stk = getActiveStack();
    if (stk && stk.payloadId) {
      const pl = getPayload(stk.payloadId);
      if (pl && Number.isFinite(pl.mass)) stackPayloadMass = pl.mass;
    }
  }
  
  // Active stack's frozen derived values (interstage sizing, etc.) —
// guidance's derivation.js reads these instead of recomputing, so its
// mass props stay in lockstep with physics whether the stack is
// attached, separating, or fully detached.
const activeStk = (typeof getActiveStack === 'function') ? getActiveStack() : null;
const derived = (activeStk && activeStk.derived) ? activeStk.derived : null;

return {
  members: members.map(_stripFns),
  types,
  memberDerived,
  stackPayloadMass,
  derived,
  env: {
      EARTH_RADIUS: CONFIG.EARTH_RADIUS,
      GM_EARTH: CONFIG.GM_EARTH,
      EARTH_OMEGA: CONFIG.EARTH_OMEGA,
          LAUNCH_SITE_ALTITUDE: CONFIG.LAUNCH_SITE_ALTITUDE,
    LAUNCH_SITE_ANGLE_0: CONFIG.LAUNCH_SITE_ANGLE_0,
    G0: (typeof G0 !== 'undefined') ? G0 : 9.80665,
    // Resting-area midpoint (degrees west of launch meridian) — used by
    // the suicide-burn impact predictor. Passed as a derived scalar so
    // guidance doesn't need CONFIG (its scope doesn't have it). Single
    // source of truth stays CONFIG.REMOTE_AREA_WEST_*.
    REMOTE_AREA_MID_WEST_DEG:
    ((CONFIG.REMOTE_AREA_WEST_START_DEG || 0) + (CONFIG.REMOTE_AREA_WEST_END_DEG || 0)) / 2,
    REMOTE_AREA_WEST_START_DEG: CONFIG.REMOTE_AREA_WEST_START_DEG || 0,
    REMOTE_AREA_WEST_END_DEG: CONFIG.REMOTE_AREA_WEST_END_DEG || 0,
    LANDING_PADS: CONFIG.LANDING_PADS || [],
    // Payload eject kick — physical hardware spec, read by CIRCULARIZE
    // for cutoff pre-compensation. Same number physics.js applies.
    PAYLOAD_EJECT_KICK_MPS: CONFIG.PAYLOAD_EJECT_KICK_MPS,
    // Prograde offset from stage base to payload spawn. At deploy time (post-
    // separation, post-fairing-split) the active body is the STAGE alone, so
    // physics.js's active.members = [stage] and totalH = stage.height.
    // Return the STAGE member's height only (not the full stack — that's
    // ~58m and would predict payload vr_pay ~5x too large). Used by
    // COAST_HOLD_2 to detect payload-frame apex vs stage-frame apex.
    PAYLOAD_DEPLOY_OFFSET_M: (function () {
      const members = (typeof ACTIVE_STACK_MEMBERS !== 'undefined' && ACTIVE_STACK_MEMBERS) || [];
      for (let i = 0; i < members.length; i++) {
        const m = members[i];
        if (m && m.stageRole === 'stage' && Number.isFinite(m.height)) return m.height;
      }
      return 0;
    })(),
    SEA_LEVEL_DENSITY: CONFIG.SEA_LEVEL_DENSITY,
    SCALE_HEIGHT: CONFIG.SCALE_HEIGHT,
    DRAG_CD: CONFIG.DRAG_CD,
    DRAG_CD_FREE_MOLECULAR: CONFIG.DRAG_CD_FREE_MOLECULAR,
    DRAG_FM_ALT_START_M: CONFIG.DRAG_FM_ALT_START_M,
    DRAG_FM_ALT_FULL_M: CONFIG.DRAG_FM_ALT_FULL_M,
    // Physics tick period. Needed by guidance to predict next-tick
    // state (position/velocity/attitude extrapolation).
    DT: CONFIG.DT,
    // Gimbal envelope: guidance now reads gimbalMaxDeg / gimbalRateDegS / gimbalAccelDegS2
    // from each engine in the snapshot (thruster-type properties). These two env keys are
    // legacy (booster-params values), no longer read by guidance-blocks.js.
    GIMBAL_MAX_DEG: CONFIG.GIMBAL_MAX_DEG,
    GIMBAL_RATE_DEG_S: CONFIG.GIMBAL_RATE_DEG_S,
  },
  };
}

function sendStackDataToGuidance() {
  const data = _collectStackDataForGuidance();
  GuidanceBridge.send({ type: 'stackData', data });
}



// ============================================================================
// ASDS bridge — dedicated-worker message handler for physics.worker.js
// ============================================================================
// Physics worker (dispatchCommand 'addLandingPad'/'moveLandingPad') echoes
// the pad back to main via self.postMessage. Dedicated-worker posts NEVER
// reach window.addEventListener — they arrive at WorkerBridge.worker's
// message handler. We attach a PARALLEL listener so we don't disturb
// the existing handler.
// ============================================================================
(function _installASDSBridge() {
  var ASDS_HANDLER_INSTALLED = true;
  function _handleASDSMessage(e) {
    var m = e && e.data;
    if (!m || typeof m !== 'object') return;
    if (m.type !== 'addLandingPad' && m.type !== 'moveLandingPad') return;
    var pad = m.pad;
    if (!pad || typeof pad !== 'object' || !pad.id) return;

try {
      if (!CONFIG.LANDING_PADS) CONFIG.LANDING_PADS = [];

      var idx = -1;
      for (var i = 0; i < CONFIG.LANDING_PADS.length; i++) {
        if (CONFIG.LANDING_PADS[i].id === pad.id) { idx = i; break; }
      }

      if (m.type === 'addLandingPad') {
        if (idx < 0) {
          CONFIG.LANDING_PADS.push(pad);
          console.log('[main] addLandingPad from physics worker:', pad.id,
            '@', (pad.arcOffsetM / 1000).toFixed(1), 'km');
        } else {
          CONFIG.LANDING_PADS[idx].arcOffsetM = pad.arcOffsetM;
        }
      } else {
        if (idx >= 0) {
          CONFIG.LANDING_PADS[idx].arcOffsetM = pad.arcOffsetM;
          console.log('[main] moveLandingPad from physics worker:', pad.id,
            '->', (pad.arcOffsetM / 1000).toFixed(1), 'km');
        }
      }

      if (typeof window !== 'undefined' && window._renderWorker) {
        window._renderWorker.postMessage({ type: m.type, pad: pad });
      }
      if (typeof refreshFollowBodySelect === 'function') refreshFollowBodySelect();
      if (typeof forceRenderResync === 'function') forceRenderResync();
      
      // Toast for guidance path — deployASDS wrapper only fires when called
      // directly on main thread. Guidance goes worker→bridge→main, bypassing
      // the wrapper. Fire toast explicitly here.
      if (m.type === 'addLandingPad' && typeof window !== 'undefined' &&
          typeof window.showASDSToast === 'function') {
        try {
          window.showASDSToast('\u{1F6F3} ' + (pad.name || pad.id) +
            ' @ ' + (pad.arcOffsetM / 1000).toFixed(1) + ' km (guidance)', true);
        } catch (e) {}
      }
    } catch (err) {
      console.error('[main] ASDS bridge error:', err);
    }
  }

  function _tryInstall() {
    if (typeof WorkerBridge !== 'undefined' && WorkerBridge.worker &&
        typeof WorkerBridge.worker.addEventListener === 'function') {
      WorkerBridge.worker.addEventListener('message', _handleASDSMessage);
      console.log('[main] ASDS bridge installed on physics worker');
      return true;
    }
    return false;
  }

  if (_tryInstall()) return;

  if (typeof WorkerBridge !== 'undefined' && typeof WorkerBridge.onReady === 'function') {
    WorkerBridge.onReady(function () {
      if (!_tryInstall()) {
        var tries = 0;
        var iv = setInterval(function () {
          if (_tryInstall() || ++tries > 50) clearInterval(iv);
        }, 100);
      }
    });
  }
})();
