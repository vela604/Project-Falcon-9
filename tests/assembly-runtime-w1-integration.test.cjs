'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');
let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('PASS ' + name); }

const html = read('simulation.html');
const main = read('js/simJs/main.js');
const bridge = read('js/simJs/threads/workerBridge.js');
const physics = read('js/simJs/threads/physics.worker.js');
const render = read('js/simJs/threads/render.worker.js');
const ff = read('js/simJs/threads/fastforward.worker.js');
const ffController = read('js/simJs/view/fastForward.js');
const guidance = read('js/simJs/threads/guidance.worker.js');

check('W1-LIVE.1 main script dependencies load after legacy stateBuffer and before workerBridge', () => {
  const stateBufferAt = html.indexOf('js/simJs/core/stateBuffer.js');
  const p1At = html.indexOf('js/simJs/core/assemblyIdentity.js');
  const p2At = html.indexOf('js/simJs/core/assemblyRuntimeV2.js');
  const p3At = html.indexOf('js/simJs/core/assemblyRuntimeStateBufferV2.js');
  const w3At = html.indexOf('js/simJs/core/assemblyRuntimeTransportV2.js');
  const w5At = html.indexOf('js/simJs/core/assemblyRuntimeFastForwardGateV2.js');
  const epochAt = html.indexOf('js/simJs/core/assemblyRuntimeEpochStoreV2.js');
  const w1At = html.indexOf('js/simJs/core/assemblyRuntimeWorkerBootstrapV2.js');
  const bridgeAt = html.indexOf('js/simJs/threads/workerBridge.js');
  assert.ok(stateBufferAt >= 0 && stateBufferAt < p1At);
  assert.ok(p1At < p2At && p2At < p3At && p3At < w3At && w3At < w5At && w5At < epochAt && epochAt < w1At && w1At < bridgeAt);
});

check('W1-LIVE.2 main validates its role and starts async epoch allocation without awaiting F9 boot', () => {
  assert.ok(main.includes('function initialiseHeavyW1Coordinator()'));
  assert.ok(main.includes("validateRoleEnvironment({ role: 'main', root: globalThis })"));
  assert.ok(main.includes('allocateWorkerEpoch()'));
  const startAt = main.indexOf('initialiseHeavyW1Coordinator();', main.indexOf('function bootstrap()'));
  const workerAt = main.indexOf('WorkerBridge.init();', main.indexOf('function bootstrap()'));
  assert.ok(startAt >= 0 && startAt < workerAt);
  assert.equal(/async function bootstrap\s*\(/.test(main), false);
});

check('W1-LIVE.3 readiness coordinator requires all three realm roles and a committed epoch before delivery', () => {
  assert.ok(main.includes('observePhysicsReady(status)'));
  assert.ok(main.includes('observeRenderReady(status)'));
  assert.ok(main.includes('claimLeaseForDelivery()'));
  assert.ok(main.includes("type: 'installHeavyEpochLease'"));
  assert.ok(main.includes("type: 'installHeavyEpochLease', lease: claim.lease"));
});

check('W1-LIVE.4 physics hydration includes vehicle assembly definitions without changing existing keys', () => {
  assert.ok(bridge.includes("'rocketSim.assemblies.v1'"));
  assert.ok(bridge.includes('sendImmediate({ type: \'hydrate\', keys, cacheToken })'));
});

check('W1-LIVE.5 physics Heavy imports occur only after legacy hydrate/import and inside an optional guard', () => {
  const legacyImports = physics.indexOf("'../../componentLibrary.js");
  const optionalStage = physics.indexOf('// Optional Heavy W1 import/validation stage.');
  const legacyReady = physics.indexOf('bootstrapped = true;', optionalStage);
  assert.ok(legacyImports >= 0 && optionalStage > legacyImports && legacyReady > optionalStage);
  assert.ok(physics.includes("role: 'physics'"));
  assert.ok(physics.includes('Heavy W1 unavailable; continuing legacy F9 boot.'));
});

check('W1-LIVE.6 physics ready remains a legacy ready message with an additional role attestation', () => {
  assert.ok(physics.includes("type: 'ready', data: snap, heavyRoleStatus: heavyW1RoleStatus"));
  assert.ok(bridge.includes('observePhysicsReady(msg.heavyRoleStatus'));
  assert.ok(bridge.includes("msg.type === 'heavyEpochLeaseAck'"));
});

check('W1-LIVE.7 physics accepts one immutable epoch lease and rejects conflicting replacement', () => {
  assert.ok(physics.includes("msg.type === 'installHeavyEpochLease'"));
  assert.ok(physics.includes('Object.freeze({'));
  assert.ok(physics.includes('globalThis.__ASSEMBLY_RUNTIME_EPOCH_LEASE__ = heavyEpochLease'));
  assert.ok(physics.includes('A different epoch lease was already fixed for this worker lifetime.'));
});

check('W1-LIVE.8 render role imports remain optional and are reported with legacy ready', () => {
  assert.ok(render.includes("role: 'render'"));
  assert.ok(render.includes('continuing legacy rendering'));
  assert.ok(render.includes("type: 'ready', heavyRoleStatus"));
  assert.ok(main.includes('observeRenderReady(msg.heavyRoleStatus'));
});

check('W1-LIVE.9 Fast Forward worker gets W5-only role plan and shared cache token', () => {
  assert.ok(ff.includes("role: 'fastForward'"));
  assert.ok(ff.includes('loadRole({'));
  assert.ok(ff.includes('cacheToken: msg.cacheToken'));
  assert.ok(ffController.includes('cacheToken: _wBuildStampFF'));
  assert.equal(ff.includes("role: 'physics'"), false);
});

check('W1-LIVE.10 guidance worker remains Heavy-module isolated', () => {
  assert.equal(/assemblyRuntime|vehicleAssemblyGeometry|vehicleAssemblyMassProps/i.test(guidance), false);
});

check('W1-LIVE.11 legacy physics reset and F9 step loop are retained', () => {
  assert.ok(physics.includes('resetState(msg.alt || 0)'));
  assert.ok(physics.includes('resetState(0)'));
  assert.ok(physics.includes('physicsStep(CONFIG.DT)'));
  assert.ok(physics.includes("case 'separate':"));
});

check('W1-LIVE.12 Heavy epoch failure is not wired to legacy bootError or worker termination', () => {
  const optionalStage = physics.indexOf('// Optional Heavy W1 import/validation stage.');
  const nextLegacyReady = physics.indexOf('bootstrapped = true;', optionalStage);
  const stage = physics.slice(optionalStage, nextLegacyReady);
  assert.ok(stage.includes('catch (heavyError)'));
  assert.equal(stage.includes("type: 'bootError'"), false);
  assert.equal(stage.includes('throw heavyError'), false);
});

console.log('\n' + passed + ' W1 live-integration source checks passed');
