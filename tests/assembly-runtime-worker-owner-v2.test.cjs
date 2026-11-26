'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const paths = {
  identity: path.join(root, 'js/simJs/core/assemblyIdentity.js'),
  propulsion: path.join(root, 'js/simJs/core/assemblyPropulsion.js'),
  runtime: path.join(root, 'js/simJs/core/assemblyRuntimeV2.js'),
  gate: path.join(root, 'js/simJs/core/assemblyRuntimeFastForwardGateV2.js'),
  owner: path.join(root, 'js/simJs/core/assemblyRuntimeWorkerOwnerV2.js'),
};
for (const file of Object.values(paths)) assert.ok(fs.existsSync(file), 'missing ' + file);
const context = vm.createContext({ console });
for (const [key, file] of Object.entries(paths)) vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
const P1 = context.AssemblyIdentity;
const PROP = context.AssemblyPropulsion;
const P2 = context.AssemblyRuntimeV2;
const Gate = context.AssemblyRuntimeFastForwardGateV2;
const W2 = context.AssemblyRuntimeWorkerOwnerV2;
const engineLayouts = {
  center: ['C|core-slot'], leftV1: ['L|slot % one'], leftV2: ['L|slot two'], right: ['R slot'],
};
const centerId = 'center:member-1';
const leftId = 'side|left % member';
const rightId = 'right member';
const activeStackId = 'stack-main';
function getComponentType(engineTypeId) {
  const slots = engineLayouts[engineTypeId];
  return slots ? { frame: { slots: slots.map((id) => ({ id })) } } : null;
}
function buildEnginesForRecord(record) {
  const type = getComponentType(record.engineTypeId);
  if (!type) return [];
  return type.frame.slots.map((slot) => ({
    id: slot.id, Ve: 3000, veVacuum: 3200, maxMassFlowRate: 100,
    Fmax: 400000, minMassFlowRate: 0, Fmin: 0, massFlowRate: 0,
    targetMassFlowRate: 0, gimbal: false, gimbalMaxDeg: 0,
    gimbalDeg: 0, gimbalRateActDegS: 0, targetGimbalDeg: 0,
    targetGimbalRateDegS: NaN, targetGimbalAccelDegS2: NaN, currentF: 0,
  }));
}
function validateVehicleAssembly(assembly, sources) {
  const centralStack = sources.stacks.find((item) => item && item.id === assembly.centralStackId);
  if (!centralStack) return { valid: false, errors: ['central stack missing'] };
  const sideCores = ['left', 'right'].map((slotId) => {
    const slot = (assembly.sideCores || []).find((item) => item && item.slotId === slotId);
    const record = slot && sources.fleet.find((item) => item && item.id === slot.recordId);
    return { slotId, record: record || null };
  });
  if (sideCores.some((item) => !item.record)) return { valid: false, errors: ['side record missing'] };
  return { valid: true, errors: [], centralStack, sideCores };
}
function memberMaxFuel() { return 5000; }
const buildDeps = {
  assemblyPropulsion: PROP,
  validateVehicleAssembly,
  buildEnginesForRecord,
  memberMaxFuel,
  getComponentType,
};
function makeDesign(leftType = 'leftV1') {
  const fleet = [
    { id: centerId, engineTypeId: 'center' },
    { id: leftId, engineTypeId: leftType },
    { id: rightId, engineTypeId: 'right' },
  ];
  const stacks = [{ id: activeStackId, members: [centerId] }];
  const assembly = {
    id: 'worker-owner-assembly', centralStackId: activeStackId, type: 'triple-core', schemaVersion: 1,
    sideCores: [{ slotId: 'left', recordId: leftId }, { slotId: 'right', recordId: rightId }],
  };
  return { assembly, fleet, stacks, activeStack: stacks[0] };
}
function makeBuildInput(leftType = 'leftV1') {
  const design = makeDesign(leftType);
  return {
    ...design,
    activeStackId,
    simStackMembers: [{ id: centerId }],
    hostBody: { id: 'worker-owner-host', members: [{ id: centerId }], engines: [{ id: engineLayouts.center[0] }] },
    sideFuelKg: { 'side-left:0': 1200, 'side-right:0': 1300 },
    deps: buildDeps,
  };
}
function codes(result) { return result.errors.map((entry) => /^\[([^\]]+)\]/.exec(entry)?.[1] || ''); }
function check(name, fn) { fn(); console.log('PASS ' + name); }
function createOwner(options = {}) {
  return W2.createOwner({ identity: P1, runtimeV2: P2, knownEpochs: options.knownEpochs || [], initialStamp: options.initialStamp === undefined ? null : options.initialStamp });
}

check('W2.1 isolated load creates only the frozen AssemblyRuntimeWorkerOwnerV2 global', () => {
  const fresh = vm.createContext({});
  const before = Array.from(vm.runInContext('Reflect.ownKeys(globalThis)', fresh)).map(String);
  vm.runInContext(fs.readFileSync(paths.owner, 'utf8'), fresh);
  const after = Array.from(vm.runInContext('Reflect.ownKeys(globalThis)', fresh)).map(String);
  assert.deepEqual(after.filter((key) => !before.includes(key)), ['AssemblyRuntimeWorkerOwnerV2']);
  assert.equal(Object.isFrozen(fresh.AssemblyRuntimeWorkerOwnerV2), true);
});
check('W2.2 owner requires real P1 and P2 APIs and validated epoch history', () => {
  assert.equal(createOwner().ok, true);
  const missing = W2.createOwner({ identity: {}, runtimeV2: P2, knownEpochs: [], initialStamp: null });
  assert.equal(missing.ok, false);
  assert.ok(codes(missing).includes('E_OWNER_DEP_MISSING'));
  const dup = W2.createOwner({ identity: P1, runtimeV2: P2, knownEpochs: [3, 3], initialStamp: null });
  assert.equal(dup.ok, false);
  assert.ok(codes(dup).includes('E_EPOCH_HISTORY_DUPLICATE'));
});
check('W2.3 runtime holder begins explicitly inactive with no Heavy runtime', () => {
  const created = createOwner();
  assert.equal(created.ok, true, created.errors.join(' | '));
  const owner = created.owner;
  assert.equal(Object.isFrozen(owner), true);
  assert.equal(owner.getMode(), 'inactive');
  assert.equal(owner.hasRuntime(), false);
  assert.equal(owner.getRuntime(), null);
  assert.equal(owner.evaluateFastForward('capture').allowed, true);
});
check('W2.4 first generation uses a caller-supplied unused epoch and P1 initial stamp', () => {
  const owner = createOwner().owner;
  const result = owner.beginGeneration(51);
  assert.equal(result.ok, true, result.errors.join(' | '));
  assert.deepEqual({ ...result.stamp }, { epoch: 51, generation: 1, revision: 1 });
  assert.equal(owner.getStampCursor().epoch, 51);
  assert.deepEqual(Array.from(owner.getUsedEpochs()), [51]);
});
check('W2.5 duplicate generation reservation is rejected until activation or invalidation', () => {
  const owner = createOwner().owner;
  assert.equal(owner.beginGeneration(52).ok, true);
  const second = owner.beginGeneration(52);
  assert.equal(second.ok, false);
  assert.ok(codes(second).includes('E_GENERATION_RESERVED'));
});
check('W2.6 validation-only activation builds a real P2 runtime with the reserved stamp', () => {
  const owner = createOwner().owner;
  const reserved = owner.beginGeneration(53);
  const activated = owner.activateValidationOnly(makeBuildInput(), 53);
  assert.equal(activated.ok, true, activated.errors.join(' | '));
  assert.deepEqual({ ...activated.runtime.stamp }, { ...reserved.stamp });
  assert.equal(owner.getMode(), 'validation-only');
  assert.equal(owner.hasRuntime(), true);
  assert.equal(owner.evaluateFastForward('capture').allowed, false);
  assert.equal(owner.evaluateFastForward('replace').allowed, false);
});
check('W2.7 activation cannot silently adopt an already-used epoch after restart without its previous stamp', () => {
  const owner = createOwner({ knownEpochs: [54] }).owner;
  const result = owner.activateValidationOnly(makeBuildInput(), 54);
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('E_EPOCH_REUSE'));
});
check('W2.8 supplying persisted previous stamp continues the same epoch at next generation', () => {
  const previous = { epoch: 55, generation: 4, revision: 7 };
  const owner = createOwner({ knownEpochs: [55], initialStamp: previous }).owner;
  const activation = owner.activateValidationOnly(makeBuildInput(), 55);
  assert.equal(activation.ok, true, activation.errors.join(' | '));
  assert.deepEqual({ ...activation.runtime.stamp }, { epoch: 55, generation: 5, revision: 1 });
});
check('W2.9 activating with a different already-used epoch is refused', () => {
  const owner = createOwner({ knownEpochs: [56, 57], initialStamp: { epoch: 56, generation: 1, revision: 1 } }).owner;
  const result = owner.activateValidationOnly(makeBuildInput(), 57);
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('E_EPOCH_REUSE'));
});
check('W2.10 same-epoch reactivation after invalidation advances generation and resets revision', () => {
  const owner = createOwner().owner;
  const first = owner.activateValidationOnly(makeBuildInput(), 58);
  assert.equal(first.ok, true, first.errors.join(' | '));
  const invalidated = owner.invalidate('worker reset');
  assert.equal(invalidated.ok, true);
  assert.equal(owner.hasRuntime(), false);
  assert.equal(owner.getMode(), 'inactive');
  const second = owner.activateValidationOnly(makeBuildInput(), 58);
  assert.equal(second.ok, true, second.errors.join(' | '));
  assert.deepEqual({ ...second.runtime.stamp }, { epoch: 58, generation: 2, revision: 1 });
});
check('W2.11 validation-only rebuild delegates to P2 and updates the sole runtime pointer', () => {
  const owner = createOwner().owner;
  const first = owner.activateValidationOnly(makeBuildInput(), 59);
  assert.equal(first.ok, true, first.errors.join(' | '));
  const unchanged = owner.rebuildValidationOnly(makeBuildInput());
  assert.equal(unchanged.ok, true, unchanged.errors.join(' | '));
  assert.equal(unchanged.changed, false);
  assert.deepEqual({ ...unchanged.stamp }, { ...first.runtime.stamp });
  const changed = owner.rebuildValidationOnly(makeBuildInput('leftV2'));
  assert.equal(changed.ok, true, changed.errors.join(' | '));
  assert.equal(changed.changed, true);
  assert.equal(changed.stamp.revision, first.runtime.stamp.revision + 1);
  assert.equal(owner.getRuntime(), changed.runtime);
});
check('W2.12 failed build burns its reserved generation and leaves owner inactive', () => {
  const owner = createOwner().owner;
  const first = owner.activateValidationOnly({}, 60);
  assert.equal(first.ok, false);
  assert.equal(owner.getMode(), 'inactive');
  assert.equal(owner.hasRuntime(), false);
  assert.deepEqual({ ...owner.getStampCursor() }, { epoch: 60, generation: 1, revision: 1 });
  const next = owner.activateValidationOnly(makeBuildInput(), 60);
  assert.equal(next.ok, true, next.errors.join(' | '));
  assert.deepEqual({ ...next.runtime.stamp }, { epoch: 60, generation: 2, revision: 1 });
});
check('W2.13 reset invalidation retires the runtime pointer but preserves the stamp cursor', () => {
  const owner = createOwner().owner;
  const active = owner.activateValidationOnly(makeBuildInput(), 61);
  assert.equal(active.ok, true, active.errors.join(' | '));
  const oldStamp = owner.getStampCursor();
  const result = owner.invalidate('resetState');
  assert.equal(result.invalidated, true);
  assert.equal(owner.getRuntime(), null);
  assert.equal(owner.getStampCursor(), oldStamp);
  assert.equal(owner.getLastInvalidation(), 'resetState');
});
check('W2.14 every active runtime mode remains explicitly non-flight-ready', () => {
  const owner = createOwner().owner;
  assert.equal(owner.activateValidationOnly(makeBuildInput(), 62).ok, true);
  const flight = owner.evaluateFlightActivation();
  assert.equal(flight.ok, false);
  assert.equal(flight.flightReady, false);
  assert.ok(codes(flight).includes('E_HEAVY_FLIGHT_DISABLED'));
});
check('W2.15 invalid P1 generation overflow fails closed at uint32 maximum', () => {
  const owner = createOwner({ knownEpochs: [63], initialStamp: { epoch: 63, generation: 0xFFFFFFFF, revision: 1 } }).owner;
  const result = owner.beginGeneration(63);
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('E_GENERATION_EXHAUSTED'));
});
check('W2.16 invalidation clears an unused generation reservation and cannot reactivate it accidentally', () => {
  const owner = createOwner().owner;
  const reserved = owner.beginGeneration(64);
  assert.equal(reserved.ok, true);
  owner.invalidate('cancelled activation');
  const active = owner.activateValidationOnly(makeBuildInput(), 64);
  assert.equal(active.ok, true, active.errors.join(' | '));
  assert.deepEqual({ ...active.runtime.stamp }, { epoch: 64, generation: 2, revision: 1 });
});
check('W2.17 validation-only runtime rebuild rejects while owner is inactive', () => {
  const owner = createOwner().owner;
  const result = owner.rebuildValidationOnly(makeBuildInput());
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('E_RUNTIME_INACTIVE'));
});
check('W2.18 module is pure, has no worker/DOM/storage side effects, and owns one global', () => {
  const source = fs.readFileSync(paths.owner, 'utf8');
  assert.equal((source.match(/root\.[A-Za-z_$][\w$]*\s*(?<![=!<>])=(?!=|>)/g) || []).length, 1);
  assert.doesNotMatch(source, /\b(postMessage|MessagePort|Worker|document|localStorage|physicsStep|Date\.now|performance\.now)\b/);
  assert.equal(Object.isFrozen(W2), true);
});

console.log('\n18 W2 worker-owner check groups passed');
