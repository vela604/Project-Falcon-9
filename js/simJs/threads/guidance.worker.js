// ============================================================================
// guidance.worker.js — Phase 3: guidance's own thread.
//
// Deliberately minimal import graph — this is the actual enforcement of
// "guidance cannot see physics internals", not a convention. See the
// importScripts list below: config.js, fleet.js, componentLibrary.js,
// physics.js, stateBuffer.js are never listed, so getComponentType()/
// CONFIG/state simply don't exist in this scope. A future guidance.js
// that accidentally references any of them throws a ReferenceError on the
// very first tick, immediately and loudly, rather than silently working
// because someone left an import in "just in case".
// ============================================================================

self.addEventListener('error', (e) => {
  self.postMessage({
    type: 'workerError',
    message: e.message,
    filename: e.filename,
    lineno: e.lineno,
    stack: e.error && e.error.stack,
  });
});

self.addEventListener('unhandledrejection', (e) => {
  self.postMessage({
    type: 'workerError',
    message: 'Unhandled rejection: ' + (e.reason && e.reason.message || e.reason),
    stack: e.reason && e.reason.stack,
  });
});

// [LATENCY TEST] variables
let _curSimT = 0, _lastSnapT = null, _gapHist = {}, _snapN = 0;

let bootstrapped = false;

// The physics MessagePort — set once, when main thread transfers it (see
// 'connectPhysicsPort' below). Guidance.send() calls post straight down
// this port to the physics worker's dispatchCommand(); main thread is not
// in that path at all once this is wired.
let physicsPort = null;

// Throttle for status pushes back to main thread — one message every N
// snapshots (snapshots arrive at ~20 Hz, so N=10 → 2 Hz UI updates).
let _statusPushCounter = 0;
const _STATUS_PUSH_EVERY = 10;

self.onmessage = (e) => {
  const msg = e.data;
  
  // ---- Boot: hydrate + importScripts, same pattern as the other three
  // workers (physics/render/trajectory), for consistency — even though
  // guidance genuinely needs none of the localStorage-sourced keys those
  // other workers hydrate with. Keeping the same handshake shape means
  // main thread's worker-boot code doesn't need a special case for this
  // one worker. ----
  if (msg.type === 'hydrate' && !bootstrapped) {
    try {
      // Deliberately minimal — see file header. workerShims.js is the
      // localStorage stub (unused by imu.js/guidance.js today, but kept
      // for parity with physics/render workers and in case Phase 4 needs
      // it); imu.js and guidance.js are the only real content.
      importScripts(
  'workerShims.js?v=1794763797933',
  '../guidance/imu.js?v=1794763797933',
  '../guidance/derivation.js?v=1794763797933',
  '../guidance/guidercs.js?v=1794763797933',
  '../guidance/guidance-blocks.js?v=1794763797933',
  '../guidance/guidance-debrief.js?v=dbf6',
  '../guidance/guidance.js?v=dbf6'
);
      bootstrapped = true;
      self.postMessage({ type: 'ready' });
    } catch (err) {
      self.postMessage({ type: 'bootError', message: String(err), stack: err && err.stack });
    }
    return;
  }
  
  if (!bootstrapped) return; // ignore anything before hydration
  
  switch (msg.type) {
    // Main thread hands over one end of a MessageChannel whose other end
    // it already gave to the physics worker (see workerBridge.js). From
    // this point on, Guidance.send() reaches physics directly — main
    // thread does not mediate guidance's outbound commands, only inbound
    // snapshots/toggle (see spec's message-flow diagram).
    case 'connectPhysicsPort': {
      physicsPort = e.ports && e.ports[0];
      if (physicsPort && typeof Guidance !== 'undefined') {
        // [LATENCY TEST] stamp each command with the sim time of the snapshot that produced it
        Guidance.init((cmd) => { cmd._st = _curSimT; physicsPort.postMessage(cmd); });
      }
      break;
    }
    
    // Forwarded copy of the physics snapshot (structured clone — mutating
// it affects only this worker's copy, physics is untouched by
// construction). measure()'s identity-vs-noise branch happens inside
// Guidance.onSnapshot -> imu.js's global measure().
case 'snapshot': {
  if (typeof Guidance === 'undefined') break;
  // [LATENCY TEST] count gaps between consecutive snapshots (in ticks). 1 = normal.
  {
    const T = msg.data.simTime;
    if (_lastSnapT !== null) {
      const gap = Math.round((T - _lastSnapT) * 80);
      _gapHist[gap] = (_gapHist[gap] || 0) + 1;
    }
    _lastSnapT = T;
    _curSimT = T;
    if (++_snapN % 400 === 0) self.postMessage({ type: 'snapDbg', hist: _gapHist });
  }
  Guidance.onSnapshot(msg.data);
  
  // Sync ack — the physics worker is paused waiting for us. Sent AFTER
  // onSnapshot (which is where all commands go out via Guidance.send) so
  // MessageChannel FIFO ordering guarantees physics receives commands
  // BEFORE the ack, and can step with them already applied.
  if (physicsPort) {
    physicsPort.postMessage({ type: '__guidanceReady' });
  }
  
  // Throttled status push so main thread's right toolbar can show
  // live testGuide stats without spamming messages every tick.
  _statusPushCounter++;
  if (_statusPushCounter >= _STATUS_PUSH_EVERY) {
    _statusPushCounter = 0;
    self.postMessage({ type: 'guideStatus', status: Guidance.getGuideStatus() });
  }
  break;
}

// Guidance command channel — main thread's right toolbar drives this.
//   action: 'start' | 'stop'
//   guideName: name of the guide to start (ignored for 'stop')
case 'guidanceCommand': {
  if (typeof Guidance === 'undefined') break;
  switch (msg.action) {
    case 'start':
      Guidance.startGuide(msg.guideName);
      break;
    case 'stop':
      Guidance.stopGuide();
      break;
  }
  // Immediate status ack so the UI reflects the transition without
  // waiting for the next throttled push.
  self.postMessage({ type: 'guideStatus', status: Guidance.getGuideStatus() });
  break;
}
    
    // The only message main thread sends besides snapshots — the IMU
// toggle. Physics worker and render worker never see this at all.
// The only message main thread sends besides snapshots — the IMU
// toggle. Physics worker and render worker never see this at all.
case 'setImuEnabled': {
  if (typeof Guidance !== 'undefined') Guidance.setImuEnabled(!!msg.enabled);
  break;
}

// Fast-forward support — main thread asks for a full copy of every
// guide's state, or hands one back after its FF run completes.
case 'captureGuidanceState': {
  if (typeof Guidance !== 'undefined' && Guidance.exportGuideState) {
    self.postMessage({ type: 'guidanceState', data: Guidance.exportGuideState() });
  }
  break;
}
case 'replaceGuidanceState': {
  if (typeof Guidance !== 'undefined' && Guidance.importGuideState) {
    Guidance.importGuideState(msg.data);
  }
  break;
}

// One-time boot handoff: raw member records + resolved hardware types
// + environment constants. See workerBridge.js's
// sendStackDataToGuidance() for what's inside and why.
case 'stackData': {
  if (typeof Derivation !== 'undefined') Derivation.setStackData(msg.data);
  break;
}

// Guide config API passthroughs. The main thread can't reach the
// module-scope config objects in guidance.js, so it asks here. Every
// request carries a reqId that's echoed back so the main-thread
// bridge can correlate the reply to its pending Promise.
//
//   in  { type:'getGuideConfig', reqId, name }
//   out { type:'guideConfigResponse', reqId, ok, values|null }
//
//   in  { type:'setGuideConfig', reqId, name, values }
//   out { type:'guideConfigResponse', reqId, ok }
case 'getGuideConfig': {
  let values = null, ok = false;
  if (typeof Guidance !== 'undefined' && Guidance.getGuideConfig) {
    try {
      values = Guidance.getGuideConfig(msg.name);
      ok = values !== null;
    } catch (e) {
      console.error('[guidance worker] getGuideConfig failed', e);
    }
  }
  self.postMessage({
    type: 'guideConfigResponse',
    reqId: msg.reqId,
    ok,
    values,
  });
  break;
}
case 'setGuideConfig': {
  let ok = false;
  if (typeof Guidance !== 'undefined' && Guidance.applyGuideConfig) {
    try {
      ok = !!Guidance.applyGuideConfig(msg.name, msg.values);
    } catch (e) {
      console.error('[guidance worker] setGuideConfig failed', e);
    }
  }
  self.postMessage({
    type: 'guideConfigResponse',
    reqId: msg.reqId,
    ok,
  });
  break;
}


  }
};