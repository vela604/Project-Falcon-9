'use strict';
// Falcon Heavy P3 acceptance tests. Node built-ins only; synthetic hardware
// fixtures + real P1, real P2 and real AssemblyPropulsion modules.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const CORE = path.join(ROOT, 'js', 'simJs', 'core');
const FILES = {
  p1: path.join(CORE, 'assemblyIdentity.js'),
  p2: path.join(CORE, 'assemblyRuntimeV2.js'),
  p3: path.join(CORE, 'assemblyRuntimeStateBufferV2.js'),
  propulsion: path.join(CORE, 'assemblyPropulsion.js'),
};
for (const [name, file] of Object.entries(FILES)) assert.ok(fs.existsSync(file), 'missing ' + name + ': ' + file);
const source = Object.fromEntries(Object.entries(FILES).map(([name, file]) => [name, fs.readFileSync(file, 'utf8')]));
let passed = 0;
function check(name, fn) { try { fn(); } catch (error) { console.error('FAIL ' + name); console.error(error.stack || error); process.exit(1); } passed += 1; console.log('PASS ' + name); }
function context() { return vm.createContext({}); }
function load(ctx, name) { new vm.Script(source[name], { filename: FILES[name] }).runInContext(ctx); }
function norm(value) {
  if (typeof value === 'number') return Number.isNaN(value) ? '__NaN__' : Object.is(value, -0) ? '__-0__' : value;
  if (value === undefined) return '__undefined__';
  if (typeof value === 'function') return '__function__';
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return Array.from(value, norm);
  const out = {};
  Reflect.ownKeys(value).forEach((key) => { out[String(key)] = norm(value[key]); });
  return out;
}
function same(a, b, message) { assert.deepStrictEqual(norm(a), norm(b), message); }
function hasOwn(object, key) { return Object.prototype.hasOwnProperty.call(object, key); }

// Separate module realms: this proves the codec has no ambient dependency on
// the P1/P2/propulsion globals. The actual API objects are injected at call time.
const p1Context = context(); load(p1Context, 'p1'); const P1 = p1Context.AssemblyIdentity;
const p2Context = context(); load(p2Context, 'p2'); const P2 = p2Context.AssemblyRuntimeV2;
const propulsionContext = context(); load(propulsionContext, 'propulsion');
const PROP = propulsionContext.AssemblyPropulsion;
const p3Context = context(); load(p3Context, 'p3'); const P3 = p3Context.AssemblyRuntimeStateBufferV2;
const deps = { runtimeV2: P2, identity: P1 };

const layouts = {
  center: ['C0', 'C1', 'C2'],
  upper: ['U0'],
  left: ['L0', 'L1'],
  right: ['R0'],
};
const calls = { validate: 0, engines: 0, fuel: 0 };
function getComponentType(typeId) {
  const slots = layouts[typeId];
  return slots ? { frame: { slots: slots.map((id) => ({ id })) } } : null;
}
function buildEnginesForRecord(record) {
  calls.engines += 1;
  const component = getComponentType(record.engineTypeId);
  if (!component) return [];
  return component.frame.slots.map((slot) => ({
    id: slot.id, Ve: 3000, veVacuum: 3200, maxMassFlowRate: 100,
    Fmax: 400000, minMassFlowRate: 0, Fmin: 0,
    massFlowRate: 0, targetMassFlowRate: 0,
    gimbal: false, gimbalMaxDeg: 0, gimbalDeg: 0, gimbalRateActDegS: 0,
    targetGimbalDeg: 0, targetGimbalRateDegS: NaN, targetGimbalAccelDegS2: NaN,
    currentF: 0,
  }));
}
function validateVehicleAssembly(assembly, sources) {
  calls.validate += 1;
  const centralStack = sources.stacks.find((entry) => entry && entry.id === assembly.centralStackId);
  if (!centralStack) return { valid: false, errors: ['central stack missing'] };
  const sideCores = ['left', 'right'].map((slotId) => {
    const slot = (assembly.sideCores || []).find((entry) => entry && entry.slotId === slotId);
    const record = slot && sources.fleet.find((entry) => entry && entry.id === slot.recordId);
    return { slotId, record: record || null };
  });
  if (sideCores.some((entry) => !entry.record)) return { valid: false, errors: ['side record missing'] };
  return { valid: true, errors: [], centralStack, sideCores };
}
function memberMaxFuel() { return 5000; }
const identity = P1;
const buildDeps = { identity, assemblyPropulsion: PROP, validateVehicleAssembly, buildEnginesForRecord, memberMaxFuel, getComponentType };
const CORE_IDS = ['side-left', 'side-right'];
function makeRuntime() {
  const centerId = 'center-record'; const upperId = 'upper-record';
  const leftId = 'side-left-record'; const rightId = 'side-right-record';
  const fleet = [
    { id: centerId, engineTypeId: 'center' },
    { id: upperId, engineTypeId: 'upper' },
    { id: leftId, engineTypeId: 'left' },
    { id: rightId, engineTypeId: 'right' },
  ];
  const stacks = [{ id: 'central-stack', members: [centerId, upperId] }];
  const assembly = {
    id: 'p3-test-assembly', centralStackId: 'central-stack', schemaVersion: 1,
    sideCores: [{ slotId: 'left', recordId: leftId }, { slotId: 'right', recordId: rightId }],
  };
  const input = {
    assembly, fleet, stacks, activeStack: stacks[0], activeStackId: 'central-stack',
    simStackMembers: [{ id: centerId }, { id: upperId }],
    hostBody: {
      id: 'p3-host-body', members: [{ id: centerId }, { id: upperId }],
      engines: layouts.center.map((id) => ({ id })),
    },
    stamp: { epoch: 27, generation: 3, revision: 1 },
    sideFuelKg: { 'side-left:0': 1200, 'side-right:0': 1300 }, deps: buildDeps,
  };
  const result = P2.buildAssemblyRuntimeV2(input);
  assert.equal(result.ok, true, result.errors.join(' | '));
  return result.runtime;
}
function detach(runtime, coreId) {
  const copy = structuredClone(runtime);
  const previous = copy.cores[coreId];
  const body = P1.buildDetachedBodyId({ epoch: copy.stamp.epoch, generation: copy.stamp.generation, coreId });
  assert.equal(body.ok, true, body.errors.join(' | '));
  copy.cores[coreId] = {
    coreInstanceId: previous.coreInstanceId, slotId: previous.slotId,
    lifecycle: 'detached', recordId: previous.recordId, memberId: previous.memberId,
    memberIndex: previous.memberIndex, tankKey: previous.tankKey, bodyId: body.value,
  };
  return copy;
}
function codecInput(runtime) { return { runtime, deps }; }
function makePacket(runtime) {
  const result = P3.createAssemblyHotStateBufferV2(codecInput(runtime));
  assert.equal(result.ok, true, result.errors.join(' | '));
  return result.packet;
}
function encode(runtime, packet) {
  const result = P3.encodeAssemblyHotStateV2(packet, codecInput(runtime));
  assert.equal(result.ok, true, result.errors.join(' | '));
  return result;
}
function setHot(runtime, valueBase) {
  let n = valueBase;
  CORE_IDS.forEach((coreId) => {
    const side = runtime.cores[coreId];
    if (side.lifecycle !== 'attached') return;
    side.engines.forEach((engine) => {
      engine.massFlowRate = n++;
      engine.currentF = n++;
      engine.gimbalDeg = 0;
      engine.gimbalRateActDegS = 0;
    });
    side.fuelKg = n++;
  });
}
function runtimeHotSnapshot(runtime) {
  const out = {};
  CORE_IDS.forEach((coreId) => {
    const side = runtime.cores[coreId];
    if (side.lifecycle !== 'attached') return;
    out[coreId] = {
      fuelKg: side.fuelKg,
      engines: side.engines.map((engine) => Object.fromEntries(P3.HOT_ENGINE_FIELDS.map((field) => [field, engine[field]]))),
    };
  });
  return out;
}
function errorCodes(result) { return result.errors.map((entry) => /^\[([^\]]+)\]/.exec(entry)?.[1] || ''); }

check('P3.1 module loads in an isolated VM and creates only AssemblyRuntimeStateBufferV2', () => {
  const fresh = context();
  const before = Array.from(vm.runInContext('Reflect.ownKeys(globalThis)', fresh)).map(String);
  load(fresh, 'p3');
  const after = Array.from(vm.runInContext('Reflect.ownKeys(globalThis)', fresh)).map(String);
  assert.deepEqual(after.filter((key) => !before.includes(key)), ['AssemblyRuntimeStateBufferV2']);
  assert.equal(Object.isFrozen(fresh.AssemblyRuntimeStateBufferV2), true);
});
check('P3.2 exported codec schema and immutable constants are exact', () => {
  same(Reflect.ownKeys(P3).map(String), [
    'PHASE', 'SCHEMA_VERSION', 'MAGIC', 'SIDE_CORE_IDS', 'HOT_ENGINE_FIELDS', 'HEADER_FLOATS',
    'FLOATS_PER_ENGINE', 'createAssemblyHotStateBufferV2', 'encodeAssemblyHotStateV2',
    'validateAssemblyHotStatePacketV2', 'decodeAssemblyHotStateV2',
  ]);
  assert.equal(P3.PHASE, 'P3'); assert.equal(P3.SCHEMA_VERSION, 2);
  assert.equal(P3.HEADER_FLOATS, 13); assert.equal(P3.FLOATS_PER_ENGINE, 4);
  assert.deepEqual(Array.from(P3.HOT_ENGINE_FIELDS), ['massFlowRate', 'currentF', 'gimbalDeg', 'gimbalRateActDegS']);
  assert.equal(Object.isFrozen(P3.SIDE_CORE_IDS), true); assert.equal(Object.isFrozen(P3.HOT_ENGINE_FIELDS), true);
  assert.equal(P3.MAGIC, 0x46483243);
});
check('P3.3 packet layout contains only attached side engines and no centre payload', () => {
  const runtime = makeRuntime(); const created = makePacket(runtime); const packet = created;
  assert.equal(packet.sideMask, 3); same(packet.attachedSideIds, CORE_IDS);
  same(packet.engineCounts, { 'side-left': 2, 'side-right': 1 });
  assert.equal(packet.floatLength, 13 + 4 * 3);
  assert.equal(packet.payloadOffsets['side-left'], 13);
  assert.equal(packet.payloadOffsets['side-right'], 21);
  assert.equal(hasOwn(packet.engineCounts, 'center'), false);
  assert.equal(hasOwn(packet.payloadOffsets, 'center'), false);
  assert.equal(packet.buffer[10], NaN); // the packet is not encoded yet.
  assert.equal(Number.isNaN(packet.buffer[10]), true);
  assert.equal(packet.buffer[13], NaN); assert.equal(Number.isNaN(packet.buffer[13]), true);
  const desc = P2.deriveLayoutDescriptor(runtime, { identity: P1 });
  assert.equal(desc.ok, true); assert.ok(packet.layoutSignature.length > 0);
  assert.ok(packet.layoutSignature.includes(desc.value.assemblyId));
});
check('P3.4 encode writes only attached side fuel and four hot fields in deterministic order', () => {
  const runtime = makeRuntime(); setHot(runtime, 10);
  const centre = runtime.centerBinding;
  const packet = makePacket(runtime);
  encode(runtime, packet);
  assert.equal(packet.buffer[10], runtime.cores['side-left'].fuelKg);
  assert.equal(packet.buffer[11], runtime.cores['side-right'].fuelKg);
  assert.equal(Number.isNaN(packet.buffer[13 + 2]), false);
  assert.equal(packet.buffer[13], runtime.cores['side-left'].engines[0].massFlowRate);
  assert.equal(packet.buffer[14], runtime.cores['side-left'].engines[0].currentF);
  assert.equal(packet.buffer[15], runtime.cores['side-left'].engines[0].gimbalDeg);
  assert.equal(packet.buffer[16], runtime.cores['side-left'].engines[0].gimbalRateActDegS);
  assert.equal(packet.buffer[21], runtime.cores['side-right'].engines[0].massFlowRate);
  assert.equal(runtime.centerBinding, centre);
});
check('P3.5 decode round-trips attached side values in place without touching centre or detached bodies', () => {
  const runtime = makeRuntime(); setHot(runtime, 20);
  const packet = makePacket(runtime); encode(runtime, packet);
  const oldObjects = {
    leftArray: runtime.cores['side-left'].engines,
    rightArray: runtime.cores['side-right'].engines,
    leftEngines: runtime.cores['side-left'].engines.slice(),
    rightEngines: runtime.cores['side-right'].engines.slice(),
    center: runtime.centerBinding,
  };
  const expected = runtimeHotSnapshot(runtime);
  runtime.cores['side-left'].fuelKg = 1; runtime.cores['side-right'].fuelKg = 2;
  CORE_IDS.forEach((sideId) => runtime.cores[sideId].engines.forEach((engine) => {
    P3.HOT_ENGINE_FIELDS.forEach((field) => { engine[field] = 0; });
  }));
  const decoded = P3.decodeAssemblyHotStateV2(packet, codecInput(runtime));
  assert.equal(decoded.ok, true, decoded.errors.join(' | '));
  same(runtimeHotSnapshot(runtime), expected);
  assert.equal(runtime.cores['side-left'].engines, oldObjects.leftArray);
  assert.equal(runtime.cores['side-right'].engines, oldObjects.rightArray);
  oldObjects.leftEngines.forEach((e, i) => assert.equal(runtime.cores['side-left'].engines[i], e));
  oldObjects.rightEngines.forEach((e, i) => assert.equal(runtime.cores['side-right'].engines[i], e));
  assert.equal(runtime.centerBinding, oldObjects.center);
});
check('P3.6 left-only, right-only and no-side-attached masks use variable layouts without fake cores', () => {
  const both = makeRuntime();
  const variants = [
    { runtime: detach(both, 'side-right'), mask: 1, ids: ['side-left'], counts: { 'side-left': 2, 'side-right': 0 }, floats: 21 },
    { runtime: detach(both, 'side-left'), mask: 2, ids: ['side-right'], counts: { 'side-left': 0, 'side-right': 1 }, floats: 17 },
    { runtime: detach(detach(both, 'side-left'), 'side-right'), mask: 0, ids: [], counts: { 'side-left': 0, 'side-right': 0 }, floats: 13 },
  ];
  variants.forEach(({ runtime, mask, ids, counts, floats }) => {
    const packet = makePacket(runtime);
    assert.equal(packet.sideMask, mask); same(packet.attachedSideIds, ids); same(packet.engineCounts, counts);
    assert.equal(packet.floatLength, floats);
    if (mask === 2) assert.equal(packet.payloadOffsets['side-right'], 13);
    if (mask === 1) assert.equal(packet.payloadOffsets['side-left'], 13);
    if (mask === 0) {
      assert.equal(packet.payloadOffsets['side-left'], null); assert.equal(packet.payloadOffsets['side-right'], null);
    }
    encode(runtime, packet);
    assert.equal(P3.validateAssemblyHotStatePacketV2(packet, codecInput(runtime)).ok, true);
  });
});
check('P3.7 detached side fuel cells remain NaN and detached side payload is absent', () => {
  const runtime = detach(makeRuntime(), 'side-left');
  const packet = makePacket(runtime); encode(runtime, packet);
  assert.equal(Number.isNaN(packet.buffer[10]), true);
  assert.equal(packet.buffer[11], runtime.cores['side-right'].fuelKg);
  assert.equal(packet.engineCounts['side-left'], 0);
  assert.equal(packet.payloadOffsets['side-left'], null);
});
check('P3.8 packet is rejected after runtime stamp generation or revision changes', () => {
  const runtime = makeRuntime(); const packet = makePacket(runtime); encode(runtime, packet);
  const generation = structuredClone(runtime); generation.stamp.generation += 1;
  assert.equal(P3.validateAssemblyHotStatePacketV2(packet, codecInput(generation)).ok, false);
  const revision = structuredClone(runtime); revision.stamp.revision += 1;
  assert.equal(P3.validateAssemblyHotStatePacketV2(packet, codecInput(revision)).ok, false);
  assert.ok(errorCodes(P3.validateAssemblyHotStatePacketV2(packet, codecInput(revision))).includes('E_STAMP_STALE'));
});
check('P3.9 packet is rejected after a structural layout/identity change at the same stamp', () => {
  const runtime = makeRuntime(); const packet = makePacket(runtime); encode(runtime, packet);
  const changed = structuredClone(runtime);
  changed.cores['side-left'].engines[0].uid += '-changed';
  const result = P3.validateAssemblyHotStatePacketV2(packet, codecInput(changed));
  assert.equal(result.ok, false); assert.ok(errorCodes(result).some((code) => ['E_RUNTIME_V2_REJECTED', 'E_LAYOUT_STALE'].includes(code)));
});
check('P3.10 corrupted header fields and layout hash are rejected', () => {
  const runtime = makeRuntime();
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 12].forEach((index) => {
    const packet = makePacket(runtime); encode(runtime, packet); packet.buffer[index] += 1;
    assert.equal(P3.validateAssemblyHotStatePacketV2(packet, codecInput(runtime)).ok, false, 'header ' + index);
  });
});
check('P3.11 corrupted payload numeric values and fuel are rejected', () => {
  const runtime = makeRuntime(); const original = makePacket(runtime); encode(runtime, original);
  [NaN, Infinity, -1].forEach((value) => {
    const packet = makePacket(runtime); encode(runtime, packet); packet.buffer[13] = value;
    assert.equal(P3.validateAssemblyHotStatePacketV2(packet, codecInput(runtime)).ok, false);
  });
  const badFuel = makePacket(runtime); encode(runtime, badFuel); badFuel.buffer[10] = -1;
  assert.equal(P3.validateAssemblyHotStatePacketV2(badFuel, codecInput(runtime)).ok, false);
  const overFuel = makePacket(runtime); encode(runtime, overFuel); overFuel.buffer[10] = 99999;
  assert.equal(P3.validateAssemblyHotStatePacketV2(overFuel, codecInput(runtime)).ok, false);
});
check('P3.12 encode validates every input before the first packet write', () => {
  const runtime = makeRuntime();
  runtime.cores['side-right'].engines[0].currentF = Infinity;
  const packet = makePacket(runtime); const before = Array.from(packet.buffer);
  const result = P3.encodeAssemblyHotStateV2(packet, codecInput(runtime));
  assert.equal(result.ok, false);
  same(Array.from(packet.buffer), before, 'failed encode modified buffer');
});
check('P3.13 decode validates all values before changing any engine or fuel target', () => {
  const runtime = makeRuntime(); const packet = makePacket(runtime); encode(runtime, packet);
  packet.buffer[packet.payloadOffsets['side-right']] = Infinity;
  const before = runtimeHotSnapshot(runtime);
  const decoded = P3.decodeAssemblyHotStateV2(packet, codecInput(runtime));
  assert.equal(decoded.ok, false); assert.equal(decoded.decoded, null);
  same(runtimeHotSnapshot(runtime), before, 'failed decode partially applied earlier side');
});
check('P3.14 decode preflights writability and fails atomically for a read-only hot target', () => {
  const runtime = makeRuntime(); const packet = makePacket(runtime); encode(runtime, packet);
  const before = runtimeHotSnapshot(runtime);
  Object.defineProperty(runtime.cores['side-right'].engines[0], 'currentF', {
    value: runtime.cores['side-right'].engines[0].currentF, enumerable: true, writable: false, configurable: true,
  });
  const decoded = P3.decodeAssemblyHotStateV2(packet, codecInput(runtime));
  assert.equal(decoded.ok, false);
  same(runtimeHotSnapshot(runtime), before, 'decode modified left or fuel before discovering read-only right target');
});
check('P3.15 packet metadata uses a closed schema and rejects tampering', () => {
  const runtime = makeRuntime(); const packet = makePacket(runtime); encode(runtime, packet);
  const changed = Object.assign({}, packet, { sideMask: 1 });
  assert.equal(P3.validateAssemblyHotStatePacketV2(changed, codecInput(runtime)).ok, false);
  const extra = Object.assign({}, packet, { centerFuelKg: 50 });
  assert.equal(P3.validateAssemblyHotStatePacketV2(extra, codecInput(runtime)).ok, false);
  const changedIds = Object.assign({}, packet, { attachedSideIds: ['side-right', 'side-left'] });
  assert.equal(P3.validateAssemblyHotStatePacketV2(changedIds, codecInput(runtime)).ok, false);
});
check('P3.16 malformed dependencies and P2 result failures return safe envelopes', () => {
  const runtime = makeRuntime(); const packet = makePacket(runtime);
  [null, {}, { runtimeV2: P2 }, { runtimeV2: {}, identity: P1 }].forEach((badDeps) => {
    const result = P3.createAssemblyHotStateBufferV2({ runtime, deps: badDeps });
    assert.equal(result.ok, false); assert.equal(result.packet, null); assert.ok(Array.isArray(result.errors));
  });
  const badP2 = { deriveLayoutDescriptor() { throw new Error('tripwire'); } };
  const result = P3.createAssemblyHotStateBufferV2({ runtime, deps: { runtimeV2: badP2, identity: P1 } });
  assert.equal(result.ok, false); assert.ok(errorCodes(result).includes('E_RUNTIME_V2_THREW'));
});
check('P3.17 accessors and malformed runtime objects fail without invoking getters', () => {
  const runtime = makeRuntime();
  let reads = 0;
  Object.defineProperty(runtime.cores['side-left'].engines[0], 'massFlowRate', {
    enumerable: true, configurable: true, get() { reads += 1; throw new Error('getter ran'); },
  });
  const result = P3.createAssemblyHotStateBufferV2(codecInput(runtime));
  assert.equal(result.ok, false); assert.equal(reads, 0);
});
check('P3.18 hostile packet metadata getters are rejected without invocation', () => {
  const runtime = makeRuntime(); const packet = makePacket(runtime); encode(runtime, packet);
  let reads = 0;
  const hostile = Object.assign({}, packet);
  Object.defineProperty(hostile, 'layoutSignature', { enumerable: true, get() { reads += 1; return packet.layoutSignature; } });
  const result = P3.validateAssemblyHotStatePacketV2(hostile, codecInput(runtime));
  assert.equal(result.ok, false); assert.equal(reads, 0);
});
check('P3.19 P2 lifecycle change invalidates a packet even when the attached side count is unchanged', () => {
  const runtime = makeRuntime(); const packet = makePacket(runtime); encode(runtime, packet);
  const changed = detach(runtime, 'side-left');
  const result = P3.validateAssemblyHotStatePacketV2(packet, codecInput(changed));
  assert.equal(result.ok, false); assert.ok(errorCodes(result).includes('E_SIDE_MASK') || errorCodes(result).includes('E_LAYOUT_STALE'));
});
check('P3.20 no centre-owned hot state, fuel or engine objects are written during decode', () => {
  const runtime = makeRuntime(); const packet = makePacket(runtime); encode(runtime, packet);
  const centerEngines = [{ id: 'center-only-engine', massFlowRate: 999, currentF: 999 }];
  const centreBefore = structuredClone(centerEngines);
  const centerBindingBefore = structuredClone(runtime.centerBinding);
  const decoded = P3.decodeAssemblyHotStateV2(packet, codecInput(runtime));
  assert.equal(decoded.ok, true, decoded.errors.join(' | '));
  same(centerEngines, centreBefore); same(runtime.centerBinding, centerBindingBefore);
});
check('P3.21 all-detached packet is a valid lifecycle-only empty hot payload', () => {
  const runtime = detach(detach(makeRuntime(), 'side-left'), 'side-right');
  const packet = makePacket(runtime);
  assert.equal(packet.sideMask, 0); assert.equal(packet.floatLength, P3.HEADER_FLOATS);
  encode(runtime, packet);
  assert.equal(P3.validateAssemblyHotStatePacketV2(packet, codecInput(runtime)).ok, true);
  const decoded = P3.decodeAssemblyHotStateV2(packet, codecInput(runtime));
  assert.equal(decoded.ok, true, decoded.errors.join(' | '));
  same(decoded.decoded.attachedSideIds, []); same(decoded.decoded.sideFuelKg, {});
});
check('P3.22 empty/partial/stale/truncated/cross-buffer Float64Array views reject', () => {
  const runtime = makeRuntime(); const packet = makePacket(runtime); encode(runtime, packet);
  const variants = [
    new Float64Array(0), new Float64Array(packet.buffer.length - 1),
    new Float64Array(new ArrayBuffer(packet.buffer.byteLength + 8), 8, packet.buffer.length),
  ];
  variants.forEach((buffer) => {
    const altered = Object.assign({}, packet, { buffer });
    assert.equal(P3.validateAssemblyHotStatePacketV2(altered, codecInput(runtime)).ok, false);
  });
});
check('P3.23 allocation and layout guards reject impossible or malformed engine arrays', () => {
  const runtime = makeRuntime();
  const invalid = structuredClone(runtime);
  invalid.cores['side-left'].engines = [];
  const result = P3.createAssemblyHotStateBufferV2(codecInput(invalid));
  assert.equal(result.ok, false);
});


check('P3.24 packet metadata is deeply frozen while the Float64Array payload stays writable', () => {
  const packet = makePacket(makeRuntime());
  assert.equal(Object.isFrozen(packet), true);
  ['stamp', 'attachedSideIds', 'engineCounts', 'payloadOffsets'].forEach((key) => {
    assert.equal(Object.isFrozen(packet[key]), true, key + ' must be frozen');
  });
  assert.equal(Object.isFrozen(packet.buffer), false, 'typed-array payload must remain writable');
  assert.equal(Reflect.set(packet.stamp, 'revision', 99), false);
  assert.equal(Reflect.set(packet.engineCounts, 'side-left', 99), false);
  assert.equal(Reflect.set(packet, 'sideMask', 0), false);
});
check('P3.25 P2 layout validation/descriptor derivation is called once per codec operation', () => {
  const runtime = makeRuntime();
  let callsToDescriptor = 0;
  const wrapped = Object.assign({}, P2, {
    deriveLayoutDescriptor(value, options) {
      callsToDescriptor += 1;
      return P2.deriveLayoutDescriptor(value, options);
    },
  });
  const localDeps = { runtimeV2: wrapped, identity: P1 };
  const created = P3.createAssemblyHotStateBufferV2({ runtime, deps: localDeps });
  assert.equal(created.ok, true, created.errors.join(' | '));
  assert.equal(callsToDescriptor, 1, 'P2 must not be redundantly validated and described');
  callsToDescriptor = 0;
  const encoded = P3.encodeAssemblyHotStateV2(created.packet, { runtime, deps: localDeps });
  assert.equal(encoded.ok, true, encoded.errors.join(' | '));
  assert.equal(callsToDescriptor, 1);
});
check('P3.26 malformed P2 descriptor envelopes fail closed before allocation', () => {
  const runtime = makeRuntime();
  const malformed = {
    deriveLayoutDescriptor() { return { ok: true, errors: [], value: { schemaVersion: 1 } }; },
  };
  const result = P3.createAssemblyHotStateBufferV2({ runtime, deps: { runtimeV2: malformed, identity: P1 } });
  assert.equal(result.ok, false); assert.equal(result.packet, null);
  assert.ok(errorCodes(result).includes('E_INPUT_SHAPE') || errorCodes(result).includes('E_LAYOUT_DESCRIPTOR'));
});
check('P3.27 engine hardware constraints are enforced for gimbal and maximum flow', () => {
  const runtime = makeRuntime();
  const engine = runtime.cores['side-left'].engines[0];
  engine.gimbal = true; engine.gimbalMaxDeg = 4; engine.gimbalDeg = 4;
  engine.massFlowRate = 100; engine.currentF = 10;
  const packet = makePacket(runtime);
  assert.equal(encode(runtime, packet).ok, true);
  engine.gimbalDeg = 4.01;
  const badGimbal = P3.encodeAssemblyHotStateV2(makePacket(runtime), codecInput(runtime));
  assert.equal(badGimbal.ok, false);
  engine.gimbal = 'yes';
  const badCapability = P3.createAssemblyHotStateBufferV2(codecInput(runtime));
  assert.equal(badCapability.ok, false);
  engine.gimbal = false; engine.gimbalDeg = 0; engine.gimbalMaxDeg = 0;
  engine.massFlowRate = 100.01;
  const badFlow = P3.encodeAssemblyHotStateV2(makePacket(runtime), codecInput(runtime));
  assert.equal(badFlow.ok, false);
});
check('P3.28 fuel exactly at tank capacity is accepted; above-capacity remains rejected', () => {
  const runtime = makeRuntime();
  runtime.cores['side-left'].fuelKg = runtime.cores['side-left'].capacityKg;
  const packet = makePacket(runtime);
  assert.equal(encode(runtime, packet).ok, true);
  packet.buffer[10] = runtime.cores['side-left'].capacityKg + 0.0001;
  assert.equal(P3.validateAssemblyHotStatePacketV2(packet, codecInput(runtime)).ok, false);
});
check('P3.29 ordered side engine identity is part of the P2-derived layout signature', () => {
  const runtime = makeRuntime();
  const packet = makePacket(runtime);
  const changed = structuredClone(runtime);
  const reordered = changed.cores['side-left'].engines.reverse();
  const uidResult = P1.deriveEngineUidList('side-left', reordered.map((engine, slotIndex) => ({
    memberIndex: 0, memberId: changed.cores['side-left'].memberId, slotIndex, slotId: engine.id,
  })));
  assert.equal(uidResult.ok, true, uidResult.errors.join(' | '));
  reordered.forEach((engine, index) => { engine.uid = uidResult.value[index]; });
  const fresh = makePacket(changed);
  assert.notEqual(packet.layoutSignature, fresh.layoutSignature);
  assert.equal(P3.validateAssemblyHotStatePacketV2(packet, codecInput(changed)).ok, false);
});
check('P3.30 module has no ambient app/worker dependencies and writes exactly one global', () => {
  const stripped = source.p3
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    .replace(/'(?:\\.|[^'\\])*'/g, ' ')
    .replace(/"(?:\\.|[^"\\])*"/g, ' ')
    .replace(/`(?:\\.|[^`\\])*`/g, ' ');
  [ /\blocalStorage\b/, /\bsessionStorage\b/, /\bdocument\b/, /\bwindow\b/,
    /\bpostMessage\b/, /\bWorker\b/, /\bfetch\b/, /\bXMLHttpRequest\b/,
    /\bsetTimeout\b/, /\bsetInterval\b/, /\brequestAnimationFrame\b/,
    /\bDate\b/, /\bMath\s*\.\s*random\b/, /\bCONFIG\b/, /\bphysics\b/,
  ].forEach((pattern) => assert.equal(pattern.test(stripped), false, String(pattern)));
  const writes = stripped.match(/\broot\.[A-Za-z_$][\w$]*\s*=/g) || [];
  assert.deepEqual(writes, ['root.AssemblyRuntimeStateBufferV2 =']);
  assert.equal((stripped.match(/\bglobalThis\b/g) || []).length, 1);
});
check('P3.31 detached body identity affects signature but detached body hot state is never serialized', () => {
  const runtime = detach(makeRuntime(), 'side-left');
  const packet = makePacket(runtime); encode(runtime, packet);
  assert.ok(packet.layoutSignature.includes(runtime.cores['side-left'].bodyId));
  assert.equal(packet.sideMask, 2);
  assert.equal(packet.engineCounts['side-left'], 0);
  assert.equal(packet.payloadOffsets['side-left'], null);
  assert.equal(Number.isNaN(packet.buffer[10]), true);
});
check('P3.32 successful encode leaves engine arrays/objects and the centre binding untouched', () => {
  const runtime = makeRuntime();
  const leftArray = runtime.cores['side-left'].engines;
  const rightArray = runtime.cores['side-right'].engines;
  const leftObjects = leftArray.slice(); const rightObjects = rightArray.slice();
  const centreBinding = runtime.centerBinding;
  const packet = makePacket(runtime);
  encode(runtime, packet);
  assert.equal(runtime.cores['side-left'].engines, leftArray);
  assert.equal(runtime.cores['side-right'].engines, rightArray);
  leftObjects.forEach((engine, index) => assert.equal(leftArray[index], engine));
  rightObjects.forEach((engine, index) => assert.equal(rightArray[index], engine));
  assert.equal(runtime.centerBinding, centreBinding);
});

console.log('\nAll ' + passed + ' P3 check groups passed.');
