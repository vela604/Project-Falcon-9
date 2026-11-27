'use strict';
const assert = require('node:assert/strict');
const P = require('./apply-w1-integration.js');
let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('PASS ' + name); }

check('W1-INT.1 simulation page inserts main dependencies in validated order', () => {
  const source = '  <script src="js/simJs/core/stateBuffer.js"></script>\n  \n  <!-- 3. Worker bridge — after physics.js so `state` exists -->';
  const out = P.patchSimulationHtml(source);
  const names = ['assemblyIdentity.js','assemblyRuntimeV2.js','assemblyRuntimeStateBufferV2.js','assemblyRuntimeTransportV2.js','assemblyRuntimeFastForwardGateV2.js','assemblyRuntimeEpochStoreV2.js','assemblyRuntimeWorkerBootstrapV2.js'];
  let last = -1;
  for (const name of names) { const at = out.indexOf(name); assert.ok(at > last, name); last = at; }
  assert.ok(out.indexOf('assemblyRuntimeWorkerBootstrapV2.js') < out.indexOf('Worker bridge'));
});

check('W1-INT.2 physics hydration carries assembly design key and cache token', () => {
  const source = [
    "  'rocketSim.payloadSplitDone.v1',\n];",
    "  WorkerBridge.sendImmediate({ type: 'hydrate', keys });",
    "} else if (msg.type === 'fullStateError') {\n  console.error('[bridge] captureFullState failed:', msg.message);",
    "} else if (msg.type === 'ready') {\n        if (msg.data) applyStateSnapshot(msg.data);",
  ].join('\n');
  const out = P.patchWorkerBridge(source);
  assert.ok(out.includes("'rocketSim.assemblies.v1'"));
  assert.ok(out.includes('cacheToken }'));
  assert.ok(out.includes("msg.type === 'heavyEpochLeaseAck'"));
  assert.ok(out.includes('observePhysicsReady(msg.heavyRoleStatus'));
});

check('W1-INT.3 main coordinator starts independently and observes render capability', () => {
  const source = [
    'function bootstrap() {\n  // Worker ko pehle spawn karo aur hydrate karo.\n  WorkerBridge.init();',
    "    renderWorker.onmessage = (e) => {\n    const msg = e.data;\n    if (msg.type === 'dbg-bodies' || msg.type === 'dbg-bodies-error') {",
    "    renderWorker.postMessage({ type: 'hydrate', keys: hydrateKeys });",
  ].join('\n');
  const out = P.patchMainJs(source);
  assert.ok(out.includes('function initialiseHeavyW1Coordinator()'));
  assert.ok(out.indexOf('initialiseHeavyW1Coordinator();') < out.indexOf('WorkerBridge.init();'));
  assert.ok(out.includes('observeRenderReady(msg.heavyRoleStatus'));
  assert.ok(out.includes('cacheToken: heavyCacheToken'));
  assert.ok(out.includes('allocateWorkerEpoch()'));
});

check('W1-INT.4 physics role imports are nested and do not replace legacy boot failure', () => {
  const source = [
    'let bootstrapped = false;\nlet running = false;',
    '// ---- Message handler ----\n',
    '      );\n\n      bootstrapped = true;',
    "      self.postMessage({ type: 'ready', data: snap }, [bootHotBuf.buffer]);",
    '  if (!bootstrapped) return; // ignore anything before hydration\n\n  // ---- PHASE 3: guidance worker connects here once, right after its own',
  ].join('\n');
  const out = P.patchPhysicsWorker(source);
  assert.ok(out.includes("role: 'physics'"));
  assert.ok(out.includes('Heavy W1 unavailable; continuing legacy F9 boot.'));
  assert.ok(out.includes('heavyRoleStatus: heavyW1RoleStatus'));
  assert.ok(out.includes("msg.type === 'installHeavyEpochLease'"));
  assert.ok(out.includes('globalThis.__ASSEMBLY_RUNTIME_EPOCH_LEASE__'));
});

check('W1-INT.5 render receiver has isolated optional import and explicit role-ready status', () => {
  const source = [
    ');\n    \n    initCanvas = function() {};',
    "    self.postMessage({ type: 'ready' });",
  ].join('\n');
  const out = P.patchRenderWorker(source);
  assert.ok(out.includes("role: 'render'"));
  assert.ok(out.includes('continuing legacy rendering'));
  assert.ok(out.includes("type: 'ready', heavyRoleStatus"));
});

check('W1-INT.6 Fast Forward imports only its W5 role plan with the same cache token', () => {
  const source = "  '../guidance/guidance.js?v=20241117-29'\n);\n    // [FF-BOOT]";
  const out = P.patchFastForwardWorker(source);
  assert.ok(out.includes("role: 'fastForward'"));
  assert.ok(out.includes('Fast Forward is a separate legacy physics copy'));
  assert.ok(!out.includes("role: 'physics'"));
});

check('W1-INT.7 controller passes the shared cache token to its isolated FF worker', () => {
  const source = "      type: 'run',\n      storageKeys: buildStorageKeys(),";
  const out = P.patchFastForwardController(source);
  assert.ok(out.includes('cacheToken: _wBuildStampFF'));
});

console.log('\n' + passed + ' W1 integration patcher fixture tests passed');
