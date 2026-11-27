// ============================================================================
// render.worker.js — canvas rendering on its own thread.
//
// OPTIMIZATION #1 (Step 4): the main thread no longer clones the full
// bodies/engines object graph to this worker every tick. On a normal tick
// (no separation/fairing-split/payload-release this frame) it only sends a
// transferred Float64Array of hot numeric fields (`hotBuffer`), which we
// decode into the SAME body objects we already have (mutated in place —
// see stateBuffer.js). `bodies` only arrives, as a full clone, on the rare
// tick where the body count actually changed (a structural event) — that's
// the only time this worker needs new object shapes/engine lists/ids/flags.
// ============================================================================

if (typeof localStorage === 'undefined') {
  const _store = Object.create(null);
  globalThis.localStorage = {
    getItem: (k) => (k in _store ? _store[k] : null),
    setItem: (k, v) => { _store[k] = String(v); },
    removeItem: (k) => { delete _store[k]; },
    clear: () => { for (const k in _store) delete _store[k]; },
    key: (i) => Object.keys(_store)[i] ?? null,
    get length() { return Object.keys(_store).length; },
  };
}

if (typeof window === 'undefined') {
  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    devicePixelRatio: 1,
  };
}

let bootstrapped = false;
let renderLoopStarted = false;
let camera = null;
// Landing-pad follow: when camera.followPadId is set, we append a virtual
// "pad body" to state.bodies so render.js's existing followBodyIndex-based
// camera math picks it up. Position is Earth-fixed (rotates with planet),
// recomputed each tick.
let _virtualPadBody = null;
function _syncVirtualPad() {
  // Strip any previous virtual pad first.
  if (_virtualPadBody && state.bodies) {
    const vi = state.bodies.indexOf(_virtualPadBody);
    if (vi >= 0) state.bodies.splice(vi, 1);
  }
  if (!camera || !camera.followPadId || !state.bodies || !state.bodies.length) return;
  if (typeof landingPads !== 'function' || typeof landingPadWorldPosition !== 'function') return;
  const pad = landingPads().find(p => p.id === camera.followPadId);
  if (!pad) return;
  const pos = landingPadWorldPosition(pad, state.simTime);
  if (!_virtualPadBody) {
    _virtualPadBody = {
      id: '__pad__', members: [], engines: [], pods: [],
      gridFins: null, legs: null, chute: null,
      dryMass: 0, fuelMass: 0, height: 0, width: 0,
      isActive: false, isDiscarded: false,
      __isVirtualPad: true,
      rx: pos.x, ry: pos.y, vx: 0, vy: 0, theta: 0, omega: 0,
    };
  } else {
    _virtualPadBody.rx = pos.x;
    _virtualPadBody.ry = pos.y;
  }
  state.bodies.push(_virtualPadBody);
  camera.followBodyIndex = state.bodies.length - 1;
}

self.onmessage = (e) => {
  const msg = e.data;
  
  
  if (msg.type === 'hydrate' && !bootstrapped) {
    for (const k in msg.keys) {
      const v = msg.keys[k];
      if (v === null || v === undefined) localStorage.removeItem(k);
      else localStorage.setItem(k, v);
    }
    if (msg.type === 'szad-draw') {
  return;
}
    
    importScripts(
  '../../componentLibrary.js',
  '../../customDesign.js',
  '../../fleet.js',
  '../../config.js',
  '../../szadFont.js',
  '../core/massProps.js',
  '../core/environment.js',
  '../core/vehicle.js',
  '../core/rcs.js',
  '../core/physics.js',
  '../core/trajectoryMath.js',
  '../core/stateBuffer.js',
  '../view/rocketArt.js',
  '../view/predictedTrajectory.js',
  '../view/lighting.js',
  '../view/render.js'
);


    // Optional Heavy render-receiver validation. Legacy rendering remains ready
    // even when any Heavy-only module is unavailable.
    let heavyRoleStatus = { ok: false, errors: ['Heavy render role has not been validated.'] };
    try {
      const token = (typeof msg.cacheToken === 'string' && msg.cacheToken.length)
        ? '?v=' + encodeURIComponent(msg.cacheToken) : '';
      importScripts('../core/assemblyRuntimeWorkerBootstrapV2.js' + token);
      const loaded = globalThis.AssemblyRuntimeWorkerBootstrapV2.loadRole({
        role: 'render',
        root: globalThis,
        cacheToken: msg.cacheToken,
        loadScripts: (paths) => importScripts(...paths),
      });
      heavyRoleStatus = { ok: loaded.ok === true, errors: Array.isArray(loaded.errors) ? loaded.errors.slice() : ['W1 render role returned malformed status.'] };
    } catch (heavyError) {
      heavyRoleStatus = { ok: false, errors: ['W1 render-only imports or validation failed.'] };
      console.warn('[render.worker] Heavy render capability unavailable; continuing legacy rendering.', heavyError);
    }

    initCanvas = function() {};
    resizeCanvas = function() {};
    
    bootstrapped = true;
    self.postMessage({ type: 'ready', heavyRoleStatus });
    return;
  }
  
  if (!bootstrapped) return;
  
  switch (msg.type) {
    case 'init': {
      if (!msg.canvas) {
        console.error('[render.worker] no canvas in init');
        return;
      }
      canvas = msg.canvas;
      ctx = canvas.getContext('2d');
      canvas.width = msg.width;
      canvas.height = msg.height;
      
      if (!renderLoopStarted) {
        renderLoopStarted = true;
        let tickCount = 0;
        let lastCrashReport = 0;
        const tick = () => {
          tickCount++;
          try {
            renderFrame();
          } catch (err) {
            // A single bad frame — e.g. the transient state right after a
            // canvas resize, before the next camera/state message lands —
            // must NOT kill the loop. Previously we set renderLoopStarted
            // = false and returned, which silently froze rendering forever
            // the next time anything crashed. Instead, skip this frame and
            // retry on the next rAF; the state usually self-corrects.
            //
            // Errors are throttled to 2 per second so a persistent crash
            // doesn't flood the main console, but the loop stays alive and
            // can recover when the underlying issue resolves.
            const now = performance.now();
            if (now - lastCrashReport > 500) {
              lastCrashReport = now;
              self.postMessage({
                type: 'workerError',
                message: '[frame ' + tickCount + '] ' + err.message,
                stack: err.stack,
              });
            }
          }
          if (typeof requestAnimationFrame === 'function') requestAnimationFrame(tick);
          else setTimeout(tick, 16);
        };
        tick();
      }
      break;
    }
    case 'resize': {
      if (!canvas) return;
      const w = Math.max(1, msg.width | 0);
      const h = Math.max(1, msg.height | 0);
      if (w === canvas.width && h === canvas.height) return; // no-op
      canvas.width = w;
      canvas.height = h;
      break;
    }
    case 'state': {
  state.activeBodyIndex = msg.data.activeBodyIndex;
  state.simTime = msg.data.simTime;
  state.halted = msg.data.halted;
  // TEMP DIAGNOSTIC — remove after debugging. Routes the actual
  // bodies payload arriving in the render worker back to the main
  // thread console (worker console.log is a separate context).
  if (msg.data.bodies && typeof self !== 'undefined' && self.postMessage
      && !globalThis._dbgBodiesSent) {
    globalThis._dbgBodiesSent = true;
    try {
      const b0 = msg.data.bodies[0];
      const m0 = b0 && b0.members && b0.members[0];
      self.postMessage({ type: 'dbg-bodies',
        bodiesLen: msg.data.bodies.length,
        m0Name: m0 ? m0.name : 'no-m0',
        m0Locked: m0 ? m0.locked : 'no-m0',
        m0LockedType: m0 ? typeof m0.locked : 'no-m0',
        m0Role: m0 ? m0.stageRole : 'no-m0',
        m0Keys: m0 ? Object.keys(m0).slice(0, 25).join(',') : 'no-m0'
      });
    } catch (e) {
      self.postMessage({ type: 'dbg-bodies-error', msg: String(e) });
    }
  }
      // Trajectory is optional — null means "nothing new this tick, keep
      // the cache". But when the checkbox is off the worker deliberately
      // sends null AND clears its own copy; the render worker still shows
      // the last frame's cached one. Respect the toggle directly here so
      // hiding works instantly.
      if (msg.data.trajectory) state.trajectory = msg.data.trajectory;
      else if (!showTrajectory) state.trajectory = null; // ← ye add karo
      state.separationFlash = msg.data.separationFlash;
      // Strip virtual pad before hot-buffer decode (length-sensitive).
      if (_virtualPadBody && state.bodies) {
        const _vi = state.bodies.indexOf(_virtualPadBody);
        if (_vi >= 0) state.bodies.splice(_vi, 1);
      }
state.lastPayloadRelease = msg.data.lastPayloadRelease;
state.pusherPuff = msg.data.pusherPuff;
      
      if (msg.data.bodies) {
        // Structural sync — a body was added/removed this tick (separation,
        // fairing split, payload release) or this is the very first state
        // message. Full replace: new shapes/ids/engine lists/flags.
        state.bodies = msg.data.bodies;
      } else if (msg.data.hotBuffer && state.bodies && state.bodies.length) {
        const hotArr = new Float64Array(msg.data.hotBuffer);
        decodeHotState(hotArr, state.bodies);
        
       // RCS puff fix — apply the separately-sent rcsCmd/lastRcs onto the
// same body objects (mutate in place, matching decodeHotState's pattern).
// payloadOpenedAt rides along the same channel — it's not in the
// hot buffer either.
if (msg.data.rcsSync) {
  msg.data.rcsSync.forEach((rc, i) => {
    const b = state.bodies[i];
    if (!b) return;
    b.rcsCmd = rc.rcsCmd;
    b.lastRcs = rc.lastRcs;
    b.payloadOpenedAt = rc.payloadOpenedAt;
  });
}
        self.postMessage({ type: 'returnRenderHotBuffer', buffer: hotArr.buffer }, [hotArr.buffer]);
      }
      // else: hotBuffer arrived but we have no bodies yet to decode into
      // (shouldn't happen — the first-ever 'state' message always carries
      // `bodies`) — safely ignored rather than throwing.
      
      // Landing-pad follow: re-append virtual pad at end and point
      // camera.followBodyIndex at it (render.js uses its rx/ry as origin).
      _syncVirtualPad();
      break;
    }
    case 'lighting': {
      if (typeof SimLighting !== 'undefined') SimLighting.setState(msg.state);
      break;
    }
    case 'camera': {
      camera = msg.camera;
      // Strip old virtual pad and re-add if followPadId is set.
      _syncVirtualPad();
      break;
    }
    case 'toggles': {
      showGrid = msg.showGrid;
      showVectors = msg.showVectors;
      showTrajectory = msg.showTrajectory;
      trajectoryMode = msg.trajectoryMode;
      sloshEnabled = msg.sloshEnabled;
      if (msg.showTrail !== undefined) showTrail = !!msg.showTrail;
      break;
    }
    case 'trailToggle': {
      showTrail = !!msg.enabled;
      self.postMessage({ type: 'trailAck', enabled: showTrail });
      break;
    }
    case 'ffActive': {
      globalThis._ffActive = !!msg.enabled;
      break;
    }
    case 'trailReset': {
      if (typeof _clearAllTrails === 'function') _clearAllTrails();
      break;
    }
    case 'moveLandingPad': {
      const pads = (CONFIG.LANDING_PADS || []);
      const p = pads.find(function(x){ return x && x.id === msg.pad.id; });
      if (p) {
        // Full Object.assign — not just arcOffsetM. Ensures name, isASDS,
        // lengthM, radiusM, etc. all reflect the latest state.
        Object.assign(p, msg.pad);
        console.log('[render] moved pad: ' + msg.pad.id + ' @ ' + (msg.pad.arcOffsetM/1000).toFixed(1) + ' km');
      } else {
        // Pad missing — auto-heal by inserting
        if (!CONFIG.LANDING_PADS) CONFIG.LANDING_PADS = [];
        CONFIG.LANDING_PADS.push(msg.pad);
      }
      if (typeof _bustLandingPadsCache === 'function') _bustLandingPadsCache();
      break;
    }
    case 'addLandingPad': {
      if (!CONFIG.LANDING_PADS) CONFIG.LANDING_PADS = [];
      // Upsert by id — replace if exists, append if new. Prevents duplicates
      // when same message reaches worker multiple times (idempotent).
      const _ex = CONFIG.LANDING_PADS.find(function(p) { return p && p.id === msg.pad.id; });
      if (_ex) {
        Object.assign(_ex, msg.pad);
        console.log('[render] updated pad: ' + msg.pad.id + ' @ ' + (msg.pad.arcOffsetM/1000).toFixed(1) + ' km');
      } else {
        CONFIG.LANDING_PADS.push(msg.pad);
        console.log('[render] added landing pad: ' + msg.pad.id + ' @ ' + (msg.pad.arcOffsetM/1000).toFixed(1) + ' km');
      }
      if (typeof _bustLandingPadsCache === 'function') _bustLandingPadsCache();
      break;
    }
    case 'trailSample': {
      if (typeof _pushTrailSample === 'function') {
        _pushTrailSample(msg.key, msg.rx, msg.ry, msg.t, msg.vx, msg.vy);
      }
      break;
    }
  }
};