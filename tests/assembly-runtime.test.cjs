// Standalone regression tests for Falcon Heavy Phase 1B.5a (independent core
// runtime data model). Run from the repository root:
//   node tests/assembly-runtime.test.cjs
// Node built-ins only. ALL fixture values are SYNTHETIC test data; none is a
// real Falcon Heavy (or Falcon 9) measurement. The runtime module is loaded in
// its OWN empty VM context, so it can only reach what is injected through deps.
const baseAssert = require('assert').strict;
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
const runtimePath = path.join(root, 'js', 'simJs', 'core', 'assemblyRuntime.js');
const propulsionPath = path.join(root, 'js', 'simJs', 'core', 'assemblyPropulsion.js');
const vehiclePath = path.join(root, 'js', 'simJs', 'core', 'vehicle.js');
const assembliesPath = path.join(root, 'js', 'vehicleAssemblies.js');
const runtimeSource = read('js', 'simJs', 'core', 'assemblyRuntime.js');
const propulsionSource = read('js', 'simJs', 'core', 'assemblyPropulsion.js');
const vehicleSource = read('js', 'simJs', 'core', 'vehicle.js');
const assembliesSource = read('js', 'vehicleAssemblies.js');

// Objects created inside a vm context have a different realm's prototypes, so
// strict deepEqual compares JSON-normalised copies. NaN becomes null in JSON,
// so NaN-sensitive checks below use Object.is explicitly.
const plain = (v) => JSON.parse(JSON.stringify(v));
const assert = Object.assign((...a) => baseAssert(...a), baseAssert, {
  deepEqual: (a, b, m) => baseAssert.deepEqual(plain(a), plain(b), m),
  notDeepEqual: (a, b, m) => baseAssert.notDeepEqual(plain(a), plain(b), m),
});

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  process.stdout.write('PASS ' + name + '\n');
}

// ------------------------------------------------------------- fixtures
const SLOT_IDS = ['C', 'E0', 'E45', 'E90', 'E135', 'E180', 'E225', 'E270', 'E315'];
const SLOT_IDS_10 = SLOT_IDS.concat(['E360']);
const STATE_FIELDS = ['massFlowRate', 'targetMassFlowRate', 'gimbalDeg', 'gimbalRateActDegS',
  'targetGimbalDeg', 'targetGimbalRateDegS', 'targetGimbalAccelDegS2', 'currentF'];

function makeLayout(id, slotIds, fixedIndexes) {
  const fixed = new Set(fixedIndexes || []);
  return {
    id, category: 'engineLayout', kind: 'ringWithCenter',
    frame: {
      slots: slotIds.map((sid, i) => ({
        id: sid, role: i === 0 ? 'center' : 'outer', gimbalCapable: !fixed.has(i),
        angleDeg: i === 0 ? null : (i - 1) * 45,
        position: (R) => ({ x: i === 0 ? 0 : R * Math.cos(((i - 1) * 45) * Math.PI / 180) }),
      })),
    },
  };
}
// gimbalMaxDeg: a number, or the string 'absent' to omit the schema entry entirely.
function makeThruster(id, gimbalMaxDeg) {
  const schema = [
    { key: 'veVacuum', value: 3000 }, { key: 'atmosphericPenalty', value: 300 },
    { key: 'minThrottleFrac', value: 0.4 }, { key: 'maxThrottleRateFrac', value: 0.5 },
  ];
  if (gimbalMaxDeg !== 'absent') schema.push({ key: 'gimbalMaxDeg', value: gimbalMaxDeg === undefined ? 8 : gimbalMaxDeg });
  return { id: id || 'thr-synth', category: 'thruster', parameterSchema: schema };
}
const ODD_SLOT_IDS = ['C', 'E|0', 'E%45', 'E 90', 'E135', 'E180', 'E225', 'E270', 'E315'];
function makeFleet() {
  const engineRecord = (id, role, extra) => Object.assign({
    id, stageRole: role, familyId: 'fam-synth', height: 40, width: 3.5, dryMass: 20000,
    engineTypeId: 'layout-synth-9', params: { octaRadius: 1.5 },
    engineThrusters: { gimbal: { thrusterTypeId: 'thr-synth', massFlowRate: 250 } },
    synthTankKg: 100000,
  }, extra || {});
  return [
    engineRecord('center-booster', 'booster', { synthTankKg: 100000 }),
    { id: 'upper-stage', stageRole: 'stage', familyId: 'fam-synth', height: 12, width: 3.5, dryMass: 4000, synthAboveDeductKg: 2000 },
    engineRecord('side-rocket', 'rocket', { noseHeightM: 3.2, synthTankKg: 80000 }),
  ];
}
function makeStacks() {
  return [{ id: 'central-stack', sequence: 'custom', members: ['center-booster', 'upper-stage'], payloadId: null }];
}
function makeAssembly() {
  return {
    id: 'asm-test', schemaVersion: 1, type: 'triple-core', name: 'Synthetic Triple-Core Test',
    centralStackId: 'central-stack',
    sideCores: [{ slotId: 'left', recordId: 'side-rocket' }, { slotId: 'right', recordId: 'side-rocket' }],
    locked: false,
  };
}

// The propulsion-side context: real vehicle.js / vehicleAssemblies.js /
// assemblyPropulsion.js loaded exactly like tests/assembly-propulsion.test.cjs.
function makePropulsionContext() {
  const calls = { build: 0, fuel: 0 };
  const library = {
    'layout-synth-9': makeLayout('layout-synth-9', SLOT_IDS),
    'layout-synth-10': makeLayout('layout-synth-10', SLOT_IDS_10),
    'layout-synth-9f': makeLayout('layout-synth-9f', SLOT_IDS, [8]), // E315 is a FIXED engine
    'layout-synth-9p': makeLayout('layout-synth-9p', ODD_SLOT_IDS),  // delimiter-laden slot ids
    'thr-synth': makeThruster(),
    'thr-absent': makeThruster('thr-absent', 'absent'),
    'thr-negative': makeThruster('thr-negative', -1),
    'thr-nan': makeThruster('thr-nan', NaN),
    'thr-inf': makeThruster('thr-inf', Infinity),
    'thr-zero': makeThruster('thr-zero', 0),
  };
  const ctx = {
    CONFIG: { ENGINE_THRUST_RATE: 0.5, GIMBAL_ACCEL_OVERRIDE: 0 },
    getComponentType(id) { return id ? (library[id] || null) : null; },
    engineThrusterGroups(layout) {
      const groups = {};
      if (!layout || !layout.frame || !layout.frame.slots) return groups;
      layout.frame.slots.forEach((slot) => {
        const key = slot.gimbalCapable ? 'gimbal' : 'fixed';
        (groups[key] = groups[key] || []).push(slot);
      });
      return groups;
    },
    validateStack(members, records) {
      const resolved = members.map((id) => records.find((r) => r && r.id === id));
      const valid = resolved.length > 0 && resolved.every(Boolean);
      return {
        valid, errors: valid ? [] : ['one or more members are missing'],
        stackTotalHeight: valid ? resolved.reduce((s, r) => s + r.height + (r.noseHeightM || 0), 0) : 0,
        stackTotalMass: valid ? resolved.reduce((s, r) => s + r.dryMass, 0) : 0,
      };
    },
    memberMaxFuel(rec, above) {
      calls.fuel += 1;
      rec._bdmCache = { key: 'synthetic|' + (above ? above.id : '-'), value: { fuelMass: 0 } };
      return (rec.synthTankKg || 0) - ((above && above.synthAboveDeductKg) || 0);
    },
    localStorage: { getItem() { throw new Error('storage read'); }, setItem() { throw new Error('storage write'); } },
    loadFleet() { throw new Error('implicit loadFleet'); },
    loadStacks() { throw new Error('implicit loadStacks'); },
    __calls: calls,
  };
  vm.createContext(ctx);
  vm.runInContext(assembliesSource, ctx, { filename: assembliesPath });
  vm.runInContext(vehicleSource, ctx, { filename: vehiclePath });
  const realBuild = ctx.buildEnginesForRecord;
  ctx.__realBuild = realBuild;
  ctx.buildEnginesForRecord = function (rec) { calls.build += 1; return realBuild(rec); };
  vm.runInContext(propulsionSource, ctx, { filename: propulsionPath });
  return ctx;
}

// Runtime module in its OWN EMPTY context. Accessors on forbidden globals record
// any access so the tests can prove the module never touches them.
const FORBIDDEN_GLOBALS = ['localStorage', 'sessionStorage', 'document', 'window', 'self', 'state', 'CONFIG',
  'postMessage', 'Worker', 'fetch', 'XMLHttpRequest', 'computeMainThrustForBody',
  'applyActuatorRateLimitsForBody', 'buildEnginesForRecord', 'memberMaxFuel', 'getComponentType',
  'validateVehicleAssembly', 'AssemblyPropulsion', 'loadFleet', 'loadStacks'];
function makeRuntimeSandbox() {
  const accessed = [];
  const sandbox = {};
  FORBIDDEN_GLOBALS.forEach((name) => {
    Object.defineProperty(sandbox, name, {
      configurable: true, enumerable: false,
      get() { accessed.push(name); throw new Error('forbidden global read: ' + name); },
      set() { accessed.push(name); throw new Error('forbidden global write: ' + name); },
    });
  });
  vm.createContext(sandbox);
  vm.runInContext(runtimeSource, sandbox, { filename: runtimePath });
  return { sandbox, accessed, api: sandbox.AssemblyRuntime };
}

const prop = makePropulsionContext();
const rt = makeRuntimeSandbox();
const api = rt.api;

function makeDeps(over) {
  return Object.assign({
    validateVehicleAssembly: prop.validateVehicleAssembly,
    buildEnginesForRecord: prop.buildEnginesForRecord,
    memberMaxFuel: prop.memberMaxFuel,
    getComponentType: prop.getComponentType,
    assemblyPropulsion: prop.AssemblyPropulsion,
  }, over || {});
}
// Fresh, fully independent fixture set per call.
function makeInput(over) {
  const fleet = makeFleet();
  const stacks = makeStacks();
  const activeStack = stacks[0];
  const hostEngines = prop.__realBuild(fleet[0]);
  const members = [fleet[0], fleet[1]];
  return Object.assign({
    assembly: makeAssembly(), fleet, stacks, activeStack, activeStackId: 'central-stack',
    simStackMembers: [fleet[0], fleet[1]],
    hostBody: { id: 'body-host', members, engines: hostEngines },
    runtimeGeneration: 1,
    sideFuelKg: { 'side-left:0': 80000, 'side-right:0': 75000 },
    deps: makeDeps(),
  }, over || {});
}
function mustBuild(over) {
  const inp = makeInput(over);
  const r = api.buildAssemblyRuntime(inp);
  assert.equal(r.ok, true, r.errors.join(' | '));
  return { inp, runtime: r.runtime };
}
function rejects(result, re, msg) {
  assert.equal(result.ok, false, msg || 'expected rejection');
  assert.ok(result.errors.length > 0, 'errors reported');
  assert.equal(result.runtime == null, true, 'no usable runtime on failure');
  if (re) assert.ok(result.errors.some((e) => re.test(e)), (msg || '') + ' :: ' + result.errors.join(' | '));
}
function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.values(o).forEach(deepFreeze); Object.freeze(o); }
  return o;
}
function snapshot(inp) {
  return JSON.stringify({
    a: inp.assembly, f: inp.fleet, s: inp.stacks, sm: inp.simStackMembers,
    hb: { id: inp.hostBody.id, members: inp.hostBody.members, engines: inp.hostBody.engines },
    fuel: inp.sideFuelKg,
  });
}
function rebuildInput(base, over) {
  // Rebuild input derived from a build input; `runtime` replaces sideFuelKg.
  const copy = Object.assign({}, base.inp, { runtime: base.runtime });
  delete copy.sideFuelKg;
  return Object.assign(copy, over || {});
}
function setDistinctState(engines, salt) {
  engines.forEach((e, i) => {
    e.massFlowRate = 100 + salt + i; e.targetMassFlowRate = 150 + salt + i;
    e.gimbalDeg = 0.1 * (i % 5) + salt / 100; e.gimbalRateActDegS = 0.25 + i + salt;
    e.targetGimbalDeg = 0.2 * (i % 5); e.targetGimbalRateDegS = 1.5 + i; e.targetGimbalAccelDegS2 = 2.5 + salt;
    e.currentF = 1000 + 10 * i + salt;
  });
}

// ------------------------------------------------------------- API shape
check('30. module loading defines only the frozen globalThis.AssemblyRuntime', () => {
  const sandbox = {};
  vm.createContext(sandbox);
  assert.deepEqual(Object.getOwnPropertyNames(sandbox), []);
  vm.runInContext(runtimeSource, sandbox, { filename: runtimePath });
  assert.deepEqual(Object.getOwnPropertyNames(sandbox), ['AssemblyRuntime']);
  const a = sandbox.AssemblyRuntime;
  assert.ok(Object.isFrozen(a));
  ['buildAssemblyRuntime', 'rebuildAssemblyRuntime', 'reconcileSideCoreEngines', 'validateRuntime',
    'validateRuntimeBinding'].forEach((n) => assert.equal(typeof a[n], 'function', n));
  assert.equal(Reflect.set(a, 'extra', 1), false);
  assert.equal(Reflect.set(a, 'buildAssemblyRuntime', null), false);
  assert.deepEqual(a.CORE_IDS, ['center', 'side-left', 'side-right']);
  assert.deepEqual(a.PRESERVED_ENGINE_STATE_FIELDS, STATE_FIELDS);
  assert.equal(a.SCHEMA_VERSION, 1);
});

// ------------------------------------------------------------- construction
check('1/7. valid assembly builds exactly three core identities with correct ids and tank keys', () => {
  const { runtime } = mustBuild();
  assert.deepEqual(Object.keys(runtime.cores), ['side-left', 'side-right']);
  assert.equal(runtime.centerBinding.coreInstanceId, 'center');
  assert.equal(runtime.centerBinding.tankKey, 'center:0');
  assert.equal(runtime.centerBinding.memberId, 'center-booster');
  assert.equal(runtime.centerBinding.memberIndex, 0);
  const l = runtime.cores['side-left'];
  const r = runtime.cores['side-right'];
  assert.deepEqual([l.coreInstanceId, l.slotId, l.recordId, l.memberId, l.memberIndex, l.tankKey],
    ['side-left', 'left', 'side-rocket', 'side-rocket', 0, 'side-left:0']);
  assert.deepEqual([r.coreInstanceId, r.slotId, r.recordId, r.memberId, r.memberIndex, r.tankKey],
    ['side-right', 'right', 'side-rocket', 'side-rocket', 0, 'side-right:0']);
  assert.equal(l.capacityKg, 80000);
  assert.equal(r.capacityKg, 80000);
  assert.equal(l.fuelKg, 80000);
  assert.equal(r.fuelKg, 75000);
  assert.equal(runtime.schemaVersion, 1);
  assert.equal(runtime.assemblyId, 'asm-test');
  assert.equal(runtime.centralStackId, 'central-stack');
  assert.equal(runtime.hostBodyId, 'body-host');
  assert.equal(runtime.runtimeGeneration, 1);
  assert.equal(runtime.layoutRevision, 1);
  assert.equal(api.validateRuntime(runtime).ok, true);
});

check('2. centre binding maps to the real central engine count, slot ids and order', () => {
  const { inp, runtime } = mustBuild();
  const b = runtime.centerBinding;
  assert.equal(b.engineSlotIds.length, inp.hostBody.engines.length);
  assert.equal(b.engineUids.length, 9);
  assert.deepEqual(b.engineSlotIds, inp.hostBody.engines.map((e) => e.id));
  assert.deepEqual(b.engineSlotIds, SLOT_IDS);
  b.engineUids.forEach((uid, i) => {
    assert.equal(uid, prop.AssemblyPropulsion.buildEngineUid('center', 0, 'center-booster', i, SLOT_IDS[i]));
  });
  assert.ok(!('engines' in b), 'centre binding owns no engine array');
});

check('3/33/34. centre engines are the original objects: not duplicated, mutated or decorated', () => {
  const inp = makeInput();
  const originalArray = inp.hostBody.engines;
  const originalObjects = originalArray.slice();
  const before = JSON.stringify(originalArray);
  const keysBefore = originalArray.map((e) => Object.keys(e).join(','));
  deepFreeze(inp.hostBody.engines);
  const r = api.buildAssemblyRuntime(inp);
  assert.equal(r.ok, true, r.errors.join(' | '));
  assert.strictEqual(inp.hostBody.engines, originalArray);
  originalArray.forEach((e, i) => assert.strictEqual(e, originalObjects[i]));
  assert.equal(JSON.stringify(originalArray), before);
  assert.deepEqual(originalArray.map((e) => Object.keys(e).join(',')), keysBefore);
  originalArray.forEach((e) => ['uid', 'coreInstanceId', 'tankKey', 'memberId'].forEach((k) => assert.ok(!(k in e), k)));
  // No runtime engine is, or aliases, a central engine; side engines are not in the host array.
  const hostSet = new Set(originalArray);
  const hostUids = new Set(r.runtime.centerBinding.engineUids);
  ['side-left', 'side-right'].forEach((id) => r.runtime.cores[id].engines.forEach((e) => {
    assert.ok(!hostSet.has(e));
    assert.ok(!hostUids.has(e.uid));
  }));
  assert.equal(originalArray.length, 9);
});

check('4. the same side Fleet record in both slots yields independent engine objects', () => {
  const { runtime } = mustBuild();
  const l = runtime.cores['side-left'];
  const r = runtime.cores['side-right'];
  assert.equal(l.recordId, r.recordId);
  assert.notStrictEqual(l.engines, r.engines);
  assert.equal(l.engines.length, 9);
  l.engines.forEach((e, i) => {
    assert.notStrictEqual(e, r.engines[i]);
    Object.keys(e).forEach((k) => { if (e[k] && typeof e[k] === 'object') assert.notStrictEqual(e[k], r.engines[i][k]); });
  });
});

check('5/6. repeated slot ids give 27 distinct, deterministic, collision-safe UIDs', () => {
  const a = mustBuild().runtime;
  const b = mustBuild().runtime;
  const uids = (rtm) => [].concat(rtm.centerBinding.engineUids,
    rtm.cores['side-left'].engines.map((e) => e.uid), rtm.cores['side-right'].engines.map((e) => e.uid));
  assert.equal(new Set(uids(a)).size, 27);
  assert.deepEqual(uids(a), uids(b), 'deterministic');
  assert.equal(a.cores['side-left'].engines[2].uid, 'side-left|m0|side-rocket|s2|E45');
  assert.equal(a.cores['side-right'].engines[2].uid, 'side-right|m0|side-rocket|s2|E45');
  assert.equal(a.centerBinding.engineUids[2], 'center|m0|center-booster|s2|E45');
  const slotIds = [].concat(SLOT_IDS, a.cores['side-left'].engines.map((e) => e.id), a.cores['side-right'].engines.map((e) => e.id));
  assert.equal(new Set(slotIds).size, 9, 'engine.id repeats across cores while uids differ');
  const u = prop.AssemblyPropulsion.buildEngineUid;
  assert.notEqual(u('side-left', 0, 'a|s1|b', 2, 'E'), u('side-left', 0, 'a', 1, 'b|s2|E'));
});

check('8. all runtime inputs are unchanged after successful construction (deep-frozen inputs)', () => {
  const inp = makeInput();
  const before = snapshot(inp);
  [inp.assembly, inp.fleet, inp.stacks, inp.simStackMembers, inp.hostBody.members, inp.hostBody.engines, inp.sideFuelKg]
    .forEach(deepFreeze);
  const r = api.buildAssemblyRuntime(inp);
  assert.equal(r.ok, true, r.errors.join(' | '));
  assert.equal(snapshot(inp), before);
  assert.ok(inp.fleet.every((rec) => !('_bdmCache' in rec)), 'no private cache leaked onto Fleet records');
});

// ------------------------------------------------------------- fail closed
check('8b/9/10. missing or invalid assembly rejects; inputs unchanged after failure', () => {
  [undefined, null, [], 'asm', 42].forEach((bad) => rejects(api.buildAssemblyRuntime(makeInput({ assembly: bad })), /assembly/));
  const noId = makeAssembly(); delete noId.id;
  rejects(api.buildAssemblyRuntime(makeInput({ assembly: noId })), /assembly\.id/);
  const wrongType = Object.assign(makeAssembly(), { type: 'dual-core' });
  const oneSide = Object.assign(makeAssembly(), { sideCores: [{ slotId: 'left', recordId: 'side-rocket' }] });
  const badRecord = Object.assign(makeAssembly(), {
    sideCores: [{ slotId: 'left', recordId: 'upper-stage' }, { slotId: 'right', recordId: 'side-rocket' }] });
  [wrongType, oneSide, badRecord].forEach((a) => {
    const inp = makeInput({ assembly: a });
    const before = snapshot(inp);
    rejects(api.buildAssemblyRuntime(inp), /validation failed/i);
    assert.equal(snapshot(inp), before, 'unchanged after failed construction');
  });
  assert.equal(rt.accessed.length, 0);
});

check('11. missing stack references reject', () => {
  rejects(api.buildAssemblyRuntime(makeInput({ stacks: [] })), /exactly one stack record/);
  rejects(api.buildAssemblyRuntime(makeInput({ stacks: undefined })), /stacks must be/);
  rejects(api.buildAssemblyRuntime(makeInput({ fleet: undefined })), /fleet must be/);
  rejects(api.buildAssemblyRuntime(makeInput({ activeStack: undefined })), /activeStack/);
  rejects(api.buildAssemblyRuntime(makeInput({ activeStackId: '' })), /activeStackId/);
  const inp = makeInput();
  inp.fleet = inp.fleet.filter((r) => r.id !== 'side-rocket');
  rejects(api.buildAssemblyRuntime(inp), /validation failed/i);
  const inp2 = makeInput();
  inp2.fleet = inp2.fleet.filter((r) => r.id !== 'center-booster');
  rejects(api.buildAssemblyRuntime(inp2));
});

check('12. central stack id mismatch rejects even when member ids are identical', () => {
  const twin = (id) => ({ id, sequence: 'other-sequence', members: ['center-booster', 'upper-stage'], payloadId: 'p' });
  // (a) twin is the active stack; the assembly still names the other one.
  let inp = makeInput();
  const t1 = twin('central-stack-b');
  inp.stacks.push(t1);
  inp.activeStack = t1; inp.activeStackId = 'central-stack-b';
  rejects(api.buildAssemblyRuntime(inp), /centralStackId/);
  // (b) activeStackId matches the assembly but the object is the twin record.
  inp = makeInput();
  const t2 = twin('central-stack-b');
  inp.stacks.push(t2);
  inp.activeStack = t2;
  rejects(api.buildAssemblyRuntime(inp), /activeStack\.id/);
  // (c) an equal-looking clone that is not the exact record in `stacks`.
  inp = makeInput();
  inp.activeStack = JSON.parse(JSON.stringify(inp.stacks[0]));
  rejects(api.buildAssemblyRuntime(inp), /exact stack record/);
  // (d) two records share the id: ambiguous.
  inp = makeInput();
  inp.stacks.push({ id: 'central-stack', sequence: 'dup', members: ['center-booster', 'upper-stage'], payloadId: null });
  rejects(api.buildAssemblyRuntime(inp), /exactly one stack record/);
  // (e) activeStackId differs from the assembly's central stack id.
  inp = makeInput();
  inp.activeStackId = 'something-else';
  rejects(api.buildAssemblyRuntime(inp), /centralStackId/);
});

check('13. missing or reordered central members reject', () => {
  let inp = makeInput();
  inp.simStackMembers = [inp.fleet[1], inp.fleet[0]];
  rejects(api.buildAssemblyRuntime(inp), /simStackMembers ids/);
  inp = makeInput();
  inp.simStackMembers = [inp.fleet[0]];
  rejects(api.buildAssemblyRuntime(inp), /simStackMembers ids/);
  inp = makeInput();
  inp.simStackMembers = [inp.fleet[0], { name: 'no id' }];
  rejects(api.buildAssemblyRuntime(inp), /simStackMembers\[1\] has no valid id/);
  inp = makeInput();
  inp.simStackMembers = undefined;
  rejects(api.buildAssemblyRuntime(inp), /simStackMembers must be an array/);
  inp = makeInput();
  inp.activeStack.members = ['upper-stage', 'center-booster']; // persisted order changed
  rejects(api.buildAssemblyRuntime(inp));
  inp = makeInput();
  inp.activeStack.members = ['center-booster']; // persisted membership changed
  rejects(api.buildAssemblyRuntime(inp), /do not match the active stack members/);
});

check('14. host body member mismatch rejects', () => {
  let inp = makeInput();
  inp.hostBody.members = [inp.fleet[1], inp.fleet[0]];
  rejects(api.buildAssemblyRuntime(inp), /hostBody\.members ids/);
  inp = makeInput();
  inp.hostBody.members = [inp.fleet[0]];
  rejects(api.buildAssemblyRuntime(inp), /hostBody\.members ids/);
  inp = makeInput();
  inp.hostBody.members = undefined;
  rejects(api.buildAssemblyRuntime(inp), /hostBody\.members must be an array/);
  inp = makeInput();
  inp.hostBody.id = '';
  rejects(api.buildAssemblyRuntime(inp), /hostBody\.id/);
  rejects(api.buildAssemblyRuntime(makeInput({ hostBody: null })), /hostBody/);
});

check('15. central engine count, order and slot mismatch rejects', () => {
  let inp = makeInput();
  inp.hostBody.engines = inp.hostBody.engines.slice(0, 8);
  rejects(api.buildAssemblyRuntime(inp), /Central engine count mismatch/);
  inp = makeInput();
  const e = inp.hostBody.engines;
  [e[1], e[2]] = [e[2], e[1]];
  rejects(api.buildAssemblyRuntime(inp), /slot mismatch at index 1/);
  inp = makeInput();
  inp.hostBody.engines[4] = Object.assign({}, inp.hostBody.engines[4], { id: 'E999' });
  rejects(api.buildAssemblyRuntime(inp), /slot mismatch at index 4/);
  inp = makeInput();
  inp.hostBody.engines = [];
  rejects(api.buildAssemblyRuntime(inp), /count mismatch/);
  inp = makeInput();
  inp.hostBody.engines = null;
  rejects(api.buildAssemblyRuntime(inp), /hostBody\.engines/);
});

check('16. missing or invalid injected dependencies reject with no global fallback', () => {
  const before = { build: prop.__calls.build, fuel: prop.__calls.fuel };
  rejects(api.buildAssemblyRuntime(makeInput({ deps: undefined })), /deps must be an object/);
  rejects(api.buildAssemblyRuntime(makeInput({ deps: {} })), /Required injected dependency/);
  ['validateVehicleAssembly', 'buildEnginesForRecord', 'memberMaxFuel', 'getComponentType'].forEach((name) => {
    const deps = makeDeps(); delete deps[name];
    rejects(api.buildAssemblyRuntime(makeInput({ deps })), new RegExp('"' + name + '"'), 'missing ' + name);
    rejects(api.buildAssemblyRuntime(makeInput({ deps: makeDeps({ [name]: 'not a function' }) })), new RegExp('"' + name + '"'));
  });
  rejects(api.buildAssemblyRuntime(makeInput({ deps: makeDeps({ assemblyPropulsion: undefined }) })), /assemblyPropulsion/);
  rejects(api.buildAssemblyRuntime(makeInput({ deps: makeDeps({ assemblyPropulsion: {} }) })), /buildAssemblyPropulsionModel/);
  rejects(api.buildAssemblyRuntime(makeInput({ deps: makeDeps({ assemblyPropulsion: { buildAssemblyPropulsionModel() {} } }) })), /buildEngineUid/);
  // The module is loaded in an EMPTY context: it cannot see any global. Now load it into the
  // propulsion context, where every global exists, and show it STILL refuses missing deps.
  const shared = vm.createContext(prop);
  assert.strictEqual(shared, prop);
  vm.runInContext(runtimeSource.replace('root.AssemblyRuntime =', 'root.AssemblyRuntime2 ='), prop);
  const rtGlobalsPresent = prop.AssemblyRuntime2;
  rejects(rtGlobalsPresent.buildAssemblyRuntime(makeInput({ deps: {} })), /Required injected dependency/);
  const noPropulsion = makeDeps(); delete noPropulsion.assemblyPropulsion;
  rejects(rtGlobalsPresent.buildAssemblyRuntime(makeInput({ deps: noPropulsion })), /assemblyPropulsion/);
  assert.equal(prop.__calls.build, before.build, 'no builder call happened');
  assert.equal(prop.__calls.fuel, before.fuel, 'no capacity call happened');
  delete prop.AssemblyRuntime2;
  assert.equal(rt.accessed.length, 0);
});

check('16b. a throwing or malformed injected dependency fails closed', () => {
  rejects(api.buildAssemblyRuntime(makeInput({
    deps: makeDeps({ validateVehicleAssembly() { throw new Error('boom'); } }) })), /validation threw|boom/);
  rejects(api.buildAssemblyRuntime(makeInput({
    deps: makeDeps({ validateVehicleAssembly() { return { valid: true }; } }) })), /validation failed|Propulsion model failed/i);
  rejects(api.buildAssemblyRuntime(makeInput({
    deps: makeDeps({ assemblyPropulsion: { buildEngineUid() {}, buildAssemblyPropulsionModel() { throw new Error('model boom'); } } }) })),
    /model boom/);
  rejects(api.buildAssemblyRuntime(makeInput({
    deps: makeDeps({ assemblyPropulsion: { buildEngineUid() {}, buildAssemblyPropulsionModel() { return { ok: true, packs: [], tanks: [] }; } } }) })),
    /exactly the packs/);
});

check('17. missing, negative, non-finite, ambiguous and over-capacity side fuel rejects', () => {
  const fuel = (o) => makeInput({ sideFuelKg: o });
  rejects(api.buildAssemblyRuntime(fuel(undefined)), /sideFuelKg must be an object/);
  rejects(api.buildAssemblyRuntime(fuel(null)), /sideFuelKg must be an object/);
  rejects(api.buildAssemblyRuntime(fuel([80000, 80000])), /sideFuelKg must be an object/);
  rejects(api.buildAssemblyRuntime(fuel({})), /missing an explicit value for "side-left:0"/);
  rejects(api.buildAssemblyRuntime(fuel({ 'side-left:0': 1000 })), /missing an explicit value for "side-right:0"/);
  rejects(api.buildAssemblyRuntime(fuel({ 'side-right:0': 1000 })), /missing an explicit value for "side-left:0"/);
  rejects(api.buildAssemblyRuntime(fuel({ 'side-left:0': -1, 'side-right:0': 1 })), />= 0 kg/);
  rejects(api.buildAssemblyRuntime(fuel({ 'side-left:0': 1, 'side-right:0': -0.001 })), />= 0 kg/);
  [NaN, Infinity, -Infinity, undefined, null, '1000', {}, [1], true].forEach((bad) => {
    rejects(api.buildAssemblyRuntime(fuel({ 'side-left:0': bad, 'side-right:0': 1 })), /finite number|missing an explicit/, 'left ' + String(bad));
    rejects(api.buildAssemblyRuntime(fuel({ 'side-left:0': 1, 'side-right:0': bad })), /finite number|missing an explicit/, 'right ' + String(bad));
  });
  rejects(api.buildAssemblyRuntime(fuel({ 'side-left:0': 80000.0001, 'side-right:0': 1 })), /exceeds capacity/);
  rejects(api.buildAssemblyRuntime(fuel({ 'side-left:0': 1, 'side-right:0': 1e9 })), /exceeds capacity/);
  rejects(api.buildAssemblyRuntime(fuel({ 'side-left:0': 1, 'side-right:0': 1, 'center:0': 5 })), /unexpected key/);
  rejects(api.buildAssemblyRuntime(fuel({ 'side-left:0': 1, 'side-right:0': 1, left: 5 })), /unexpected key/);
  rejects(api.buildAssemblyRuntime(fuel({ left: 1, right: 1 })), /unexpected key|missing/);
  // Fractions are not accepted as a substitute: 0.5 is simply 0.5 kg, never half a tank.
  const ok = api.buildAssemblyRuntime(fuel({ 'side-left:0': 0.5, 'side-right:0': 0.5 }));
  assert.equal(ok.ok, true);
  assert.equal(ok.runtime.cores['side-left'].fuelKg, 0.5);
  // Exact boundaries are valid.
  const edge = api.buildAssemblyRuntime(fuel({ 'side-left:0': 0, 'side-right:0': 80000 }));
  assert.equal(edge.ok, true, edge.errors.join(' | '));
  assert.equal(edge.runtime.cores['side-left'].fuelKg, 0);
  assert.equal(edge.runtime.cores['side-right'].fuelKg, 80000);
});

check('17b. failed construction never mutates any input', () => {
  const cases = [
    (i) => { i.sideFuelKg = { 'side-left:0': -1, 'side-right:0': 1 }; },
    (i) => { i.runtimeGeneration = 0; },
    (i) => { i.hostBody.engines = i.hostBody.engines.slice(1); },
    (i) => { i.stacks.push({ id: 'central-stack', members: ['x'] }); },
  ];
  cases.forEach((mutate) => {
    const inp = makeInput();
    mutate(inp);
    const before = snapshot(inp);
    const r = api.buildAssemblyRuntime(inp);
    assert.equal(r.ok, false);
    assert.equal(r.runtime, null);
    assert.equal(snapshot(inp), before);
  });
});

check('18/19. stale host id and stale runtime generation reject; matching binding passes', () => {
  const { runtime } = mustBuild({ runtimeGeneration: 7 });
  const good = { hostBodyId: 'body-host', runtimeGeneration: 7, activeStackId: 'central-stack' };
  assert.equal(api.validateRuntimeBinding(runtime, good).ok, true);
  const stale = (patch) => api.validateRuntimeBinding(runtime, Object.assign({}, good, patch));
  let r = stale({ hostBodyId: 'body-other' });
  assert.equal(r.ok, false); assert.ok(r.errors.some((e) => /Host body mismatch/.test(e)));
  r = stale({ runtimeGeneration: 6 });
  assert.equal(r.ok, false); assert.ok(r.errors.some((e) => /Stale runtime generation/.test(e)));
  r = stale({ runtimeGeneration: 8 });
  assert.equal(r.ok, false); assert.ok(r.errors.some((e) => /Stale runtime generation/.test(e)));
  r = stale({ activeStackId: 'central-stack-b' });
  assert.equal(r.ok, false); assert.ok(r.errors.some((e) => /Active stack mismatch/.test(e)));
  [undefined, '', 0, -1, 1.5, '7', NaN, Infinity, 2 ** 53].forEach((g) => {
    assert.equal(stale({ runtimeGeneration: g }).ok, false, 'generation ' + String(g));
  });
  assert.equal(stale({ hostBodyId: undefined }).ok, false);
  assert.equal(stale({ activeStackId: undefined }).ok, false);
  assert.equal(api.validateRuntimeBinding(runtime, null).ok, false);
  assert.equal(api.validateRuntimeBinding(null, good).ok, false);
});

check('20. invalid runtimeGeneration, runtime identity and layout revision reject', () => {
  [0, -1, 1.5, '1', NaN, Infinity, 2 ** 53, null, undefined].forEach((g) => {
    rejects(api.buildAssemblyRuntime(makeInput({ runtimeGeneration: g })), /runtimeGeneration/, 'gen ' + String(g));
  });
  const { runtime } = mustBuild();
  const mutate = (fn) => { const c = plain(runtime); fn(c); return api.validateRuntime(c); };
  assert.equal(api.validateRuntime(runtime).ok, true);
  [0, -1, 1.5, '1', null, 2 ** 53].forEach((v) => {
    assert.equal(mutate((c) => { c.layoutRevision = v; }).ok, false, 'layoutRevision ' + String(v));
    assert.equal(mutate((c) => { c.runtimeGeneration = v; }).ok, false, 'runtimeGeneration ' + String(v));
  });
  assert.equal(mutate((c) => { c.schemaVersion = 2; }).ok, false);
  assert.equal(mutate((c) => { c.assemblyId = ''; }).ok, false);
  assert.equal(mutate((c) => { c.centralStackId = null; }).ok, false);
  assert.equal(mutate((c) => { c.hostBodyId = ''; }).ok, false);
  assert.equal(mutate((c) => { c.centerBinding.tankKey = 'side-left:0'; }).ok, false);
  assert.equal(mutate((c) => { c.centerBinding.engineUids.pop(); }).ok, false);
  assert.equal(mutate((c) => { c.centerBinding.engines = []; }).ok, false);
  assert.equal(mutate((c) => { delete c.cores['side-right']; }).ok, false);
  assert.equal(mutate((c) => { c.cores.extra = c.cores['side-left']; }).ok, false);
  assert.equal(mutate((c) => { c.cores['side-left'].fuelKg = c.cores['side-left'].capacityKg + 1; }).ok, false);
  assert.equal(mutate((c) => { c.cores['side-left'].fuelKg = -1; }).ok, false);
  assert.equal(mutate((c) => { c.cores['side-left'].tankKey = 'side-right:0'; }).ok, false);
  assert.equal(mutate((c) => { c.cores['side-right'].engines[0].uid = c.cores['side-left'].engines[0].uid; }).ok, false);
  assert.equal(mutate((c) => { c.cores['side-left'].engines[0].coreInstanceId = 'side-right'; }).ok, false);
  assert.equal(mutate((c) => { c.cores['side-left'].engines = []; }).ok, false);
  assert.equal(api.validateRuntime(undefined).ok, false);
  // Engine objects aliased between cores are rejected by identity.
  const aliased = mustBuild().runtime;
  aliased.cores['side-right'].engines[0] = aliased.cores['side-left'].engines[0];
  assert.equal(api.validateRuntime(aliased).ok, false);
});

// ------------------------------------------------------------- independence
check('21/22. left mutations never touch right or centre; fuel changes stay per core', () => {
  const { inp, runtime } = mustBuild();
  const centreBefore = JSON.stringify(inp.hostBody.engines);
  const rightBefore = JSON.stringify(runtime.cores['side-right'].engines);
  const left = runtime.cores['side-left'];
  const right = runtime.cores['side-right'];
  setDistinctState(left.engines, 5);
  left.engines.forEach((e) => { e.Ve = 1; });
  left.fuelKg = 123;
  assert.equal(JSON.stringify(runtime.cores['side-right'].engines), rightBefore);
  assert.equal(JSON.stringify(inp.hostBody.engines), centreBefore);
  assert.equal(right.fuelKg, 75000);
  right.fuelKg = 456;
  right.engines[0].massFlowRate = 77;
  assert.equal(left.fuelKg, 123);
  assert.notEqual(left.engines[0].massFlowRate, 77);
  assert.equal(inp.hostBody.engines[0].massFlowRate, 0);
  assert.equal(inp.hostBody.fuelMass, undefined, 'central fuelMass is untouched/absent');
  assert.equal(inp.hostBody.memberFuel, undefined, 'central memberFuel is untouched/absent');
  assert.equal(runtime.centerBinding.engineUids.length, 9);
});

check('23. rebuild preserves every supported dynamic field for matching UIDs', () => {
  const base = mustBuild();
  const { runtime } = base;
  setDistinctState(runtime.cores['side-left'].engines, 1);
  setDistinctState(runtime.cores['side-right'].engines, 50);
  runtime.cores['side-left'].fuelKg = 61234.5;
  runtime.cores['side-right'].fuelKg = 0;
  const oldLeft = runtime.cores['side-left'].engines.map((e) => ({ ...e }));
  const oldRight = runtime.cores['side-right'].engines.map((e) => ({ ...e }));
  const r = api.rebuildAssemblyRuntime(rebuildInput(base));
  assert.equal(r.ok, true, r.errors.join(' | '));
  const check1 = (coreId, olds) => {
    const core = r.runtime.cores[coreId];
    assert.equal(core.engines.length, 9);
    core.engines.forEach((e, i) => {
      assert.notStrictEqual(e, runtime.cores[coreId].engines[i], 'new objects');
      assert.equal(e.uid, olds[i].uid);
      STATE_FIELDS.forEach((f) => assert.ok(Object.is(e[f], olds[i][f]), coreId + ' ' + i + ' ' + f));
    });
  };
  check1('side-left', oldLeft);
  check1('side-right', oldRight);
  assert.equal(r.runtime.cores['side-left'].fuelKg, 61234.5);
  assert.equal(r.runtime.cores['side-right'].fuelKg, 0);
  assert.equal(r.reconciliation['side-left'].preservedUids.length, 9);
  assert.equal(r.reconciliation['side-left'].newUids.length, 0);
  assert.equal(r.reconciliation['side-left'].droppedUids.length, 0);
  // NaN sentinels survive as NaN (not coerced to null/0).
  const fresh = mustBuild().runtime.cores['side-left'].engines[0];
  assert.ok(Number.isNaN(fresh.targetGimbalRateDegS) && Number.isNaN(fresh.targetGimbalAccelDegS2));
  const nanBase = mustBuild();
  const nanRebuilt = api.rebuildAssemblyRuntime(rebuildInput(nanBase));
  assert.ok(Number.isNaN(nanRebuilt.runtime.cores['side-right'].engines[3].targetGimbalRateDegS));
});

check('24. repeated engine.id values do not transfer state across different physical UIDs', () => {
  const base = mustBuild();
  setDistinctState(base.runtime.cores['side-left'].engines, 9);
  setDistinctState(base.runtime.cores['side-right'].engines, 90);
  // Right slot now uses a different record: every right-core UID changes while engine ids stay identical.
  const inp = rebuildInput(base);
  inp.fleet.push(Object.assign({}, inp.fleet[2], { id: 'side-rocket-b', synthTankKg: 85000 }));
  inp.assembly = Object.assign({}, inp.assembly, {
    sideCores: [{ slotId: 'left', recordId: 'side-rocket' }, { slotId: 'right', recordId: 'side-rocket-b' }] });
  const r = api.rebuildAssemblyRuntime(inp);
  assert.equal(r.ok, true, r.errors.join(' | '));
  const right = r.runtime.cores['side-right'];
  assert.equal(right.memberId, 'side-rocket-b');
  assert.equal(right.capacityKg, 85000);
  right.engines.forEach((e, i) => {
    assert.equal(e.id, base.runtime.cores['side-right'].engines[i].id, 'same engine.id');
    assert.notEqual(e.uid, base.runtime.cores['side-right'].engines[i].uid);
    assert.equal(e.massFlowRate, 0); assert.equal(e.currentF, 0); assert.equal(e.gimbalDeg, 0);
    assert.ok(Number.isNaN(e.targetGimbalRateDegS));
  });
  assert.equal(r.reconciliation['side-right'].preservedUids.length, 0);
  assert.equal(r.reconciliation['side-right'].newUids.length, 9);
  assert.equal(r.reconciliation['side-right'].droppedUids.length, 9);
  // Left kept its own state; right fuel (a runtime value, not engine state) carried by core.
  assert.equal(r.runtime.cores['side-left'].engines[2].massFlowRate, base.runtime.cores['side-left'].engines[2].massFlowRate);
  assert.equal(right.fuelKg, 75000);
  // Direct helper: same ids, different cores' uids -> nothing transfers.
  const rec = api.reconcileSideCoreEngines({
    oldEngines: base.runtime.cores['side-left'].engines, newEngines: mustBuild().runtime.cores['side-right'].engines });
  assert.equal(rec.ok, true);
  assert.equal(rec.preservedUids.length, 0);
  rec.engines.forEach((e) => assert.equal(e.massFlowRate, 0));
});

check('25. new / unmatched UIDs keep builder defaults while matching UIDs keep state', () => {
  const base = mustBuild();
  setDistinctState(base.runtime.cores['side-left'].engines, 3);
  const inp = rebuildInput(base);
  inp.fleet = inp.fleet.map((r) => (r.id === 'side-rocket' ? Object.assign({}, r, { engineTypeId: 'layout-synth-10' }) : r));
  const r = api.rebuildAssemblyRuntime(inp);
  assert.equal(r.ok, true, r.errors.join(' | '));
  const left = r.runtime.cores['side-left'].engines;
  assert.equal(left.length, 10);
  assert.equal(left[9].id, 'E360');
  assert.equal(left[9].massFlowRate, 0);
  assert.equal(left[9].currentF, 0);
  assert.ok(Number.isNaN(left[9].targetGimbalRateDegS));
  for (let i = 0; i < 9; i++) assert.equal(left[i].massFlowRate, base.runtime.cores['side-left'].engines[i].massFlowRate);
  assert.deepEqual(r.reconciliation['side-left'].newUids, ['side-left|m0|side-rocket|s9|E360']);
  assert.equal(r.reconciliation['side-right'].newUids.length, 1);
  // Shrinking the layout drops uids (reported) without error.
  const back = api.rebuildAssemblyRuntime(Object.assign({}, inp, { runtime: r.runtime,
    fleet: inp.fleet.map((x) => (x.id === 'side-rocket' ? Object.assign({}, x, { engineTypeId: 'layout-synth-9' }) : x)) }));
  assert.equal(back.ok, true, back.errors.join(' | '));
  assert.equal(back.runtime.cores['side-left'].engines.length, 9);
  assert.equal(back.reconciliation['side-left'].droppedUids.length, 1);
});

check('26. duplicate, missing or malformed UIDs and engine arrays reject', () => {
  const mk = () => mustBuild().runtime.cores['side-left'].engines;
  const rec = (o, n) => api.reconcileSideCoreEngines({ oldEngines: o, newEngines: n });
  const dupOld = mk(); dupOld[1] = Object.assign({}, dupOld[1], { uid: dupOld[0].uid });
  let r = rec(dupOld, mk()); assert.equal(r.ok, false); assert.ok(r.errors.some((e) => /duplicate engine uid/.test(e)));
  const dupNew = mk(); dupNew[2] = Object.assign({}, dupNew[2], { uid: dupNew[0].uid });
  r = rec(mk(), dupNew); assert.equal(r.ok, false); assert.ok(r.errors.some((e) => /duplicate engine uid/.test(e)));
  const noUid = mk(); delete noUid[0].uid;
  assert.equal(rec(noUid, mk()).ok, false);
  assert.equal(rec(mk(), noUid).ok, false);
  const badUid = mk(); badUid[0].uid = '';
  assert.equal(rec(badUid, mk()).ok, false);
  const protoUid = mk(); protoUid[0].uid = '__proto__';
  assert.equal(rec(protoUid, mk()).ok, false);
  const numUid = mk(); numUid[0].uid = 5;
  assert.equal(rec(mk(), numUid).ok, false);
  [undefined, null, {}, 'x', [], [null], [1], [[]]].forEach((bad) => {
    assert.equal(rec(bad, mk()).ok, false, 'old ' + JSON.stringify(bad));
    assert.equal(rec(mk(), bad).ok, false, 'new ' + JSON.stringify(bad));
  });
  assert.equal(api.reconcileSideCoreEngines(undefined).ok, false);
  assert.equal(api.reconcileSideCoreEngines({}).ok, false);
  // Result of a failure carries no engines.
  assert.deepEqual(rec(dupOld, mk()).engines, []);
  // Out-of-envelope or malformed preserved state fails closed instead of clamping.
  const hot = mk(); hot[0].massFlowRate = 251;
  r = rec(hot, mk()); assert.equal(r.ok, false); assert.ok(r.errors.some((e) => /exceeds the new maxMassFlowRate/.test(e)));
  const neg = mk(); neg[0].targetMassFlowRate = -1;
  assert.equal(rec(neg, mk()).ok, false);
  const nan = mk(); nan[0].massFlowRate = NaN;
  assert.equal(rec(nan, mk()).ok, false);
  const inf = mk(); inf[0].targetGimbalRateDegS = Infinity;
  assert.equal(rec(inf, mk()).ok, false);
  const wide = mk(); wide[0].gimbalDeg = 9;
  r = rec(wide, mk()); assert.equal(r.ok, false); assert.ok(r.errors.some((e) => /gimbalMaxDeg/.test(e)));
  const missingField = mk(); delete missingField[0].currentF;
  assert.equal(rec(missingField, mk()).ok, false);
});

check('27. rebuild does not mutate the old runtime or any supplied array (deep-frozen)', () => {
  const base = mustBuild();
  setDistinctState(base.runtime.cores['side-left'].engines, 2);
  const inp = rebuildInput(base);
  [inp.assembly, inp.fleet, inp.stacks, inp.simStackMembers, inp.hostBody.members, inp.hostBody.engines].forEach(deepFreeze);
  deepFreeze(base.runtime);
  const runtimeBefore = JSON.stringify(base.runtime);
  const inputBefore = snapshot(inp);
  const r = api.rebuildAssemblyRuntime(inp);
  assert.equal(r.ok, true, r.errors.join(' | '));
  assert.notStrictEqual(r.runtime, base.runtime);
  assert.notStrictEqual(r.runtime.cores, base.runtime.cores);
  assert.notStrictEqual(r.runtime.cores['side-left'], base.runtime.cores['side-left']);
  assert.notStrictEqual(r.runtime.cores['side-left'].engines, base.runtime.cores['side-left'].engines);
  assert.notStrictEqual(r.runtime.centerBinding, base.runtime.centerBinding);
  assert.equal(JSON.stringify(base.runtime), runtimeBefore);
  assert.equal(snapshot(inp), inputBefore);
  // The new runtime's engines are writable and independent from the old ones.
  r.runtime.cores['side-left'].engines[0].massFlowRate = 11;
  assert.notEqual(base.runtime.cores['side-left'].engines[0].massFlowRate, 11);
  // Reconcile helper: inputs and elements untouched.
  const oldE = base.runtime.cores['side-left'].engines;
  const newE = mustBuild().runtime.cores['side-left'].engines;
  const newBefore = JSON.stringify(newE);
  deepFreeze(newE);
  const rec = api.reconcileSideCoreEngines({ oldEngines: oldE, newEngines: newE });
  assert.equal(rec.ok, true);
  assert.equal(JSON.stringify(newE), newBefore);
  rec.engines.forEach((e, i) => { assert.notStrictEqual(e, newE[i]); assert.notStrictEqual(e, oldE[i]); });
});

check('28. structural rebuild advances layoutRevision; runtimeGeneration is unchanged', () => {
  const base = mustBuild({ runtimeGeneration: 4 });
  assert.equal(base.runtime.layoutRevision, 1);
  const r1 = api.rebuildAssemblyRuntime(rebuildInput(base));
  assert.equal(r1.ok, true, r1.errors.join(' | '));
  assert.equal(r1.runtime.layoutRevision, 2);
  assert.equal(r1.runtime.runtimeGeneration, 4);
  const r2 = api.rebuildAssemblyRuntime(rebuildInput({ inp: base.inp, runtime: r1.runtime }, { runtimeGeneration: 4 }));
  assert.equal(r2.ok, true, r2.errors.join(' | '));
  assert.equal(r2.runtime.layoutRevision, 3);
  assert.equal(r2.runtime.runtimeGeneration, 4);
  assert.equal(base.runtime.layoutRevision, 1, 'old runtime untouched');
  // A stale / wrong caller cannot rebuild.
  const stale = api.rebuildAssemblyRuntime(rebuildInput(base, { runtimeGeneration: 3 }));
  assert.equal(stale.ok, false); assert.equal(stale.runtime, null);
  assert.ok(stale.errors.some((e) => /Stale runtime generation/.test(e)));
  const wrongHost = api.rebuildAssemblyRuntime(rebuildInput(base, { hostBody: Object.assign({}, base.inp.hostBody, { id: 'body-x' }) }));
  assert.equal(wrongHost.ok, false);
  assert.ok(wrongHost.errors.some((e) => /Host body mismatch/.test(e)));
  const wrongAsm = api.rebuildAssemblyRuntime(rebuildInput(base, { assembly: Object.assign(makeAssembly(), { id: 'asm-other' }) }));
  assert.equal(wrongAsm.ok, false);
  assert.ok(wrongAsm.errors.some((e) => /assembly\.id/.test(e)));
  const noRuntime = api.rebuildAssemblyRuntime(rebuildInput(base, { runtime: undefined }));
  assert.equal(noRuntime.ok, false);
  const wrongStack = api.rebuildAssemblyRuntime(rebuildInput(base, { activeStackId: 'other' }));
  assert.equal(wrongStack.ok, false);
  // The rebuild also re-verifies the live central engines.
  const badHost = rebuildInput(base);
  badHost.hostBody = Object.assign({}, badHost.hostBody, { engines: badHost.hostBody.engines.slice(1) });
  assert.equal(api.rebuildAssemblyRuntime(badHost).ok, false);
  // Missing injected deps are rejected on rebuild too.
  assert.equal(api.rebuildAssemblyRuntime(rebuildInput(base, { deps: {} })).ok, false);
});

check('29. capacity reduction below existing fuel rejects rather than clamping', () => {
  const base = mustBuild();
  const runtimeBefore = JSON.stringify(base.runtime);
  const inp = rebuildInput(base);
  inp.fleet = inp.fleet.map((r) => (r.id === 'side-rocket' ? Object.assign({}, r, { synthTankKg: 60000 }) : r));
  const r = api.rebuildAssemblyRuntime(inp);
  assert.equal(r.ok, false);
  assert.equal(r.runtime, null);
  assert.ok(r.errors.some((e) => /side-left: existing fuel 80000 kg exceeds the newly resolved capacity 60000 kg/.test(e)), r.errors.join(' | '));
  assert.ok(r.errors.some((e) => /side-right: existing fuel 75000 kg exceeds/.test(e)));
  assert.equal(JSON.stringify(base.runtime), runtimeBefore, 'old runtime keeps its fuel');
  assert.equal(base.runtime.cores['side-left'].fuelKg, 80000);
  // Reducing capacity to exactly the existing fuel is accepted (boundary).
  const exact = rebuildInput(base);
  exact.fleet = exact.fleet.map((x) => (x.id === 'side-rocket' ? Object.assign({}, x, { synthTankKg: 80000 }) : x));
  assert.equal(api.rebuildAssemblyRuntime(exact).ok, true);
  // Increasing capacity never refills a tank.
  const grow = rebuildInput(base);
  grow.fleet = grow.fleet.map((x) => (x.id === 'side-rocket' ? Object.assign({}, x, { synthTankKg: 95000 }) : x));
  const g = api.rebuildAssemblyRuntime(grow);
  assert.equal(g.ok, true, g.errors.join(' | '));
  assert.equal(g.runtime.cores['side-left'].capacityKg, 95000);
  assert.equal(g.runtime.cores['side-left'].fuelKg, 80000);
});

// ------------------------------------------------------------- isolation
check('31/32. no storage, DOM, state, CONFIG, physics or worker global was ever touched', () => {
  const base = mustBuild();
  api.rebuildAssemblyRuntime(rebuildInput(base));
  api.validateRuntimeBinding(base.runtime, { hostBodyId: 'body-host', runtimeGeneration: 1, activeStackId: 'central-stack' });
  api.reconcileSideCoreEngines({ oldEngines: base.runtime.cores['side-left'].engines, newEngines: mustBuild().runtime.cores['side-left'].engines });
  rejectsQuiet(api.buildAssemblyRuntime(makeInput({ sideFuelKg: {} })));
  assert.deepEqual(rt.accessed, [], 'forbidden globals accessed: ' + rt.accessed.join(','));
  assert.deepEqual(Object.getOwnPropertyNames(rt.sandbox).filter((n) => !FORBIDDEN_GLOBALS.includes(n)), ['AssemblyRuntime']);
  assert.equal(prop.localStorage.getItem.length, 0); // storage stubs would have thrown if reached
});
function rejectsQuiet(r) { assert.equal(r.ok, false); }

check('31b/32b. static source scan: forbidden identifiers are absent from executable code', () => {
  const code = runtimeSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const forbidden = [
    /\blocalStorage\b/, /\bsessionStorage\b/, /\bindexedDB\b/, /\bdocument\b/, /\bwindow\b/, /\bself\b/,
    /\bpostMessage\b/, /\bWorker\b/, /\bfetch\b/, /\bXMLHttpRequest\b/, /\bCONFIG\b/,
    /\bstate\s*\./, /\bstate\.bodies\b/, /\bbodies\b/, /\bcomputeMainThrustForBody\b/,
    /\bapplyActuatorRateLimitsForBody\b/, /\bapplyRcs|\bfireCornerPods\b|\brcs\w*\(/i,
    /\bDate\b/, /\bMath\.random\b/, /\bperformance\b/, /\bsetTimeout\b|\bsetInterval\b/, /\brequire\s*\(/, /\bimport\b/,
    /\b_makeState\b/, /\bresetState\b/, /\bmemberFuel\b/, /\bfuelMass\b/, /\bloadFleet\b|\bloadStacks\b|\bloadVehicleAssemblies\b/,
    /\bgetActiveStack\b/, /\bSIM_STACK_MEMBERS\b/, /\bbuildEnginesForRecord\s*=[^=]/,
    /\.engines\s*\.\s*(push|unshift|splice|concat)\b/, /\bbody\.engines\b/, /\bbody\.members\b/,
  ];
  forbidden.forEach((re) => assert.ok(!re.test(code), 'forbidden pattern in module: ' + re));
  // Only one global write, and it is the frozen API.
  const writes = code.match(/\broot\.\w+\s*=/g) || [];
  assert.deepEqual(writes, ['root.AssemblyRuntime ='].map((s) => s));
  assert.ok(/root\.AssemblyRuntime = Object\.freeze\(/.test(code));
  // The module never resolves a function from root: root appears only at the API definition.
  assert.equal((code.match(/\broot\b/g) || []).length, 2, 'IIFE param + API write only');
});

check('33b. runtime never writes side data into the central body object', () => {
  const inp = makeInput();
  inp.hostBody.memberFuel = [100000, 8000];
  inp.hostBody.fuelMass = 108000;
  const hostKeys = Object.keys(inp.hostBody).join(',');
  const hostBefore = JSON.stringify(inp.hostBody);
  const r = api.buildAssemblyRuntime(inp);
  assert.equal(r.ok, true, r.errors.join(' | '));
  assert.equal(Object.keys(inp.hostBody).join(','), hostKeys);
  assert.equal(JSON.stringify(inp.hostBody), hostBefore);
  assert.deepEqual(inp.hostBody.memberFuel, [100000, 8000]);
  assert.equal(inp.hostBody.fuelMass, 108000);
  assert.equal(inp.hostBody.members.length, 2, 'side cores are not added to body.members');
  assert.equal(inp.hostBody.engines.length, 9, 'side engines are not added to body.engines');
  assert.ok(!('assemblyRuntime' in inp.hostBody), 'runtime is not attached to the body');
  assert.ok(inp.hostBody.members.every((m) => m.id !== 'side-rocket'));
  // Rebuild leaves the central body equally untouched.
  const base = { inp, runtime: r.runtime };
  const rb = api.rebuildAssemblyRuntime(rebuildInput(base));
  assert.equal(rb.ok, true, rb.errors.join(' | '));
  assert.equal(JSON.stringify(inp.hostBody), hostBefore);
});

check('34b. the normal Falcon 9 engine path is unchanged by the runtime module', () => {
  const fleet = makeFleet();
  const beforeEngines = JSON.stringify(prop.__realBuild(fleet[0]));
  const builderRef = prop.buildEnginesForRecord;
  const propulsionRef = prop.AssemblyPropulsion;
  const fleetBefore = JSON.stringify(fleet);
  const inp = makeInput({ fleet, stacks: makeStacks() });
  inp.activeStack = inp.stacks[0];
  inp.simStackMembers = [fleet[0], fleet[1]];
  inp.hostBody = { id: 'body-host', members: [fleet[0], fleet[1]], engines: prop.__realBuild(fleet[0]) };
  const r = api.buildAssemblyRuntime(inp);
  assert.equal(r.ok, true, r.errors.join(' | '));
  assert.strictEqual(prop.buildEnginesForRecord, builderRef, 'builder not wrapped or reassigned');
  assert.strictEqual(prop.AssemblyPropulsion, propulsionRef);
  assert.ok(Object.isFrozen(prop.AssemblyPropulsion));
  assert.equal(JSON.stringify(prop.__realBuild(fleet[0])), beforeEngines);
  assert.equal(JSON.stringify(fleet), fleetBefore);
  assert.equal(typeof prop.AssemblyRuntime, 'undefined', 'runtime module is not loaded into the propulsion realm');
});

// ============================================================ revision 2 tests
// ---- Part 1: gimbal-capability validation during reconciliation
const FIXED_RECORD_PATCH = {
  engineTypeId: 'layout-synth-9f',
  engineThrusters: {
    gimbal: { thrusterTypeId: 'thr-synth', massFlowRate: 250 },
    fixed: { thrusterTypeId: 'thr-synth', massFlowRate: 250 },
  },
};
function rebuildWithSideRecord(base, patch) {
  const inp = rebuildInput(base);
  inp.fleet = inp.fleet.map((r) => (r.id === 'side-rocket' ? Object.assign({}, r, patch) : r));
  return api.rebuildAssemblyRuntime(inp);
}
function thrusterPatch(thrusterTypeId) {
  return { engineThrusters: { gimbal: { thrusterTypeId, massFlowRate: 250 } } };
}

check('R1.1 same uid, old non-zero gimbal angle, new gimbal:false -> rebuild rejects', () => {
  const base = mustBuild();
  base.runtime.cores['side-left'].engines[8].gimbalDeg = 1.5;
  const before = JSON.stringify(base.runtime);
  const r = rebuildWithSideRecord(base, FIXED_RECORD_PATCH);
  assert.equal(r.ok, false); assert.equal(r.runtime, null);
  assert.ok(r.errors.some((e) => /side-left\|m0\|side-rocket\|s8\|E315.*not gimballed.*gimbalDeg.*non-neutral/.test(e)), r.errors.join(' | '));
  assert.equal(JSON.stringify(base.runtime), before, 'old runtime untouched, nothing clamped or reset');
  // Confirm the fixture really produced a fixed engine for this uid.
  const probe = prop.__realBuild(Object.assign({}, makeFleet()[2], FIXED_RECORD_PATCH));
  assert.equal(probe[8].id, 'E315'); assert.equal(probe[8].gimbal, false); assert.equal(probe[7].gimbal, true);
});

check('R1.2 same uid, old non-zero target angle, new gimbal:false -> rebuild rejects', () => {
  const base = mustBuild();
  base.runtime.cores['side-right'].engines[8].targetGimbalDeg = -2;
  const r = rebuildWithSideRecord(base, FIXED_RECORD_PATCH);
  assert.equal(r.ok, false); assert.equal(r.runtime, null);
  assert.ok(r.errors.some((e) => /side-right\|m0\|side-rocket\|s8\|E315.*targetGimbalDeg.*non-neutral/.test(e)), r.errors.join(' | '));
});

check('R1.3 same uid, active gimbal rate/command, new gimbal:false -> rebuild rejects', () => {
  [['gimbalRateActDegS', 0.5, /gimbalRateActDegS.*non-neutral/],
   ['targetGimbalRateDegS', 1, /targetGimbalRateDegS.*active gimbal command/],
   ['targetGimbalRateDegS', 0, /targetGimbalRateDegS.*active gimbal command/],
   ['targetGimbalAccelDegS2', 3, /targetGimbalAccelDegS2.*active gimbal command/]].forEach(([field, value, re]) => {
    const base = mustBuild();
    base.runtime.cores['side-left'].engines[8][field] = value;
    const r = rebuildWithSideRecord(base, FIXED_RECORD_PATCH);
    assert.equal(r.ok, false, field + '=' + value); assert.equal(r.runtime, null);
    assert.ok(r.errors.some((e) => re.test(e)), field + ' :: ' + r.errors.join(' | '));
  });
});

check('R1.4 same uid, new gimbal:false, fully neutral gimbal state with NaN sentinels -> rebuild succeeds', () => {
  const base = mustBuild();
  // Non-gimbal state (flow, force) may be non-zero and is still preserved; -0 is neutral.
  const e = base.runtime.cores['side-left'].engines[8];
  e.massFlowRate = 120; e.targetMassFlowRate = 130; e.currentF = 360000; e.gimbalDeg = -0;
  const r = rebuildWithSideRecord(base, FIXED_RECORD_PATCH);
  assert.equal(r.ok, true, r.errors.join(' | '));
  ['side-left', 'side-right'].forEach((id) => {
    const out = r.runtime.cores[id].engines[8];
    assert.equal(out.gimbal, false);
    assert.ok(out.gimbalDeg === 0 && out.targetGimbalDeg === 0 && out.gimbalRateActDegS === 0, 'neutral (-0 allowed)');
    assert.ok(Number.isNaN(out.targetGimbalRateDegS) && Number.isNaN(out.targetGimbalAccelDegS2));
    assert.equal(r.runtime.cores[id].engines[7].gimbal, true);
  });
  const out = r.runtime.cores['side-left'].engines[8];
  assert.deepEqual([out.massFlowRate, out.targetMassFlowRate, out.currentF], [120, 130, 360000]);
  assert.equal(r.runtime.layoutRevision, 2);
  // Direct helper agrees.
  const olds = mustBuild().runtime.cores['side-left'].engines;
  const news = mustBuild().runtime.cores['side-left'].engines.map((x) => ({ ...x }));
  news[8].gimbal = false;
  assert.equal(api.reconcileSideCoreEngines({ oldEngines: olds, newEngines: news }).ok, true);
  news[8].gimbal = undefined; // falsy gimbal flag is treated as fixed
  olds[8].gimbalDeg = 0.25;
  assert.equal(api.reconcileSideCoreEngines({ oldEngines: olds, newEngines: news }).ok, false);
});

check('R1.5 new gimbal:true with missing, non-finite or negative gimbalMaxDeg fails closed', () => {
  [['thr-absent', /gimbalMaxDeg is not a finite number >= 0 \(got undefined\)/],
   ['thr-negative', /gimbalMaxDeg is not a finite number >= 0 \(got -1\)/],
   ['thr-nan', /gimbalMaxDeg is not a finite number >= 0 \(got NaN\)/],
   ['thr-inf', /gimbalMaxDeg is not a finite number >= 0 \(got Infinity\)/]].forEach(([thr, re]) => {
    const base = mustBuild();   // fully neutral state: the LIMIT itself is what is invalid
    const before = JSON.stringify(base.runtime);
    const r = rebuildWithSideRecord(base, thrusterPatch(thr));
    assert.equal(r.ok, false, thr); assert.equal(r.runtime, null);
    assert.ok(r.errors.some((e) => re.test(e)), thr + ' :: ' + r.errors.join(' | '));
    assert.equal(JSON.stringify(base.runtime), before);
  });
  // Direct helper, synthetic engines.
  const olds = mustBuild().runtime.cores['side-left'].engines;
  [undefined, null, '8', -0.001, NaN, Infinity, -Infinity].forEach((limit) => {
    const news = mustBuild().runtime.cores['side-left'].engines.map((x) => ({ ...x, gimbal: true, gimbalMaxDeg: limit }));
    assert.equal(api.reconcileSideCoreEngines({ oldEngines: olds, newEngines: news }).ok, false, 'limit ' + String(limit));
  });
  // A limit of exactly 0 is a valid non-negative limit: neutral state passes, any angle rejects.
  const zero = rebuildWithSideRecord(mustBuild(), thrusterPatch('thr-zero'));
  assert.equal(zero.ok, true, zero.errors.join(' | '));
  const tilted = mustBuild(); tilted.runtime.cores['side-left'].engines[3].gimbalDeg = 0.1;
  assert.equal(rebuildWithSideRecord(tilted, thrusterPatch('thr-zero')).ok, false);
});

check('R1.6 valid gimballed-engine rebuild behaviour is unchanged (boundary and out-of-range)', () => {
  const base = mustBuild();
  const e = base.runtime.cores['side-left'].engines;
  e[1].gimbalDeg = 8; e[1].targetGimbalDeg = -8;           // exactly at +/- gimbalMaxDeg (8)
  e[2].gimbalDeg = 3.5; e[2].gimbalRateActDegS = -4.2; e[2].targetGimbalRateDegS = 1.5; e[2].targetGimbalAccelDegS2 = 2;
  const r = api.rebuildAssemblyRuntime(rebuildInput(base));
  assert.equal(r.ok, true, r.errors.join(' | '));
  const out = r.runtime.cores['side-left'].engines;
  assert.deepEqual([out[1].gimbalDeg, out[1].targetGimbalDeg], [8, -8]);
  assert.deepEqual([out[2].gimbalDeg, out[2].gimbalRateActDegS, out[2].targetGimbalRateDegS, out[2].targetGimbalAccelDegS2], [3.5, -4.2, 1.5, 2]);
  assert.equal(out[1].gimbal, true);
  const over = mustBuild(); over.runtime.cores['side-right'].engines[4].targetGimbalDeg = 8.0001;
  const ro = api.rebuildAssemblyRuntime(rebuildInput(over));
  assert.equal(ro.ok, false); assert.ok(ro.errors.some((x) => /targetGimbalDeg exceeds the new gimbalMaxDeg/.test(x)));
});

// ---- Part 2: deterministic UID integrity
check('R2.1 validateRuntime rejects fabricated or altered centre UIDs', () => {
  const { runtime } = mustBuild();
  const mut = (fn) => { const c = plain(runtime); fn(c); return api.validateRuntime(c); };
  assert.equal(api.validateRuntime(runtime).ok, true);
  let r = mut((c) => { c.centerBinding.engineUids[3] = 'fabricated-uid'; });
  assert.equal(r.ok, false); assert.ok(r.errors.some((e) => /centerBinding\.engineUids\[3\].*does not match its identity/.test(e)), r.errors.join(' | '));
  assert.equal(mut((c) => { c.centerBinding.engineUids[0] = 'x'; }).ok, false);
  // Valid-looking but wrong parts: core, member index, member id, ordered index, slot id.
  assert.equal(mut((c) => { c.centerBinding.engineUids[2] = c.centerBinding.engineUids[2].replace('center|', 'side-left|'); }).ok, false);
  assert.equal(mut((c) => { c.centerBinding.engineUids[2] = c.centerBinding.engineUids[2].replace('|m0|', '|m1|'); }).ok, false);
  assert.equal(mut((c) => { c.centerBinding.engineUids[2] = c.centerBinding.engineUids[2].replace('center-booster', 'other-booster'); }).ok, false);
  assert.equal(mut((c) => { const u = c.centerBinding.engineUids; [u[1], u[2]] = [u[2], u[1]]; }).ok, false, 'swapped order');
  assert.equal(mut((c) => { c.centerBinding.engineSlotIds[4] = 'E999'; }).ok, false, 'slot id no longer matches uid');
  assert.equal(mut((c) => { c.centerBinding.memberId = 'other-booster'; }).ok, false, 'member id no longer matches uid');
  assert.equal(mut((c) => { c.centerBinding.engineUids[1] = c.centerBinding.engineUids[1] + ' '; }).ok, false);
});

check('R2.2 validateRuntime rejects fabricated or altered side-engine UIDs', () => {
  const { runtime } = mustBuild();
  const mut = (fn) => { const c = plain(runtime); fn(c); return api.validateRuntime(c); };
  ['side-left', 'side-right'].forEach((id) => {
    let r = mut((c) => { c.cores[id].engines[5].uid = 'fabricated-uid'; });
    assert.equal(r.ok, false); assert.ok(r.errors.some((e) => /does not match its identity/.test(e)), r.errors.join(' | '));
    const other = id === 'side-left' ? 'side-right' : 'side-left';
    assert.equal(mut((c) => { c.cores[id].engines[2].uid = c.cores[id].engines[2].uid.replace(id + '|', other + '|'); }).ok, false, 'wrong core');
    assert.equal(mut((c) => { c.cores[id].engines[2].uid = c.cores[id].engines[2].uid.replace('|m0|', '|m1|'); }).ok, false, 'wrong member index');
    assert.equal(mut((c) => { c.cores[id].engines[2].uid = c.cores[id].engines[2].uid.replace('side-rocket', 'x'); }).ok, false, 'wrong member id');
    assert.equal(mut((c) => { const e = c.cores[id].engines; [e[1].uid, e[2].uid] = [e[2].uid, e[1].uid]; }).ok, false, 'swapped uids (wrong slot index)');
    assert.equal(mut((c) => { c.cores[id].engines[3].id = 'E_NOT_THIS'; }).ok, false, 'engine.id disagrees with uid');
    assert.equal(mut((c) => { delete c.cores[id].engines[3].id; }).ok, false, 'missing engine.id');
    assert.equal(mut((c) => { c.cores[id].engines.reverse(); }).ok, false, 'array order no longer matches slot index');
    assert.equal(mut((c) => { c.cores[id].memberId = 'other'; c.cores[id].engines.forEach((e) => { e.memberId = 'other'; }); }).ok, false, 'core member id no longer matches uids');
  });
  // Duplicate and malformed UIDs are still rejected.
  assert.equal(mut((c) => { c.cores['side-left'].engines[1].uid = c.cores['side-left'].engines[0].uid; }).ok, false);
  assert.equal(mut((c) => { c.cores['side-left'].engines[1].uid = ''; }).ok, false);
  assert.equal(mut((c) => { c.cores['side-left'].engines[1].uid = 7; }).ok, false);
  assert.equal(mut((c) => { delete c.cores['side-right'].engines[1].uid; }).ok, false);
  assert.equal(mut((c) => { c.cores['side-right'].engines[1].uid = '__proto__'; }).ok, false);
  assert.equal(mut((c) => { c.centerBinding.engineUids[1] = c.centerBinding.engineUids[0]; }).ok, false);
});

check('R2.3 rebuild rejects a runtime carrying a fabricated or altered UID', () => {
  const fabricate = [
    (rtm) => { rtm.centerBinding.engineUids[3] = 'fabricated-centre'; },
    (rtm) => { rtm.cores['side-left'].engines[4].uid = 'fabricated-left'; },
    (rtm) => { rtm.cores['side-right'].engines[0].uid = rtm.cores['side-right'].engines[0].uid.replace('|s0|', '|s7|'); },
  ];
  fabricate.forEach((fn, k) => {
    const base = mustBuild();
    fn(base.runtime);
    const before = JSON.stringify(base.runtime);
    const r = api.rebuildAssemblyRuntime(rebuildInput(base));
    assert.equal(r.ok, false, 'case ' + k); assert.equal(r.runtime, null);
    assert.ok(r.errors.some((e) => /does not match its identity/.test(e)), r.errors.join(' | '));
    assert.equal(JSON.stringify(base.runtime), before);
    assert.equal(api.validateRuntimeBinding(base.runtime, { hostBodyId: 'body-host', runtimeGeneration: 1, activeStackId: 'central-stack' }).ok, false);
  });
});

check('R2.4 private uid format equals AssemblyPropulsion.buildEngineUid() (delimiter/percent/space ids)', () => {
  const fleet = makeFleet();
  fleet[0].id = 'cen|ter %'; fleet[0].engineTypeId = 'layout-synth-9p';
  fleet[2].id = 'sid|e %2F'; fleet[2].engineTypeId = 'layout-synth-9p';
  const stacks = makeStacks(); stacks[0].members = ['cen|ter %', 'upper-stage'];
  const assembly = makeAssembly();
  assembly.sideCores = [{ slotId: 'left', recordId: 'sid|e %2F' }, { slotId: 'right', recordId: 'sid|e %2F' }];
  const inp = makeInput({
    assembly, fleet, stacks, activeStack: stacks[0], simStackMembers: [fleet[0], fleet[1]],
    hostBody: { id: 'body-host', members: [fleet[0], fleet[1]], engines: prop.__realBuild(fleet[0]) },
  });
  const r = api.buildAssemblyRuntime(inp);
  assert.equal(r.ok, true, r.errors.join(' | '));
  const u = prop.AssemblyPropulsion.buildEngineUid;
  assert.equal(r.runtime.cores['side-left'].engines[1].uid, u('side-left', 0, 'sid|e %2F', 1, 'E|0'));
  assert.equal(r.runtime.cores['side-right'].engines[2].uid, u('side-right', 0, 'sid|e %2F', 2, 'E%45'));
  assert.equal(r.runtime.centerBinding.engineUids[3], u('center', 0, 'cen|ter %', 3, 'E 90'));
  assert.ok(/%7C/.test(r.runtime.cores['side-left'].engines[1].uid), 'delimiter really is percent-encoded');
  // Systematic cross-check: every uid in the validated runtime equals the propulsion builder's output.
  ['side-left', 'side-right'].forEach((id) => r.runtime.cores[id].engines.forEach((e, i) => {
    assert.equal(e.uid, u(id, 0, r.runtime.cores[id].memberId, i, e.id));
  }));
  r.runtime.centerBinding.engineUids.forEach((uid, i) => {
    assert.equal(uid, u('center', 0, 'cen|ter %', i, r.runtime.centerBinding.engineSlotIds[i]));
  });
  assert.equal(api.validateRuntime(r.runtime).ok, true);
});

check('R2.5 an injected builder whose uid format diverges fails closed (formats cannot silently diverge)', () => {
  const real = prop.AssemblyPropulsion;
  const diverging = (mutateUid) => ({
    buildEngineUid: real.buildEngineUid,
    buildAssemblyPropulsionModel(input) {
      const m = real.buildAssemblyPropulsionModel(input);
      m.packs.forEach((p) => mutateUid(p));
      return m;
    },
  });
  const sideDiverge = diverging((p) => { if (p.coreInstanceId === 'side-left') p.engines.forEach((e) => { e.uid = e.uid.replace('|m0|', '|m0 |'); }); });
  const centreDiverge = diverging((p) => { if (p.coreInstanceId === 'center') p.engines.forEach((e) => { e.uid = 'c-' + e.uid; }); });
  [sideDiverge, centreDiverge].forEach((assemblyPropulsion) => {
    rejects(api.buildAssemblyRuntime(makeInput({ deps: makeDeps({ assemblyPropulsion }) })), /does not match its identity/);
  });
  // Sanity: the real builder passes.
  assert.equal(api.buildAssemblyRuntime(makeInput()).ok, true);
  // Rebuild is protected the same way.
  const base = mustBuild();
  const r = api.rebuildAssemblyRuntime(rebuildInput(base, { deps: makeDeps({ assemblyPropulsion: sideDiverge }) }));
  assert.equal(r.ok, false); assert.equal(r.runtime, null);
  assert.ok(r.errors.some((e) => /does not match its identity/.test(e)), r.errors.join(' | '));
});

// ---- Part 3: malformed UTF-16 identifiers must never make validation throw
check('R3.1 validateRuntime returns {ok:false} (never throws) for malformed centre and side identifiers', () => {
  const { runtime } = mustBuild();
  const BAD = ['\uD800', '\uDC00', 'x\uD800y', '\uD83D'];   // lone high / low surrogates
  const run = (label, fn) => {
    const c = plain(runtime); fn(c);
    let r;
    assert.doesNotThrow(() => { r = api.validateRuntime(c); }, label);
    assert.equal(r.ok, false, label);
    assert.ok(Array.isArray(r.errors) && r.errors.length > 0, label);
    assert.ok(r.errors.some((e) => /malformed string/.test(e)), label + ' :: ' + r.errors.join(' | '));
    return c;
  };
  BAD.forEach((bad) => {
    const lbl = JSON.stringify(bad);
    run('centre memberId ' + lbl, (c) => { c.centerBinding.memberId = bad; });
    run('centre slot id ' + lbl, (c) => { c.centerBinding.engineSlotIds[2] = bad; });
    ['side-left', 'side-right'].forEach((id) => {
      run(id + ' memberId ' + lbl, (c) => { c.cores[id].memberId = bad; });
      run(id + ' engine.id ' + lbl, (c) => { c.cores[id].engines[3].id = bad; });
    });
  });
  // Identifiers are reported, not normalised/replaced: the malformed value survives untouched.
  const c = plain(runtime); c.cores['side-left'].engines[1].id = '\uD800';
  api.validateRuntime(c);
  assert.equal(c.cores['side-left'].engines[1].id, '\uD800');
  assert.equal(c.cores['side-left'].engines[1].uid, runtime.cores['side-left'].engines[1].uid, 'uid not rewritten');
  // Binding validation and the valid runtime are unaffected.
  const bound = plain(runtime); bound.centerBinding.memberId = '\uD800';
  let b; assert.doesNotThrow(() => { b = api.validateRuntimeBinding(bound, { hostBodyId: 'body-host', runtimeGeneration: 1, activeStackId: 'central-stack' }); });
  assert.equal(b.ok, false);
  assert.equal(api.validateRuntime(runtime).ok, true);
});

check('R3.2 rebuild and build return ok:false (never throw) for malformed identifiers', () => {
  // Rebuild with a runtime carrying a malformed centre / side identifier.
  [(r) => { r.centerBinding.engineSlotIds[0] = '\uD800'; },
   (r) => { r.cores['side-left'].memberId = '\uDC00'; },
   (r) => { r.cores['side-right'].engines[4].id = 'E\uD800'; }].forEach((mutate, k) => {
    const base = mustBuild();
    mutate(base.runtime);
    let out;
    assert.doesNotThrow(() => { out = api.rebuildAssemblyRuntime(rebuildInput(base)); }, 'case ' + k);
    assert.equal(out.ok, false); assert.equal(out.runtime, null);
    assert.ok(out.errors.some((e) => /malformed string/.test(e)), out.errors.join(' | '));
  });
  // Build from design data containing a malformed record id.
  const fleet = makeFleet();
  fleet[2].id = 'side\uD800';
  const assembly = makeAssembly();
  assembly.sideCores = [{ slotId: 'left', recordId: 'side\uD800' }, { slotId: 'right', recordId: 'side\uD800' }];
  let r;
  assert.doesNotThrow(() => { r = api.buildAssemblyRuntime(makeInput({ assembly, fleet })); });
  rejects(r);
  const fleet2 = makeFleet();
  fleet2[0].id = 'cen\uDC00';
  const stacks2 = makeStacks(); stacks2[0].members = ['cen\uDC00', 'upper-stage'];
  assert.doesNotThrow(() => {
    r = api.buildAssemblyRuntime(makeInput({
      fleet: fleet2, stacks: stacks2, activeStack: stacks2[0], simStackMembers: [fleet2[0], fleet2[1]],
      hostBody: { id: 'body-host', members: [fleet2[0], fleet2[1]], engines: prop.__realBuild(fleet2[0]) },
    }));
  });
  rejects(r);
});

check('R3.3 well-formed non-ASCII identifiers (valid surrogate pairs) are still accepted and match the propulsion builder', () => {
  const fleet = makeFleet();
  fleet[0].id = 'cen-\u{1F680}'; fleet[0].engineTypeId = 'layout-synth-9p';
  fleet[2].id = 'sid-\u00E9\u{1F680}'; fleet[2].engineTypeId = 'layout-synth-9p';
  const stacks = makeStacks(); stacks[0].members = ['cen-\u{1F680}', 'upper-stage'];
  const assembly = makeAssembly();
  assembly.sideCores = [{ slotId: 'left', recordId: 'sid-\u00E9\u{1F680}' }, { slotId: 'right', recordId: 'sid-\u00E9\u{1F680}' }];
  const r = api.buildAssemblyRuntime(makeInput({
    assembly, fleet, stacks, activeStack: stacks[0], simStackMembers: [fleet[0], fleet[1]],
    hostBody: { id: 'body-host', members: [fleet[0], fleet[1]], engines: prop.__realBuild(fleet[0]) },
  }));
  assert.equal(r.ok, true, r.errors.join(' | '));
  const u = prop.AssemblyPropulsion.buildEngineUid;
  assert.equal(r.runtime.cores['side-left'].engines[0].uid, u('side-left', 0, 'sid-\u00E9\u{1F680}', 0, 'C'));
  assert.equal(r.runtime.centerBinding.engineUids[0], u('center', 0, 'cen-\u{1F680}', 0, 'C'));
  assert.equal(api.validateRuntime(r.runtime).ok, true);
});

console.log('\n' + passed + ' test groups passed');
