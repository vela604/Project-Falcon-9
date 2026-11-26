'use strict';

// W3 transport gate tests. This is a standalone protocol helper suite: no
// Worker, MessagePort, DOM, renderer, physics loop, or app boot is involved.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const FILES = {
  identity: path.join(ROOT, 'js/simJs/core/assemblyIdentity.js'),
  propulsion: path.join(ROOT, 'js/simJs/core/assemblyPropulsion.js'),
  runtime: path.join(ROOT, 'js/simJs/core/assemblyRuntimeV2.js'),
  codec: path.join(ROOT, 'js/simJs/core/assemblyRuntimeStateBufferV2.js'),
  transport: path.join(ROOT, 'js/simJs/core/assemblyRuntimeTransportV2.js'),
};
for (const [name, file] of Object.entries(FILES)) assert.ok(fs.existsSync(file), `Missing ${name}: ${file}`);

const context = vm.createContext({ console });
for (const [name, file] of Object.entries(FILES)) {
  vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
}
const P1 = context.AssemblyIdentity;
const PROP = context.AssemblyPropulsion;
const P2 = context.AssemblyRuntimeV2;
const P3 = context.AssemblyRuntimeStateBufferV2;
const W3 = context.AssemblyRuntimeTransportV2;

const buildDeps = {
  identity: P1,
  assemblyPropulsion: PROP,
  validateVehicleAssembly,
  buildEnginesForRecord,
  memberMaxFuel,
  getComponentType,
};
const transportDeps = { identity: P1, runtimeV2: P2, codecV2: P3 };
const codecDeps = { identity: P1, runtimeV2: P2 };
const engineLayouts = {
  center: ['C|core-slot'],
  leftV1: ['L|slot % one'],
  leftV2: ['L|slot two'],
  right: ['R slot'],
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
    id: slot.id,
    Ve: 3000,
    veVacuum: 3200,
    maxMassFlowRate: 100,
    Fmax: 400000,
    minMassFlowRate: 0,
    Fmin: 0,
    massFlowRate: 0,
    targetMassFlowRate: 0,
    gimbal: false,
    gimbalMaxDeg: 0,
    gimbalDeg: 0,
    gimbalRateActDegS: 0,
    targetGimbalDeg: 0,
    targetGimbalRateDegS: NaN,
    targetGimbalAccelDegS2: NaN,
    currentF: 0,
  }));
}
function validateVehicleAssembly(assembly, sources) {
  const centralStack = sources.stacks.find((stack) => stack && stack.id === assembly.centralStackId);
  if (!centralStack) return { valid: false, errors: ['central stack missing'] };
  const sideCores = ['left', 'right'].map((slotId) => {
    const side = (assembly.sideCores || []).find((entry) => entry && entry.slotId === slotId);
    const record = side && sources.fleet.find((item) => item && item.id === side.recordId);
    return { slotId, record: record || null };
  });
  if (sideCores.some((entry) => !entry.record)) return { valid: false, errors: ['side record missing'] };
  return { valid: true, errors: [], centralStack, sideCores };
}
function memberMaxFuel() { return 5000; }
function makeDesign(leftEngineType = 'leftV1') {
  const fleet = [
    { id: centerId, engineTypeId: 'center' },
    { id: leftId, engineTypeId: leftEngineType },
    { id: rightId, engineTypeId: 'right' },
  ];
  const stacks = [{ id: activeStackId, members: [centerId] }];
  const assembly = {
    id: 'assembly-transport-test', centralStackId: activeStackId,
    type: 'triple-core', schemaVersion: 1,
    sideCores: [
      { slotId: 'left', recordId: leftId },
      { slotId: 'right', recordId: rightId },
    ],
  };
  return { assembly, fleet, stacks, activeStack: stacks[0] };
}
function makeHost() {
  return {
    id: 'transport-host-body',
    members: [{ id: centerId }],
    engines: [{ id: engineLayouts.center[0] }],
  };
}
function makeRuntime(design = makeDesign()) {
  const result = P2.buildAssemblyRuntimeV2({
    ...design,
    activeStackId,
    simStackMembers: [{ id: centerId }],
    hostBody: makeHost(),
    stamp: { epoch: 41, generation: 1, revision: 1 },
    sideFuelKg: { 'side-left:0': 1200, 'side-right:0': 1300 },
    deps: buildDeps,
  });
  assert.equal(result.ok, true, result.errors.join(' | '));
  return result.runtime;
}
function rebuild(runtime, design) {
  const result = P2.rebuildAssemblyRuntimeV2({
    runtime,
    expectedStamp: runtime.stamp,
    ...design,
    activeStackId,
    simStackMembers: [{ id: centerId }],
    centerBody: makeHost(),
    deps: buildDeps,
  });
  assert.equal(result.ok, true, result.errors.join(' | '));
  return result.runtime;
}
function makeColdLayout(runtime) {
  const result = P2.deriveLayoutDescriptor(runtime, { identity: P1 });
  assert.equal(result.ok, true, result.errors.join(' | '));
  return {
    stamp: runtime.stamp,
    layoutDescriptor: result.value,
    layoutSignature: JSON.stringify(sortKeys(result.value)),
  };
}
function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  Object.keys(value).sort().forEach((key) => { out[key] = sortKeys(value[key]); });
  return out;
}
function createPacket(runtime) {
  const input = { runtime, deps: codecDeps };
  const created = P3.createAssemblyHotStateBufferV2(input);
  assert.equal(created.ok, true, created.errors.join(' | '));
  const encoded = P3.encodeAssemblyHotStateV2(created.packet, input);
  assert.equal(encoded.ok, true, encoded.errors.join(' | '));
  return encoded.packet;
}
function errors(result) { return result.errors.map((entry) => /^\[([^\]]+)\]/.exec(entry)?.[1] || ''); }
function check(name, fn) {
  fn();
  console.log('PASS ' + name);
}

check('W3.1 isolated load creates only the frozen AssemblyRuntimeTransportV2 global', () => {
  const sandbox = vm.createContext({});
  const before = Array.from(vm.runInContext('Reflect.ownKeys(globalThis)', sandbox)).map(String);
  vm.runInContext(fs.readFileSync(FILES.transport, 'utf8'), sandbox);
  const after = Array.from(vm.runInContext('Reflect.ownKeys(globalThis)', sandbox)).map(String);
  assert.deepEqual(after.filter((key) => !before.includes(key)), ['AssemblyRuntimeTransportV2']);
  assert.equal(Object.isFrozen(sandbox.AssemblyRuntimeTransportV2), true);
});
check('W3.2 public API and immutable protocol constants are exact', () => {
  assert.deepEqual(Reflect.ownKeys(W3).map(String), [
    'PHASE', 'SCHEMA_VERSION', 'prepareDescriptorResync', 'commitDescriptorResync',
    'validateHotPacketForTransport', 'commitHotPacket', 'shouldResyncRender',
  ]);
  assert.equal(W3.PHASE, 'W3');
  assert.equal(W3.SCHEMA_VERSION, 1);
  assert.equal(Reflect.set(W3, 'SCHEMA_VERSION', 99), false);
});

const runtime1 = makeRuntime();
let current = null;
let initialPlan;
check('W3.3 first descriptor prepares an initial resync but does not advance accepted state', () => {
  const result = W3.prepareDescriptorResync({ current, runtime: runtime1, deps: transportDeps });
  assert.equal(result.ok, true, result.errors.join(' | '));
  assert.equal(result.action, 'resync');
  assert.equal(result.status, 'initial');
  initialPlan = result.plan;
  assert.equal(Object.isFrozen(initialPlan), true);
  assert.equal(Object.isFrozen(initialPlan.targetStamp), true);
  assert.equal(current, null);
});
check('W3.4 descriptor resync cannot commit before caller confirms body/runtime application', () => {
  const result = W3.commitDescriptorResync({
    current, plan: initialPlan, appliedRuntime: runtime1, appliedBodyIds: [], deps: transportDeps,
  });
  assert.equal(result.ok, false);
  assert.ok(errors(result).includes('E_BODY_ID_MISSING'));
  assert.equal(current, null);
});
check('W3.5 descriptor resync commits only when the actual runtime and physical body IDs match the plan', () => {
  const result = W3.commitDescriptorResync({
    current, plan: initialPlan, appliedRuntime: runtime1,
    appliedBodyIds: ['transport-host-body'], deps: transportDeps,
  });
  assert.equal(result.ok, true, result.errors.join(' | '));
  current = result.state;
  assert.deepEqual({ ...current.stamp }, { epoch: 41, generation: 1, revision: 1 });
  assert.equal(current.lastSequence, -1);
  assert.equal(Object.isFrozen(current), true);
});
check('W3.6 repeated identical descriptor does not request unnecessary resync', () => {
  const result = W3.prepareDescriptorResync({ current, runtime: runtime1, deps: transportDeps });
  assert.equal(result.ok, true, result.errors.join(' | '));
  assert.equal(result.action, 'unchanged');
  assert.equal(result.plan, null);
});

const runtime2 = rebuild(runtime1, makeDesign('leftV2'));
let futurePlan;
let concurrentPlan;
check('W3.7 future structural descriptor requests resync but leaves accepted stamp untouched', () => {
  const before = { ...current.stamp };
  const result = W3.prepareDescriptorResync({ current, runtime: runtime2, deps: transportDeps });
  assert.equal(result.ok, true, result.errors.join(' | '));
  assert.equal(result.action, 'resync');
  assert.equal(result.status, 'future-revision');
  futurePlan = result.plan;
  const concurrent = W3.prepareDescriptorResync({ current, runtime: runtime2, deps: transportDeps });
  assert.equal(concurrent.ok, true, concurrent.errors.join(' | '));
  concurrentPlan = concurrent.plan;
  assert.deepEqual({ ...current.stamp }, before);
  assert.equal(current.lastSequence, -1);
});
check('W3.8 descriptor commit rejects an unapplied runtime even when a plan is valid', () => {
  const result = W3.commitDescriptorResync({
    current, plan: futurePlan, appliedRuntime: runtime1,
    appliedBodyIds: ['transport-host-body'], deps: transportDeps,
  });
  assert.equal(result.ok, false);
  assert.ok(errors(result).includes('E_APPLIED_RUNTIME_STALE'));
  assert.ok(errors(result).includes('E_APPLIED_RUNTIME_LAYOUT'));
});
check('W3.9 descriptor commit rejects a plan if accepted state changed after preparation', () => {
  const intervening = W3.commitDescriptorResync({
    current, plan: futurePlan, appliedRuntime: runtime2,
    appliedBodyIds: ['transport-host-body'], deps: transportDeps,
  });
  assert.equal(intervening.ok, true, intervening.errors.join(' | '));
  current = intervening.state;
  const raced = W3.commitDescriptorResync({
    current, plan: concurrentPlan, appliedRuntime: runtime2,
    appliedBodyIds: ['transport-host-body'], deps: transportDeps,
  });
  assert.equal(raced.ok, false);
  assert.ok(errors(raced).includes('E_RESYNC_RACE'));
});
check('W3.10 same stamp with a changed descriptor is rejected as a P2 revision-contract violation', () => {
  const invalid = { ...runtime2, stamp: runtime1.stamp };
  const result = W3.prepareDescriptorResync({ current, runtime: invalid, deps: transportDeps });
  assert.equal(result.ok, false);
  assert.ok(errors(result).includes('E_DESCRIPTOR_STALE') || errors(result).includes('E_DESCRIPTOR_SAME_STAMP_CHANGED'));
});

check('W3.11 P3 hot packet is accepted only against committed stamp and signature', () => {
  const packet = createPacket(runtime2);
  const result = W3.validateHotPacketForTransport({
    current, runtime: runtime2, packet, sequence: 0, deps: transportDeps,
  });
  assert.equal(result.ok, true, result.errors.join(' | '));
  assert.equal(result.action, 'accept');
  assert.equal(result.status, 'equal');
  assert.equal(result.acceptance.sequence, 0);
  assert.deepEqual(Array.from(result.acceptance.attachedSideIds), ['side-left', 'side-right']);
});
check('W3.12 sequence advances only after an actual successful P3 decode result', () => {
  const packet = createPacket(runtime2);
  const checked = W3.validateHotPacketForTransport({ current, runtime: runtime2, packet, sequence: 0, deps: transportDeps });
  assert.equal(checked.ok, true, checked.errors.join(' | '));
  const forgedBoolean = W3.commitHotPacket({ current, acceptance: checked.acceptance, decoded: true });
  assert.equal(forgedBoolean.ok, false);
  assert.ok(errors(forgedBoolean).includes('E_INPUT_SHAPE'));
  assert.equal(current.lastSequence, -1);
  const decodeResult = P3.decodeAssemblyHotStateV2(packet, { runtime: runtime2, deps: codecDeps });
  assert.equal(decodeResult.ok, true, decodeResult.errors.join(' | '));
  const committed = W3.commitHotPacket({ current, acceptance: checked.acceptance, decodeResult });
  assert.equal(committed.ok, true, committed.errors.join(' | '));
  current = committed.state;
  assert.equal(current.lastSequence, 0);
});
check('W3.13 stale and repeated packet sequence numbers are rejected', () => {
  const packet = createPacket(runtime2);
  const stale = W3.validateHotPacketForTransport({ current, runtime: runtime2, packet, sequence: 0, deps: transportDeps });
  assert.equal(stale.ok, false);
  assert.ok(errors(stale).includes('E_SEQUENCE_STALE'));
  const fresh = W3.validateHotPacketForTransport({ current, runtime: runtime2, packet, sequence: 1, deps: transportDeps });
  assert.equal(fresh.ok, true, fresh.errors.join(' | '));
});
check('W3.14 future hot packet is rejected and never asks for descriptor resync', () => {
  const packet = createPacket(runtime2);
  packet.buffer[2] = 41; packet.buffer[3] = 1; packet.buffer[4] = 3;
  const futureStamp = { epoch: 41, generation: 1, revision: 3 };
  const altered = Object.freeze({ ...packet, stamp: futureStamp });
  const result = W3.validateHotPacketForTransport({ current, runtime: runtime2, packet: altered, sequence: 2, deps: transportDeps });
  assert.equal(result.ok, false);
  assert.equal(result.action, 'reject');
  assert.equal(result.status, 'future-revision');
  assert.ok(errors(result).includes('E_HOT_STAMP_REJECTED'));
});
check('W3.15 a hot packet cannot use a runtime from a different accepted stamp/layout', () => {
  const packet = createPacket(runtime1);
  const result = W3.validateHotPacketForTransport({ current, runtime: runtime1, packet, sequence: 2, deps: transportDeps });
  assert.equal(result.ok, false);
  assert.ok(errors(result).includes('E_RUNTIME_STALE'));
});
check('W3.16 packet layout signature mismatch fails before acceptance', () => {
  const packet = createPacket(runtime2);
  const altered = Object.freeze({ ...packet, layoutSignature: packet.layoutSignature + '-wrong' });
  const result = W3.validateHotPacketForTransport({ current, runtime: runtime2, packet: altered, sequence: 2, deps: transportDeps });
  assert.equal(result.ok, false);
  assert.ok(errors(result).includes('E_HOT_LAYOUT_STALE'));
});
check('W3.17 a successful decode must match the accepted packet attachment mask and engine counts', () => {
  const packet = createPacket(runtime2);
  const checked = W3.validateHotPacketForTransport({ current, runtime: runtime2, packet, sequence: 2, deps: transportDeps });
  assert.equal(checked.ok, true, checked.errors.join(' | '));
  const good = P3.decodeAssemblyHotStateV2(packet, { runtime: runtime2, deps: codecDeps });
  const bad = {
    ...good,
    decoded: {
      ...good.decoded,
      attachedSideIds: ['side-left'],
    },
  };
  const result = W3.commitHotPacket({ current, acceptance: checked.acceptance, decodeResult: bad });
  assert.equal(result.ok, false);
  assert.ok(errors(result).includes('E_DECODE_LAYOUT'));
});

check('W3.18 render stays hot when stamp and descriptor are identical, independent of body count', () => {
  const previous = makeColdLayout(runtime2);
  const incoming = makeColdLayout(runtime2);
  const result = W3.shouldResyncRender(previous, incoming);
  assert.equal(result.ok, true, result.errors.join(' | '));
  assert.equal(result.action, 'accept');
  assert.equal(result.resync, false);
});
check('W3.19 same-count lifecycle/layout revision requires a render cold resync', () => {
  const previous = makeColdLayout(runtime1);
  const incoming = makeColdLayout(runtime2);
  const result = W3.shouldResyncRender(previous, incoming);
  assert.equal(result.ok, true, result.errors.join(' | '));
  assert.equal(result.action, 'resync');
  assert.equal(result.resync, true);
  assert.equal(result.reason, 'future-revision');
});
check('W3.20 stale render snapshots are rejected rather than rolling the renderer backwards', () => {
  const previous = makeColdLayout(runtime2);
  const incoming = makeColdLayout(runtime1);
  const result = W3.shouldResyncRender(previous, incoming);
  assert.equal(result.ok, false);
  assert.equal(result.action, 'reject');
  assert.equal(result.resync, false);
  assert.ok(errors(result).includes('E_RENDER_STALE'));
});
check('W3.21 same-stamp descriptor mutation is rejected instead of resyncing to an impossible layout', () => {
  const previous = makeColdLayout(runtime2);
  const mutated = JSON.parse(JSON.stringify(previous.layoutDescriptor));
  mutated.sides['side-left'].capacityKg += 1;
  const incoming = { ...previous, layoutDescriptor: mutated, layoutSignature: JSON.stringify(sortKeys(mutated)) };
  const result = W3.shouldResyncRender(previous, incoming);
  assert.equal(result.ok, false);
  assert.ok(errors(result).includes('E_RENDER_SAME_STAMP_LAYOUT_CHANGED'));
});
check('W3.22 render refuses cross-epoch snapshots', () => {
  const previous = makeColdLayout(runtime2);
  const incoming = { ...previous, stamp: { epoch: 42, generation: 1, revision: 1 } };
  const result = W3.shouldResyncRender(previous, incoming);
  assert.equal(result.ok, false);
  assert.ok(errors(result).includes('E_RENDER_STALE'));
});
check('W3.23 descriptor commit rejects duplicate or invalid applied physical IDs', () => {
  const planResult = W3.prepareDescriptorResync({ current: null, runtime: runtime1, deps: transportDeps });
  const duplicate = W3.commitDescriptorResync({
    current: null, plan: planResult.plan, appliedRuntime: runtime1,
    appliedBodyIds: ['transport-host-body', 'transport-host-body'], deps: transportDeps,
  });
  assert.equal(duplicate.ok, false);
  assert.ok(errors(duplicate).includes('E_BODY_ID_DUPLICATE'));
  const invalid = W3.commitDescriptorResync({
    current: null, plan: planResult.plan, appliedRuntime: runtime1,
    appliedBodyIds: ['  '], deps: transportDeps,
  });
  assert.equal(invalid.ok, false);
  assert.ok(errors(invalid).includes('E_BODY_ID_INVALID'));
});
check('W3.24 malformed dependencies, hostile inputs and P3 exceptions fail with envelopes', () => {
  const missing = W3.prepareDescriptorResync({ current: null, runtime: runtime1, deps: {} });
  assert.equal(missing.ok, false);
  const hostile = new Proxy({}, { ownKeys() { throw new Error('tripwire'); } });
  const proxyResult = W3.shouldResyncRender(hostile, {});
  assert.equal(proxyResult.ok, false);
  const throwingCodec = { validateAssemblyHotStatePacketV2() { throw new Error('tripwire'); } };
  const packet = createPacket(runtime2);
  const result = W3.validateHotPacketForTransport({
    current, runtime: runtime2, packet, sequence: current.lastSequence + 1,
    deps: { identity: P1, runtimeV2: P2, codecV2: throwingCodec },
  });
  assert.equal(result.ok, false);
  assert.ok(errors(result).includes('E_DEP_THREW'));
});
check('W3.25 module stays pure and contains no worker, DOM, storage, physics or transfer side effects', () => {
  const source = fs.readFileSync(FILES.transport, 'utf8');
  assert.equal((source.match(/root\.[A-Za-z_$][\w$]*\s*=/g) || []).length, 1);
  assert.doesNotMatch(source, /\b(postMessage|MessagePort|Worker|document|localStorage|physicsStep|encodeHotState|decodeHotState|Date\.now|performance\.now)\b/);
});
check('W3.26 descriptor plans cannot be forged or replayed outside the preparing transport instance', () => {
  const result = W3.prepareDescriptorResync({ current: null, runtime: runtime1, deps: transportDeps });
  assert.equal(result.ok, true, result.errors.join(' | '));
  const copied = { ...result.plan };
  const rejected = W3.commitDescriptorResync({
    current: null, plan: copied, appliedRuntime: runtime1,
    appliedBodyIds: ['transport-host-body'], deps: transportDeps,
  });
  assert.equal(rejected.ok, false);
  assert.ok(errors(rejected).includes('E_PLAN_UNTRUSTED'));
  const accepted = W3.commitDescriptorResync({
    current: null, plan: result.plan, appliedRuntime: runtime1,
    appliedBodyIds: ['transport-host-body'], deps: transportDeps,
  });
  assert.equal(accepted.ok, true, accepted.errors.join(' | '));
  const replay = W3.commitDescriptorResync({
    current: null, plan: result.plan, appliedRuntime: runtime1,
    appliedBodyIds: ['transport-host-body'], deps: transportDeps,
  });
  assert.equal(replay.ok, false);
  assert.ok(errors(replay).includes('E_PLAN_UNTRUSTED'));
});
check('W3.27 hot acceptance tokens cannot be forged by copying a valid acceptance envelope', () => {
  const packet = createPacket(runtime1);
  const accepted = W3.validateHotPacketForTransport({ current: {
    schemaVersion: 1, stamp: runtime1.stamp,
    layoutDescriptor: P2.deriveLayoutDescriptor(runtime1, { identity: P1 }).value,
    layoutSignature: JSON.stringify(sortKeys(P2.deriveLayoutDescriptor(runtime1, { identity: P1 }).value)),
    lastSequence: -1,
  }, runtime: runtime1, packet, sequence: 0, deps: transportDeps });
  assert.equal(accepted.ok, true, accepted.errors.join(' | '));
  const copied = { ...accepted.acceptance };
  const decoded = P3.decodeAssemblyHotStateV2(packet, { runtime: runtime1, deps: codecDeps });
  const rejected = W3.commitHotPacket({
    current: {
      schemaVersion: 1, stamp: runtime1.stamp,
      layoutDescriptor: P2.deriveLayoutDescriptor(runtime1, { identity: P1 }).value,
      layoutSignature: accepted.acceptance.layoutSignature, lastSequence: -1,
    }, acceptance: copied, decodeResult: decoded,
  });
  assert.equal(rejected.ok, false);
  assert.ok(errors(rejected).includes('E_ACCEPTANCE_UNTRUSTED'));
});
check('W3.28 packet attachedSideIds accessors are rejected without executing the getter', () => {
  const packet = createPacket(runtime2);
  let reads = 0;
  const hostile = { ...packet };
  Object.defineProperty(hostile, 'attachedSideIds', { enumerable: true, get() { reads += 1; return ['side-left', 'side-right']; } });
  const result = W3.validateHotPacketForTransport({
    current, runtime: runtime2, packet: hostile, sequence: current.lastSequence + 1, deps: transportDeps,
  });
  assert.equal(result.ok, false);
  assert.equal(reads, 0);
  assert.ok(errors(result).includes('E_INPUT_ACCESSOR'));
});
check('W3.29 applied body-ID arrays reject holes, accessors and non-data elements', () => {
  const plan = W3.prepareDescriptorResync({ current: null, runtime: runtime1, deps: transportDeps }).plan;
  const sparse = new Array(1);
  const sparseResult = W3.commitDescriptorResync({ current: null, plan, appliedRuntime: runtime1, appliedBodyIds: sparse, deps: transportDeps });
  assert.equal(sparseResult.ok, false);
  assert.ok(errors(sparseResult).includes('E_INPUT_SHAPE'));
  const plan2 = W3.prepareDescriptorResync({ current: null, runtime: runtime1, deps: transportDeps }).plan;
  const ids = ['transport-host-body'];
  let reads = 0;
  Object.defineProperty(ids, '0', { enumerable: true, configurable: true, get() { reads += 1; return 'transport-host-body'; } });
  const getterResult = W3.commitDescriptorResync({ current: null, plan: plan2, appliedRuntime: runtime1, appliedBodyIds: ids, deps: transportDeps });
  assert.equal(getterResult.ok, false);
  assert.equal(reads, 0);
  assert.ok(errors(getterResult).includes('E_INPUT_ACCESSOR'));
});

console.log('\n29 W3 transport check groups passed');
