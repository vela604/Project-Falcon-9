'use strict';
// Falcon Heavy P4 pure transition planner tests. No body creation, worker,
// physics, persistence or live-state commit is performed by these tests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ROOT = path.resolve(__dirname, '..');
const CORE = path.join(ROOT, 'js', 'simJs', 'core');
const FILES = {
  p1: path.join(CORE, 'assemblyIdentity.js'),
  p2: path.join(CORE, 'assemblyRuntimeV2.js'),
  p4: path.join(CORE, 'assemblyRuntimeTransitions.js'),
  propulsion: path.join(CORE, 'assemblyPropulsion.js'),
};
for (const [key, file] of Object.entries(FILES)) assert.ok(fs.existsSync(file), 'missing ' + key + ': ' + file);
const source = Object.fromEntries(Object.entries(FILES).map(([key, file]) => [key, fs.readFileSync(file, 'utf8')]));
let passed = 0;
function check(name, fn) { try { fn(); } catch (error) { console.error('FAIL ' + name); console.error(error.stack || error); process.exit(1); } passed += 1; console.log('PASS ' + name); }
function context() { return vm.createContext({}); }
function load(ctx, key) { new vm.Script(source[key], { filename: FILES[key] }).runInContext(ctx); }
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
function same(actual, expected, message) { assert.deepStrictEqual(norm(actual), norm(expected), message); }
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
function codes(result) { return result.errors.map((entry) => /^\[([^\]]+)\]/.exec(entry)?.[1] || ''); }
const p1Context = context(); load(p1Context, 'p1'); const P1 = p1Context.AssemblyIdentity;
const p2Context = context(); load(p2Context, 'p2'); const P2 = p2Context.AssemblyRuntimeV2;
const propContext = context(); load(propContext, 'propulsion'); const PROP = propContext.AssemblyPropulsion;
const p4Context = context(); load(p4Context, 'p4'); const P4 = p4Context.AssemblyRuntimeTransitions;
const deps = { identity: P1, runtimeV2: P2 };
const slotLayouts = { center: ['C0', 'C1', 'C2'], upper: ['U0'], left: ['L0', 'L1'], right: ['R0'] };
function getComponentType(typeId) {
  const slots = slotLayouts[typeId];
  return slots ? { frame: { slots: slots.map((id) => ({ id })) } } : null;
}
function buildEnginesForRecord(record) {
  const layout = getComponentType(record.engineTypeId);
  if (!layout) return [];
  return layout.frame.slots.map((slot) => ({
    id: slot.id, Ve: 3000, veVacuum: 3200, maxMassFlowRate: 100,
    Fmax: 400000, minMassFlowRate: 0, Fmin: 0,
    massFlowRate: 0, targetMassFlowRate: 0, gimbal: false, gimbalMaxDeg: 0,
    gimbalDeg: 0, gimbalRateActDegS: 0, targetGimbalDeg: 0,
    targetGimbalRateDegS: NaN, targetGimbalAccelDegS2: NaN, currentF: 0,
  }));
}
function validateVehicleAssembly(assembly, sources) {
  const centralStack = sources.stacks.find((entry) => entry && entry.id === assembly.centralStackId);
  if (!centralStack) return { valid: false, errors: ['missing stack'] };
  const sideCores = ['left', 'right'].map((slotId) => {
    const side = (assembly.sideCores || []).find((entry) => entry && entry.slotId === slotId);
    const record = side && sources.fleet.find((entry) => entry && entry.id === side.recordId);
    return { slotId, record: record || null };
  });
  if (sideCores.some((entry) => !entry.record)) return { valid: false, errors: ['missing side'] };
  return { valid: true, errors: [], centralStack, sideCores };
}
function memberMaxFuel() { return 5000; }
const buildDeps = { identity: P1, assemblyPropulsion: PROP, validateVehicleAssembly, buildEnginesForRecord, memberMaxFuel, getComponentType };
function withStamp(runtime, stamp) {
  return { ...runtime, stamp: Object.freeze({ ...stamp }) };
}
function makeRuntime() {
  const centerId = 'center-record'; const upperId = 'upper-record';
  const leftId = 'left-record'; const rightId = 'right-record';
  const fleet = [
    { id: centerId, engineTypeId: 'center' }, { id: upperId, engineTypeId: 'upper' },
    { id: leftId, engineTypeId: 'left' }, { id: rightId, engineTypeId: 'right' },
  ];
  const stacks = [{ id: 'central-stack', members: [centerId, upperId] }];
  const assembly = { id: 'p4-test', centralStackId: 'central-stack', schemaVersion: 1,
    sideCores: [{ slotId: 'left', recordId: leftId }, { slotId: 'right', recordId: rightId }] };
  const input = {
    assembly, fleet, stacks, activeStack: stacks[0], activeStackId: 'central-stack',
    simStackMembers: [{ id: centerId }, { id: upperId }],
    hostBody: { id: 'p4-host-body', members: [{ id: centerId }, { id: upperId }], engines: slotLayouts.center.map((id) => ({ id })) },
    stamp: { epoch: 31, generation: 7, revision: 1 },
    sideFuelKg: { 'side-left:0': 1200, 'side-right:0': 1300 }, deps: buildDeps,
  };
  const built = P2.buildAssemblyRuntimeV2(input);
  assert.equal(built.ok, true, built.errors.join(' | '));
  return built.runtime;
}
function detachedBodyId(runtime, coreId) {
  const result = P1.buildDetachedBodyId({ epoch: runtime.stamp.epoch, generation: runtime.stamp.generation, coreId });
  assert.equal(result.ok, true, result.errors.join(' | '));
  return result.value;
}
function detachInput(runtime, coreId, knownBodyIds) {
  return { runtime, expectedStamp: runtime.stamp, coreId, knownBodyIds, deps };
}
function detachSuccess(runtime, coreId, knownBodyIds) {
  const result = P4.detachSideCore(detachInput(runtime, coreId, knownBodyIds));
  assert.equal(result.ok, true, result.errors.join(' | '));
  return result;
}
function centerBodyFor(runtime) {
  return {
    id: detachedBodyId(runtime, 'center'),
    members: [{ id: runtime.centerBinding.memberId }],
    engines: runtime.centerBinding.engineSlotIds.map((id) => ({ id })),
  };
}
function stagedInput(runtime, fromBodyId, centerBody, knownBodyIds) {
  return { runtime, expectedStamp: runtime.stamp, fromBodyId, centerBody, knownBodyIds, deps };
}

check('P4.1 module loads in an isolated VM and exports only a frozen transition API', () => {
  const fresh = context(); const before = Array.from(vm.runInContext('Reflect.ownKeys(globalThis)', fresh)).map(String);
  load(fresh, 'p4'); const after = Array.from(vm.runInContext('Reflect.ownKeys(globalThis)', fresh)).map(String);
  assert.deepEqual(after.filter((key) => !before.includes(key)), ['AssemblyRuntimeTransitions']);
  assert.equal(Object.isFrozen(fresh.AssemblyRuntimeTransitions), true);
  same(Reflect.ownKeys(P4).map(String), ['PHASE', 'SCHEMA_VERSION', 'SIDE_CORE_IDS', 'TRANSITION_KINDS', 'detachSideCore', 'remapCenterBinding']);
  assert.equal(P4.PHASE, 'P4'); assert.equal(P4.SCHEMA_VERSION, 1);
  same(P4.TRANSITION_KINDS, { SIDE_DETACH: 'side-detach', CENTER_REMAP: 'center-remap' });
  assert.equal(Object.isFrozen(P4.SIDE_CORE_IDS), true);
});
check('P4.2 side detach produces a new stamped runtime and P1-generated side body ID', () => {
  const runtime = makeRuntime();
  const result = detachSuccess(runtime, 'side-left', [runtime.originalHostBodyId]);
  assert.equal(result.runtime.stamp.revision, runtime.stamp.revision + 1);
  assert.equal(result.runtime.cores['side-left'].lifecycle, 'detached');
  assert.equal(result.runtime.cores['side-left'].bodyId, detachedBodyId(runtime, 'side-left'));
  assert.equal(result.transition.kind, 'side-detach');
  assert.equal(result.transition.externalAvailabilityChecked, true);
  assert.equal(result.transition.fromStamp, runtime.stamp);
  assert.equal(result.transition.toStamp, result.runtime.stamp);
  assert.equal(result.carrierBodyId, runtime.centerBinding.bodyId);
});
check('P4.3 side detach is move-not-copy: handoff keeps original engine array and object references', () => {
  const runtime = makeRuntime(); const side = runtime.cores['side-left'];
  const array = side.engines; const objects = array.slice();
  const result = detachSuccess(runtime, 'side-left', [runtime.originalHostBodyId]);
  assert.equal(result.handoff.engines, array);
  objects.forEach((engine, index) => assert.equal(result.handoff.engines[index], engine));
  same(result.handoff.engineUids, objects.map((engine) => engine.uid));
  assert.equal(result.handoff.fuelKg, side.fuelKg);
  assert.equal(result.handoff.capacityKg, side.capacityKg);
  assert.equal(result.handoff.recordId, side.recordId);
  assert.equal(result.handoff.memberId, side.memberId);
  assert.equal(result.runtime.cores['side-left'].engines, undefined);
  assert.equal(hasOwn(result.runtime.cores['side-left'], 'fuelKg'), false);
  assert.equal(hasOwn(result.runtime.cores['side-left'], 'capacityKg'), false);
});
check('P4.4 detach carries the untouched side and centre binding by reference', () => {
  const runtime = makeRuntime(); const other = runtime.cores['side-right']; const center = runtime.centerBinding;
  const result = detachSuccess(runtime, 'side-left', [runtime.originalHostBodyId]);
  assert.equal(result.runtime.cores['side-right'], other);
  assert.equal(result.runtime.centerBinding, center);
  assert.equal(result.runtime.originalHostBodyId, runtime.originalHostBodyId);
  assert.equal(result.runtime.assemblyId, runtime.assemblyId);
});
check('P4.5 sequential left/right detaches mint unique IDs and remove carrier only after both detach', () => {
  const runtime = makeRuntime();
  const first = detachSuccess(runtime, 'side-left', [runtime.originalHostBodyId]);
  assert.equal(first.carrierBodyId, runtime.centerBinding.bodyId);
  const second = detachSuccess(first.runtime, 'side-right', [runtime.originalHostBodyId, first.handoff.bodyId]);
  assert.equal(second.carrierBodyId, null);
  assert.notEqual(first.handoff.bodyId, second.handoff.bodyId);
  assert.equal(second.runtime.cores['side-left'].bodyId, first.handoff.bodyId);
  assert.equal(second.runtime.cores['side-right'].bodyId, second.handoff.bodyId);
});
check('P4.6 predecessor runtime, engine objects, inputs and dependencies are never mutated by a plan', () => {
  const runtime = makeRuntime(); const before = norm(structuredClone(runtime));
  const sideArray = runtime.cores['side-left'].engines; const sideEngine = sideArray[0];
  const input = detachInput(runtime, 'side-left', [runtime.originalHostBodyId]);
  const inputBefore = norm({ expectedStamp: input.expectedStamp, coreId: input.coreId, knownBodyIds: input.knownBodyIds });
  const result = P4.detachSideCore(input);
  assert.equal(result.ok, true, result.errors.join(' | '));
  same(runtime, JSON.parse(JSON.stringify(before)));
  assert.equal(runtime.cores['side-left'].engines, sideArray);
  assert.equal(runtime.cores['side-left'].engines[0], sideEngine);
  same({ expectedStamp: input.expectedStamp, coreId: input.coreId, knownBodyIds: input.knownBodyIds }, JSON.parse(JSON.stringify(inputBefore)));
});
check('P4.7 already-detached and invalid core IDs reject without a partial plan', () => {
  const runtime = makeRuntime();
  const first = detachSuccess(runtime, 'side-left', [runtime.originalHostBodyId]);
  const repeated = P4.detachSideCore(detachInput(first.runtime, 'side-left', [runtime.originalHostBodyId, first.handoff.bodyId]));
  assert.equal(repeated.ok, false); assert.equal(repeated.runtime, null); assert.ok(codes(repeated).includes('E_ALREADY_DETACHED'));
  const center = P4.detachSideCore(detachInput(runtime, 'center', [runtime.originalHostBodyId]));
  assert.equal(center.ok, false); assert.ok(codes(center).includes('E_CORE_ID'));
  const unknown = P4.detachSideCore(detachInput(runtime, 'left', [runtime.originalHostBodyId]));
  assert.equal(unknown.ok, false); assert.ok(codes(unknown).includes('E_CORE_ID'));
});
check('P4.8 body-ID collision against knownBodyIds rejects the detach', () => {
  const runtime = makeRuntime(); const candidate = detachedBodyId(runtime, 'side-left');
  const result = P4.detachSideCore(detachInput(runtime, 'side-left', [runtime.originalHostBodyId, candidate]));
  assert.equal(result.ok, false); assert.equal(result.runtime, null); assert.ok(codes(result).includes('E_BODY_ID_COLLISION'));
});
check('P4.9 malformed/duplicate knownBodyIds reject before a successor is returned', () => {
  const runtime = makeRuntime();
  for (const ids of [null, 'bad', [runtime.originalHostBodyId, runtime.originalHostBodyId], [' bad '], ['a\n']]) {
    const result = P4.detachSideCore(detachInput(runtime, 'side-left', ids));
    assert.equal(result.ok, false); assert.equal(result.runtime, null);
  }
});
check('P4.10 stale, future and invalid expected stamps reject', () => {
  const runtime = makeRuntime();
  const expected = [
    { epoch: 32, generation: 7, revision: 1 },
    { epoch: 31, generation: 6, revision: 1 },
    { epoch: 31, generation: 7, revision: 2 },
    { epoch: 31, generation: 7, revision: 0 },
  ];
  expected.forEach((stamp) => {
    const result = P4.detachSideCore({ runtime, expectedStamp: stamp, coreId: 'side-left', knownBodyIds: [], deps });
    assert.equal(result.ok, false); assert.ok(codes(result).includes('E_STAMP_STALE'));
  });
});
check('P4.11 revision overflow rejects detach atomically', () => {
  const base = makeRuntime(); const runtime = withStamp(base, { epoch: 31, generation: 7, revision: 0xFFFFFFFF });
  const before = norm(structuredClone(runtime));
  const result = P4.detachSideCore(detachInput(runtime, 'side-left', [runtime.originalHostBodyId]));
  assert.equal(result.ok, false); assert.ok(codes(result).includes('E_REVISION_OVERFLOW'));
  same(runtime, JSON.parse(JSON.stringify(before)));
});
check('P4.12 P4 requires the complete injected identity API and P2 validator', () => {
  const runtime = makeRuntime(); const badIdentity = Object.assign({}, P1); delete badIdentity.checkBodyIdAvailable;
  const result = P4.detachSideCore({ ...detachInput(runtime, 'side-left', []), deps: { identity: badIdentity, runtimeV2: P2 } });
  assert.equal(result.ok, false); assert.ok(codes(result).includes('E_DEP_MISSING'));
  const noP2 = P4.detachSideCore({ ...detachInput(runtime, 'side-left', []), deps: { identity: P1, runtimeV2: {} } });
  assert.equal(noP2.ok, false); assert.ok(codes(noP2).includes('E_DEP_MISSING'));
});

check('P4.13 centre remap succeeds only after both side cores are detached', () => {
  const runtime = makeRuntime();
  const left = detachSuccess(runtime, 'side-left', [runtime.originalHostBodyId]);
  const right = detachSuccess(left.runtime, 'side-right', [runtime.originalHostBodyId, left.handoff.bodyId]);
  const centerBody = centerBodyFor(right.runtime);
  const result = P4.remapCenterBinding(stagedInput(right.runtime, right.runtime.centerBinding.bodyId,
    centerBody, [right.runtime.originalHostBodyId, left.handoff.bodyId, right.handoff.bodyId]));
  assert.equal(result.ok, true, result.errors.join(' | '));
  assert.equal(result.runtime.centerBinding.phase, 'staged');
  assert.equal(result.runtime.centerBinding.bodyId, centerBody.id);
  assert.equal(result.runtime.originalHostBodyId, right.runtime.originalHostBodyId);
  assert.equal(result.runtime.stamp.revision, right.runtime.stamp.revision + 1);
  assert.equal(result.transition.kind, 'center-remap');
  assert.equal(result.transition.fromBodyId, right.runtime.centerBinding.bodyId);
  assert.equal(result.transition.toBodyId, centerBody.id);
  assert.equal(result.transition.externalAvailabilityChecked, true);
});
check('P4.14 remap preserves logical centre member/slot/UID mapping exactly', () => {
  const runtime = makeRuntime();
  const left = detachSuccess(runtime, 'side-left', [runtime.originalHostBodyId]);
  const right = detachSuccess(left.runtime, 'side-right', [runtime.originalHostBodyId, left.handoff.bodyId]);
  const oldBinding = right.runtime.centerBinding;
  const result = P4.remapCenterBinding(stagedInput(right.runtime, oldBinding.bodyId, centerBodyFor(right.runtime),
    [right.runtime.originalHostBodyId, left.handoff.bodyId, right.handoff.bodyId]));
  assert.equal(result.ok, true, result.errors.join(' | '));
  same(result.runtime.centerBinding.engineSlotIds, oldBinding.engineSlotIds);
  same(result.runtime.centerBinding.engineUids, oldBinding.engineUids);
  assert.equal(result.runtime.centerBinding.memberId, oldBinding.memberId);
  assert.equal(result.runtime.centerBinding.coreInstanceId, oldBinding.coreInstanceId);
  assert.equal(result.runtime.originalHostBodyId, oldBinding.bodyId);
});
check('P4.15 remap rejects while either side remains attached', () => {
  const runtime = makeRuntime();
  const left = detachSuccess(runtime, 'side-left', [runtime.originalHostBodyId]);
  const centerBody = centerBodyFor(left.runtime);
  const result = P4.remapCenterBinding(stagedInput(left.runtime, left.runtime.centerBinding.bodyId,
    centerBody, [left.runtime.originalHostBodyId, left.handoff.bodyId]));
  assert.equal(result.ok, false); assert.equal(result.runtime, null);
  assert.ok(codes(result).includes('E_CENTER_REMAP_SIDES_ATTACHED'));
});
check('P4.16 remap is a compare-and-swap and rejects stale fromBodyId and a second remap', () => {
  const runtime = makeRuntime();
  const left = detachSuccess(runtime, 'side-left', [runtime.originalHostBodyId]);
  const right = detachSuccess(left.runtime, 'side-right', [runtime.originalHostBodyId, left.handoff.bodyId]);
  const known = [right.runtime.originalHostBodyId, left.handoff.bodyId, right.handoff.bodyId];
  const wrongFrom = P4.remapCenterBinding(stagedInput(right.runtime, 'stale-body', centerBodyFor(right.runtime), known));
  assert.equal(wrongFrom.ok, false); assert.ok(codes(wrongFrom).includes('E_CENTER_REMAP_FROM_MISMATCH'));
  const staged = P4.remapCenterBinding(stagedInput(right.runtime, right.runtime.centerBinding.bodyId, centerBodyFor(right.runtime), known));
  assert.equal(staged.ok, true, staged.errors.join(' | '));
  const again = P4.remapCenterBinding(stagedInput(staged.runtime, staged.runtime.centerBinding.bodyId,
    { ...centerBodyFor(right.runtime), id: staged.runtime.centerBinding.bodyId }, known));
  assert.equal(again.ok, false); assert.ok(codes(again).includes('E_CENTER_ALREADY_STAGED'));
});
check('P4.17 remap rejects caller-supplied, wrong, legacy or colliding centre body IDs', () => {
  const runtime = makeRuntime();
  const left = detachSuccess(runtime, 'side-left', [runtime.originalHostBodyId]);
  const right = detachSuccess(left.runtime, 'side-right', [runtime.originalHostBodyId, left.handoff.bodyId]);
  const baseKnown = [right.runtime.originalHostBodyId, left.handoff.bodyId, right.handoff.bodyId];
  const target = detachedBodyId(right.runtime, 'center');
  const wrong = Object.assign(centerBodyFor(right.runtime), { id: 'discarded-center-booster' });
  const wrongResult = P4.remapCenterBinding(stagedInput(right.runtime, right.runtime.centerBinding.bodyId, wrong, baseKnown));
  assert.equal(wrongResult.ok, false); assert.ok(codes(wrongResult).includes('E_CENTER_REMAP_ID_MISMATCH'));
  const collision = P4.remapCenterBinding(stagedInput(right.runtime, right.runtime.centerBinding.bodyId,
    centerBodyFor(right.runtime), baseKnown.concat(target)));
  assert.equal(collision.ok, false); assert.ok(codes(collision).includes('E_BODY_ID_COLLISION'));
});
check('P4.18 remap validates observed centre member and ordered engine slots through P2', () => {
  const runtime = makeRuntime();
  const left = detachSuccess(runtime, 'side-left', [runtime.originalHostBodyId]);
  const right = detachSuccess(left.runtime, 'side-right', [runtime.originalHostBodyId, left.handoff.bodyId]);
  const known = [right.runtime.originalHostBodyId, left.handoff.bodyId, right.handoff.bodyId];
  const memberMismatch = centerBodyFor(right.runtime); memberMismatch.members[0].id = 'other-member';
  const a = P4.remapCenterBinding(stagedInput(right.runtime, right.runtime.centerBinding.bodyId, memberMismatch, known));
  assert.equal(a.ok, false); assert.ok(codes(a).includes('E_CENTER_BODY_INVALID'));
  const slotMismatch = centerBodyFor(right.runtime); slotMismatch.engines.reverse();
  const b = P4.remapCenterBinding(stagedInput(right.runtime, right.runtime.centerBinding.bodyId, slotMismatch, known));
  assert.equal(b.ok, false); assert.ok(codes(b).includes('E_CENTER_BODY_INVALID'));
});
check('P4.19 remap leaves original runtime and observed centre body unchanged', () => {
  const runtime = makeRuntime();
  const left = detachSuccess(runtime, 'side-left', [runtime.originalHostBodyId]);
  const right = detachSuccess(left.runtime, 'side-right', [runtime.originalHostBodyId, left.handoff.bodyId]);
  const before = norm(structuredClone(right.runtime));
  const body = centerBodyFor(right.runtime); const bodyBefore = norm(structuredClone(body));
  const result = P4.remapCenterBinding(stagedInput(right.runtime, right.runtime.centerBinding.bodyId, body,
    [right.runtime.originalHostBodyId, left.handoff.bodyId, right.handoff.bodyId]));
  assert.equal(result.ok, true, result.errors.join(' | '));
  same(right.runtime, JSON.parse(JSON.stringify(before)));
  same(body, JSON.parse(JSON.stringify(bodyBefore)));
});
check('P4.20 invalid remap dependencies and malformed centre observations fail with envelopes', () => {
  const runtime = makeRuntime();
  const left = detachSuccess(runtime, 'side-left', [runtime.originalHostBodyId]);
  const right = detachSuccess(left.runtime, 'side-right', [runtime.originalHostBodyId, left.handoff.bodyId]);
  const known = [right.runtime.originalHostBodyId, left.handoff.bodyId, right.handoff.bodyId];
  for (const centerBody of [null, {}, { id: 'wrong' }]) {
    const result = P4.remapCenterBinding(stagedInput(right.runtime, right.runtime.centerBinding.bodyId, centerBody, known));
    assert.equal(result.ok, false); assert.equal(result.runtime, null); assert.ok(Array.isArray(result.errors));
  }
});
check('P4.21 centre remap revision overflow rejects atomically', () => {
  const runtime = makeRuntime();
  const left = detachSuccess(runtime, 'side-left', [runtime.originalHostBodyId]);
  const right = detachSuccess(left.runtime, 'side-right', [runtime.originalHostBodyId, left.handoff.bodyId]);
  const overflowRuntime = withStamp(right.runtime, { epoch: right.runtime.stamp.epoch, generation: right.runtime.stamp.generation, revision: 0xFFFFFFFF });
  const before = norm(structuredClone(overflowRuntime));
  const result = P4.remapCenterBinding(stagedInput(overflowRuntime, overflowRuntime.centerBinding.bodyId,
    centerBodyFor(overflowRuntime), [overflowRuntime.originalHostBodyId, left.handoff.bodyId, right.handoff.bodyId]));
  assert.equal(result.ok, false); assert.ok(codes(result).includes('E_REVISION_OVERFLOW'));
  same(overflowRuntime, JSON.parse(JSON.stringify(before)));
});
check('P4.22 P2 remains transition-free; P4 is the sole owner of planner exports', () => {
  same(Reflect.ownKeys(P2).map(String).filter((key) => /detach|remap|transition/i.test(key)), []);
  assert.equal(typeof P4.detachSideCore, 'function'); assert.equal(typeof P4.remapCenterBinding, 'function');
  assert.equal(hasOwn(P4, 'createPhysicsBody'), false); assert.equal(hasOwn(P4, 'commit'), false);
});
check('P4.23 module has no global, storage, physics or worker integration side effects', () => {
  const stripped = source.p4.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1')
    .replace(/'(?:\\.|[^'\\])*'/g, ' ').replace(/"(?:\\.|[^"\\])*"/g, ' ')
    .replace(/`(?:\\.|[^`\\])*`/g, ' ');
  [ /\blocalStorage\b/, /\bsessionStorage\b/, /\bdocument\b/, /\bwindow\b/, /\bWorker\b/,
    /\bpostMessage\b/, /\bphysicsStep\b/, /\bstate\.bodies\b/, /\bMath\s*\.\s*random\b/, /\bDate\b/,
  ].forEach((pattern) => assert.equal(pattern.test(stripped), false, String(pattern)));
  const writes = stripped.match(/\broot\.[A-Za-z_$][\w$]*\s*=/g) || [];
  assert.deepEqual(writes, ['root.AssemblyRuntimeTransitions =']);
});

console.log('\nAll ' + passed + ' P4 check groups passed.');
