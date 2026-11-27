'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const file = path.resolve(__dirname, '..', 'js/simJs/core/assemblyRuntimeWorkerBootstrapV2.js');
const source = fs.readFileSync(file, 'utf8');
const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(source, sandbox, { filename: file });
const W1 = sandbox.AssemblyRuntimeWorkerBootstrapV2;
let passed = 0;
let failed = 0;
function check(name, fn) {
  try { fn(); passed++; console.log('PASS ' + name); }
  catch (error) { failed++; console.error('FAIL ' + name + ': ' + (error && error.stack || error)); }
}
function moduleSet(specs) {
  const root = {};
  for (const spec of specs) {
    const api = {};
    if (spec.phase !== null) api.PHASE = spec.phase;
    if (spec.schemaVersion !== null) api.SCHEMA_VERSION = spec.schemaVersion;
    for (const method of spec.methods) api[method] = function () {};
    root[spec.name] = Object.freeze(api);
  }
  return root;
}
const callbacks = Object.freeze(Object.fromEntries(
  ['validateVehicleAssembly', 'buildEnginesForRecord', 'memberMaxFuel', 'getComponentType'].map((name) => [name, function () {}])
));
const physicsRoot = moduleSet(W1.REQUIRED_MODULE_APIS);

check('W1.01 isolated module exports one frozen W1 API and frozen role contracts', () => {
  assert.equal(Object.isFrozen(W1), true);
  assert.equal(Object.isFrozen(W1.REQUIRED_ROOT_GLOBALS), true);
  assert.equal(Object.isFrozen(W1.REQUIRED_DESIGN_CALLBACKS), true);
  assert.equal(Object.isFrozen(W1.getImportPlan()), true);
  assert.deepEqual(Array.from(W1.ROLES), ['physics', 'main', 'render', 'fastForward', 'guidance']);
});
check('W1.02 physics worker import order is hydration-dependent and omits receiver-only W3', () => {
  const plan = W1.getImportPlan();
  assert.equal(plan.loadOnlyAfterHydration, true);
  assert.equal(plan.loadVehicleAssemblyDefinitionsAfterFleet, true);
  assert.equal(plan.allocateEpochAsynchronouslyAfterLegacyBoot, true);
  assert.equal(plan.epochAllocationMustNotGateF9, true);
  assert.equal(plan.physicsRoleImportAfterLegacyHydration, true);
  assert.equal(plan.physicsWorkerBootstrap, '../core/assemblyRuntimeWorkerBootstrapV2.js');
  assert.equal(plan.physicsWorker[0], '../../vehicleAssemblies.js');
  assert.ok(plan.physicsWorker.indexOf('../core/assemblyIdentity.js') < plan.physicsWorker.indexOf('../core/assemblyRuntimeV2.js'));
  assert.ok(plan.physicsWorker.indexOf('../core/assemblyRuntimeV2.js') < plan.physicsWorker.indexOf('../core/assemblyRuntimeStateBufferV2.js'));
  assert.equal(plan.physicsWorker.includes('../core/assemblyRuntimeTransportV2.js'), false);
});
check('W1.03 main thread imports mirror, transport, Fast Forward gate, and epoch allocator only', () => {
  const main = Array.from(W1.getImportPlan().mainThread);
  assert.deepEqual(main, [
    'js/simJs/core/assemblyIdentity.js',
    'js/simJs/core/assemblyRuntimeV2.js',
    'js/simJs/core/assemblyRuntimeStateBufferV2.js',
    'js/simJs/core/assemblyRuntimeTransportV2.js',
    'js/simJs/core/assemblyRuntimeFastForwardGateV2.js',
    'js/simJs/core/assemblyRuntimeEpochStoreV2.js',
  ]);
  assert.equal(main.some((value) => /WorkerOwner|Transitions|BodyCapacity|assemblyPropulsion|vehicleAssembly/.test(value)), false);
});
check('W1.04 render imports only identity, codec, and receiver transport', () => {
  assert.deepEqual(Array.from(W1.getImportPlan().renderWorker), [
    '../core/assemblyIdentity.js', '../core/assemblyRuntimeV2.js',
    '../core/assemblyRuntimeStateBufferV2.js', '../core/assemblyRuntimeTransportV2.js',
  ]);
});
check('W1.05 Fast Forward imports exactly W5 and guidance remains empty', () => {
  assert.deepEqual(Array.from(W1.getImportPlan().fastForwardWorker), ['../core/assemblyRuntimeFastForwardGateV2.js']);
  assert.deepEqual(Array.from(W1.getImportPlan().guidanceWorker), []);
});
check('W1.06 full physical worker module environment validates', () => {
  const result = W1.validateLoadedEnvironment({ root: physicsRoot, designCallbacks: callbacks });
  assert.equal(result.ok, true, result.errors.join(' | '));
});
check('W1.07 every required physics module is presence-checked', () => {
  for (const spec of W1.REQUIRED_MODULE_APIS) {
    const missing = { ...physicsRoot };
    delete missing[spec.name];
    const result = W1.validateLoadedEnvironment({ root: missing, designCallbacks: callbacks });
    assert.equal(result.ok, false, spec.name + ' missing was accepted');
    assert.ok(result.missingGlobals.includes(spec.name));
  }
});
check('W1.08 design callbacks are all required and typed', () => {
  for (const name of Object.keys(callbacks)) {
    const missing = { ...callbacks }; delete missing[name];
    assert.equal(W1.validateLoadedEnvironment({ root: physicsRoot, designCallbacks: missing }).ok, false);
    assert.equal(W1.validateLoadedEnvironment({ root: physicsRoot, designCallbacks: { ...callbacks, [name]: true } }).ok, false);
  }
});
check('W1.09 design dependency builder returns exact injected module and callback references', () => {
  const result = W1.buildDesignDependencies({ root: { ...physicsRoot, ...callbacks } });
  assert.equal(result.ok, true, result.errors.join(' | '));
  assert.equal(result.deps.identity, physicsRoot.AssemblyIdentity);
  assert.equal(result.deps.assemblyPropulsion, physicsRoot.AssemblyPropulsion);
  for (const name of Object.keys(callbacks)) assert.equal(result.deps[name], callbacks[name]);
});
check('W1.10 incompatible P1/P2 API versions fail closed', () => {
  const bad1 = { ...physicsRoot, AssemblyIdentity: Object.freeze({ PHASE: 'P0' }) };
  assert.equal(W1.validateLoadedEnvironment({ root: bad1, designCallbacks: callbacks }).ok, false);
  const bad2 = { ...physicsRoot, AssemblyRuntimeV2: Object.freeze({ PHASE: 'P2', SCHEMA_VERSION: 1 }) };
  assert.equal(W1.validateLoadedEnvironment({ root: bad2, designCallbacks: callbacks }).ok, false);
});
check('W1.11 accessors on validation input reject without getter execution', () => {
  let reads = 0;
  const input = { designCallbacks: callbacks };
  Object.defineProperty(input, 'root', { enumerable: true, get() { reads++; return physicsRoot; } });
  assert.equal(W1.validateLoadedEnvironment(input).ok, false);
  assert.equal(reads, 0);
});
check('W1.12 malformed inputs return structured failures without throwing', () => {
  for (const value of [null, undefined, 1, 'x', [], {}, { root: null, designCallbacks: callbacks }, { root: physicsRoot, designCallbacks: null }]) {
    assert.equal(W1.validateLoadedEnvironment(value).ok, false);
  }
  assert.equal(W1.buildDesignDependencies(null).ok, false);
});
check('W1.13 manifest remains declarative with no worker, DOM, storage, or epoch side effects', () => {
  assert.doesNotMatch(source, /\b(importScripts|localStorage|postMessage|Worker|document|makeInitialStamp|Date\.now|Math\.random)\s*\(/);
  assert.equal((source.match(/root\.AssemblyRuntimeWorkerBootstrapV2\s*=(?!=)/g) || []).length, 1);
});
check('W1.14 every physics module API is checked for own data-function exports', () => {
  for (const spec of W1.REQUIRED_MODULE_APIS) {
    for (const method of spec.methods) {
      const badModule = { ...physicsRoot[spec.name] };
      delete badModule[method];
      const badRoot = { ...physicsRoot, [spec.name]: Object.freeze(badModule) };
      const result = W1.validateLoadedEnvironment({ root: badRoot, designCallbacks: callbacks });
      assert.equal(result.ok, false, spec.name + '.' + method + ' missing was accepted');
      assert.ok(result.errors.some((error) => error.includes('[E_W1_MODULE_API]')));
    }
  }
});
check('W1.15 module API accessor properties reject without executing getters', () => {
  const badModule = { ...physicsRoot.AssemblyRuntimeV2 };
  delete badModule.buildAssemblyRuntimeV2;
  let reads = 0;
  Object.defineProperty(badModule, 'buildAssemblyRuntimeV2', { enumerable: true, get() { reads++; return function () {}; } });
  const badRoot = { ...physicsRoot, AssemblyRuntimeV2: Object.freeze(badModule) };
  assert.equal(W1.validateLoadedEnvironment({ root: badRoot, designCallbacks: callbacks }).ok, false);
  assert.equal(reads, 0);
});
check('W1.16 worker-global callback resolver returns data functions without executing accessors', () => {
  const scope = { ...physicsRoot, ...callbacks };
  const result = W1.resolveDesignCallbacks(scope);
  assert.equal(result.ok, true);
  for (const name of Object.keys(callbacks)) assert.equal(result.callbacks[name], callbacks[name]);
  const deps = W1.buildDesignDependencies({ root: scope });
  assert.equal(deps.ok, true, deps.errors.join(' | '));
});
check('W1.17 callback resolver rejects getter-backed bindings', () => {
  const scope = { ...physicsRoot, ...callbacks };
  let reads = 0;
  Object.defineProperty(scope, 'validateVehicleAssembly', { enumerable: true, get() { reads++; return function () {}; } });
  const result = W1.resolveDesignCallbacks(scope);
  assert.equal(result.ok, false);
  assert.ok(result.missingCallbacks.includes('validateVehicleAssembly'));
  assert.equal(reads, 0);
});
check('W1.18 codec dependency builder injects P1/P2 validators, not a worker owner', () => {
  const result = W1.buildCodecDependencies({ root: physicsRoot });
  assert.equal(result.ok, true, result.errors.join(' | '));
  assert.equal(result.deps.identity, physicsRoot.AssemblyIdentity);
  assert.equal(result.deps.runtimeV2, physicsRoot.AssemblyRuntimeV2);
  const bad = { ...physicsRoot, AssemblyRuntimeV2: Object.freeze({ PHASE: 'P2', SCHEMA_VERSION: 2 }) };
  assert.equal(W1.buildCodecDependencies({ root: bad }).ok, false);
});
check('W1.19 main role validates independently without physical callbacks or owner', () => {
  const result = W1.validateRoleEnvironment({ role: 'main', root: moduleSet(W1.MAIN_THREAD_MODULE_APIS) });
  assert.equal(result.ok, true, result.errors.join(' | '));
});
check('W1.20 render role validates its reduced receiver-only module set', () => {
  const result = W1.validateRoleEnvironment({ role: 'render', root: moduleSet(W1.RENDER_WORKER_MODULE_APIS) });
  assert.equal(result.ok, true, result.errors.join(' | '));
});
check('W1.21 Fast Forward role validates W5 alone', () => {
  const result = W1.validateRoleEnvironment({ role: 'fastForward', root: moduleSet(W1.FAST_FORWARD_WORKER_MODULE_APIS) });
  assert.equal(result.ok, true, result.errors.join(' | '));
});
check('W1.22 guidance role requires no Heavy APIs', () => {
  const result = W1.validateRoleEnvironment({ role: 'guidance', root: {} });
  assert.equal(result.ok, true, result.errors.join(' | '));
});
check('W1.23 each non-empty role rejects a missing module', () => {
  for (const role of ['physics', 'main', 'render', 'fastForward']) {
    const specs = W1.getModuleSpecsForRole(role);
    const result = W1.validateRoleEnvironment({ role, root: moduleSet(specs.slice(1)), designCallbacks: callbacks });
    assert.equal(result.ok, false, role + ' accepted a missing module');
    assert.ok(result.missingGlobals.length > 0);
  }
});
check('W1.24 main role rejects epoch-store schema mismatch and missing API method', () => {
  const root = moduleSet(W1.MAIN_THREAD_MODULE_APIS);
  root.AssemblyRuntimeEpochStoreV2 = Object.freeze({ ...root.AssemblyRuntimeEpochStoreV2, SCHEMA_VERSION: 2 });
  let result = W1.validateRoleEnvironment({ role: 'main', root });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes('[E_W1_MODULE_VERSION]')));
  const bad = moduleSet(W1.MAIN_THREAD_MODULE_APIS);
  const p1 = { ...bad.AssemblyIdentity }; delete p1.validateStamp;
  bad.AssemblyIdentity = Object.freeze(p1);
  result = W1.validateRoleEnvironment({ role: 'main', root: bad });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes('[E_W1_MODULE_API]')));
});
check('W1.25 accessor-backed module methods reject without running getters', () => {
  const root = moduleSet(W1.MAIN_THREAD_MODULE_APIS);
  const value = { ...root.AssemblyRuntimeEpochStoreV2 };
  delete value.createStore;
  let reads = 0;
  Object.defineProperty(value, 'createStore', { enumerable: true, get() { reads++; return function () {}; } });
  root.AssemblyRuntimeEpochStoreV2 = Object.freeze(value);
  const result = W1.validateRoleEnvironment({ role: 'main', root });
  assert.equal(result.ok, false);
  assert.equal(reads, 0);
});
check('W1.26 role validation rejects unknown roles, accessors, and malformed envelopes', () => {
  assert.equal(W1.validateRoleEnvironment({ role: 'unknown', root: {} }).ok, false);
  const input = { role: 'main' };
  Object.defineProperty(input, 'root', { get() { throw new Error('must not execute'); } });
  assert.equal(W1.validateRoleEnvironment(input).ok, false);
  assert.equal(W1.validateRoleEnvironment(null).ok, false);
});
check('W1.27 explicit null callback object cannot be replaced by root-level lookalikes', () => {
  const root = { ...physicsRoot, ...callbacks };
  assert.equal(W1.validateLoadedEnvironment({ root, designCallbacks: null }).ok, false);
  const input = { root };
  Object.defineProperty(input, 'designCallbacks', { get() { throw new Error('must not execute'); } });
  assert.equal(W1.buildDesignDependencies(input).ok, false);
});
check('W1.28 each role rejects modules outside its ownership boundary', () => {
  const main = { ...moduleSet(W1.MAIN_THREAD_MODULE_APIS), AssemblyRuntimeWorkerOwnerV2: Object.freeze({}) };
  assert.equal(W1.validateRoleEnvironment({ role: 'main', root: main }).ok, false);
  const render = { ...moduleSet(W1.RENDER_WORKER_MODULE_APIS), AssemblyRuntimeFastForwardGateV2: Object.freeze({}) };
  assert.equal(W1.validateRoleEnvironment({ role: 'render', root: render }).ok, false);
  const ff = { ...moduleSet(W1.FAST_FORWARD_WORKER_MODULE_APIS), AssemblyRuntimeV2: Object.freeze({}) };
  assert.equal(W1.validateRoleEnvironment({ role: 'fastForward', root: ff }).ok, false);
  const guidance = { AssemblyIdentity: Object.freeze({}) };
  assert.equal(W1.validateRoleEnvironment({ role: 'guidance', root: guidance }).ok, false);
});
check('W1.29 cache token is applied consistently to every worker import path', () => {
  const plan = W1.getImportPlan('heavy-build_42');
  assert.ok(plan.physicsWorkerBootstrap.endsWith('?v=heavy-build_42'));
  assert.ok(plan.physicsWorker.every((value) => value.endsWith('?v=heavy-build_42')));
  assert.ok(plan.renderWorkerBootstrap.endsWith('?v=heavy-build_42'));
  assert.ok(plan.renderWorker.every((value) => value.endsWith('?v=heavy-build_42')));
  assert.ok(plan.fastForwardWorkerBootstrap.endsWith('?v=heavy-build_42'));
  assert.ok(plan.fastForwardWorker.every((value) => value.endsWith('?v=heavy-build_42')));
  assert.deepEqual(Array.from(plan.mainThread), Array.from(W1.getImportPlan().mainThread));
  assert.equal(plan.cacheToken, 'heavy-build_42');
});
check('W1.30 invalid cache tokens fail closed without returning a partial plan', () => {
  for (const value of [1, '', 'bad token', 'x'.repeat(129), '../evil']) assert.equal(W1.getImportPlan(value), null);
});
check('W1.31 role module path order is deterministic', () => {
  const main = Array.from(W1.getImportPlan().mainThread);
  assert.ok(main.indexOf('js/simJs/core/assemblyIdentity.js') < main.indexOf('js/simJs/core/assemblyRuntimeV2.js'));
  assert.ok(main.indexOf('js/simJs/core/assemblyRuntimeV2.js') < main.indexOf('js/simJs/core/assemblyRuntimeStateBufferV2.js'));
  assert.ok(main.indexOf('js/simJs/core/assemblyRuntimeTransportV2.js') < main.indexOf('js/simJs/core/assemblyRuntimeEpochStoreV2.js'));
});

check('W1.32 loadRole imports physics modules synchronously after hydration and then validates them', () => {
  const root = { ...moduleSet(W1.REQUIRED_MODULE_APIS), ...callbacks };
  let received = null;
  const result = W1.loadRole({
    role: 'physics', root, cacheToken: 'w_build_01',
    loadScripts(paths) { received = Array.from(paths); },
  });
  assert.equal(result.ok, true, result.errors.join(' | '));
  assert.equal(result.stage, 'complete');
  assert.equal(received[0], '../../vehicleAssemblies.js?v=w_build_01');
  assert.equal(received.some((p) => p.includes('assemblyRuntimeTransportV2')), false);
  assert.deepEqual(Array.from(result.loadedPaths), received);
});
check('W1.33 loadRole keeps render receiver imports separated from physics ownership', () => {
  const root = moduleSet(W1.RENDER_WORKER_MODULE_APIS);
  let received = null;
  const result = W1.loadRole({ role: 'render', root, loadScripts(paths) { received = Array.from(paths); } });
  assert.equal(result.ok, true, result.errors.join(' | '));
  assert.equal(received.length, 4);
  assert.equal(received.some((p) => /WorkerOwner|BodyCapacity|FastForwardGate|Transitions/.test(p)), false);
});
check('W1.34 loadRole gives Fast Forward exactly the W5 gate', () => {
  const root = moduleSet(W1.FAST_FORWARD_WORKER_MODULE_APIS);
  let received = null;
  const result = W1.loadRole({ role: 'fastForward', root, loadScripts(paths) { received = Array.from(paths); } });
  assert.equal(result.ok, true, result.errors.join(' | '));
  assert.deepEqual(received, ['../core/assemblyRuntimeFastForwardGateV2.js']);
});
check('W1.35 loadRole does not dynamically load main-thread scripts or guidance modules', () => {
  const mainRoot = moduleSet(W1.MAIN_THREAD_MODULE_APIS);
  const main = W1.loadRole({ role: 'main', root: mainRoot });
  assert.equal(main.ok, true, main.errors.join(' | '));
  assert.deepEqual(Array.from(main.loadedPaths), []);
  const guidance = W1.loadRole({ role: 'guidance', root: {} });
  assert.equal(guidance.ok, true, guidance.errors.join(' | '));
  assert.deepEqual(Array.from(guidance.loadedPaths), []);
});
check('W1.36 loadRole fails closed when an optional role import throws', () => {
  const root = {};
  const result = W1.loadRole({ role: 'render', root, loadScripts() { throw new Error('module unavailable'); } });
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'load');
  assert.match(result.errors[0], /E_W1_LOAD_FAILED/);
});
check('W1.37 loadRole rejects asynchronous import callbacks', () => {
  const result = W1.loadRole({ role: 'render', root: {}, loadScripts() { return Promise.resolve(); } });
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'loader');
  assert.match(result.errors[0], /E_W1_LOAD_ASYNC/);
  const rejected = W1.loadRole({ role: 'render', root: {}, loadScripts() { return Promise.reject(new Error('late import failure')); } });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.stage, 'loader');
});
check('W1.38 loadRole rejects accessors, symbols, extra keys and malformed cache tokens', () => {
  const getterInput = { role: 'render', root: {}, loadScripts() {} };
  Object.defineProperty(getterInput, 'cacheToken', { enumerable: true, get() { throw new Error('must not run'); } });
  assert.equal(W1.loadRole(getterInput).ok, false);
  const symbolInput = { role: 'render', root: {}, loadScripts() {} };
  symbolInput[Symbol('x')] = true;
  assert.equal(W1.loadRole(symbolInput).ok, false);
  assert.equal(W1.loadRole({ role: 'render', root: {}, loadScripts() {}, extra: true }).ok, false);
  const invalidToken = W1.loadRole({ role: 'render', root: {}, cacheToken: 'bad?token', loadScripts() {} });
  assert.equal(invalidToken.ok, false);
  assert.equal(invalidToken.stage, 'plan');
});

const epochStoreForCoordinator = Object.freeze({
  validateEpochLease(lease) {
    if (!lease || lease.schemaVersion !== 1 || !Number.isInteger(lease.epoch) ||
        lease.epoch < 1 || lease.previousHighWaterMark !== lease.epoch - 1) {
      return { ok: false, errors: ['invalid test lease'], lease: null };
    }
    return { ok: true, errors: [], lease: Object.freeze({
      schemaVersion: 1,
      previousHighWaterMark: lease.previousHighWaterMark,
      epoch: lease.epoch,
    }) };
  },
});
function makeCoordinator() {
  const made = W1.createReadinessCoordinator({ epochStore: epochStoreForCoordinator });
  assert.equal(made.ok, true, made.errors.join(' | '));
  return made.coordinator;
}
const goodLeaseResult = Object.freeze({
  ok: true, errors: Object.freeze([]),
  lease: Object.freeze({ schemaVersion: 1, previousHighWaterMark: 0, epoch: 1 }),
});
function allRoles(coordinator) {
  for (const role of ['main', 'physics', 'render']) {
    assert.equal(coordinator.observeRoleStatus(role, { ok: true, errors: [] }).ok, true);
  }
}

check('W1.39 readiness coordinator is an isolated frozen capability barrier, not a runtime owner', () => {
  const coordinator = makeCoordinator();
  assert.equal(Object.isFrozen(coordinator), true);
  const roles = coordinator.getStatus().roles;
  assert.equal(roles.main, null);
  assert.equal(roles.physics, null);
  assert.equal(roles.render, null);
  assert.equal(coordinator.getStatus().capabilityReady, false);
  assert.equal(coordinator.getStatus().stage, 'waiting');
  assert.deepEqual(Object.keys(coordinator), [
    'observeRoleStatus', 'observeEpochAllocation', 'claimLeaseForDelivery',
    'observeLeaseAcknowledgement', 'getStatus',
  ]);
});
check('W1.40 F9-safe barrier waits for all three realm roles and durable epoch allocation', () => {
  const coordinator = makeCoordinator();
  coordinator.observeRoleStatus('main', { ok: true, errors: [] });
  coordinator.observeRoleStatus('physics', { ok: true, errors: [] });
  coordinator.observeEpochAllocation(goodLeaseResult);
  const pending = coordinator.claimLeaseForDelivery();
  assert.equal(pending.stage, 'pending');
  assert.deepEqual(Array.from(pending.pendingRoles), ['render']);
  assert.equal(pending.lease, null);
});
check('W1.41 epoch may finish first; lease is delivered only after all roles subsequently validate', () => {
  const coordinator = makeCoordinator();
  assert.equal(coordinator.observeEpochAllocation(goodLeaseResult).ok, true);
  const before = coordinator.claimLeaseForDelivery();
  assert.equal(before.stage, 'pending');
  allRoles(coordinator);
  const delivery = coordinator.claimLeaseForDelivery();
  assert.equal(delivery.ok, true);
  assert.equal(delivery.lease.epoch, 1);
});
check('W1.42 role attestations may finish first; late epoch result releases one lease', () => {
  const coordinator = makeCoordinator();
  allRoles(coordinator);
  assert.equal(coordinator.claimLeaseForDelivery().stage, 'pending');
  assert.equal(coordinator.observeEpochAllocation(goodLeaseResult).ok, true);
  assert.equal(coordinator.claimLeaseForDelivery().lease.epoch, 1);
});
check('W1.43 every role failure disables Heavy without affecting the F9-facing coordinator call', () => {
  for (const role of ['main', 'physics', 'render']) {
    const coordinator = makeCoordinator();
    const result = coordinator.observeRoleStatus(role, { ok: false, errors: ['broken role'] });
    assert.equal(result.ok, false);
    assert.equal(coordinator.claimLeaseForDelivery().stage, 'disabled');
    assert.equal(coordinator.getStatus().capabilityReady, false);
  }
});
check('W1.44 epoch allocation failure or invalid lease disables Heavy and never fabricates a lease', () => {
  const failed = makeCoordinator();
  assert.equal(failed.observeEpochAllocation({ ok: false, errors: ['IndexedDB blocked'] }).ok, false);
  allRoles(failed);
  assert.equal(failed.claimLeaseForDelivery().stage, 'disabled');
  const invalid = makeCoordinator();
  assert.equal(invalid.observeEpochAllocation({
    ok: true, errors: [], lease: { schemaVersion: 1, previousHighWaterMark: 4, epoch: 6 },
  }).ok, false);
  allRoles(invalid);
  assert.equal(invalid.claimLeaseForDelivery().stage, 'disabled');
});
check('W1.45 lease delivery is one-shot and is not considered available before worker acknowledgement', () => {
  const coordinator = makeCoordinator();
  allRoles(coordinator);
  coordinator.observeEpochAllocation(goodLeaseResult);
  assert.equal(coordinator.claimLeaseForDelivery().stage, 'deliver');
  assert.equal(coordinator.claimLeaseForDelivery().stage, 'already-claimed');
  assert.equal(coordinator.getStatus().capabilityReady, false);
  assert.equal(coordinator.getStatus().stage, 'awaiting-worker-ack');
});
check('W1.46 accepted physics-worker acknowledgement completes only the W1 capability barrier', () => {
  const coordinator = makeCoordinator();
  allRoles(coordinator);
  coordinator.observeEpochAllocation(goodLeaseResult);
  coordinator.claimLeaseForDelivery();
  assert.equal(coordinator.observeLeaseAcknowledgement({ ok: true, errors: [] }).ok, true);
  assert.equal(coordinator.getStatus().capabilityReady, true);
  assert.equal(coordinator.getStatus().stage, 'capabilities-ready');
});
check('W1.47 worker rejection keeps Heavy unavailable while the F9 bootstrap remains separate', () => {
  const coordinator = makeCoordinator();
  allRoles(coordinator);
  coordinator.observeEpochAllocation(goodLeaseResult);
  coordinator.claimLeaseForDelivery();
  assert.equal(coordinator.observeLeaseAcknowledgement({ ok: false, errors: ['lease rejected'] }).ok, false);
  assert.equal(coordinator.getStatus().capabilityReady, false);
  assert.equal(coordinator.getStatus().stage, 'disabled');
});
check('W1.48 out-of-order, malformed, and conflicting attestations fail closed', () => {
  const earlyAck = makeCoordinator();
  assert.equal(earlyAck.observeLeaseAcknowledgement({ ok: true, errors: [] }).ok, false);
  assert.equal(earlyAck.getStatus().stage, 'disabled');
  const conflict = makeCoordinator();
  assert.equal(conflict.observeRoleStatus('main', { ok: true, errors: [] }).ok, true);
  assert.equal(conflict.observeRoleStatus('main', { ok: false, errors: ['changed'] }).ok, false);
  assert.equal(conflict.getStatus().stage, 'disabled');
});
check('W1.49 coordinator rejects accessor-backed status without invoking its getter', () => {
  const coordinator = makeCoordinator();
  let reads = 0;
  const status = {};
  Object.defineProperty(status, 'ok', { get() { reads++; return true; } });
  assert.equal(coordinator.observeRoleStatus('main', status).ok, false);
  assert.equal(reads, 0);
  assert.equal(coordinator.getStatus().stage, 'disabled');
});
check('W1.50 coordinator creation rejects malformed or accessor-backed epoch-store dependencies', () => {
  assert.equal(W1.createReadinessCoordinator({ epochStore: {} }).ok, false);
  const bad = {};
  Object.defineProperty(bad, 'validateEpochLease', { get() { throw new Error('must not execute'); } });
  Object.freeze(bad);
  assert.equal(W1.createReadinessCoordinator({ epochStore: bad }).ok, false);
  const badInput = {};
  Object.defineProperty(badInput, 'epochStore', { get() { throw new Error('must not execute'); } });
  assert.equal(W1.createReadinessCoordinator(badInput).ok, false);
});
console.log('\nW1 worker-bootstrap checks: ' + passed + ' passed, ' + failed + ' failed.');
if (failed) process.exitCode = 1;
