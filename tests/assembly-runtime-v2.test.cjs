'use strict';
// ============================================================================
// tests/assembly-runtime-v2.test.cjs — Falcon Heavy P2 acceptance suite.
//
// P2 acceptance suite: T01–T25, covering isolated loading, P1 stamp/identity,
// construction, centre identity/validation, ownership, lifecycle schemas,
// reconciliation, overflow, hostile input, immutability and descriptor policy.
//
// Run from the repository root:   node tests/assembly-runtime-v2.test.cjs
// Node.js built-ins only: assert, fs, path, vm. Deterministic: no clock,
// randomness, network, DOM, worker or app boot.
//
// Sources (read-only, never modified):
//   js/simJs/core/assemblyRuntimeV2.js   (P2, authoritative)
//   js/simJs/core/assemblyIdentity.js    (P1, real implementation)
//   js/simJs/core/assemblyRuntime.js     (v1 baseline)
// ============================================================================
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// ------------------------------------------------------------------ harness
const ROOT = path.join(__dirname, '..');
const CORE_DIR = path.join(ROOT, 'js', 'simJs', 'core');
const FILES = {
  p2: path.join(CORE_DIR, 'assemblyRuntimeV2.js'),
  p1: path.join(CORE_DIR, 'assemblyIdentity.js'),
  v1: path.join(CORE_DIR, 'assemblyRuntime.js'),
};
let groupsPassed = 0;
function check(name, fn) {
  try {
    fn();
  } catch (err) {
    console.error('FAIL ' + name);
    console.error(err && err.stack ? err.stack : String(err));
    process.exit(1);
  }
  groupsPassed += 1;
  console.log('PASS ' + name);
}
function finish() {
  console.log('\nAll ' + groupsPassed + ' check groups passed.');
}

// ---------------------------------------------------------------- utilities
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const NAN_TOKEN = '__NaN__';
// Normalise a value from any VM realm into outer-realm plain data so that
// assert.deepStrictEqual does not trip over differing prototypes. NaN is made
// explicit (Object.is semantics) and -0 is distinguished.
function norm(v) {
  if (typeof v === 'number') {
    if (Number.isNaN(v)) return NAN_TOKEN;
    if (Object.is(v, -0)) return '__-0__';
    return v;
  }
  if (typeof v === 'function') return '__function__';
  if (v === undefined) return '__undefined__';
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return Array.from(v, norm);
  const out = {};
  Reflect.ownKeys(v).forEach((k) => { out[String(k)] = norm(v[k]); });
  return out;
}
function same(actual, expected, msg) { assert.deepStrictEqual(norm(actual), norm(expected), msg); }
function sortedKeys(o) { return Reflect.ownKeys(o).map(String).sort(); }
function throwsTypeError(fn, msg) {
  assert.throws(fn, (e) => e !== null && typeof e === 'object' && e.name === 'TypeError', msg);
}
function readSource(file) {
  if (!fs.existsSync(file)) {
    console.error('Missing required source file: ' + file +
      '\nRun this test from the repository root: node tests/assembly-runtime-v2.test.cjs');
    process.exit(1);
  }
  return fs.readFileSync(file, 'utf8');
}
const SOURCES = { p2: readSource(FILES.p2), p1: readSource(FILES.p1), v1: readSource(FILES.v1) };

// A fresh isolated context. Nothing from the outer realm (not even console)
// is exposed, so a hidden dependency on an outer global would fail loading.
function newContext() { return vm.createContext({}); }
function loadInto(ctx, which) {
  new vm.Script(SOURCES[which], { filename: FILES[which] }).runInContext(ctx);
}
function inRealmGlobalNames(ctx) {
  return Array.from(vm.runInContext('Reflect.ownKeys(globalThis)', ctx)).map(String);
}
function outerOwnKeys(ctx) { return Reflect.ownKeys(ctx).map(String); }

const P2_EXPECTED_KEYS = [
  'PHASE', 'SCHEMA_VERSION', 'CORE_IDS', 'SIDE_CORE_IDS', 'TANK_KEY_BY_CORE',
  'PRESERVED_ENGINE_STATE_FIELDS', 'LIFECYCLE', 'CENTER_PHASE',
  'buildAssemblyRuntimeV2', 'rebuildAssemblyRuntimeV2', 'reconcileSideCoreEngines',
  'validateRuntime', 'validateRuntimeBinding', 'validateCenterBinding',
  'getCarrierBodyId', 'deriveLayoutDescriptor', 'layoutDescriptorsEqual',
];
const V1_EXPECTED_KEYS = [
  'PHASE', 'SCHEMA_VERSION', 'INITIAL_LAYOUT_REVISION', 'CORE_IDS', 'SIDE_CORE_IDS',
  'TANK_KEY_BY_CORE', 'PRESERVED_ENGINE_STATE_FIELDS', 'buildAssemblyRuntime',
  'rebuildAssemblyRuntime', 'reconcileSideCoreEngines', 'validateRuntime',
  'validateRuntimeBinding',
];
const EIGHT_FIELDS = [
  'massFlowRate', 'targetMassFlowRate', 'gimbalDeg', 'gimbalRateActDegS',
  'targetGimbalDeg', 'targetGimbalRateDegS', 'targetGimbalAccelDegS2', 'currentF',
];
const IDENTITY_FUNCTIONS = [
  'validateStamp', 'nextRevision', 'nextGeneration', 'compareStamp',
  'buildDetachedBodyId', 'parseGeneratedBodyId', 'validateExternalBodyId',
  'findDuplicateBodyIds', 'checkBodyIdAvailable', 'deriveEngineUidList',
  'compareEngineUidLists', 'readObjectEngineUid', 'deriveCarrierBodyId',
];
const MAX_U32 = 0xFFFFFFFF;

// ------------------------------------------------------------ shared fixture
// Real P1 (isolated context). Its API object is frozen; tests that need a
// modified identity copy its keys into an outer-realm plain object.
const p1Ctx = newContext();
loadInto(p1Ctx, 'p1');
const P1 = p1Ctx.AssemblyIdentity;
function identityCopy(overrides) { return Object.assign({}, P1, overrides || {}); }

function p1Uid(coreId, memberIndex, memberId, slotIndex, slotId) {
  const r = P1.deriveEngineUidList(coreId, [{ memberIndex, memberId, slotIndex, slotId }]);
  assert.strictEqual(r.ok, true, 'P1 could not derive a fixture UID');
  return r.value[0];
}
const SLOTS = [
  { core: 'center', member: 'member-1', tank: 'center:0', id: 'center-engine-0' },
  { core: 'side-left', member: 'left-member', tank: 'side-left:0', id: 'left-engine-0' },
  { core: 'side-right', member: 'right-member', tank: 'side-right:0', id: 'right-engine-0' },
];
function makePack(x) {
  return {
    coreInstanceId: x.core, memberId: x.member, memberIndex: 0, tankKey: x.tank,
    recordId: x.member,
    engines: [{
      id: x.id, uid: p1Uid(x.core, 0, x.member, 0, x.id), coreInstanceId: x.core,
      tankKey: x.tank, memberId: x.member, memberIndex: 0, gimbal: false, gimbalMaxDeg: 0,
      maxMassFlowRate: 100, massFlowRate: 0, targetMassFlowRate: 0, gimbalDeg: 0,
      gimbalRateActDegS: 0, targetGimbalDeg: 0, targetGimbalRateDegS: NaN,
      targetGimbalAccelDegS2: NaN, currentF: 0,
    }],
  };
}
const okEnv = (value) => ({ ok: true, errors: [], value });
// Fresh, deterministic input every call. counters.builderCalls lets tests prove
// that the propulsion builder was (not) reached.
function makeFixture(opts) {
  const options = opts || {};
  const counters = { builderCalls: 0 };
  function withOptionalLeftEngine(pack) {
    if (!options.extraLeftEngine || pack.coreInstanceId !== 'side-left') return pack;
    const extra = Object.assign({}, pack.engines[0], { id: 'left-engine-1', uid: p1Uid('side-left', 0, 'left-member', 1, 'left-engine-1') });
    return Object.assign({}, pack, { engines: pack.engines.concat([extra]) });
  }
  const design = {
    validateVehicleAssembly() { return okEnv(true); },
    buildEnginesForRecord() { return okEnv([]); },
    memberMaxFuel() { return okEnv(1000); },
    getComponentType() { return 'engine'; },
    assemblyPropulsion: {
      buildEngineUid: p1Uid,
      buildAssemblyPropulsionModel() {
        counters.builderCalls += 1;
        return {
          ok: true, errors: [], packs: SLOTS.map(makePack).map(withOptionalLeftEngine), tanks: [],
          capacityByTankKey: { 'center:0': 1000, 'side-left:0': 1000, 'side-right:0': 1000 },
        };
      },
    },
  };
  const stacks = [{ id: 'stack-1', members: ['member-1'] }];
  const fleet = [
    { id: 'member-1', nested: { material: 'aluminium' } },
    { id: 'left-member', nested: { material: 'aluminium' } },
    { id: 'right-member', nested: { material: 'aluminium' } },
  ];
  fleet[0].associatedStack = stacks[0];
  const input = {
    assembly: {
      id: 'assembly-1', centralStackId: 'stack-1',
      sideCores: [{ slotId: 'left', recordId: 'left-member' }, { slotId: 'right', recordId: 'right-member' }],
    },
    fleet, stacks, activeStack: stacks[0], activeStackId: 'stack-1',
    simStackMembers: [{ id: 'member-1' }],
    hostBody: { id: 'host-1', members: [{ id: 'member-1' }], engines: [{ id: 'center-engine-0' }] },
    stamp: { epoch: 1, generation: 1, revision: 1 },
    sideFuelKg: { 'side-left:0': 50, 'side-right:0': 50 },
    deps: Object.assign({}, design, { identity: P1 }),
  };
  return { input, design, counters };
}
function withInput(base, overrides) { return Object.assign({}, base, overrides); }
function withIdentity(base, identity) {
  return withInput(base, { deps: Object.assign({}, base.deps, { identity }) });
}
function buildWith(P2, mutate) {
  const fx = makeFixture();
  if (mutate) mutate(fx.input);
  return { fx, result: P2.buildAssemblyRuntimeV2(fx.input) };
}

// A mutable, outer-realm copy of a built runtime for tamper tests.
function cloneRuntime(runtime) { return structuredClone(runtime); }
function detachLeft(runtimeClone) {
  const left = runtimeClone.cores['side-left'];
  runtimeClone.cores['side-left'] = {
    coreInstanceId: left.coreInstanceId, slotId: left.slotId, lifecycle: 'detached',
    recordId: left.recordId, memberId: left.memberId, memberIndex: left.memberIndex,
    tankKey: left.tankKey, bodyId: 'fh:e1:g1:side-left',
  };
  return runtimeClone;
}

// ============================================================================
// T01 — isolated VM loading and frozen API
// ============================================================================
check('T01.1 P2 loads in an isolated VM; only own global created is AssemblyRuntimeV2', () => {
  const ctx = newContext();
  const outerBefore = outerOwnKeys(ctx);
  const realmBefore = inRealmGlobalNames(ctx);
  assert.deepStrictEqual(outerBefore, [], 'fresh sandbox must start with no own keys');
  assert.ok(!realmBefore.includes('AssemblyRuntimeV2'));
  loadInto(ctx, 'p2');
  const outerAfter = outerOwnKeys(ctx);
  const realmAfter = inRealmGlobalNames(ctx);
  assert.deepStrictEqual(outerAfter.filter((k) => !outerBefore.includes(k)), ['AssemblyRuntimeV2']);
  assert.deepStrictEqual(outerBefore.filter((k) => !outerAfter.includes(k)), []);
  assert.deepStrictEqual(realmAfter.filter((k) => !realmBefore.includes(k)), ['AssemblyRuntimeV2']);
  assert.deepStrictEqual(realmBefore.filter((k) => !realmAfter.includes(k)), [],
    'loading P2 must not remove or replace any pre-existing global');
  assert.strictEqual(typeof ctx.AssemblyRuntimeV2, 'object');
  // Exercising the public API must not create globals either.
  const { result } = buildWith(ctx.AssemblyRuntimeV2);
  assert.strictEqual(result.ok, true, 'baseline build failed: ' + result.errors.join(' | '));
  assert.deepStrictEqual(inRealmGlobalNames(ctx), realmAfter, 'API use created or removed a global');
  assert.deepStrictEqual(outerOwnKeys(ctx), outerAfter, 'API use changed the sandbox own keys');
});

const P2ctx = newContext();
loadInto(P2ctx, 'p2');
const P2 = P2ctx.AssemblyRuntimeV2;

check('T01.2 API object is frozen with the exact export-key list (order, no symbols)', () => {
  assert.strictEqual(Object.isFrozen(P2), true);
  assert.strictEqual(Object.isExtensible(P2), false);
  assert.deepStrictEqual(Reflect.ownKeys(P2).map(String), P2_EXPECTED_KEYS);
  assert.ok(Reflect.ownKeys(P2).every((k) => typeof k === 'string'), 'unexpected symbol export');
  P2_EXPECTED_KEYS.forEach((k) => {
    const d = Object.getOwnPropertyDescriptor(P2, k);
    assert.ok(d && 'value' in d, k + ' must be a data property');
    assert.strictEqual(d.writable, false, k + ' must be non-writable');
    assert.strictEqual(d.configurable, false, k + ' must be non-configurable');
    assert.strictEqual(d.enumerable, true, k + ' must be enumerable');
  });
  ['buildAssemblyRuntimeV2', 'rebuildAssemblyRuntimeV2', 'reconcileSideCoreEngines',
    'validateRuntime', 'validateRuntimeBinding', 'validateCenterBinding',
    'getCarrierBodyId', 'deriveLayoutDescriptor', 'layoutDescriptorsEqual',
  ].forEach((k) => assert.strictEqual(typeof P2[k], 'function', k + ' must be a function'));
});

check('T01.3 exported constants are exact', () => {
  assert.strictEqual(P2.PHASE, 'P2');
  assert.strictEqual(P2.SCHEMA_VERSION, 2);
  same(P2.CORE_IDS, ['center', 'side-left', 'side-right']);
  same(P2.SIDE_CORE_IDS, ['side-left', 'side-right']);
  same(P2.TANK_KEY_BY_CORE, { center: 'center:0', 'side-left': 'side-left:0', 'side-right': 'side-right:0' });
  same(P2.LIFECYCLE, { ATTACHED: 'attached', DETACHED: 'detached' });
  same(P2.CENTER_PHASE, { ON_HOST: 'on-host', STAGED: 'staged' });
  same(P2.PRESERVED_ENGINE_STATE_FIELDS, EIGHT_FIELDS);
  assert.strictEqual(P2.PRESERVED_ENGINE_STATE_FIELDS.length, 8);
  // P1 and P2 agree on the shared core id vocabulary.
  same(P2.CORE_IDS, P1.CORE_IDS);
  same(P2.SIDE_CORE_IDS, P1.SIDE_CORE_IDS);
});

check('T01.4 every exported array/object constant is deeply frozen', () => {
  function walk(v, where) {
    if (v === null || typeof v !== 'object') return;
    assert.strictEqual(Object.isFrozen(v), true, where + ' is not frozen');
    Reflect.ownKeys(v).forEach((k) => walk(v[k], where + '.' + String(k)));
  }
  P2_EXPECTED_KEYS.forEach((k) => { if (typeof P2[k] !== 'function') walk(P2[k], k); });
  ['CORE_IDS', 'SIDE_CORE_IDS', 'TANK_KEY_BY_CORE', 'PRESERVED_ENGINE_STATE_FIELDS',
    'LIFECYCLE', 'CENTER_PHASE'].forEach((k) => {
    assert.strictEqual(typeof P2[k], 'object', k + ' must be an object/array constant');
  });
});

check('T01.5 Reflect.set / delete / define / setPrototypeOf cannot alter the API or constants', () => {
  const before = norm(Object.fromEntries(P2_EXPECTED_KEYS.map((k) => [k, P2[k]])));
  const beforeIdentity = P2_EXPECTED_KEYS.map((k) => P2[k]);
  P2_EXPECTED_KEYS.forEach((k) => {
    assert.strictEqual(Reflect.set(P2, k, 'tampered'), false, 'Reflect.set succeeded on ' + k);
    assert.strictEqual(Reflect.deleteProperty(P2, k), false, 'delete succeeded on ' + k);
    assert.strictEqual(Reflect.defineProperty(P2, k, { value: 'x' }), false, 'define succeeded on ' + k);
    throwsTypeError(() => { P2[k] = 'tampered'; }, 'strict assignment must throw for ' + k);
  });
  assert.strictEqual(Reflect.set(P2, 'attachSideCore', () => 0), false);
  assert.strictEqual(Reflect.defineProperty(P2, 'extra', { value: 1 }), false);
  assert.strictEqual(Reflect.setPrototypeOf(P2, { evil: true }), false);
  assert.strictEqual(hasOwn(P2, 'attachSideCore'), false);
  assert.strictEqual(hasOwn(P2, 'extra'), false);

  ['CORE_IDS', 'SIDE_CORE_IDS', 'PRESERVED_ENGINE_STATE_FIELDS'].forEach((k) => {
    const arr = P2[k];
    assert.strictEqual(Reflect.set(arr, 0, 'tampered'), false, k + '[0] writable');
    assert.strictEqual(Reflect.set(arr, arr.length, 'tampered'), false, k + ' extensible');
    assert.strictEqual(Reflect.set(arr, 'length', 0), false, k + '.length writable');
    assert.strictEqual(Reflect.deleteProperty(arr, 0), false, k + '[0] deletable');
    assert.strictEqual(Reflect.setPrototypeOf(arr, null), false, k + ' prototype replaceable');
    throwsTypeError(() => arr.push('x'), k + '.push must throw');
    throwsTypeError(() => arr.pop(), k + '.pop must throw');
    throwsTypeError(() => arr.sort(), k + '.sort must throw');
    throwsTypeError(() => { arr[0] = 'x'; }, k + '[0] strict assignment must throw');
  });
  ['TANK_KEY_BY_CORE', 'LIFECYCLE', 'CENTER_PHASE'].forEach((k) => {
    const obj = P2[k];
    Reflect.ownKeys(obj).forEach((key) => {
      assert.strictEqual(Reflect.set(obj, key, 'tampered'), false, k + '.' + String(key) + ' writable');
      assert.strictEqual(Reflect.deleteProperty(obj, key), false, k + '.' + String(key) + ' deletable');
    });
    assert.strictEqual(Reflect.set(obj, 'extra', 1), false, k + ' extensible');
    assert.strictEqual(Reflect.setPrototypeOf(obj, null), false, k + ' prototype replaceable');
  });

  same(Object.fromEntries(P2_EXPECTED_KEYS.map((k) => [k, P2[k]])), before);
  P2_EXPECTED_KEYS.forEach((k, i) => assert.strictEqual(P2[k], beforeIdentity[i], k + ' identity changed'));
});

check('T01.6 PRESERVED_ENGINE_STATE_FIELDS equals the exact eight-field v1 list (same order)', () => {
  const ctx = newContext();
  loadInto(ctx, 'v1');
  const V1 = ctx.AssemblyRuntime;
  same(V1.PRESERVED_ENGINE_STATE_FIELDS, EIGHT_FIELDS, 'v1 list changed - update the literal deliberately');
  same(P2.PRESERVED_ENGINE_STATE_FIELDS, V1.PRESERVED_ENGINE_STATE_FIELDS);
  assert.strictEqual(new Set(Array.from(P2.PRESERVED_ENGINE_STATE_FIELDS)).size, 8, 'duplicate fields');
});

// v1 baseline: structural + behavioural snapshot, safe across realms.
function v1Fixture() {
  const fx = makeFixture();
  const i = fx.input;
  const input = {
    assembly: i.assembly, fleet: i.fleet, stacks: i.stacks, activeStack: i.activeStack,
    activeStackId: i.activeStackId, simStackMembers: i.simStackMembers, hostBody: i.hostBody,
    runtimeGeneration: 1, sideFuelKg: i.sideFuelKg,
    deps: {
      validateVehicleAssembly: fx.design.validateVehicleAssembly,
      buildEnginesForRecord: fx.design.buildEnginesForRecord,
      memberMaxFuel: fx.design.memberMaxFuel,
      getComponentType: fx.design.getComponentType,
      assemblyPropulsion: fx.design.assemblyPropulsion,
    },
  };
  return input;
}
function v1Snapshot(V1) {
  const snap = {};
  snap.keys = Reflect.ownKeys(V1).map(String);
  snap.frozen = Object.isFrozen(V1);
  snap.constants = norm({
    PHASE: V1.PHASE, SCHEMA_VERSION: V1.SCHEMA_VERSION, INITIAL_LAYOUT_REVISION: V1.INITIAL_LAYOUT_REVISION,
    CORE_IDS: V1.CORE_IDS, SIDE_CORE_IDS: V1.SIDE_CORE_IDS, TANK_KEY_BY_CORE: V1.TANK_KEY_BY_CORE,
    PRESERVED_ENGINE_STATE_FIELDS: V1.PRESERVED_ENGINE_STATE_FIELDS,
  });
  const built = V1.buildAssemblyRuntime(v1Fixture());
  snap.build = norm(built);
  snap.validate = built.ok ? norm(V1.validateRuntime(built.runtime)) : null;
  snap.badBuild = norm(V1.buildAssemblyRuntime(Object.assign(v1Fixture(), { runtimeGeneration: 0 })));
  const oldE = Object.assign({}, makePack(SLOTS[1]).engines[0], { massFlowRate: 7, currentF: 9 });
  const newE = makePack(SLOTS[1]).engines[0];
  snap.reconcile = norm(V1.reconcileSideCoreEngines({ oldEngines: [oldE], newEngines: [newE] }));
  return snap;
}
function p2Snapshot(api) {
  const built = buildWith(api).result;
  return norm({ keys: Reflect.ownKeys(api), frozen: Object.isFrozen(api), built });
}

check('T01.7 v1 is unchanged when loaded alone, before P2, or after P2 (both load orders)', () => {
  const alone = newContext();
  loadInto(alone, 'v1');
  const baseline = v1Snapshot(alone.AssemblyRuntime);
  assert.deepStrictEqual(baseline.keys, V1_EXPECTED_KEYS, 'v1 export list differs from the attached source');
  assert.strictEqual(baseline.frozen, true);
  assert.strictEqual(baseline.build.ok, true, 'v1 baseline build failed: ' + JSON.stringify(baseline.build.errors));
  assert.strictEqual(baseline.validate.ok, true);
  assert.strictEqual(baseline.badBuild.ok, false);
  assert.strictEqual(baseline.build.runtime.layoutRevision, 1, 'v1 keeps layoutRevision');
  assert.strictEqual(baseline.build.runtime.runtimeGeneration, 1, 'v1 keeps runtimeGeneration');
  assert.strictEqual(baseline.reconcile.ok, true);
  assert.deepStrictEqual(baseline.reconcile.preservedUids, ['side-left|m0|left-member|s0|left-engine-0']);

  const p2Alone = p2Snapshot(P2);
  [['v1 then P2', ['v1', 'p2']], ['P2 then v1', ['p2', 'v1']]].forEach(([label, order]) => {
    const ctx = newContext();
    order.forEach((w) => loadInto(ctx, w));
    assert.deepStrictEqual(inRealmGlobalNames(ctx).filter((k) => /^Assembly/.test(k)).sort(),
      ['AssemblyRuntime', 'AssemblyRuntimeV2'], label + ': unexpected assembly globals');
    assert.notStrictEqual(ctx.AssemblyRuntime, ctx.AssemblyRuntimeV2);
    assert.deepStrictEqual(v1Snapshot(ctx.AssemblyRuntime), baseline, label + ': v1 behaviour changed');
    assert.deepStrictEqual(p2Snapshot(ctx.AssemblyRuntimeV2), p2Alone, label + ': P2 behaviour changed');
    assert.strictEqual(hasOwn(ctx.AssemblyRuntime, 'buildAssemblyRuntimeV2'), false);
    assert.strictEqual(hasOwn(ctx.AssemblyRuntimeV2, 'buildAssemblyRuntime'), false);
  });
});

check('T01.8 P2 exports no attach / detach / remap / transition API', () => {
  const forbidden = /attach|detach|remap|transition|separat|jettison|stage[a-z]/i;
  const functionNames = P2_EXPECTED_KEYS.filter((k) => typeof P2[k] === 'function');
  assert.deepStrictEqual(functionNames, [
    'buildAssemblyRuntimeV2', 'rebuildAssemblyRuntimeV2', 'reconcileSideCoreEngines',
    'validateRuntime', 'validateRuntimeBinding', 'validateCenterBinding',
    'getCarrierBodyId', 'deriveLayoutDescriptor', 'layoutDescriptorsEqual',
  ]);
  Reflect.ownKeys(P2).map(String).forEach((k) => {
    // LIFECYCLE / CENTER_PHASE are constants (states), not transition functions.
    if (typeof P2[k] === 'function') assert.ok(!forbidden.test(k), 'transition-like export: ' + k);
  });
  ['attachSideCore', 'detachSideCore', 'detachSideCores', 'remapBodyIds', 'applyTransition',
    'separateSideCores', 'stageCenter'].forEach((k) => assert.strictEqual(hasOwn(P2, k), false, k));
});

// ============================================================================
// T02 — P1 stamp integration
// ============================================================================
check('T02.1 the 13 required identity functions match the real P1 exports', () => {
  assert.strictEqual(IDENTITY_FUNCTIONS.length, 13);
  assert.strictEqual(new Set(IDENTITY_FUNCTIONS).size, 13);
  IDENTITY_FUNCTIONS.forEach((n) => assert.strictEqual(typeof P1[n], 'function', 'P1 lacks ' + n));
  // Confirm P2 requires exactly this set: removing any one is the only way it
  // reports that name, and nothing outside the set is ever reported.
  const identity = identityCopy();
  IDENTITY_FUNCTIONS.forEach((n) => delete identity[n]);
  const fx = makeFixture();
  const r = P2.buildAssemblyRuntimeV2(withIdentity(fx.input, identity));
  assert.strictEqual(r.ok, false);
  IDENTITY_FUNCTIONS.forEach((n) => {
    assert.ok(r.errors.some((e) => e.includes('E_DEP_MISSING') && e.includes('deps.identity.' + n + ' ')), 'not reported: ' + n);
  });
  assert.strictEqual(r.errors.length, 13, 'unexpected extra identity requirement: ' + r.errors.join(' | '));
  assert.strictEqual(fx.counters.builderCalls, 0);
});

check('T02.2 baseline with real P1: valid build succeeds and stamp is stored frozen and valid', () => {
  const { fx, result } = buildWith(P2);
  assert.strictEqual(result.ok, true, result.errors.join(' | '));
  same(result.errors, []);
  const stamp = result.runtime.stamp;
  assert.strictEqual(Object.isFrozen(stamp), true, 'stored stamp must be frozen');
  same(stamp, { epoch: 1, generation: 1, revision: 1 });
  assert.deepStrictEqual(Reflect.ownKeys(stamp), ['epoch', 'generation', 'revision']);
  assert.strictEqual(P1.validateStamp(stamp).ok, true, 'stored stamp must satisfy P1');
  assert.strictEqual(Reflect.set(stamp, 'revision', 9), false);
  assert.strictEqual(Reflect.set(stamp, 'extra', 9), false);
  throwsTypeError(() => { stamp.epoch = 2; });
  assert.notStrictEqual(stamp, fx.input.stamp, 'stored stamp must be a copy, not the caller object');
  const d = Object.getOwnPropertyDescriptor(result.runtime, 'stamp');
  assert.strictEqual(d.writable, false);
  assert.strictEqual(d.configurable, false);
  // Later mutation of the caller's stamp cannot reach the runtime.
  fx.input.stamp.epoch = 77;
  same(result.runtime.stamp, { epoch: 1, generation: 1, revision: 1 });
  assert.strictEqual(P2.validateRuntime(result.runtime, { identity: P1 }).ok, true);
  // Boundary: the maximum uint32 epoch/generation with revision 1 is valid.
  const edge = buildWith(P2, (i) => { i.stamp = { epoch: MAX_U32, generation: MAX_U32, revision: 1 }; });
  assert.strictEqual(edge.result.ok, true, edge.result.errors.join(' | '));
  same(edge.result.runtime.stamp, { epoch: MAX_U32, generation: MAX_U32, revision: 1 });
});

check('T02.3 runtime schema has no v1 runtimeGeneration / layoutRevision key anywhere', () => {
  const { result } = buildWith(P2);
  assert.strictEqual(result.ok, true);
  const rt = result.runtime;
  assert.deepStrictEqual(Reflect.ownKeys(rt).map(String), [
    'schemaVersion', 'stamp', 'assemblyId', 'centralStackId', 'originalHostBodyId', 'centerBinding', 'cores',
  ]);
  const banned = ['runtimeGeneration', 'layoutRevision', 'hostBodyId'];
  (function walk(v, where) {
    if (v === null || typeof v !== 'object') return;
    Reflect.ownKeys(v).forEach((k) => {
      assert.ok(!banned.includes(String(k)), 'v1 key "' + String(k) + '" present at ' + where);
      walk(v[k], where + '.' + String(k));
    });
  })(rt, 'runtime');
  // Injecting a v1 key into an otherwise valid runtime is rejected.
  ['runtimeGeneration', 'layoutRevision'].forEach((k) => {
    const t = cloneRuntime(rt);
    t[k] = 1;
    const v = P2.validateRuntime(t, { identity: P1 });
    assert.strictEqual(v.ok, false, k + ' accepted as a runtime key');
    assert.ok(v.errors.some((e) => e.includes('E_UNEXPECTED_KEY')), k + ': ' + v.errors.join(' | '));
  });
  assert.strictEqual(P2.validateRuntime(cloneRuntime(rt), { identity: P1 }).ok, true, 'control clone must be valid');
});

// ---- stamp field rejection (build path and stored-runtime path)
const BAD_FIELD_VALUES = [
  ['zero', 0], ['2^32', MAX_U32 + 1], ['fractional', 1.5], ['negative', -1], ['negative zero', -0],
  ['NaN', NaN], ['Infinity', Infinity], ['-Infinity', -Infinity],
  ['2^53 (unsafe)', 2 ** 53], ['MAX_SAFE_INTEGER+2', Number.MAX_SAFE_INTEGER + 2], ['1e300', 1e300],
  ['numeric string', '1'], ['null', null], ['undefined (own)', undefined], ['boolean', true],
  ['bigint', BigInt(1)], ['array', [1]], ['object', { v: 1 }],
];
function expectBuildRejected(label, mutate, codeRe) {
  const { fx, result } = buildWith(P2, mutate);
  assert.strictEqual(result.ok, false, label + ' unexpectedly accepted');
  assert.strictEqual(result.runtime, null, label + ': runtime must be null');
  assert.ok(Array.isArray(result.errors) && result.errors.length > 0, label + ': no errors');
  assert.ok(result.errors.every((e) => typeof e === 'string'), label + ': non-string error');
  if (codeRe) assert.ok(result.errors.some((e) => codeRe.test(e)), label + ': ' + result.errors.join(' | '));
  assert.strictEqual(fx.counters.builderCalls, 0, label + ': propulsion builder reached');
  return result;
}

check('T02.4 build rejects invalid stamp fields (zero, 2^32, fractional, unsafe, wrong type, missing)', () => {
  ['epoch', 'generation', 'revision'].forEach((field) => {
    BAD_FIELD_VALUES.forEach(([label, value]) => {
      expectBuildRejected(field + '=' + label, (i) => { i.stamp[field] = value; }, /E_STAMP_INVALID/);
    });
    expectBuildRejected(field + ' missing', (i) => { delete i.stamp[field]; }, /E_MISSING_KEY/);
  });
  expectBuildRejected('extra stamp key', (i) => { i.stamp.extra = 1; }, /E_UNEXPECTED_KEY|E_STAMP_INVALID/);
  expectBuildRejected('v1 key in stamp', (i) => { i.stamp.layoutRevision = 1; }, /E_UNEXPECTED_KEY|E_STAMP_INVALID/);
  expectBuildRejected('stamp absent', (i) => { delete i.stamp; }, /E_STAMP_INVALID/);
});

check('T02.5 build rejects non-plain, inherited and accessor stamps without running accessors', () => {
  const base = { epoch: 1, generation: 1, revision: 1 };
  class StampLike { constructor() { this.epoch = 1; this.generation = 1; this.revision = 1; } }
  const inheritedFromPlain = Object.create(base);
  const inheritedFromNullProtoParent = Object.create(Object.assign(Object.create(null), base));
  const partialInherited = Object.assign(Object.create(base), { epoch: 1 });
  const nonPlain = [
    ['array', [1, 1, 1]], ['null', null], ['string', 'stamp'], ['number', 1], ['function', () => 0],
    ['class instance', new StampLike()], ['Date', new Date(0)], ['Map', new Map()],
    ['Object.create(plain)', inheritedFromPlain],
    ['fields only inherited (null-proto parent)', inheritedFromNullProtoParent],
    ['some fields inherited', partialInherited],
  ];
  nonPlain.forEach(([label, stamp]) => {
    expectBuildRejected('stamp ' + label, (i) => { i.stamp = stamp; }, /E_STAMP_INVALID|E_UNEXPECTED_KEY|E_MISSING_KEY/);
  });
  let reads = 0;
  ['epoch', 'generation', 'revision'].forEach((field) => {
    const s = { epoch: 1, generation: 1, revision: 1 };
    Object.defineProperty(s, field, { enumerable: true, get() { reads += 1; return 1; } });
    expectBuildRejected('accessor ' + field, (i) => { i.stamp = s; }, /E_STAMP_INVALID/);
  });
  assert.strictEqual(reads, 0, 'a stamp accessor was executed');
  // A Proxy whose traps throw must produce a failure envelope, not an exception.
  const proxy = new Proxy({}, {
    ownKeys() { throw new Error('trap'); }, getPrototypeOf() { throw new Error('trap'); },
    getOwnPropertyDescriptor() { throw new Error('trap'); },
  });
  expectBuildRejected('throwing Proxy stamp', (i) => { i.stamp = proxy; });
  // Null-prototype plain stamp is acceptable (matches P1 plain-object rule).
  const nullProto = Object.assign(Object.create(null), { epoch: 3, generation: 4, revision: 1 });
  const ok = buildWith(P2, (i) => { i.stamp = nullProto; });
  assert.strictEqual(ok.result.ok, true, ok.result.errors.join(' | '));
  same(ok.result.runtime.stamp, { epoch: 3, generation: 4, revision: 1 });
});

check('T02.6 build rejects an initial stamp whose revision is not 1', () => {
  [2, 3, 1000, MAX_U32].forEach((rev) => {
    const r = expectBuildRejected('revision ' + rev, (i) => { i.stamp.revision = rev; }, /E_STAMP_REVISION_NOT_INITIAL/);
    assert.ok(!r.errors.some((e) => /E_STAMP_INVALID/.test(e)), 'valid uint32 revision misreported as malformed');
  });
  expectBuildRejected('revision 0', (i) => { i.stamp.revision = 0; }, /E_STAMP_INVALID/);
  // Revision 1 with a previousStamp is still the initial revision of the new generation.
  const ok = buildWith(P2, (i) => { i.stamp = { epoch: 1, generation: 2, revision: 1 }; i.previousStamp = { epoch: 1, generation: 1, revision: 4 }; });
  assert.strictEqual(ok.result.ok, true, ok.result.errors.join(' | '));
});

check('T02.7 previousStamp: valid succession accepted; mismatch, invalid and overflow rejected', () => {
  // Success: exact next generation, revision reset to 1 regardless of previous revision.
  [{ epoch: 1, generation: 1, revision: 1 }, { epoch: 1, generation: 1, revision: 9 },
    { epoch: 1, generation: 1, revision: MAX_U32 }].forEach((prev) => {
    const r = buildWith(P2, (i) => { i.stamp = { epoch: 1, generation: 2, revision: 1 }; i.previousStamp = prev; });
    assert.strictEqual(r.result.ok, true, r.result.errors.join(' | '));
    same(r.result.runtime.stamp, { epoch: 1, generation: 2, revision: 1 });
  });
  const hi = buildWith(P2, (i) => { i.stamp = { epoch: 5, generation: MAX_U32, revision: 1 }; i.previousStamp = { epoch: 5, generation: MAX_U32 - 1, revision: 2 }; });
  assert.strictEqual(hi.result.ok, true, hi.result.errors.join(' | '));

  const prev = { epoch: 1, generation: 1, revision: 1 };
  [
    ['same generation (no advance)', { epoch: 1, generation: 1, revision: 1 }],
    ['generation skipped', { epoch: 1, generation: 3, revision: 1 }],
    ['epoch changed', { epoch: 2, generation: 2, revision: 1 }],
  ].forEach(([label, stamp]) => {
    expectBuildRejected('succession: ' + label, (i) => { i.stamp = stamp; i.previousStamp = Object.assign({}, prev); }, /E_STAMP_SUCCESSION/);
  });
  expectBuildRejected('succession: stamp older than previous', (i) => {
    i.stamp = { epoch: 1, generation: 1, revision: 1 }; i.previousStamp = { epoch: 1, generation: 4, revision: 1 };
  }, /E_STAMP_SUCCESSION/);

  // Invalid previousStamp values go through the same P1 validation.
  const goodStamp = { epoch: 1, generation: 2, revision: 1 };
  ['epoch', 'generation', 'revision'].forEach((field) => {
    BAD_FIELD_VALUES.forEach(([label, value]) => {
      expectBuildRejected('previousStamp.' + field + '=' + label,
        (i) => { i.stamp = Object.assign({}, goodStamp); i.previousStamp = { epoch: 1, generation: 1, revision: 1 }; i.previousStamp[field] = value; },
        /E_STAMP_INVALID/);
    });
  });
  expectBuildRejected('previousStamp own undefined', (i) => { i.stamp = Object.assign({}, goodStamp); i.previousStamp = undefined; }, /E_STAMP_INVALID/);
  expectBuildRejected('previousStamp null', (i) => { i.stamp = Object.assign({}, goodStamp); i.previousStamp = null; }, /E_STAMP_INVALID/);
  expectBuildRejected('previousStamp array', (i) => { i.stamp = Object.assign({}, goodStamp); i.previousStamp = [1, 1, 1]; }, /E_STAMP_INVALID/);
  expectBuildRejected('previousStamp extra key', (i) => { i.stamp = Object.assign({}, goodStamp); i.previousStamp = { epoch: 1, generation: 1, revision: 1, x: 1 }; }, /E_UNEXPECTED_KEY|E_STAMP_INVALID/);
  expectBuildRejected('previousStamp missing field', (i) => { i.stamp = Object.assign({}, goodStamp); i.previousStamp = { epoch: 1, generation: 1 }; }, /E_MISSING_KEY/);
  // Generation overflow fails closed (P1 never wraps).
  expectBuildRejected('previous generation at 2^32-1', (i) => {
    i.stamp = { epoch: 1, generation: MAX_U32, revision: 1 }; i.previousStamp = { epoch: 1, generation: MAX_U32, revision: 1 };
  }, /E_GENERATION_OVERFLOW/);
});

check('T02.8 stored runtime stamp is re-validated: tampered stamps are rejected by validateRuntime', () => {
  const rt = buildWith(P2).result.runtime;
  const deps = { identity: P1 };
  ['epoch', 'generation', 'revision'].forEach((field) => {
    BAD_FIELD_VALUES.forEach(([label, value]) => {
      const t = cloneRuntime(rt); t.stamp[field] = value;
      const v = P2.validateRuntime(t, deps);
      assert.strictEqual(v.ok, false, 'runtime.stamp.' + field + '=' + label + ' accepted');
      assert.ok(v.errors.length > 0 && v.errors.every((e) => typeof e === 'string'));
    });
    const t = cloneRuntime(rt); delete t.stamp[field];
    assert.strictEqual(P2.validateRuntime(t, deps).ok, false, 'runtime.stamp.' + field + ' missing accepted');
  });
  const extra = cloneRuntime(rt); extra.stamp.extra = 1;
  assert.strictEqual(P2.validateRuntime(extra, deps).ok, false);
  const noStamp = cloneRuntime(rt); delete noStamp.stamp;
  assert.strictEqual(P2.validateRuntime(noStamp, deps).ok, false);
  [[1, 1, 1], null, 'x', 7].forEach((bad) => {
    const t = cloneRuntime(rt); t.stamp = bad;
    assert.strictEqual(P2.validateRuntime(t, deps).ok, false);
  });
  // Binding: stamp equality uses P1's compareStamp status vocabulary.
  const binding = (stamp) => ({ expectedStamp: stamp, originalHostBodyId: 'host-1', activeStackId: 'stack-1', centerBodyId: 'host-1' });
  const good = P2.validateRuntimeBinding(rt, binding({ epoch: 1, generation: 1, revision: 1 }), deps);
  assert.strictEqual(good.ok, true, good.errors.join(' | '));
  assert.strictEqual(good.stampStatus, 'equal');
  [
    [{ epoch: 2, generation: 1, revision: 1 }, 'epoch-mismatch', /E_STAMP_EPOCH_MISMATCH/],
    [{ epoch: 1, generation: 2, revision: 1 }, 'stale-generation', /E_STAMP_STALE_GENERATION/],
    [{ epoch: 1, generation: 1, revision: 2 }, 'stale-revision', /E_STAMP_STALE_REVISION/],
  ].forEach(([expected, status, re]) => {
    const b = P2.validateRuntimeBinding(rt, binding(expected), deps);
    assert.strictEqual(b.ok, false);
    assert.strictEqual(b.stampStatus, status);
    assert.ok(b.errors.some((e) => re.test(e)), b.errors.join(' | '));
  });
  const invalid = P2.validateRuntimeBinding(rt, binding({ epoch: 0, generation: 1, revision: 1 }), deps);
  assert.strictEqual(invalid.ok, false);
  assert.strictEqual(invalid.stampStatus, 'invalid');
});

// ---- identity dependency: missing / non-function / malformed / throwing
const NON_FUNCTION_VARIANTS = [
  ['undefined', undefined], ['null', null], ['string', 'fn'], ['number', 42],
  ['boolean', true], ['empty object', {}], ['array', []], ['symbol', Symbol('fn')],
];
const FAILURE_KEYS = {
  build: ['ok', 'errors', 'runtime'],
  validateRuntime: ['ok', 'errors'],
  binding: ['ok', 'errors', 'stampStatus'],
  center: ['ok', 'errors'],
  derived: ['ok', 'errors', 'value'],
  reconcile: ['ok', 'errors', 'engines', 'preservedUids', 'newUids', 'droppedUids'],
  rebuild: ['ok', 'errors', 'runtime', 'changed', 'revisionAdvanced', 'reconciliation'],
};
function assertFailureEnvelope(kind, r, label) {
  assert.ok(r !== null && typeof r === 'object', label + ': no result object');
  assert.deepStrictEqual(sortedKeys(r), FAILURE_KEYS[kind].slice().sort(), label + ': envelope keys');
  assert.strictEqual(r.ok, false, label + ': expected failure');
  assert.ok(Array.isArray(r.errors) && r.errors.length > 0, label + ': expected errors');
  assert.ok(r.errors.every((e) => typeof e === 'string'), label + ': non-string error');
  if (kind === 'build') assert.strictEqual(r.runtime, null);
  if (kind === 'derived') assert.strictEqual(r.value, null);
  if (kind === 'binding') assert.ok(r.stampStatus === null || typeof r.stampStatus === 'string');
  if (kind === 'reconcile') {
    ['engines', 'preservedUids', 'newUids', 'droppedUids'].forEach((k) => assert.strictEqual(r[k].length, 0));
  }
  if (kind === 'rebuild') {
    assert.strictEqual(r.runtime, null); assert.strictEqual(r.changed, false);
    assert.strictEqual(r.revisionAdvanced, false); assert.strictEqual(r.reconciliation, null);
  }
}

// Scenarios: each public call, parameterised by the identity under test. Using
// several entry points reaches every one of the 13 identity functions.
function scenarios() {
  const baseRt = buildWith(P2).result.runtime;
  const detachedRt = detachLeft(cloneRuntime(baseRt));
  const oldEng = Object.assign({}, makePack(SLOTS[1]).engines[0], { massFlowRate: 3, currentF: 4 });
  const newEng = makePack(SLOTS[1]).engines[0];
  const binding = { expectedStamp: { epoch: 1, generation: 1, revision: 1 }, originalHostBodyId: 'host-1', activeStackId: 'stack-1', centerBodyId: 'host-1' };
  const centerBody = () => ({ id: 'host-1', members: [{ id: 'member-1' }], engines: [{ id: 'center-engine-0' }] });
  return [
    { name: 'build', kind: 'build', run: (id) => buildWith(P2, (i) => { i.deps = Object.assign({}, i.deps, { identity: id }); }).result },
    { name: 'build+previousStamp', kind: 'build', run: (id) => buildWith(P2, (i) => {
      i.deps = Object.assign({}, i.deps, { identity: id });
      i.stamp = { epoch: 1, generation: 2, revision: 1 }; i.previousStamp = { epoch: 1, generation: 1, revision: 1 };
    }).result },
    { name: 'validateRuntime(attached)', kind: 'validateRuntime', run: (id) => P2.validateRuntime(cloneRuntime(baseRt), { identity: id }) },
    { name: 'validateRuntime(detached)', kind: 'validateRuntime', run: (id) => P2.validateRuntime(cloneRuntime(detachedRt), { identity: id }) },
    { name: 'validateRuntimeBinding', kind: 'binding', run: (id) => P2.validateRuntimeBinding(cloneRuntime(baseRt), binding, { identity: id }) },
    { name: 'validateCenterBinding', kind: 'center', run: (id) => P2.validateCenterBinding({ runtime: cloneRuntime(baseRt), expectedStamp: { epoch: 1, generation: 1, revision: 1 }, centerBody: centerBody(), deps: { identity: id } }) },
    { name: 'getCarrierBodyId(detached)', kind: 'derived', run: (id) => P2.getCarrierBodyId(cloneRuntime(detachedRt), { identity: id }) },
    { name: 'deriveLayoutDescriptor', kind: 'derived', run: (id) => P2.deriveLayoutDescriptor(cloneRuntime(baseRt), { identity: id }) },
    { name: 'reconcileSideCoreEngines', kind: 'reconcile', run: (id) => P2.reconcileSideCoreEngines({ oldEngines: [Object.assign({}, oldEng)], newEngines: [Object.assign({}, newEng)], deps: { identity: id } }) },
    { name: 'rebuildAssemblyRuntimeV2', kind: 'rebuild', run: (id) => {
      const fx = makeFixture();
      const i = fx.input;
      return P2.rebuildAssemblyRuntimeV2({
        runtime: cloneRuntime(baseRt), expectedStamp: { epoch: 1, generation: 1, revision: 1 },
        assembly: i.assembly, fleet: i.fleet, stacks: i.stacks, activeStack: i.activeStack,
        activeStackId: i.activeStackId, simStackMembers: i.simStackMembers, centerBody: centerBody(),
        deps: Object.assign({}, i.deps, { identity: id }),
      });
    } },
    { name: 'rebuild(layout change -> nextRevision)', kind: 'rebuild', run: (id) => {
      const fx = makeFixture({ extraLeftEngine: true });
      const i = fx.input;
      return P2.rebuildAssemblyRuntimeV2({
        runtime: cloneRuntime(baseRt), expectedStamp: { epoch: 1, generation: 1, revision: 1 },
        assembly: i.assembly, fleet: i.fleet, stacks: i.stacks, activeStack: i.activeStack,
        activeStackId: i.activeStackId, simStackMembers: i.simStackMembers, centerBody: centerBody(),
        deps: Object.assign({}, i.deps, { identity: id }),
      });
    } },
  ];
}

check('T02.9 control: every scenario succeeds with the real, complete P1 identity', () => {
  scenarios().forEach((s) => {
    const r = s.run(P1);
    assert.strictEqual(r.ok, true, s.name + ' failed with real P1: ' + (r.errors || []).join(' | '));
    assert.deepStrictEqual(Array.from(r.errors), [], s.name + ': errors on success');
    if (/layout change/.test(s.name)) {
      assert.strictEqual(r.revisionAdvanced, true, 'layout change must advance the revision');
      same(r.runtime.stamp, { epoch: 1, generation: 1, revision: 2 });
    }
  });
});

check('T02.10 each of the 13 identity functions: missing or non-function is rejected (all entry points)', () => {
  const reached = new Set();
  scenarios().forEach((s) => {
    IDENTITY_FUNCTIONS.forEach((fn) => {
      const missing = identityCopy(); delete missing[fn];
      const r = s.run(missing);
      assertFailureEnvelope(s.kind, r, s.name + ' / missing ' + fn);
      assert.ok(r.errors.some((e) => e.includes('E_DEP_MISSING') && e.includes('identity.' + fn)), s.name + ' / missing ' + fn + ': ' + r.errors.join(' | '));
      reached.add(fn);
    });
  });
  // The build path is the primary contract: all variants for all 13.
  IDENTITY_FUNCTIONS.forEach((fn) => {
    NON_FUNCTION_VARIANTS.forEach(([label, value]) => {
      const { fx, result } = buildWith(P2, (i) => { i.deps = Object.assign({}, i.deps, { identity: identityCopy({ [fn]: value }) }); });
      assertFailureEnvelope('build', result, 'build / ' + fn + ' = ' + label);
      assert.ok(result.errors.some((e) => e.includes('E_DEP_MISSING') && e.includes('identity.' + fn)), fn + ' = ' + label + ': ' + result.errors.join(' | '));
      assert.strictEqual(fx.counters.builderCalls, 0, 'builder reached with bad ' + fn);
      // Other public entry points too.
      assertFailureEnvelope('validateRuntime', P2.validateRuntime(cloneRuntime(buildWith(P2).result.runtime), { identity: identityCopy({ [fn]: value }) }), 'validateRuntime / ' + fn + ' = ' + label);
    });
  });
  assert.strictEqual(reached.size, 13);
  // Accessor-valued identity function: rejected without executing the getter.
  let reads = 0;
  IDENTITY_FUNCTIONS.forEach((fn) => {
    const id = identityCopy();
    Object.defineProperty(id, fn, { enumerable: true, configurable: true, get() { reads += 1; return P1[fn]; } });
    assertFailureEnvelope('build', buildWith(P2, (i) => { i.deps = Object.assign({}, i.deps, { identity: id }); }).result, 'accessor ' + fn);
  });
  assert.strictEqual(reads, 0, 'an identity accessor was executed');
});

check('T02.11 deps / identity container missing or malformed is rejected with a failure envelope', () => {
  const calls = [
    (deps) => buildWith(P2, (i) => { if (deps === '__omit__') delete i.deps; else i.deps = deps; }).result,
    (deps) => P2.validateRuntime(buildWith(P2).result.runtime, deps === '__omit__' ? undefined : deps),
  ];
  const bad = ['__omit__', undefined, null, 5, 'x', [], {}, { identity: undefined }, { identity: null },
    { identity: 'x' }, { identity: [] }, { identity: 5 }, { identity: () => 0 }];
  calls.forEach((call, n) => {
    bad.forEach((deps, k) => {
      const r = call(deps);
      assert.strictEqual(r.ok, false, 'call ' + n + ' variant ' + k + ' accepted');
      assert.ok(r.errors.length > 0 && r.errors.every((e) => typeof e === 'string'));
      assert.ok(r.errors.some((e) => /E_DEP_MISSING/.test(e)), 'call ' + n + ' variant ' + k + ': ' + r.errors.join(' | '));
    });
  });
  // Inherited identity is not an own property.
  const inheritedDeps = Object.create({ identity: P1 });
  assert.strictEqual(P2.validateRuntime(buildWith(P2).result.runtime, inheritedDeps).ok, false);
  // Inherited identity function is not an own property of identity.
  const proto = Object.assign(Object.create(null), { validateStamp: P1.validateStamp });
  const partial = identityCopy(); delete partial.validateStamp;
  const inheritedFn = Object.create(proto); IDENTITY_FUNCTIONS.forEach((n) => { if (n !== 'validateStamp') inheritedFn[n] = P1[n]; });
  assert.strictEqual(P2.validateRuntime(buildWith(P2).result.runtime, { identity: inheritedFn }).ok, false);
  assert.strictEqual(P2.validateRuntime(buildWith(P2).result.runtime, { identity: partial }).ok, false);
});

// Required (presence-checked) by P2 but not invoked by any current public path
// of the attached source: malformed/throwing behaviour cannot be observed.
const NEVER_CALLED_BY_P2 = ['checkBodyIdAvailable'];
const MALFORMED_ENVELOPES = [
  ['undefined', () => undefined], ['null', () => null], ['number', () => 42], ['string', () => 'ok'],
  ['array', () => []], ['empty object', () => ({})],
  ['ok not boolean', (r) => ({ ok: 'yes', errors: [], value: r.value })],
  ['ok missing', (r) => ({ errors: [], value: r.value })],
  ['errors missing', (r) => ({ ok: r.ok, value: r.value })],
  ['errors not array', (r) => ({ ok: r.ok, errors: 'none', value: r.value })],
  ['errors with non-string', (r) => ({ ok: r.ok, errors: [1], value: r.value })],
  ['value missing', (r) => ({ ok: r.ok, errors: [] })],
  ['getter on ok', (r) => { const o = { errors: [], value: r.value }; Object.defineProperty(o, 'ok', { enumerable: true, get() { return true; } }); return o; }],
  ['getter on value', (r) => { const o = { ok: r.ok, errors: [] }; Object.defineProperty(o, 'value', { enumerable: true, get() { return r.value; } }); return o; }],
  ['value not plain data', (r) => ({ ok: r.ok, errors: [], value: { f() { return 1; } } })],
  ['inherited fields only', (r) => Object.create({ ok: r.ok, errors: [], value: r.value })],
];

check('T02.12 malformed identity result envelopes are rejected; no exception leaks', () => {
  const hit = new Set();
  scenarios().forEach((s) => {
    IDENTITY_FUNCTIONS.filter((fn) => fn !== 'compareStamp').forEach((fn) => {
      MALFORMED_ENVELOPES.forEach(([label, make]) => {
        const id = identityCopy({ [fn]: function () { return make(P1[fn].apply(undefined, arguments)); } });
        let r;
        assert.doesNotThrow(() => { r = s.run(id); }, s.name + ' / ' + fn + ' / ' + label + ' leaked an exception');
        if (r.ok === false) {
          assertFailureEnvelope(s.kind, r, s.name + ' / ' + fn + ' / ' + label);
          assert.ok(r.errors.some((e) => /E_DEP_MALFORMED_RESULT/.test(e)), s.name + ' / ' + fn + ' / ' + label + ': ' + r.errors.join(' | '));
          hit.add(fn);
        } else {
          // A scenario that never calls this function legitimately succeeds.
          assert.deepStrictEqual(Array.from(r.errors), []);
        }
      });
    });
  });
  const unreached = IDENTITY_FUNCTIONS.filter((fn) => fn !== 'compareStamp' && !hit.has(fn));
  assert.deepStrictEqual(unreached.filter((fn) => !NEVER_CALLED_BY_P2.includes(fn)), [],
    'envelope tests never reached: ' + unreached.join(', '));
  if (unreached.length) console.log('  NOTE T02.12: not reachable through any P2 public path: ' + unreached.join(', '));
});

check('T02.13 compareStamp (string-status function): unknown / wrong-type results are rejected', () => {
  const hit = [];
  ['', 'EQUAL', 'equal ', 'nope', 42, null, undefined, {}, [], true, { status: 'equal' }].forEach((value) => {
    const id = identityCopy({ compareStamp() { return value; } });
    scenarios().forEach((s) => {
      let r;
      assert.doesNotThrow(() => { r = s.run(id); }, s.name + ' leaked an exception for compareStamp=' + String(value));
      if (r.ok === false) {
        assertFailureEnvelope(s.kind, r, s.name + ' / compareStamp');
        assert.ok(r.errors.some((e) => /E_DEP_MALFORMED_RESULT/.test(e)), s.name + ': ' + r.errors.join(' | '));
        hit.push(s.name);
      }
    });
  });
  assert.ok(hit.length > 0, 'compareStamp was never reached by any scenario');
  // A valid but non-"equal" status maps to a stamp error, not a dependency error.
  const stale = identityCopy({ compareStamp() { return 'stale-revision'; } });
  const r = P2.validateRuntimeBinding(buildWith(P2).result.runtime,
    { expectedStamp: { epoch: 1, generation: 1, revision: 1 }, originalHostBodyId: 'host-1', activeStackId: 'stack-1', centerBodyId: 'host-1' },
    { identity: stale });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.stampStatus, 'stale-revision');
});

check('T02.14 throwing identity functions are rejected as E_DEP_THREW; no exception leaks', () => {
  const sentinel = 'SENTINEL-' + 'boom';
  const hit = new Set();
  scenarios().forEach((s) => {
    IDENTITY_FUNCTIONS.forEach((fn) => {
      [() => { throw new Error(sentinel); }, () => { throw 'string-throw'; }, () => { throw null; }].forEach((thrower, k) => {
        const id = identityCopy({ [fn]: thrower });
        let r;
        assert.doesNotThrow(() => { r = s.run(id); }, s.name + ' / ' + fn + ' leaked a thrown value');
        if (r.ok === false) {
          assertFailureEnvelope(s.kind, r, s.name + ' / throwing ' + fn);
          assert.ok(r.errors.some((e) => /E_DEP_THREW/.test(e) && e.includes(fn)), s.name + ' / ' + fn + ': ' + r.errors.join(' | '));
          assert.ok(!r.errors.some((e) => e.includes(sentinel)), 'thrown message leaked into errors');
          hit.add(fn);
        } else {
          assert.deepStrictEqual(Array.from(r.errors), []);
        }
      });
    });
  });
  const unreached = IDENTITY_FUNCTIONS.filter((fn) => !hit.has(fn));
  assert.deepStrictEqual(unreached.filter((fn) => !NEVER_CALLED_BY_P2.includes(fn)), [],
    'throwing identity never reached for: ' + unreached.join(', '));
  if (unreached.length) console.log('  NOTE T02.14: not reachable through any P2 public path: ' + unreached.join(', '));
  // The propulsion builder must not run when identity fails (stamp is read first).
  const fx = makeFixture();
  const r = P2.buildAssemblyRuntimeV2(withIdentity(fx.input, identityCopy({ validateStamp() { throw new Error('x'); } })));
  assert.strictEqual(r.ok, false);
  assert.strictEqual(fx.counters.builderCalls, 0);
});

check('T02.15 identity result values cannot smuggle unsafe data; identity never receives caller objects', () => {
  // validateStamp must be handed a fresh plain copy, never the caller's stamp.
  const seen = [];
  const spy = identityCopy({ validateStamp(s) { seen.push(s); return P1.validateStamp(s); } });
  const fx = makeFixture();
  const callerStamp = fx.input.stamp;
  const r = P2.buildAssemblyRuntimeV2(withIdentity(fx.input, spy));
  assert.strictEqual(r.ok, true, r.errors.join(' | '));
  assert.ok(seen.length >= 1);
  seen.forEach((s) => assert.notStrictEqual(s, callerStamp, 'caller stamp object reached P1'));
  assert.notStrictEqual(r.runtime.stamp, seen[0], 'validator copy must not be the stored stamp');
  // Identity result that "approves" a stamp does not let an invalid stamp through
  // other P2 checks: closed-key and plain-object rules run before P1 is called.
  let calls = 0;
  const approveAll = identityCopy({ validateStamp(s) { calls += 1; return { ok: true, errors: [], value: s }; } });
  const bad = buildWith(P2, (i) => { i.deps = Object.assign({}, i.deps, { identity: approveAll }); i.stamp = Object.assign(Object.create(null), { epoch: 1, generation: 1, revision: 1, extra: 1 }); });
  assert.strictEqual(bad.result.ok, false);
  assert.strictEqual(calls, 0, 'P1 was called for a stamp with an unexpected key');
});

// ============================================================================
// BATCH 2 — T03..T06 (real AssemblyPropulsion + real P1 + P2)
// Additive helpers only; T01/T02 helpers and fixtures above are untouched.
// Design/runtime callbacks (validateVehicleAssembly, buildEnginesForRecord,
// memberMaxFuel, getComponentType) are deterministic synthetic fixtures that
// follow tests/assembly-runtime-v2-real-propulsion.integration.test.cjs.
// The real vehicleAssemblies.js was NOT supplied for this batch and is not used.
// ============================================================================
const PROP_FILE = path.join(CORE_DIR, 'assemblyPropulsion.js');
const propCtx = newContext();
new vm.Script(readSource(PROP_FILE), { filename: PROP_FILE }).runInContext(propCtx);
const PROP = propCtx.AssemblyPropulsion;

function deepFreezeOuter(v) {
  if (v !== null && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    Reflect.ownKeys(v).forEach((k) => deepFreezeOuter(v[k]));
  }
  return v;
}
function codesOf(r) { return Array.from(r.errors); }
function hasCode(r, re) { return codesOf(r).some((e) => re.test(e)); }

// Builds a complete, fresh real-propulsion input. Options override ids/slots.
function makeRealFixture(opts) {
  const o = Object.assign({
    centerId: 'center:member-1', upperId: 'upper:member-2',
    leftId: 'side|left % member', rightId: 'right member',
    centerSlots: ['C|core-slot', 'C%45', 'C 90'],
    upperSlots: ['U0'], leftSlots: ['L|slot % one'], rightSlots: ['R slot'],
    leftSlotsV2: ['L|slot two'],
    leftEngineType: 'leftV1', hostId: 'host-body-test', activeStackId: 'stack-main',
    stamp: { epoch: 17, generation: 1, revision: 1 },
  }, opts || {});
  const layouts = {
    center: o.centerSlots, upper: o.upperSlots, leftV1: o.leftSlots, leftV2: o.leftSlotsV2, right: o.rightSlots,
  };
  const counters = { memberMaxFuel: 0, buildEngines: 0 };
  const getComponentType = (typeId) => {
    const slots = layouts[typeId];
    return slots ? { frame: { slots: slots.map((id) => ({ id })) } } : null;
  };
  const buildEnginesForRecord = (record) => {
    counters.buildEngines += 1;
    const layout = getComponentType(record.engineTypeId);
    if (!layout) return [];
    return layout.frame.slots.map((slot) => ({
      id: slot.id, Ve: 3000, veVacuum: 3200, maxMassFlowRate: 100, Fmax: 400000,
      minMassFlowRate: 0, Fmin: 0, massFlowRate: 0, targetMassFlowRate: 0,
      gimbal: false, gimbalMaxDeg: 0, gimbalDeg: 0, gimbalRateActDegS: 0, targetGimbalDeg: 0,
      targetGimbalRateDegS: NaN, targetGimbalAccelDegS2: NaN, currentF: 0,
    }));
  };
  const validateVehicleAssembly = (assembly, sources) => {
    const centralStack = sources.stacks.find((s) => s && s.id === assembly.centralStackId);
    if (!centralStack) return { valid: false, errors: ['central stack missing'] };
    const sideCores = ['left', 'right'].map((slotId) => {
      const side = (assembly.sideCores || []).find((e) => e && e.slotId === slotId);
      const record = side && sources.fleet.find((r) => r && r.id === side.recordId);
      return { slotId, record: record || null };
    });
    if (sideCores.some((e) => !e.record)) return { valid: false, errors: ['side record missing'] };
    return { valid: true, errors: [], centralStack, sideCores };
  };
  const memberMaxFuel = (record) => {
    counters.memberMaxFuel += 1;
    // Ephemeral-copy write: must never reach the caller's Fleet record.
    if (record._bdmCache) { record._bdmCache.key = 'computed-on-copy'; record._bdmCache.value = 123; }
    return 5000;
  };
  const fleet = [
    { id: o.centerId, engineTypeId: 'center', _bdmCache: { key: 'original-center', value: 1 } },
    { id: o.upperId, engineTypeId: 'upper', _bdmCache: { key: 'original-upper', value: 4 } },
    { id: o.leftId, engineTypeId: o.leftEngineType, _bdmCache: { key: 'original-left', value: 2 } },
    { id: o.rightId, engineTypeId: 'right', _bdmCache: { key: 'original-right', value: 3 } },
  ];
  const stacks = [{ id: o.activeStackId, members: [o.centerId, o.upperId] }];
  const assembly = {
    id: 'assembly-heavy-test', centralStackId: o.activeStackId, type: 'triple-core', schemaVersion: 1,
    sideCores: [{ slotId: 'left', recordId: o.leftId }, { slotId: 'right', recordId: o.rightId }],
  };
  const deps = {
    identity: P1, assemblyPropulsion: PROP,
    validateVehicleAssembly, buildEnginesForRecord, memberMaxFuel, getComponentType,
  };
  const hostBody = {
    id: o.hostId,
    members: [{ id: o.centerId }, { id: o.upperId }],
    // Centre engines belong to the real body; a missing UID is accepted.
    engines: o.centerSlots.map((id) => ({ id })),
  };
  const input = {
    assembly, fleet, stacks, activeStack: stacks[0], activeStackId: o.activeStackId,
    simStackMembers: [{ id: o.centerId }, { id: o.upperId }],
    hostBody, stamp: Object.assign({}, o.stamp),
    sideFuelKg: { 'side-left:0': 1200, 'side-right:0': 1300 }, deps,
  };
  return { input, options: o, counters, makeRebuildInput(runtime, over) {
    const f2 = makeRealFixture(Object.assign({}, o, (over && over.options) || {}));
    const i = f2.input;
    return Object.assign({
      runtime, expectedStamp: runtime.stamp, assembly: i.assembly, fleet: i.fleet, stacks: i.stacks,
      activeStack: i.activeStack, activeStackId: i.activeStackId, simStackMembers: i.simStackMembers,
      centerBody: i.hostBody, deps: i.deps,
    }, (over && over.input) || {});
  } };
}
function realBuild(opts) {
  const fx = makeRealFixture(opts);
  const r = P2.buildAssemblyRuntimeV2(fx.input);
  return { fx, r };
}
function mustBuildReal(opts) {
  const b = realBuild(opts);
  assert.strictEqual(b.r.ok, true, 'real-propulsion build failed: ' + b.r.errors.join(' | '));
  return b;
}
// Caller-owned data that a build must never change (deps are functions: excluded).
function callerSnapshot(input) {
  return norm(structuredClone({
    assembly: input.assembly, fleet: input.fleet, stacks: input.stacks,
    simStackMembers: input.simStackMembers, hostBody: input.hostBody,
    sideFuelKg: input.sideFuelKg, stamp: input.stamp, activeStackId: input.activeStackId,
  }));
}
function callerRefs(input) {
  return [].concat(input.fleet, input.stacks, input.simStackMembers, input.hostBody.members,
    input.hostBody.engines, [input.hostBody, input.assembly, input.activeStack]);
}

// Validator fixture (NOT the output of a P2 transition): a staged runtime built
// directly from the documented schema and real-P1-generated ids.
function p1BodyId(epoch, generation, coreId) {
  const r = P1.buildDetachedBodyId({ epoch, generation, coreId });
  assert.strictEqual(r.ok, true, 'P1 could not build a body id');
  return r.value;
}
function makeStagedValidatorFixture(runtime, over) {
  const t = cloneRuntime(runtime);
  const o = Object.assign({}, over || {});
  SIDE_IDS_FOR_FIXTURE.forEach((coreId) => {
    const r = t.cores[coreId];
    t.cores[coreId] = {
      coreInstanceId: r.coreInstanceId, slotId: r.slotId, lifecycle: 'detached', recordId: r.recordId,
      memberId: r.memberId, memberIndex: r.memberIndex, tankKey: r.tankKey,
      bodyId: p1BodyId(t.stamp.epoch, t.stamp.generation, coreId),
    };
  });
  t.centerBinding = Object.assign({}, t.centerBinding, {
    phase: 'staged',
    bodyId: hasOwn(o, 'centerBodyId') ? o.centerBodyId : p1BodyId(t.stamp.epoch, t.stamp.generation, 'center'),
  });
  return t;
}
const SIDE_IDS_FOR_FIXTURE = ['side-left', 'side-right'];

// ============================================================================
// T03 — initial construction (real AssemblyPropulsion)
// ============================================================================
check('T03.1 valid real-propulsion build: both sides attached, centre on-host, exact seven root keys', () => {
  const { fx, r } = mustBuildReal();
  const rt = r.runtime;
  assert.deepStrictEqual(r.errors.length, 0);
  assert.deepStrictEqual(Reflect.ownKeys(rt).map(String), [
    'schemaVersion', 'stamp', 'assemblyId', 'centralStackId', 'originalHostBodyId', 'centerBinding', 'cores']);
  assert.strictEqual(rt.schemaVersion, 2);
  same(rt.stamp, { epoch: 17, generation: 1, revision: 1 });
  SIDE_IDS_FOR_FIXTURE.forEach((coreId) => assert.strictEqual(rt.cores[coreId].lifecycle, 'attached', coreId));
  assert.deepStrictEqual(Reflect.ownKeys(rt.cores).map(String).sort(), ['side-left', 'side-right']);
  assert.strictEqual(rt.centerBinding.phase, 'on-host');
  assert.deepStrictEqual(Reflect.ownKeys(rt.centerBinding).map(String).sort(), [
    'bodyId', 'coreInstanceId', 'engineSlotIds', 'engineUids', 'memberId', 'memberIndex', 'phase', 'tankKey']);
  ['runtimeGeneration', 'layoutRevision', 'hostBodyId'].forEach((k) => assert.strictEqual(hasOwn(rt, k), false, k));
  assert.ok(fx.counters.memberMaxFuel >= 3, 'real propulsion capacity callback was used');
});

check('T03.2 provenance fields come from the correct design and host inputs', () => {
  const { fx, r } = mustBuildReal();
  const rt = r.runtime;
  const o = fx.options;
  assert.strictEqual(rt.assemblyId, 'assembly-heavy-test');
  assert.strictEqual(rt.centralStackId, o.activeStackId);
  assert.strictEqual(rt.originalHostBodyId, o.hostId);
  const c = rt.centerBinding;
  assert.strictEqual(c.coreInstanceId, 'center');
  assert.strictEqual(c.bodyId, o.hostId);
  assert.strictEqual(c.memberId, o.centerId, 'centre member is the bottom member of the active stack, not the upper member');
  assert.strictEqual(c.memberIndex, 0);
  assert.strictEqual(c.tankKey, 'center:0');
  same(c.engineSlotIds, o.centerSlots);
  const left = rt.cores['side-left'];
  const right = rt.cores['side-right'];
  [[left, 'side-left', 'left', o.leftId, 1200, o.leftSlots], [right, 'side-right', 'right', o.rightId, 1300, o.rightSlots]]
    .forEach(([rec, coreId, slotId, recordId, fuel, slots]) => {
      assert.strictEqual(rec.coreInstanceId, coreId);
      assert.strictEqual(rec.slotId, slotId);
      assert.strictEqual(rec.recordId, recordId);
      assert.strictEqual(rec.memberId, recordId);
      assert.strictEqual(rec.memberIndex, 0);
      assert.strictEqual(rec.tankKey, coreId + ':0');
      assert.strictEqual(rec.capacityKg, 5000);
      assert.strictEqual(rec.fuelKg, fuel);
      same(rec.engines.map((e) => e.id), slots);
      rec.engines.forEach((e) => {
        assert.strictEqual(e.coreInstanceId, coreId);
        assert.strictEqual(e.tankKey, coreId + ':0');
        assert.strictEqual(e.memberId, recordId);
        assert.strictEqual(typeof e.uid, 'string');
        assert.ok(Object.is(e.targetGimbalRateDegS, NaN) && Object.is(e.targetGimbalAccelDegS2, NaN), 'builder NaN sentinels preserved');
      });
    });
  assert.notStrictEqual(left.memberId, right.memberId);
});

check('T03.3 validateRuntime succeeds with the real P1 identity; carrier is the host body', () => {
  const { fx, r } = mustBuildReal();
  const v = P2.validateRuntime(r.runtime, { identity: P1 });
  assert.strictEqual(v.ok, true, v.errors.join(' | '));
  same(v.errors, []);
  const carrier = P2.getCarrierBodyId(r.runtime, { identity: P1 });
  assert.strictEqual(carrier.ok, true, carrier.errors.join(' | '));
  assert.strictEqual(carrier.value, fx.options.hostId);
  const d = P2.deriveLayoutDescriptor(r.runtime, { identity: P1 });
  assert.strictEqual(d.ok, true, d.errors.join(' | '));
});

check('T03.4 repeated deterministic builds are equivalent; no time/random identity', () => {
  const a = mustBuildReal().r.runtime;
  const b = mustBuildReal().r.runtime;
  same(a, b, 'two identical builds differ');
  const c = mustBuildReal({ stamp: { epoch: 99, generation: 5, revision: 1 } }).r.runtime;
  assert.notDeepStrictEqual(norm(a.stamp), norm(c.stamp));
  // Identities depend only on inputs: changing only the stamp changes only the stamp.
  const strip = (rt) => { const t = norm(rt); delete t.stamp; return t; };
  assert.deepStrictEqual(strip(a), strip(c), 'stamp leaked into non-stamp identities');
  // The serialized runtime carries no wall-clock-looking or random-looking token.
  const text = JSON.stringify(norm(a));
  assert.ok(!/\b1[5-9]\d{11}\b/.test(text), 'epoch-millisecond timestamp found in runtime');
  assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(text), 'UUID found in runtime');
});

check('T03.5 build does not mutate or alias caller-owned design, host or centre engine objects', () => {
  const { fx, r } = (() => { const fx = makeRealFixture(); const before = callerSnapshot(fx.input); const refs = callerRefs(fx.input);
    const centerEngineDescriptors = fx.input.hostBody.engines.map((e) => Object.getOwnPropertyDescriptors(e));
    const r = P2.buildAssemblyRuntimeV2(fx.input);
    assert.strictEqual(r.ok, true, r.errors.join(' | '));
    assert.deepStrictEqual(callerSnapshot(fx.input), before, 'caller data changed');
    callerRefs(fx.input).forEach((ref, i) => assert.strictEqual(ref, refs[i], 'caller reference replaced at ' + i));
    assert.strictEqual(fx.input.activeStack, fx.input.stacks[0]);
    fx.input.hostBody.engines.forEach((e, i) => {
      assert.deepStrictEqual(Object.getOwnPropertyDescriptors(e), centerEngineDescriptors[i], 'centre engine decorated');
      assert.strictEqual(hasOwn(e, 'uid'), false, 'centre engine received a uid');
    });
    return { fx, r }; })();
  // No caller object is stored in the runtime.
  const callerObjects = new Set(callerRefs(fx.input));
  (function walk(v, where) {
    if (v === null || typeof v !== 'object') return;
    assert.ok(!callerObjects.has(v), 'runtime aliases a caller object at ' + where);
    Reflect.ownKeys(v).forEach((k) => walk(v[k], where + '.' + String(k)));
  })(r.runtime, 'runtime');
  // Fleet _bdmCache writes by the capacity callback hit copies only.
  fx.input.fleet.forEach((rec) => assert.ok(/^original-/.test(rec._bdmCache.key), 'fleet cache mutated'));
  // A fully deep-frozen input also builds (nothing attempts to write to it).
  const frozen = makeRealFixture();
  deepFreezeOuter([frozen.input.assembly, frozen.input.fleet, frozen.input.stacks,
    frozen.input.simStackMembers, frozen.input.hostBody, frozen.input.sideFuelKg, frozen.input.stamp]);
  const fr = P2.buildAssemblyRuntimeV2(frozen.input);
  assert.strictEqual(fr.ok, true, fr.errors.join(' | '));
  // Mutating the returned runtime does not reach caller data.
  r.runtime.cores['side-left'].fuelKg = 1;
  r.runtime.cores['side-left'].engines[0].massFlowRate = 55;
  fx.input.fleet.forEach((rec) => assert.ok(/^original-/.test(rec._bdmCache.key)));
});

// Negative design cases: each isolates ONE failure condition.
function expectDesignRejected(label, mutate, codeRe) {
  const fx = makeRealFixture();
  mutate(fx.input, fx);
  const before = callerSnapshot(fx.input);
  let r;
  assert.doesNotThrow(() => { r = P2.buildAssemblyRuntimeV2(fx.input); }, label + ' leaked an exception');
  assertFailureEnvelope('build', r, label);
  if (codeRe) assert.ok(hasCode(r, codeRe), label + ': expected ' + codeRe + ' got ' + codesOf(r).join(' | '));
  let after;
  try { after = callerSnapshot(fx.input); } catch (e) { after = null; }
  if (after !== null) assert.deepStrictEqual(after, before, label + ': inputs mutated by a failed build');
  return r;
}

check('T03.6 control: the unmodified fixture passes, so each negative case isolates one condition', () => {
  const fx = makeRealFixture();
  assert.strictEqual(P2.buildAssemblyRuntimeV2(fx.input).ok, true);
});

check('T03.7 missing or invalid central stack / design roots reject with the failure envelope', () => {
  expectDesignRejected('stacks empty', (i) => { i.stacks = []; }, /E_DESIGN_MISMATCH/);
  expectDesignRejected('stacks undefined', (i) => { i.stacks = undefined; }, /E_INPUT_SHAPE/);
  expectDesignRejected('fleet undefined', (i) => { i.fleet = undefined; }, /E_INPUT_SHAPE/);
  expectDesignRejected('activeStack undefined', (i) => { i.activeStack = undefined; }, /E_INPUT_SHAPE/);
  expectDesignRejected('activeStackId empty', (i) => { i.activeStackId = ''; }, /E_INPUT_SHAPE/);
  expectDesignRejected('assembly missing', (i) => { i.assembly = undefined; }, /E_INPUT_SHAPE/);
  expectDesignRejected('assembly.centralStackId names a missing stack', (i) => {
    i.assembly.centralStackId = 'no-such-stack'; i.activeStackId = 'no-such-stack';
  }, /E_DESIGN_MISMATCH|E_PROPULSION_MODEL/);
  expectDesignRejected('side record removed from fleet', (i) => {
    i.fleet = i.fleet.filter((r) => r.id !== 'right member');
  }, /E_PROPULSION_MODEL/);
  expectDesignRejected('centre record removed from fleet', (i) => {
    i.fleet = i.fleet.filter((r) => r.id !== 'center:member-1');
  }, /E_DESIGN_MISMATCH/);
});

check('T03.8 active/assembly stack id mismatch rejects even when member lists look identical', () => {
  const twin = (id) => ({ id, members: ['center:member-1', 'upper:member-2'] });
  expectDesignRejected('(a) twin is active; assembly still names the other', (i) => {
    const t = twin('stack-twin'); i.stacks.push(t); i.activeStack = t; i.activeStackId = 'stack-twin';
  }, /E_DESIGN_MISMATCH/);
  expectDesignRejected('(b) activeStackId matches assembly but activeStack is the twin', (i) => {
    const t = twin('stack-twin'); i.stacks.push(t); i.activeStack = t;
  }, /E_DESIGN_MISMATCH/);
  expectDesignRejected('(c) equal-looking clone that is not the exact stacks record', (i) => {
    i.activeStack = JSON.parse(JSON.stringify(i.stacks[0]));
  }, /E_DESIGN_MISMATCH/);
  expectDesignRejected('(d) two stack records share the active id', (i) => {
    i.stacks.push({ id: 'stack-main', members: ['center:member-1', 'upper:member-2'] });
  }, /E_DESIGN_MISMATCH/);
  expectDesignRejected('(e) activeStackId differs from assembly.centralStackId', (i) => {
    i.activeStackId = 'something-else';
  }, /E_DESIGN_MISMATCH/);
  expectDesignRejected('(f) activeStack object appears twice in stacks', (i) => {
    i.stacks.push(i.stacks[0]);
  }, /E_DESIGN_MISMATCH/);
});

check('T03.9 reordered, missing or malformed design members reject', () => {
  expectDesignRejected('simStackMembers reversed', (i) => { i.simStackMembers = [i.simStackMembers[1], i.simStackMembers[0]]; }, /E_DESIGN_MISMATCH/);
  expectDesignRejected('simStackMembers missing one', (i) => { i.simStackMembers = [i.simStackMembers[0]]; }, /E_DESIGN_MISMATCH/);
  expectDesignRejected('simStackMembers extra member', (i) => { i.simStackMembers = i.simStackMembers.concat([{ id: 'extra' }]); }, /E_DESIGN_MISMATCH/);
  expectDesignRejected('simStackMembers entry has no id', (i) => { i.simStackMembers = [i.simStackMembers[0], { name: 'no id' }]; }, /E_[A-Z_]+/);
  expectDesignRejected('simStackMembers undefined', (i) => { i.simStackMembers = undefined; }, /E_INPUT_SHAPE/);
  expectDesignRejected('persisted stack order changed', (i) => { i.activeStack.members = ['upper:member-2', 'center:member-1']; }, /E_DESIGN_MISMATCH/);
  expectDesignRejected('persisted stack membership shortened', (i) => { i.activeStack.members = ['center:member-1']; }, /E_DESIGN_MISMATCH/);
  expectDesignRejected('persisted stack members empty', (i) => { i.activeStack.members = []; }, /E_DESIGN_MISMATCH/);
});

check('T03.10 host member mismatch rejects', () => {
  expectDesignRejected('host members reversed', (i) => { i.hostBody.members = [i.hostBody.members[1], i.hostBody.members[0]]; }, /E_CENTER_MEMBER_MISMATCH/);
  expectDesignRejected('host members missing one', (i) => { i.hostBody.members = [i.hostBody.members[0]]; }, /E_CENTER_MEMBER_MISMATCH/);
  expectDesignRejected('host members undefined', (i) => { i.hostBody.members = undefined; }, /E_CENTER_MEMBER_MISMATCH|E_INPUT_SHAPE/);
  expectDesignRejected('host member id differs', (i) => { i.hostBody.members = [{ id: 'other' }, i.hostBody.members[1]]; }, /E_CENTER_MEMBER_MISMATCH/);
  expectDesignRejected('host id empty', (i) => { i.hostBody.id = ''; }, /E_HOST_ID_INVALID/);
  expectDesignRejected('host id blank', (i) => { i.hostBody.id = '   '; }, /E_HOST_ID_INVALID/);
  expectDesignRejected('host body null', (i) => { i.hostBody = null; }, /E_INPUT_SHAPE/);
});

check('T03.11 centre engine count, order and slot-id mismatch reject', () => {
  expectDesignRejected('engine count fewer', (i) => { i.hostBody.engines = i.hostBody.engines.slice(0, 2); }, /E_CENTER_ENGINE_MISMATCH/);
  expectDesignRejected('engine count more', (i) => { i.hostBody.engines = i.hostBody.engines.concat([{ id: 'extra' }]); }, /E_CENTER_ENGINE_MISMATCH/);
  expectDesignRejected('engine order swapped', (i) => {
    const e = i.hostBody.engines; [e[1], e[2]] = [e[2], e[1]];
  }, /E_CENTER_ENGINE_MISMATCH/);
  expectDesignRejected('engine order swapped (first two)', (i) => {
    const e = i.hostBody.engines; [e[0], e[1]] = [e[1], e[0]];
  }, /E_CENTER_ENGINE_MISMATCH/);
  expectDesignRejected('engine slot id differs', (i) => {
    i.hostBody.engines[1] = Object.assign({}, i.hostBody.engines[1], { id: 'E999' });
  }, /E_CENTER_ENGINE_MISMATCH/);
  expectDesignRejected('engines empty', (i) => { i.hostBody.engines = []; }, /E_CENTER_ENGINE_MISMATCH/);
  expectDesignRejected('engines null', (i) => { i.hostBody.engines = null; }, /E_CENTER_ENGINE_MISMATCH|E_INPUT_SHAPE/);
  expectDesignRejected('engine entry not an object', (i) => { i.hostBody.engines[0] = 'C|core-slot'; }, /E_CENTER_ENGINE_MISMATCH/);
});

check('T03.12 side fuel, accessor and non-plain design inputs fail closed without exceptions', () => {
  expectDesignRejected('side fuel missing key', (i) => { delete i.sideFuelKg['side-right:0']; }, /E_FUEL_INVALID/);
  expectDesignRejected('side fuel negative', (i) => { i.sideFuelKg['side-left:0'] = -1; }, /E_FUEL_INVALID/);
  expectDesignRejected('side fuel NaN', (i) => { i.sideFuelKg['side-left:0'] = NaN; }, /E_FUEL_INVALID/);
  expectDesignRejected('side fuel above capacity', (i) => { i.sideFuelKg['side-left:0'] = 5000.5; }, /E_FUEL_EXCEEDS_CAPACITY/);
  expectDesignRejected('side fuel unexpected key', (i) => { i.sideFuelKg.extra = 1; }, /E_FUEL_INVALID/);
  // Direct call (no harness snapshot, which would itself read the accessor).
  let reads = 0;
  const hostile = makeRealFixture();
  Object.defineProperty(hostile.input.fleet[0], 'tripwire', { enumerable: true, get() { reads += 1; return 1; } });
  let hr;
  assert.doesNotThrow(() => { hr = P2.buildAssemblyRuntimeV2(hostile.input); });
  assertFailureEnvelope('build', hr, 'accessor in nested fleet record');
  assert.strictEqual(reads, 0, 'a design accessor was executed');
  assert.strictEqual(hostile.counters.memberMaxFuel, 0, 'propulsion ran after snapshot rejection');
  expectDesignRejected('failing propulsion model', (i, fx) => {
    i.deps = Object.assign({}, i.deps, { memberMaxFuel() { return 0; } });
  }, /E_PROPULSION_MODEL/);
  expectDesignRejected('throwing propulsion callback', (i) => {
    i.deps = Object.assign({}, i.deps, { buildEnginesForRecord() { throw new Error('boom'); } });
  }, /E_PROPULSION_MODEL/);
  expectDesignRejected('throwing propulsion model', (i) => {
    i.deps = Object.assign({}, i.deps, { assemblyPropulsion: {
      buildAssemblyPropulsionModel() { throw new Error('boom'); }, buildEngineUid: PROP.buildEngineUid } });
  }, /E_PROPULSION_MODEL/);
});

// ============================================================================
// T04 — original host versus current centre body (P2-supported invariants)
// ============================================================================
check('T04.1 fresh on-host runtime: centre bodyId equals originalHostBodyId', () => {
  const { fx, r } = mustBuildReal();
  assert.strictEqual(r.runtime.centerBinding.bodyId, r.runtime.originalHostBodyId);
  assert.strictEqual(r.runtime.originalHostBodyId, fx.options.hostId);
  assert.strictEqual(P2.validateRuntime(r.runtime, { identity: P1 }).ok, true);
});

check('T04.2 originalHostBodyId survives successful rebuilds and is never replaced by supplied or observed ids', () => {
  const { fx, r } = mustBuildReal();
  const hostId = r.runtime.originalHostBodyId;
  // Unchanged rebuild.
  const same1 = P2.rebuildAssemblyRuntimeV2(fx.makeRebuildInput(r.runtime));
  assert.strictEqual(same1.ok, true, same1.errors.join(' | '));
  assert.strictEqual(same1.changed, false);
  assert.strictEqual(same1.runtime.originalHostBodyId, hostId);
  assert.strictEqual(same1.runtime.centerBinding.bodyId, hostId);
  // Structural rebuild that advances the revision.
  const changed = P2.rebuildAssemblyRuntimeV2(fx.makeRebuildInput(r.runtime, { options: { leftEngineType: 'leftV2' } }));
  assert.strictEqual(changed.ok, true, changed.errors.join(' | '));
  assert.strictEqual(changed.revisionAdvanced, true);
  assert.strictEqual(changed.runtime.originalHostBodyId, hostId);
  assert.strictEqual(changed.runtime.centerBinding.bodyId, hostId);
  assert.strictEqual(changed.runtime.centerBinding.phase, 'on-host');
  // A different observed centre body id is rejected, not adopted.
  const observed = fx.makeRebuildInput(r.runtime);
  observed.centerBody = Object.assign({}, observed.centerBody, { id: 'replacement-host' });
  const rej = P2.rebuildAssemblyRuntimeV2(observed);
  assertFailureEnvelope('rebuild', rej, 'observed replacement id');
  assert.ok(hasCode(rej, /E_CENTER_BODY_MISMATCH/), codesOf(rej).join(' | '));
  assert.strictEqual(r.runtime.originalHostBodyId, hostId, 'rejected rebuild changed the old runtime');
  // Design-supplied replacement ids in extra input fields are ignored, never adopted.
  const extra = fx.makeRebuildInput(r.runtime);
  extra.originalHostBodyId = 'design-supplied-host';
  extra.hostBody = { id: 'design-supplied-host', members: [], engines: [] };
  const ex = P2.rebuildAssemblyRuntimeV2(extra);
  if (ex.ok) assert.strictEqual(ex.runtime.originalHostBodyId, hostId, 'a supplied host id was adopted');
  else assertFailureEnvelope('rebuild', ex, 'extra host fields');
  // Rebuild output validates and keeps the stamp rules.
  assert.strictEqual(P2.validateRuntime(changed.runtime, { identity: P1 }).ok, true);
});

check('T04.3 on-host runtime with a different centre bodyId is rejected', () => {
  const rt = mustBuildReal().r.runtime;
  ['replacement-host', 'discarded-center-booster', p1BodyId(17, 1, 'center')].forEach((bad) => {
    const t = cloneRuntime(rt); t.centerBinding.bodyId = bad;
    const v = P2.validateRuntime(t, { identity: P1 });
    assert.strictEqual(v.ok, false, 'on-host accepted bodyId ' + bad);
    assert.ok(hasCode(v, /E_CENTER_BODY_MISMATCH/), bad + ': ' + codesOf(v).join(' | '));
  });
  const blank = cloneRuntime(rt); blank.centerBinding.bodyId = '';
  const vb = P2.validateRuntime(blank, { identity: P1 });
  assert.strictEqual(vb.ok, false);
  assert.ok(hasCode(vb, /E_BODY_ID_INVALID/), codesOf(vb).join(' | '));
});

check('T04.4 staged validator fixture is accepted; staged with the original host id is rejected', () => {
  // NOTE: validator fixture built from the documented schema + real P1 ids.
  // It is NOT the result of a P2 transition (P2 exports no transition API).
  const rt = mustBuildReal().r.runtime;
  const staged = makeStagedValidatorFixture(rt);
  assert.strictEqual(staged.centerBinding.phase, 'staged');
  assert.notStrictEqual(staged.centerBinding.bodyId, staged.originalHostBodyId);
  assert.strictEqual(staged.originalHostBodyId, rt.originalHostBodyId, 'original host unchanged');
  const ok = P2.validateRuntime(staged, { identity: P1 });
  assert.strictEqual(ok.ok, true, ok.errors.join(' | '));
  const carrier = P2.getCarrierBodyId(staged, { identity: P1 });
  assert.strictEqual(carrier.ok, true, carrier.errors.join(' | '));
  assert.strictEqual(carrier.value, null, 'no side core is attached: there is no carrier');
  assert.strictEqual(P2.deriveLayoutDescriptor(staged, { identity: P1 }).ok, true);
  // Staged centre that reuses the original host id.
  const reuse = makeStagedValidatorFixture(rt, { centerBodyId: rt.originalHostBodyId });
  const v = P2.validateRuntime(reuse, { identity: P1 });
  assert.strictEqual(v.ok, false);
  assert.ok(hasCode(v, /E_CENTER_BODY_MISMATCH/), codesOf(v).join(' | '));
  // Staged requires both side cores detached.
  ['side-left', 'side-right'].forEach((coreId) => {
    const t = makeStagedValidatorFixture(rt);
    t.cores[coreId] = cloneRuntime(rt).cores[coreId];
    const sv = P2.validateRuntime(t, { identity: P1 });
    assert.strictEqual(sv.ok, false, coreId + ' attached under a staged centre');
    assert.ok(hasCode(sv, /E_CENTER_PHASE/), codesOf(sv).join(' | '));
  });
  // On-host with one detached side is a legal mixed state and keeps the host as carrier.
  const mixed = cloneRuntime(rt);
  const left = mixed.cores['side-left'];
  mixed.cores['side-left'] = {
    coreInstanceId: left.coreInstanceId, slotId: left.slotId, lifecycle: 'detached', recordId: left.recordId,
    memberId: left.memberId, memberIndex: left.memberIndex, tankKey: left.tankKey, bodyId: p1BodyId(17, 1, 'side-left'),
  };
  const mv = P2.validateRuntime(mixed, { identity: P1 });
  assert.strictEqual(mv.ok, true, mv.errors.join(' | '));
});

check('T04.5 staged centre id must be the generated centre id for the runtime stamp', () => {
  const rt = mustBuildReal().r.runtime;
  const { epoch, generation } = rt.stamp;
  [
    ['discarded-center-booster', 'discarded-center-booster'],
    ['wrong epoch', p1BodyId(epoch + 1, generation, 'center')],
    ['wrong generation', p1BodyId(epoch, generation + 1, 'center')],
    ['wrong core id (side-left)', p1BodyId(epoch, generation, 'side-left')],
    ['wrong core id (side-right)', p1BodyId(epoch, generation, 'side-right')],
    ['unrelated plain id', 'some-other-body'],
  ].forEach(([label, bodyId]) => {
    const t = makeStagedValidatorFixture(rt, { centerBodyId: bodyId });
    const v = P2.validateRuntime(t, { identity: P1 });
    assert.strictEqual(v.ok, false, label + ' accepted');
    assert.ok(hasCode(v, /E_BODY_ID_MISMATCH/), label + ': ' + codesOf(v).join(' | '));
  });
  // Side detached ids are also tied to the stamp.
  const t = makeStagedValidatorFixture(rt);
  t.cores['side-left'].bodyId = p1BodyId(epoch, generation + 1, 'side-left');
  const sv = P2.validateRuntime(t, { identity: P1 });
  assert.strictEqual(sv.ok, false);
  assert.ok(hasCode(sv, /E_BODY_ID_MISMATCH/), codesOf(sv).join(' | '));
  // Colliding physical ids are rejected.
  const dup = makeStagedValidatorFixture(rt);
  dup.cores['side-right'].bodyId = dup.cores['side-left'].bodyId;
  assert.strictEqual(P2.validateRuntime(dup, { identity: P1 }).ok, false);
});

check('T04.6 a host / originalHostBodyId that parses as a generated P1 id is rejected', () => {
  const generated = ['fh:e17:g1:center', 'fh:e1:g1:side-left', p1BodyId(17, 1, 'center')];
  generated.forEach((id) => {
    const { r } = realBuild({ hostId: id });
    assertFailureEnvelope('build', r, 'generated host id ' + id);
    assert.ok(hasCode(r, /E_BODY_ID_NAMESPACE/), id + ': ' + codesOf(r).join(' | '));
    const t = cloneRuntime(mustBuildReal().r.runtime);
    t.originalHostBodyId = id; t.centerBinding.bodyId = id;
    const v = P2.validateRuntime(t, { identity: P1 });
    assert.strictEqual(v.ok, false);
    assert.ok(hasCode(v, /E_BODY_ID_NAMESPACE/), id + ': ' + codesOf(v).join(' | '));
  });
  // A merely generated-looking but non-matching id is an ordinary external id.
  const ok = realBuild({ hostId: 'fh-not-generated' });
  assert.strictEqual(ok.r.ok, true, ok.r.errors.join(' | '));
});

// ============================================================================
// T05 — centre engine UID derivation (real P1 + real AssemblyPropulsion)
// ============================================================================
function p1UidList(coreId, memberId, slotIds) {
  const r = P1.deriveEngineUidList(coreId, slotIds.map((slotId, slotIndex) => ({ memberIndex: 0, memberId, slotIndex, slotId })));
  assert.strictEqual(r.ok, true, 'P1 rejected the identifiers: ' + r.errors.join(' | '));
  return Array.from(r.value);
}
function propUidList(coreId, memberId, slotIds) {
  return slotIds.map((slotId, slotIndex) => PROP.buildEngineUid(coreId, 0, memberId, slotIndex, slotId));
}
const DELIMITER_SLOTS = ['E|0', 'E%45', 'E 90', 'E/1', 'E é', 'plain'];

check('T05.1 centre UIDs of a real build equal the P1 list and the AssemblyPropulsion builder (delimiter-laden ids)', () => {
  const { fx, r } = mustBuildReal({ centerId: 'cen|ter %', centerSlots: DELIMITER_SLOTS });
  const c = r.runtime.centerBinding;
  same(c.engineSlotIds, DELIMITER_SLOTS);
  const viaP1 = p1UidList('center', 'cen|ter %', DELIMITER_SLOTS);
  const viaProp = propUidList('center', 'cen|ter %', DELIMITER_SLOTS);
  same(c.engineUids, viaP1, 'runtime vs real P1');
  same(c.engineUids, viaProp, 'runtime vs real AssemblyPropulsion');
  same(viaP1, viaProp, 'the two independent real implementations agree');
  assert.strictEqual(new Set(Array.from(c.engineUids)).size, DELIMITER_SLOTS.length, 'UIDs must be unique');
  // Side cores too, with delimiter-laden record and slot ids.
  ['side-left', 'side-right'].forEach((coreId) => {
    const rec = r.runtime.cores[coreId];
    same(rec.engines.map((e) => e.uid), propUidList(coreId, rec.memberId, rec.engines.map((e) => e.id)));
    same(rec.engines.map((e) => e.uid), p1UidList(coreId, rec.memberId, rec.engines.map((e) => e.id)));
  });
  assert.strictEqual(P2.validateRuntime(r.runtime, { identity: P1 }).ok, true);
  // The UID depends on the slot index: the same slot id at another index differs.
  assert.notStrictEqual(PROP.buildEngineUid('center', 0, 'm', 0, 'E|0'), PROP.buildEngineUid('center', 0, 'm', 1, 'E|0'));
  assert.ok(fx.counters.buildEngines >= 3);
});

check('T05.2 swapped centre UID order and swapped slot order both reject', () => {
  const rt = mustBuildReal({ centerSlots: DELIMITER_SLOTS }).r.runtime;
  const deps = { identity: P1 };
  const uidSwap = cloneRuntime(rt);
  [uidSwap.centerBinding.engineUids[0], uidSwap.centerBinding.engineUids[1]] =
    [uidSwap.centerBinding.engineUids[1], uidSwap.centerBinding.engineUids[0]];
  const v1 = P2.validateRuntime(uidSwap, deps);
  assert.strictEqual(v1.ok, false);
  assert.ok(hasCode(v1, /E_CENTER_UID_MISMATCH/), codesOf(v1).join(' | '));
  const slotSwap = cloneRuntime(rt);
  [slotSwap.centerBinding.engineSlotIds[2], slotSwap.centerBinding.engineSlotIds[3]] =
    [slotSwap.centerBinding.engineSlotIds[3], slotSwap.centerBinding.engineSlotIds[2]];
  const v2 = P2.validateRuntime(slotSwap, deps);
  assert.strictEqual(v2.ok, false);
  assert.ok(hasCode(v2, /E_CENTER_UID_MISMATCH/), codesOf(v2).join(' | '));
  const reversed = cloneRuntime(rt);
  reversed.centerBinding.engineUids.reverse();
  assert.strictEqual(P2.validateRuntime(reversed, deps).ok, false);
  // Rebuild refuses a runtime whose centre UIDs are swapped.
  const fx = makeRealFixture({ centerSlots: DELIMITER_SLOTS });
  const rb = P2.rebuildAssemblyRuntimeV2(fx.makeRebuildInput(uidSwap));
  assertFailureEnvelope('rebuild', rb, 'rebuild with swapped uids');
});

check('T05.3 altered or fabricated centre UIDs reject; length and type errors reject', () => {
  const rt = mustBuildReal({ centerSlots: DELIMITER_SLOTS }).r.runtime;
  const deps = { identity: P1 };
  const genuine = Array.from(rt.centerBinding.engineUids);
  const variants = [
    ['fabricated', () => 'fabricated-uid'],
    ['empty string', () => ''],
    ['case changed', (u) => u.toUpperCase()],
    ['trailing space', (u) => u + ' '],
    ['decoded delimiter', (u) => u.replace('%7C', '|')],
    ['other core prefix', (u) => u.replace(/^center/, 'side-left')],
    ['number', () => 7],
    ['null', () => null],
  ];
  variants.forEach(([label, alter]) => {
    genuine.forEach((_, index) => {
      const t = cloneRuntime(rt);
      let altered = alter(genuine[index]);
      // Some alterations are no-ops for certain uids (e.g. no delimiter to decode);
      // an unchanged value is not an alteration, so make sure it really differs.
      if (altered === genuine[index]) altered = genuine[index] + '~';
      t.centerBinding.engineUids[index] = altered;
      let v;
      assert.doesNotThrow(() => { v = P2.validateRuntime(t, deps); }, label + ' leaked');
      assert.strictEqual(v.ok, false, label + ' at ' + index + ' accepted');
      assert.ok(hasCode(v, /E_CENTER_UID_MISMATCH|E_[A-Z_]+/), codesOf(v).join(' | '));
    });
  });
  const shortList = cloneRuntime(rt); shortList.centerBinding.engineUids.pop();
  const vs = P2.validateRuntime(shortList, deps);
  assert.strictEqual(vs.ok, false);
  assert.ok(hasCode(vs, /E_CENTER_UID_MISMATCH/), codesOf(vs).join(' | '));
  const dupSlot = cloneRuntime(rt); dupSlot.centerBinding.engineSlotIds[1] = dupSlot.centerBinding.engineSlotIds[0];
  assert.strictEqual(P2.validateRuntime(dupSlot, deps).ok, false);
  const wrongMember = cloneRuntime(rt); wrongMember.centerBinding.memberId = 'a-different-member';
  const vm2 = P2.validateRuntime(wrongMember, deps);
  assert.strictEqual(vm2.ok, false);
  assert.ok(hasCode(vm2, /E_CENTER_UID_MISMATCH/), 'uids derive from the member id: ' + codesOf(vm2).join(' | '));
  // Genuine data still validates (control).
  assert.strictEqual(P2.validateRuntime(cloneRuntime(rt), deps).ok, true);
  // Side-engine UIDs are protected the same way.
  const side = cloneRuntime(rt); side.cores['side-left'].engines[0].uid = 'fabricated';
  assert.strictEqual(P2.validateRuntime(side, deps).ok, false);
});

check('T05.4 a divergent AssemblyPropulsion buildEngineUid fails with E_ENGINE_UID_DIVERGENCE', () => {
  const realModel = (input) => PROP.buildAssemblyPropulsionModel(input);
  const withPropulsion = (propulsion) => {
    const fx = makeRealFixture();
    fx.input.deps = Object.assign({}, fx.input.deps, { assemblyPropulsion: propulsion });
    return fx;
  };
  const cases = [
    ['builder returns a different format', { buildAssemblyPropulsionModel: realModel, buildEngineUid: (c, mi, mid, si, sid) => [c, mi, mid, si, sid].join('|') }],
    ['builder returns a constant', { buildAssemblyPropulsionModel: realModel, buildEngineUid: () => 'divergent' }],
    ['builder returns blank', { buildAssemblyPropulsionModel: realModel, buildEngineUid: () => '   ' }],
    ['builder returns a non-string', { buildAssemblyPropulsionModel: realModel, buildEngineUid: () => 42 }],
    ['builder returns __proto__', { buildAssemblyPropulsionModel: realModel, buildEngineUid: () => '__proto__' }],
    ['builder and model agree with each other but not with P1', {
      buildEngineUid: (c, mi, mid, si, sid) => 'X' + PROP.buildEngineUid(c, mi, mid, si, sid),
      buildAssemblyPropulsionModel(input) {
        const m = PROP.buildAssemblyPropulsionModel(input);
        m.packs.forEach((p) => p.engines.forEach((e) => { e.uid = 'X' + e.uid; }));
        return m;
      } }],
    ['model packs carry a mutated centre uid', {
      buildEngineUid: PROP.buildEngineUid,
      buildAssemblyPropulsionModel(input) {
        const m = PROP.buildAssemblyPropulsionModel(input);
        m.packs.forEach((p) => { if (p.coreInstanceId === 'center') p.engines.forEach((e) => { e.uid = 'c-' + e.uid; }); });
        return m;
      } }],
    ['model packs carry a mutated side uid', {
      buildEngineUid: PROP.buildEngineUid,
      buildAssemblyPropulsionModel(input) {
        const m = PROP.buildAssemblyPropulsionModel(input);
        m.packs.forEach((p) => { if (p.coreInstanceId === 'side-left') p.engines.forEach((e) => { e.uid = e.uid.replace('|m0|', '|m0 |'); }); });
        return m;
      } }],
  ];
  cases.forEach(([label, propulsion]) => {
    const fx = withPropulsion(propulsion);
    const before = callerSnapshot(fx.input);
    let r;
    assert.doesNotThrow(() => { r = P2.buildAssemblyRuntimeV2(fx.input); }, label);
    assertFailureEnvelope('build', r, label);
    assert.ok(hasCode(r, /E_ENGINE_UID_DIVERGENCE/), label + ': ' + codesOf(r).join(' | '));
    assert.deepStrictEqual(callerSnapshot(fx.input), before);
  });
  // A throwing UID builder is a dependency failure, not a leaked exception.
  const thrower = withPropulsion({ buildAssemblyPropulsionModel: realModel, buildEngineUid() { throw new Error('boom'); } });
  const tr = P2.buildAssemblyRuntimeV2(thrower.input);
  assertFailureEnvelope('build', tr, 'throwing builder');
  assert.ok(hasCode(tr, /E_DEP_THREW/), codesOf(tr).join(' | '));
  // Control: the genuine real module passes.
  assert.strictEqual(P2.buildAssemblyRuntimeV2(withPropulsion(PROP).input).ok, true);
  // Rebuild is protected the same way.
  const base = mustBuildReal();
  const rbFx = base.fx.makeRebuildInput(base.r.runtime);
  rbFx.deps = Object.assign({}, rbFx.deps, { assemblyPropulsion: cases[1][1] });
  const rb = P2.rebuildAssemblyRuntimeV2(rbFx);
  assertFailureEnvelope('rebuild', rb, 'rebuild with divergent builder');
  assert.ok(hasCode(rb, /E_ENGINE_UID_DIVERGENCE/), codesOf(rb).join(' | '));
});

check('T05.5 lone surrogates are rejected safely (no uncaught exception)', () => {
  const BAD = ['\uD800', '\uDC00', 'x\uD800y', '\uD83D'];
  BAD.forEach((bad) => {
    const lbl = JSON.stringify(bad);
    // Real P1 and real builder both refuse the identifier.
    assert.strictEqual(P1.deriveEngineUidList('center', [{ memberIndex: 0, memberId: 'm', slotIndex: 0, slotId: bad }]).ok, false, 'P1 accepted ' + lbl);
    assert.throws(() => PROP.buildEngineUid('center', 0, 'm', 0, bad), (e) => e && e.name === 'URIError');
    // Build from design data with a malformed centre slot / member / side id.
    let r;
    assert.doesNotThrow(() => { r = realBuild({ centerSlots: ['C0', bad] }).r; }, 'centre slot ' + lbl);
    assertFailureEnvelope('build', r, 'centre slot ' + lbl);
    assert.doesNotThrow(() => { r = realBuild({ leftSlots: [bad] }).r; }, 'side slot ' + lbl);
    assertFailureEnvelope('build', r, 'side slot ' + lbl);
    const memberFx = makeRealFixture({ centerId: 'cen' + bad });
    assert.doesNotThrow(() => { r = P2.buildAssemblyRuntimeV2(memberFx.input); }, 'centre member ' + lbl);
    assertFailureEnvelope('build', r, 'centre member ' + lbl);
    assert.doesNotThrow(() => { r = realBuild({ leftId: 'side' + bad }).r; }, 'side member ' + lbl);
    assertFailureEnvelope('build', r, 'side member ' + lbl);
    // Stored runtime carrying a malformed identifier: validators return, never throw.
    const rt = mustBuildReal().r.runtime;
    const t1 = cloneRuntime(rt); t1.centerBinding.engineSlotIds[1] = bad;
    const t2 = cloneRuntime(rt); t2.centerBinding.memberId = bad;
    const t3 = cloneRuntime(rt); t3.cores['side-left'].engines[0].id = bad;
    [t1, t2, t3].forEach((t, k) => {
      let v;
      assert.doesNotThrow(() => { v = P2.validateRuntime(t, { identity: P1 }); }, 'validate ' + k + ' ' + lbl);
      assert.strictEqual(v.ok, false);
      assert.ok(codesOf(v).every((e) => typeof e === 'string' && /^\[E_[A-Z_]+\]/.test(e)));
    });
    // The malformed identifier is reported, never normalised or replaced.
    assert.strictEqual(t1.centerBinding.engineSlotIds[1], bad);
  });
  // Observed centre body with a malformed engine id: centre validation returns.
  const { r } = mustBuildReal();
  const cb = { id: 'host-body-test', members: [{ id: 'center:member-1' }, { id: 'upper:member-2' }],
    engines: [{ id: 'C|core-slot' }, { id: '\uD800' }, { id: 'C 90' }] };
  let v;
  assert.doesNotThrow(() => { v = P2.validateCenterBinding({ runtime: r.runtime, expectedStamp: r.runtime.stamp, centerBody: cb, deps: { identity: P1 } }); });
  assert.strictEqual(v.ok, false);
});

check('T05.6 valid non-ASCII identifiers are accepted and agree across P1 and the real builder', () => {
  const memberId = 'cen-\u{1F680}';
  const slots = ['C-\u00E9', 'C-\u{1F680}', 'C-\u65E5\u672C', 'C \u00E9|%'];
  const { r } = mustBuildReal({
    centerId: memberId, centerSlots: slots, leftId: 'sid-\u00E9\u{1F680}', leftSlots: ['L-\u{1F680}'], rightId: 'r\u00FCck', rightSlots: ['R-\u00E9'],
  });
  same(r.runtime.centerBinding.engineSlotIds, slots);
  same(r.runtime.centerBinding.engineUids, p1UidList('center', memberId, slots));
  same(r.runtime.centerBinding.engineUids, propUidList('center', memberId, slots));
  assert.strictEqual(r.runtime.cores['side-left'].memberId, 'sid-\u00E9\u{1F680}');
  same(r.runtime.cores['side-left'].engines.map((e) => e.uid), propUidList('side-left', 'sid-\u00E9\u{1F680}', ['L-\u{1F680}']));
  same(r.runtime.cores['side-right'].engines.map((e) => e.uid), p1UidList('side-right', 'r\u00FCck', ['R-\u00E9']));
  const v = P2.validateRuntime(r.runtime, { identity: P1 });
  assert.strictEqual(v.ok, true, v.errors.join(' | '));
  // Composed vs decomposed forms are different identifiers (no normalisation).
  const composed = PROP.buildEngineUid('center', 0, 'm', 0, '\u00E9');
  const decomposed = PROP.buildEngineUid('center', 0, 'm', 0, 'e\u0301');
  assert.notStrictEqual(composed, decomposed);
});

// ============================================================================
// T06 — centre binding body-ID validation (validateCenterBinding)
// ============================================================================


// ============================================================================
function centerBodyFor(fx, runtime, withUids) {
  const c = runtime.centerBinding;
  return {
    id: c.bodyId,
    members: [{ id: c.memberId }, { id: fx.options.upperId }],
    engines: Array.from(c.engineSlotIds, (id, i) => (withUids ? { id, uid: c.engineUids[i] } : { id })),
  };
}
function centerCall(runtime, centerBody, ...stampArg) {
  // An explicitly passed undefined stamp must stay undefined (own property).
  return P2.validateCenterBinding({
    runtime, expectedStamp: stampArg.length ? stampArg[0] : runtime.stamp, centerBody, deps: { identity: P1 },
  });
}

check('T06.1 matching body id, members[0], engine count/order/slot ids succeeds (with and without own uids)', () => {
  const { fx, r } = mustBuildReal({ centerSlots: DELIMITER_SLOTS });
  const rt = r.runtime;
  const noUid = centerCall(rt, centerBodyFor(fx, rt, false));
  assert.strictEqual(noUid.ok, true, noUid.errors.join(' | '));
  same(noUid.errors, []);
  const withUid = centerCall(rt, centerBodyFor(fx, rt, true));
  assert.strictEqual(withUid.ok, true, withUid.errors.join(' | '));
  assert.deepStrictEqual(sortedKeys(noUid), ['errors', 'ok']);
  // Extra observed members beyond the bound one are not part of the check.
  const cb = centerBodyFor(fx, rt, false); cb.members.push({ id: 'additional' });
  assert.strictEqual(centerCall(rt, cb).ok, true);
  // The staged validator fixture validates against its staged centre body id.
  const staged = makeStagedValidatorFixture(rt);
  const sv = centerCall(staged, centerBodyFor(fx, staged, true));
  assert.strictEqual(sv.ok, true, sv.errors.join(' | '));
});

check('T06.2 body-id check is unconditional: wrong id fails with identical slots and uids', () => {
  const { fx, r } = mustBuildReal();
  const rt = r.runtime;
  ['other-body', 'discarded-center-booster', ' ', '', p1BodyId(17, 1, 'center'), rt.centerBinding.bodyId + ' '].forEach((badId) => {
    [false, true].forEach((withUids) => {
      const cb = centerBodyFor(fx, rt, withUids); cb.id = badId;
      const v = centerCall(rt, cb);
      assert.strictEqual(v.ok, false, 'wrong id ' + JSON.stringify(badId) + ' accepted');
      assert.ok(hasCode(v, /E_CENTER_BODY_MISMATCH/), JSON.stringify(badId) + ': ' + codesOf(v).join(' | '));
    });
  });
  [undefined, null, 5, {}].forEach((badId) => {
    const cb = centerBodyFor(fx, rt, true); cb.id = badId;
    const v = centerCall(rt, cb);
    assert.strictEqual(v.ok, false);
    assert.ok(hasCode(v, /E_CENTER_BODY_MISMATCH/), codesOf(v).join(' | '));
  });
  const noId = centerBodyFor(fx, rt, true); delete noId.id;
  const vn = centerCall(rt, noId);
  assert.strictEqual(vn.ok, false);
  assert.ok(hasCode(vn, /E_INPUT_SHAPE/), codesOf(vn).join(' | '));
});

check('T06.3 a staged runtime observed against the old upper-stack/host body fails', () => {
  const { fx, r } = mustBuildReal();
  const staged = makeStagedValidatorFixture(r.runtime);
  // The old host body: same members, same engine slots, same (correct) uids.
  const old = { id: r.runtime.originalHostBodyId, members: [{ id: staged.centerBinding.memberId }, { id: fx.options.upperId }],
    engines: Array.from(staged.centerBinding.engineSlotIds, (id, i) => ({ id, uid: staged.centerBinding.engineUids[i] })) };
  const v = centerCall(staged, old);
  assert.strictEqual(v.ok, false);
  assert.ok(hasCode(v, /E_CENTER_BODY_MISMATCH/), codesOf(v).join(' | '));
  // Conversely, the on-host runtime observed against a staged-looking id fails.
  const cb = centerBodyFor(fx, r.runtime, true); cb.id = staged.centerBinding.bodyId;
  const v2 = centerCall(r.runtime, cb);
  assert.strictEqual(v2.ok, false);
  assert.ok(hasCode(v2, /E_CENTER_BODY_MISMATCH/), codesOf(v2).join(' | '));
});

check('T06.4 wrong members[0].id, engine order, engine count and uid mismatches fail with stable codes', () => {
  const { fx, r } = mustBuildReal({ centerSlots: DELIMITER_SLOTS });
  const rt = r.runtime;
  const fresh = (withUids) => centerBodyFor(fx, rt, withUids);
  let cb = fresh(false); cb.members = [{ id: 'other-member' }, cb.members[1]];
  assert.ok(hasCode(centerCall(rt, cb), /E_CENTER_MEMBER_MISMATCH/));
  cb = fresh(false); cb.members = [cb.members[1], cb.members[0]];
  assert.ok(hasCode(centerCall(rt, cb), /E_CENTER_MEMBER_MISMATCH/));
  cb = fresh(false); cb.members = [];
  assert.ok(hasCode(centerCall(rt, cb), /E_CENTER_MEMBER_MISMATCH/));
  cb = fresh(false); cb.members = [{ name: 'no id' }];
  assert.ok(hasCode(centerCall(rt, cb), /E_CENTER_MEMBER_MISMATCH|E_[A-Z_]+/));
  cb = fresh(false); cb.members = 'not-an-array';
  assert.ok(hasCode(centerCall(rt, cb), /E_CENTER_MEMBER_MISMATCH/));
  [[0, 1], [2, 4], [4, 5]].forEach(([a, b]) => {
    cb = fresh(true); [cb.engines[a], cb.engines[b]] = [cb.engines[b], cb.engines[a]];
    const v = centerCall(rt, cb);
    assert.strictEqual(v.ok, false, 'swap ' + a + '/' + b);
    assert.ok(hasCode(v, /E_CENTER_ENGINE_MISMATCH/), codesOf(v).join(' | '));
  });
  cb = fresh(false); cb.engines = cb.engines.slice(0, -1);
  assert.ok(hasCode(centerCall(rt, cb), /E_CENTER_ENGINE_MISMATCH/));
  cb = fresh(false); cb.engines = cb.engines.concat([{ id: 'extra' }]);
  assert.ok(hasCode(centerCall(rt, cb), /E_CENTER_ENGINE_MISMATCH/));
  cb = fresh(false); cb.engines = [];
  assert.ok(hasCode(centerCall(rt, cb), /E_CENTER_ENGINE_MISMATCH/));
  cb = fresh(false); cb.engines[1] = { id: 'E999' };
  assert.ok(hasCode(centerCall(rt, cb), /E_CENTER_ENGINE_MISMATCH/));
  cb = fresh(false); cb.engines[2] = 'E 90';
  assert.ok(hasCode(centerCall(rt, cb), /E_CENTER_ENGINE_MISMATCH/));
  // Own uid that differs from the expected uid.
  const genuine = Array.from(rt.centerBinding.engineUids);
  [['fabricated', () => 'fabricated'], ['another engine uid', (u, i) => genuine[(i + 1) % genuine.length]],
    ['case changed', (u) => u.toUpperCase()], ['blank', () => ''], ['non-string', () => 5], ['null', () => null]].forEach(([label, alter]) => {
    genuine.forEach((u, i) => {
      cb = fresh(true); cb.engines[i] = { id: cb.engines[i].id, uid: alter(u, i) };
      const v = centerCall(rt, cb);
      assert.strictEqual(v.ok, false, label + ' at ' + i + ' accepted');
      assert.ok(hasCode(v, /E_CENTER_UID_MISMATCH/), label + ': ' + codesOf(v).join(' | '));
    });
  });
  // A single mismatching engine among otherwise matching ones is enough.
  cb = fresh(true); cb.engines[3].uid = 'x';
  assert.strictEqual(centerCall(rt, cb).ok, false);
  // Non-object observed body / missing arrays.
  [null, undefined, 'body', 7, []].forEach((bad) => {
    const v = centerCall(rt, bad);
    assertFailureEnvelope('center', v, 'observed body ' + String(bad));
  });
  cb = fresh(false); delete cb.engines;
  assert.ok(hasCode(centerCall(rt, cb), /E_INPUT_SHAPE/));
  cb = fresh(false); delete cb.members;
  assert.ok(hasCode(centerCall(rt, cb), /E_INPUT_SHAPE/));
});

check('T06.5 observed engines without an own uid are accepted; accessor uids are rejected unread', () => {
  const { fx, r } = mustBuildReal();
  const rt = r.runtime;
  const cb = centerBodyFor(fx, rt, false);
  cb.engines.forEach((e) => assert.strictEqual(hasOwn(e, 'uid'), false));
  assert.strictEqual(centerCall(rt, cb).ok, true);
  // Inherited uid is not an own property: ignored (treated as absent), not trusted.
  const proto = Object.assign(Object.create(null), { uid: 'inherited-wrong' });
  const inh = centerBodyFor(fx, rt, false);
  inh.engines[0] = Object.assign(Object.create(proto), { id: rt.centerBinding.engineSlotIds[0] });
  const iv = centerCall(rt, inh);
  assert.strictEqual(iv.ok, true, 'inherited uid must not be consulted: ' + iv.errors.join(' | '));
  // Mixed: some engines carry the right uid, others none.
  const mixed = centerBodyFor(fx, rt, true); delete mixed.engines[1].uid;
  assert.strictEqual(centerCall(rt, mixed).ok, true);
  let reads = 0;
  const acc = centerBodyFor(fx, rt, false);
  Object.defineProperty(acc.engines[0], 'uid', { enumerable: true, get() { reads += 1; return rt.centerBinding.engineUids[0]; } });
  const av = centerCall(rt, acc);
  assert.strictEqual(av.ok, false);
  assert.ok(hasCode(av, /E_CENTER_UID_MISMATCH/), codesOf(av).join(' | '));
  assert.strictEqual(reads, 0, 'an observed uid accessor was executed');
});

check('T06.6 centre engine objects are not mutated, decorated or stored in the runtime', () => {
  const { fx, r } = mustBuildReal({ centerSlots: DELIMITER_SLOTS });
  const rt = r.runtime;
  const cb = centerBodyFor(fx, rt, false);
  cb.engines[1].uid = rt.centerBinding.engineUids[1];
  const descriptorsBefore = cb.engines.map((e) => ({ keys: Reflect.ownKeys(e), d: Object.getOwnPropertyDescriptors(e), frozen: Object.isFrozen(e) }));
  const bodyKeysBefore = Reflect.ownKeys(cb);
  const membersBefore = norm(cb.members);
  const runtimeBefore = norm(rt);
  const v = centerCall(rt, cb);
  assert.strictEqual(v.ok, true, v.errors.join(' | '));
  cb.engines.forEach((e, i) => {
    assert.deepStrictEqual(Reflect.ownKeys(e), descriptorsBefore[i].keys, 'own keys changed on engine ' + i);
    assert.deepStrictEqual(Object.getOwnPropertyDescriptors(e), descriptorsBefore[i].d, 'descriptors changed on engine ' + i);
    assert.strictEqual(Object.isFrozen(e), descriptorsBefore[i].frozen);
  });
  assert.deepStrictEqual(Reflect.ownKeys(cb), bodyKeysBefore);
  same(cb.members, membersBefore);
  assert.strictEqual(hasOwn(cb.engines[0], 'uid'), false, 'uid was written onto an engine without one');
  same(rt, runtimeBefore, 'validateCenterBinding changed the runtime');
  // Fully frozen observation is fine (nothing is written to it).
  const frozenCb = deepFreezeOuter(centerBodyFor(fx, rt, true));
  assert.strictEqual(centerCall(rt, frozenCb).ok, true);
  // The runtime stores identity strings only: no observed object, no engine data.
  const observedObjects = new Set([cb, cb.members, cb.engines].concat(cb.members, cb.engines));
  (function walk(val, where) {
    if (val === null || typeof val !== 'object') return;
    assert.ok(!observedObjects.has(val), 'runtime stores an observed object at ' + where);
    Reflect.ownKeys(val).forEach((k) => walk(val[k], where + '.' + String(k)));
  })(rt, 'runtime');
  // Documented centre binding fields only, all plain identity data.
  const binding = rt.centerBinding;
  assert.deepStrictEqual(Reflect.ownKeys(binding).map(String).sort(), [
    'bodyId', 'coreInstanceId', 'engineSlotIds', 'engineUids', 'memberId', 'memberIndex', 'phase', 'tankKey']);
  assert.ok(binding.engineSlotIds.every((s) => typeof s === 'string'));
  assert.ok(binding.engineUids.every((s) => typeof s === 'string'));
  assert.strictEqual(Object.isFrozen(binding), true);
  assert.strictEqual(Object.isFrozen(binding.engineSlotIds), true);
  assert.strictEqual(Object.isFrozen(binding.engineUids), true);
  // The same centre engine objects are re-observable after a rebuild: still untouched.
  const rb = P2.rebuildAssemblyRuntimeV2(fx.makeRebuildInput(rt));
  assert.strictEqual(rb.ok, true, rb.errors.join(' | '));
  cb.engines.forEach((e, i) => assert.deepStrictEqual(Object.getOwnPropertyDescriptors(e), descriptorsBefore[i].d));
});

check('T06.7 stale, future, epoch-mismatched or invalid expected stamps reject per the P1 status mapping', () => {
  const { fx, r } = mustBuildReal({ stamp: { epoch: 17, generation: 3, revision: 1 } });
  const rt = r.runtime;
  const cb = () => centerBodyFor(fx, rt, true);
  const good = centerCall(rt, cb(), { epoch: 17, generation: 3, revision: 1 });
  assert.strictEqual(good.ok, true, good.errors.join(' | '));
  [
    [{ epoch: 18, generation: 3, revision: 1 }, /E_STAMP_EPOCH_MISMATCH/],
    [{ epoch: 17, generation: 4, revision: 1 }, /E_STAMP_STALE_GENERATION/],
    [{ epoch: 17, generation: 2, revision: 1 }, /E_STAMP_FUTURE_GENERATION/],
    [{ epoch: 17, generation: 3, revision: 2 }, /E_STAMP_STALE_REVISION/],
  ].forEach(([expected, re]) => {
    const v = centerCall(rt, cb(), expected);
    assert.strictEqual(v.ok, false);
    assert.ok(hasCode(v, re), JSON.stringify(expected) + ': ' + codesOf(v).join(' | '));
  });
  // Future revision: runtime at revision 2 (structural rebuild) checked against revision 1.
  const base = mustBuildReal();
  const advanced = P2.rebuildAssemblyRuntimeV2(base.fx.makeRebuildInput(base.r.runtime, { options: { leftEngineType: 'leftV2' } }));
  assert.strictEqual(advanced.ok, true, advanced.errors.join(' | '));
  const fv = centerCall(advanced.runtime, centerBodyFor(base.fx, advanced.runtime, true), { epoch: 17, generation: 1, revision: 1 });
  assert.strictEqual(fv.ok, false);
  assert.ok(hasCode(fv, /E_STAMP_FUTURE_REVISION/), codesOf(fv).join(' | '));
  // Invalid expected stamps are E_STAMP_INVALID (or a closed-key error), never accepted.
  [
    { epoch: 0, generation: 3, revision: 1 }, { epoch: 17, generation: 3 }, { epoch: 17, generation: 1.5, revision: 1 },
    { epoch: 17, generation: MAX_U32 + 1, revision: 1 }, null, undefined, 'stamp', [17, 3, 1],
    { epoch: 17, generation: 3, revision: 1, extra: 1 },
  ].forEach((bad) => {
    let v;
    assert.doesNotThrow(() => { v = centerCall(rt, cb(), bad); });
    assert.strictEqual(v.ok, false, 'invalid expected stamp accepted: ' + JSON.stringify(bad));
    assert.ok(hasCode(v, /E_STAMP_INVALID|E_MISSING_KEY|E_UNEXPECTED_KEY|E_INPUT_SHAPE/), JSON.stringify(bad) + ': ' + codesOf(v).join(' | '));
  });
  // Accessor expected stamp is rejected without running the getter.
  let reads = 0;
  const acc = { epoch: 17, generation: 3 };
  Object.defineProperty(acc, 'revision', { enumerable: true, get() { reads += 1; return 1; } });
  assert.strictEqual(centerCall(rt, cb(), acc).ok, false);
  assert.strictEqual(reads, 0);
});

check('T06.8 validateCenterBinding rejects invalid runtimes and dependencies with the documented envelope', () => {
  const { fx, r } = mustBuildReal();
  const rt = r.runtime;
  const body = centerBodyFor(fx, rt, true);
  const tampered = cloneRuntime(rt); tampered.centerBinding.engineUids[0] = 'fabricated';
  const tv = centerCall(tampered, body);
  assertFailureEnvelope('center', tv, 'tampered runtime');
  const noDeps = P2.validateCenterBinding({ runtime: rt, expectedStamp: rt.stamp, centerBody: body });
  assertFailureEnvelope('center', noDeps, 'missing deps');
  assert.ok(hasCode(noDeps, /E_DEP_MISSING/));
  const badInput = P2.validateCenterBinding(null);
  assertFailureEnvelope('center', badInput, 'null input');
  assert.ok(hasCode(badInput, /E_INPUT_SHAPE/));
  const throwing = P2.validateCenterBinding({ runtime: rt, expectedStamp: rt.stamp, centerBody: body,
    deps: { identity: identityCopy({ validateExternalBodyId() { throw new Error('boom'); } }) } });
  assertFailureEnvelope('center', throwing, 'throwing identity');
  assert.ok(hasCode(throwing, /E_DEP_THREW/));
});

// BATCH 3 — T07..T13 (side ownership, detached schema and rebuild boundary)
// P2 exposes no detach/remap operations. Lifecycle-shape tests below construct
// validator fixtures only; they do not claim to execute a physical transition.
// ============================================================================
function detachedRecordFrom(attached, coreId, stamp) {
  const id = p1BodyId(stamp.epoch, stamp.generation, coreId);
  return {
    coreInstanceId: attached.coreInstanceId,
    slotId: attached.slotId,
    lifecycle: 'detached',
    recordId: attached.recordId,
    memberId: attached.memberId,
    memberIndex: attached.memberIndex,
    tankKey: attached.tankKey,
    bodyId: id,
  };
}
function mixedLifecycleFixture(runtime, detachedCoreIds) {
  const t = cloneRuntime(runtime);
  detachedCoreIds.forEach((coreId) => {
    t.cores[coreId] = detachedRecordFrom(runtime.cores[coreId], coreId, runtime.stamp);
  });
  return t;
}

// ============================================================================
// T07 — both sides attached and carrier derivation
// ============================================================================
check('T07.1 attached side records have exact closed schemas, explicit fuel and positive capacity', () => {
  const { r } = mustBuildReal();
  const rt = r.runtime;
  const expectedKeys = [
    'capacityKg', 'coreInstanceId', 'engines', 'fuelKg', 'lifecycle',
    'memberId', 'memberIndex', 'recordId', 'slotId', 'tankKey',
  ].sort();
  SIDE_IDS_FOR_FIXTURE.forEach((coreId) => {
    const side = rt.cores[coreId];
    assert.deepStrictEqual(sortedKeys(side), expectedKeys, coreId + ' exact attached key set');
    assert.strictEqual(side.lifecycle, 'attached');
    assert.ok(Number.isFinite(side.capacityKg) && side.capacityKg > 0);
    assert.ok(Number.isFinite(side.fuelKg) && side.fuelKg >= 0 && side.fuelKg <= side.capacityKg);
    assert.ok(Array.isArray(side.engines) && side.engines.length > 0);
    side.engines.forEach((engine) => {
      assert.strictEqual(typeof engine.uid, 'string');
      assert.ok(engine.uid.length > 0);
    });
  });
  assert.strictEqual(rt.cores['side-left'].fuelKg, 1200);
  assert.strictEqual(rt.cores['side-right'].fuelKg, 1300);
});

check('T07.2 both attached sides make the centre body the derived carrier; no carrier is stored', () => {
  const { r } = mustBuildReal();
  const rt = r.runtime;
  const carrier = P2.getCarrierBodyId(rt, { identity: P1 });
  assert.strictEqual(carrier.ok, true, carrier.errors.join(' | '));
  assert.strictEqual(carrier.value, rt.centerBinding.bodyId);
  assert.strictEqual(carrier.value, rt.originalHostBodyId);
  assert.strictEqual(hasOwn(rt, 'carrierBodyId'), false);
  const descriptor = P2.deriveLayoutDescriptor(rt, { identity: P1 });
  assert.strictEqual(descriptor.ok, true, descriptor.errors.join(' | '));
  assert.strictEqual(descriptor.value.carrierBodyId, carrier.value);
  assert.strictEqual(Object.isFrozen(descriptor.value), true);
});

// ============================================================================
// T08 — left/right ownership independence (no actual transition API)
// ============================================================================
check('T08.1 mutating left-side fuel and engine state cannot affect right side or centre body', () => {
  const { fx, r } = mustBuildReal();
  const rt = r.runtime;
  const left = rt.cores['side-left'];
  const right = rt.cores['side-right'];
  const rightBefore = norm(structuredClone(right));
  const centreBefore = norm(structuredClone(fx.input.hostBody));
  assert.notStrictEqual(left, right);
  assert.notStrictEqual(left.engines, right.engines);
  left.fuelKg -= 17;
  left.engines[0].massFlowRate = 23.5;
  left.engines[0].gimbalDeg = 2.25;
  same(right, rightBefore, 'right side changed after left mutation');
  same(fx.input.hostBody, centreBefore, 'centre body changed after side mutation');
  assert.strictEqual(left.fuelKg, 1183);
  assert.strictEqual(left.engines[0].massFlowRate, 23.5);
});

check('T08.2 validator accepts a one-detached/one-attached shape and retains the attached side as carrier', () => {
  const { r } = mustBuildReal();
  const t = mixedLifecycleFixture(r.runtime, ['side-left']);
  const v = P2.validateRuntime(t, { identity: P1 });
  assert.strictEqual(v.ok, true, v.errors.join(' | '));
  assert.deepStrictEqual(sortedKeys(t.cores['side-left']), [
    'bodyId', 'coreInstanceId', 'lifecycle', 'memberId', 'memberIndex', 'recordId', 'slotId', 'tankKey',
  ].sort());
  assert.strictEqual(t.cores['side-right'].lifecycle, 'attached');
  const c = P2.getCarrierBodyId(t, { identity: P1 });
  assert.strictEqual(c.ok, true, c.errors.join(' | '));
  assert.strictEqual(c.value, t.centerBinding.bodyId);
});

check('T08.3 when both sides are detached the derived carrier is null even before centre remap', () => {
  const { r } = mustBuildReal();
  const t = mixedLifecycleFixture(r.runtime, SIDE_IDS_FOR_FIXTURE);
  const v = P2.validateRuntime(t, { identity: P1 });
  assert.strictEqual(v.ok, true, v.errors.join(' | '));
  assert.strictEqual(t.centerBinding.phase, 'on-host');
  const c = P2.getCarrierBodyId(t, { identity: P1 });
  assert.strictEqual(c.ok, true, c.errors.join(' | '));
  assert.strictEqual(c.value, null);
});

// ============================================================================
// T09 — same Fleet record in both side slots
// ============================================================================
check('T09.1 the same Fleet record can populate both side slots without sharing engine objects', () => {
  const slots = ['E0', 'E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7', 'E8'];
  const fx = makeRealFixture({
    centerSlots: slots, leftSlots: slots, rightSlots: slots,
    leftId: 'shared-side-record', rightId: 'shared-side-record',
  });
  // One Fleet record intentionally services both assembly slots.
  fx.input.fleet = fx.input.fleet.filter((record, index) =>
    !(index === 3 && record.id === 'shared-side-record'));
  const built = P2.buildAssemblyRuntimeV2(fx.input);
  assert.strictEqual(built.ok, true, built.errors.join(' | '));
  const left = built.runtime.cores['side-left'];
  const right = built.runtime.cores['side-right'];
  assert.strictEqual(left.recordId, right.recordId);
  assert.strictEqual(left.memberId, right.memberId);
  assert.strictEqual(left.engines.length, 9);
  assert.strictEqual(right.engines.length, 9);
  assert.notStrictEqual(left.engines, right.engines);
  const leftObjects = new Set(left.engines);
  right.engines.forEach((engine) => assert.ok(!leftObjects.has(engine), 'engine object shared across left/right'));
});

check('T09.2 same-record triple-core UIDs are 27 distinct deterministic logical identities', () => {
  const slots = ['C', 'E0', 'E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7'];
  const opts = {
    centerSlots: slots, leftSlots: slots, rightSlots: slots,
    leftId: 'shared-side-record', rightId: 'shared-side-record',
  };
  const make = () => {
    const fx = makeRealFixture(opts);
    fx.input.fleet = fx.input.fleet.filter((record, index) =>
      !(index === 3 && record.id === 'shared-side-record'));
    return P2.buildAssemblyRuntimeV2(fx.input);
  };
  const a = make();
  const b = make();
  assert.strictEqual(a.ok, true, a.errors.join(' | '));
  assert.strictEqual(b.ok, true, b.errors.join(' | '));
  const collect = (runtime) => [].concat(
    Array.from(runtime.centerBinding.engineUids),
    ...SIDE_IDS_FOR_FIXTURE.map((coreId) => Array.from(runtime.cores[coreId].engines, (e) => e.uid)),
  );
  const uidsA = collect(a.runtime);
  const uidsB = collect(b.runtime);
  assert.strictEqual(uidsA.length, 27);
  assert.strictEqual(new Set(uidsA).size, 27);
  same(uidsA, uidsB, 'same design must produce deterministic UIDs');
  const leftId = P1.buildDetachedBodyId({ epoch: 17, generation: 1, coreId: 'side-left' });
  const rightId = P1.buildDetachedBodyId({ epoch: 17, generation: 1, coreId: 'side-right' });
  assert.strictEqual(leftId.ok, true);
  assert.strictEqual(rightId.ok, true);
  assert.notStrictEqual(leftId.value, rightId.value);
});

// ============================================================================
// T10 — detached representation (validator contract only; transition deferred)
// ============================================================================
check('T10.1 detached records have exact provenance-plus-body schema and are accepted by validateRuntime', () => {
  const { r } = mustBuildReal();
  const t = mixedLifecycleFixture(r.runtime, ['side-left']);
  const v = P2.validateRuntime(t, { identity: P1 });
  assert.strictEqual(v.ok, true, v.errors.join(' | '));
  const detached = t.cores['side-left'];
  assert.deepStrictEqual(sortedKeys(detached), [
    'bodyId', 'coreInstanceId', 'lifecycle', 'memberId', 'memberIndex', 'recordId', 'slotId', 'tankKey',
  ].sort());
  assert.strictEqual(detached.lifecycle, 'detached');
  assert.strictEqual(detached.recordId, r.runtime.cores['side-left'].recordId);
  assert.strictEqual(detached.memberId, r.runtime.cores['side-left'].memberId);
  assert.strictEqual(detached.bodyId, p1BodyId(17, 1, 'side-left'));
});

check('T10.2 detached body ids must match the runtime stamp and their logical core identity', () => {
  const { r } = mustBuildReal();
  const cases = [
    ['wrong core id', 'fh:e17:g1:side-right'],
    ['wrong generation', 'fh:e17:g2:side-left'],
    ['wrong epoch', 'fh:e18:g1:side-left'],
    ['discarded legacy id', 'discarded-shared-side-record'],
    ['ordinary body id', 'body-1234'],
  ];
  cases.forEach(([label, bodyId]) => {
    const t = mixedLifecycleFixture(r.runtime, ['side-left']);
    t.cores['side-left'].bodyId = bodyId;
    const v = P2.validateRuntime(t, { identity: P1 });
    assert.strictEqual(v.ok, false, label + ' accepted');
    assert.ok(hasCode(v, /E_BODY_ID_MISMATCH|E_BODY_ID_INVALID/), label + ': ' + codesOf(v).join(' | '));
  });
});

// ============================================================================
// T11 — detached forbidden payload and closed schema
// ============================================================================
check('T11.1 every known physical payload is rejected on a detached record', () => {
  const { r } = mustBuildReal();
  const forbidden = [
    'engines', 'engineUids', 'fuelKg', 'capacityKg', 'memberFuel', 'fuelMass',
    'slosh', 'pwmClocks', 'legs', 'gridFins', 'chute', 'recovery', 'attached',
  ];
  forbidden.forEach((key) => {
    const t = mixedLifecycleFixture(r.runtime, ['side-left']);
    t.cores['side-left'][key] = key === 'engines' ? [] : 0;
    const v = P2.validateRuntime(t, { identity: P1 });
    assert.strictEqual(v.ok, false, key + ' was accepted on detached side');
    const specificallyClassified = ['engines', 'engineUids', 'fuelKg', 'capacityKg', 'attached'].includes(key);
    assert.ok(hasCode(v, specificallyClassified ? /E_DETACHED_PAYLOAD/ : /E_UNEXPECTED_KEY/),
      key + ': ' + codesOf(v).join(' | '));
  });
});

check('T11.2 unknown detached keys and attached/detached mixed ownership are rejected', () => {
  const { r } = mustBuildReal();
  const unknown = mixedLifecycleFixture(r.runtime, ['side-left']);
  unknown.cores['side-left'].mysteryPayload = true;
  let v = P2.validateRuntime(unknown, { identity: P1 });
  assert.strictEqual(v.ok, false);
  assert.ok(hasCode(v, /E_UNEXPECTED_KEY/));

  const attachedWithBody = cloneRuntime(r.runtime);
  attachedWithBody.cores['side-left'].bodyId = p1BodyId(17, 1, 'side-left');
  v = P2.validateRuntime(attachedWithBody, { identity: P1 });
  assert.strictEqual(v.ok, false);
  assert.ok(hasCode(v, /E_UNEXPECTED_KEY/));

  const detachedWithoutBody = mixedLifecycleFixture(r.runtime, ['side-left']);
  delete detachedWithoutBody.cores['side-left'].bodyId;
  v = P2.validateRuntime(detachedWithoutBody, { identity: P1 });
  assert.strictEqual(v.ok, false);
  assert.ok(hasCode(v, /E_MISSING_KEY/));
});

check('T11.3 centre and root schemas reject duplicated physical ownership and derived carrier fields', () => {
  const { r } = mustBuildReal();
  const cases = [
    ['centre engines', (t) => { t.centerBinding.engines = []; }],
    ['root carrierBodyId', (t) => { t.carrierBodyId = t.centerBinding.bodyId; }],
    ['root legacy hostBodyId', (t) => { t.hostBodyId = t.originalHostBodyId; }],
    ['root legacy runtimeGeneration', (t) => { t.runtimeGeneration = 1; }],
  ];
  cases.forEach(([label, mutate]) => {
    const t = cloneRuntime(r.runtime);
    mutate(t);
    const v = P2.validateRuntime(t, { identity: P1 });
    assert.strictEqual(v.ok, false, label + ' unexpectedly accepted');
    assert.ok(hasCode(v, /E_UNEXPECTED_KEY/), label + ': ' + codesOf(v).join(' | '));
  });
});

// ============================================================================
// T12–T13 — explicit P2 rebuild restriction; no reattachment surface
// ============================================================================
check('T12.1 rebuild rejects any detached side before reading design or propulsion dependencies', () => {
  const { fx, r } = mustBuildReal();
  const t = mixedLifecycleFixture(r.runtime, ['side-left']);
  let getterReads = 0;
  let builderCalls = 0;
  const base = fx.makeRebuildInput(t);
  const guardedDeps = Object.assign({}, base.deps, {
    assemblyPropulsion: {
      buildAssemblyPropulsionModel() { builderCalls += 1; throw new Error('must not build'); },
      buildEngineUid: PROP.buildEngineUid,
    },
  });
  const guardedInput = Object.assign({}, base, { deps: guardedDeps });
  Object.defineProperty(guardedInput, 'assembly', {
    enumerable: true, configurable: true,
    get() { getterReads += 1; throw new Error('design must not be read'); },
  });
  const before = norm(structuredClone(t));
  const rb = P2.rebuildAssemblyRuntimeV2(guardedInput);
  assert.strictEqual(rb.ok, false);
  assert.ok(hasCode(rb, /E_REBUILD_LIFECYCLE/), codesOf(rb).join(' | '));
  assert.strictEqual(getterReads, 0, 'design input was inspected before lifecycle gate');
  assert.strictEqual(builderCalls, 0, 'propulsion builder ran before lifecycle gate');
  same(t, before, 'failed rebuild mutated predecessor');
});

check('T12.2 rebuild accepts only both-attached inputs and preserves the same stamp on an unchanged layout', () => {
  const { fx, r } = mustBuildReal();
  const rb = P2.rebuildAssemblyRuntimeV2(fx.makeRebuildInput(r.runtime));
  assert.strictEqual(rb.ok, true, rb.errors.join(' | '));
  assert.strictEqual(rb.changed, false);
  assert.strictEqual(rb.revisionAdvanced, false);
  same(rb.runtime.stamp, r.runtime.stamp);
  assert.strictEqual(rb.runtime.cores['side-left'].lifecycle, 'attached');
  assert.strictEqual(rb.runtime.cores['side-right'].lifecycle, 'attached');
});

check('T13.1 P2 has no path to reattach a detached core or mutate its lifecycle through rebuild', () => {
  const keys = Reflect.ownKeys(P2).map(String);
  assert.ok(!keys.some((k) => /attach|detach|remap|transition/i.test(k)), keys.join(', '));
  const { fx, r } = mustBuildReal();
  const detached = mixedLifecycleFixture(r.runtime, ['side-left']);
  const before = norm(structuredClone(detached));
  const rb = P2.rebuildAssemblyRuntimeV2(fx.makeRebuildInput(detached));
  assert.strictEqual(rb.ok, false);
  assert.ok(hasCode(rb, /E_REBUILD_LIFECYCLE/));
  same(detached, before, 'rebuild changed detached lifecycle');
  assert.strictEqual(detached.cores['side-left'].lifecycle, 'detached');
});

// ============================================================================
// ADD T14+ GROUPS ABOVE THIS LINE (keep finish() last).

// ============================================================================
// BATCH 4 — T14..T16 (UID reconciliation, engine capability, per-core fuel)
// ============================================================================
function reconcileEngine(uid, overrides) {
  const engine = {
    uid,
    id: 'shared-slot-id',
    coreInstanceId: 'side-left',
    tankKey: 'side-left:0',
    memberId: 'left-member',
    memberIndex: 0,
    gimbal: true,
    gimbalMaxDeg: 8,
    maxMassFlowRate: 100,
    massFlowRate: 10,
    targetMassFlowRate: 20,
    gimbalDeg: 2,
    gimbalRateActDegS: 0.5,
    targetGimbalDeg: -3,
    targetGimbalRateDegS: NaN,
    targetGimbalAccelDegS2: NaN,
    currentF: 30000,
    builderOnly: 'old',
  };
  return Object.assign(engine, overrides || {});
}
function reconcileCall(oldEngines, newEngines, identity) {
  return P2.reconcileSideCoreEngines({
    oldEngines, newEngines, deps: { identity: identity || P1 },
  });
}

// ============================================================================
// T14 — UID reconciliation and the eight preserved state fields
// ============================================================================
check('T14.1 all eight hot engine fields are preserved by UID, including NaN sentinels', () => {
  const uid = 'side-left|m0|left-member|s0|engine-a';
  const oldEngine = reconcileEngine(uid);
  const newEngine = reconcileEngine(uid, {
    massFlowRate: 0, targetMassFlowRate: 0, gimbalDeg: 0, gimbalRateActDegS: 0,
    targetGimbalDeg: 0, targetGimbalRateDegS: 0, targetGimbalAccelDegS2: 0,
    currentF: 0, builderOnly: 'new-default',
  });
  const result = reconcileCall([oldEngine], [newEngine]);
  assert.strictEqual(result.ok, true, result.errors.join(' | '));
  const copy = result.engines[0];
  P2.PRESERVED_ENGINE_STATE_FIELDS.forEach((field) => {
    assert.ok(Object.is(copy[field], oldEngine[field]), field + ' was not carried from old engine');
  });
  assert.strictEqual(copy.builderOnly, 'new-default', 'non-hot builder field should keep the new default');
  assert.notStrictEqual(copy, oldEngine);
  assert.notStrictEqual(copy, newEngine);
  assert.deepStrictEqual(Array.from(result.preservedUids), [uid]);
  assert.deepStrictEqual(Array.from(result.newUids), []);
  assert.deepStrictEqual(Array.from(result.droppedUids), []);
});

check('T14.2 repeated slot IDs never transfer state across different UIDs', () => {
  const oldA = reconcileEngine('uid-a', { id: 'same-slot', massFlowRate: 11, currentF: 111 });
  const oldB = reconcileEngine('uid-b', { id: 'same-slot', massFlowRate: 22, currentF: 222 });
  const newB = reconcileEngine('uid-b', { id: 'same-slot', massFlowRate: 0, currentF: 0 });
  const newA = reconcileEngine('uid-a', { id: 'same-slot', massFlowRate: 0, currentF: 0 });
  const result = reconcileCall([oldA, oldB], [newB, newA]);
  assert.strictEqual(result.ok, true, result.errors.join(' | '));
  assert.deepStrictEqual(Array.from(result.preservedUids), ['uid-b', 'uid-a']);
  assert.strictEqual(result.engines[0].massFlowRate, 22);
  assert.strictEqual(result.engines[0].currentF, 222);
  assert.strictEqual(result.engines[1].massFlowRate, 11);
  assert.strictEqual(result.engines[1].currentF, 111);
});

check('T14.3 new UIDs retain builder defaults and dropped UIDs are reported deterministically', () => {
  const oldA = reconcileEngine('uid-a', { massFlowRate: 14 });
  const oldDropped = reconcileEngine('uid-dropped');
  const newA = reconcileEngine('uid-a', { massFlowRate: 0 });
  const newFresh = reconcileEngine('uid-new', { massFlowRate: 7, builderOnly: 'fresh' });
  const result = reconcileCall([oldA, oldDropped], [newFresh, newA]);
  assert.strictEqual(result.ok, true, result.errors.join(' | '));
  assert.deepStrictEqual(Array.from(result.preservedUids), ['uid-a']);
  assert.deepStrictEqual(Array.from(result.newUids), ['uid-new']);
  assert.deepStrictEqual(Array.from(result.droppedUids), ['uid-dropped']);
  assert.strictEqual(result.engines[0].massFlowRate, 7, 'new UID should retain builder hot default');
  assert.strictEqual(result.engines[1].massFlowRate, 14, 'preserved UID should receive old state');
});

check('T14.4 each preserved field rejects a malformed old value with E_ENGINE_STATE_INVALID', () => {
  const invalids = {
    massFlowRate: -1,
    targetMassFlowRate: -1,
    gimbalDeg: 'not-a-number',
    gimbalRateActDegS: Infinity,
    targetGimbalDeg: null,
    targetGimbalRateDegS: 'not-NaN-or-finite',
    targetGimbalAccelDegS2: -Infinity,
    currentF: 'NaN',
  };
  Object.entries(invalids).forEach(([field, value]) => {
    const oldEngine = reconcileEngine('uid-invalid', { [field]: value });
    const newEngine = reconcileEngine('uid-invalid');
    const result = reconcileCall([oldEngine], [newEngine]);
    assert.strictEqual(result.ok, false, field + ' invalid value accepted');
    assert.ok(hasCode(result, /E_ENGINE_STATE_INVALID/), field + ': ' + codesOf(result).join(' | '));
    assert.deepStrictEqual(Array.from(result.engines), [], field + ' failure must not leak partial engines');
  });
});

check('T14.5 missing, duplicate, reserved and accessor UIDs fail closed without executing getters', () => {
  const newValid = reconcileEngine('uid-valid');
  const missing = reconcileEngine('uid-unused'); delete missing.uid;
  let r = reconcileCall([missing], [newValid]);
  assert.strictEqual(r.ok, false); assert.ok(hasCode(r, /E_ENGINE_UID/));
  r = reconcileCall([reconcileEngine('uid-dup'), reconcileEngine('uid-dup')], [newValid]);
  assert.strictEqual(r.ok, false); assert.ok(hasCode(r, /E_ENGINE_UID_DUPLICATE/));
  r = reconcileCall([reconcileEngine('__proto__')], [newValid]);
  assert.strictEqual(r.ok, false); assert.ok(hasCode(r, /E_ENGINE_UID/));
  let reads = 0;
  const accessor = reconcileEngine('uid-accessor');
  Object.defineProperty(accessor, 'uid', { enumerable: true, configurable: true, get() { reads += 1; return 'uid-accessor'; } });
  r = reconcileCall([accessor], [newValid]);
  assert.strictEqual(r.ok, false); assert.ok(hasCode(r, /E_ENGINE_UID/));
  assert.strictEqual(reads, 0, 'UID accessor must not execute');
});

check('T14.6 successful reconcile snapshots inputs and returns fresh mutable engine copies', () => {
  const oldEngine = reconcileEngine('uid-snapshot');
  const newEngine = reconcileEngine('uid-snapshot', { builderOnly: 'candidate' });
  const oldBefore = norm(structuredClone(oldEngine));
  const newBefore = norm(structuredClone(newEngine));
  const result = reconcileCall([oldEngine], [newEngine]);
  assert.strictEqual(result.ok, true, result.errors.join(' | '));
  same(oldEngine, oldBefore);
  same(newEngine, newBefore);
  assert.notStrictEqual(result.engines[0], oldEngine);
  assert.notStrictEqual(result.engines[0], newEngine);
  assert.strictEqual(Object.isFrozen(result.engines), false);
  assert.strictEqual(Object.isFrozen(result.engines[0]), false);
  assert.strictEqual(Object.isFrozen(result.preservedUids), true);
});

check('T14.7 unsafe P1 UID rejection is translated to E_ENGINE_UID in runtime validation and builder packs', () => {
  const { r } = mustBuildReal();
  const tampered = cloneRuntime(r.runtime);
  tampered.cores['side-left'].engines[0].uid = '__proto__';
  const validation = P2.validateRuntime(tampered, { identity: P1 });
  assert.strictEqual(validation.ok, false);
  assert.ok(hasCode(validation, /E_ENGINE_UID/), codesOf(validation).join(' | '));

  const fx = makeRealFixture();
  const original = fx.input.deps.assemblyPropulsion.buildAssemblyPropulsionModel;
  fx.input.deps = Object.assign({}, fx.input.deps, {
    assemblyPropulsion: Object.assign({}, PROP, {
      buildAssemblyPropulsionModel(input) {
        const result = original(input);
        const left = result.packs.find((pack) => pack.coreInstanceId === 'side-left');
        left.engines[0].uid = '__proto__';
        return result;
      },
    }),
  });
  const built = P2.buildAssemblyRuntimeV2(fx.input);
  assert.strictEqual(built.ok, false);
  assert.ok(hasCode(built, /E_ENGINE_UID/), codesOf(built).join(' | '));
  assert.strictEqual(built.runtime, null);
});

// ============================================================================
// T15 — hardware capability and gimbal compatibility
// ============================================================================
check('T15.1 gimballed-to-fixed accepts only neutral actuator state and NaN command sentinels', () => {
  const uid = 'uid-fixed-transition';
  const neutralOld = reconcileEngine(uid, {
    gimbal: true, gimbalMaxDeg: 8, gimbalDeg: 0, targetGimbalDeg: 0,
    gimbalRateActDegS: 0, targetGimbalRateDegS: NaN, targetGimbalAccelDegS2: NaN,
  });
  const fixedNew = reconcileEngine(uid, { gimbal: false, gimbalMaxDeg: 0 });
  let r = reconcileCall([neutralOld], [fixedNew]);
  assert.strictEqual(r.ok, true, r.errors.join(' | '));
  const activeOld = reconcileEngine(uid, { gimbalDeg: 1 });
  r = reconcileCall([activeOld], [fixedNew]);
  assert.strictEqual(r.ok, false);
  assert.ok(hasCode(r, /E_ENGINE_STATE_INVALID/));
});

check('T15.2 newly gimballed hardware requires a finite non-negative gimbal limit', () => {
  const uid = 'uid-new-gimbal';
  const oldEngine = reconcileEngine(uid, { gimbal: false, gimbalMaxDeg: 0 });
  const invalidLimits = [undefined, -1, NaN, Infinity, '8', null];
  invalidLimits.forEach((limit) => {
    const next = reconcileEngine(uid, { gimbal: true, gimbalMaxDeg: limit });
    if (limit === undefined) delete next.gimbalMaxDeg;
    const r = reconcileCall([oldEngine], [next]);
    assert.strictEqual(r.ok, false, 'invalid limit ' + String(limit) + ' accepted');
    assert.ok(hasCode(r, /E_ENGINE_STATE_INVALID/), String(limit) + ': ' + codesOf(r).join(' | '));
  });
});

check('T15.3 preserved gimbal angles at the exact new limit pass, while beyond-limit values reject', () => {
  const uid = 'uid-gimbal-boundary';
  const atBoundary = reconcileEngine(uid, { gimbalDeg: 8, targetGimbalDeg: -8 });
  const nextAtBoundary = reconcileEngine(uid, { gimbal: true, gimbalMaxDeg: 8 });
  let r = reconcileCall([atBoundary], [nextAtBoundary]);
  assert.strictEqual(r.ok, true, r.errors.join(' | '));
  const beyond = reconcileEngine(uid, { gimbalDeg: 8.000001 });
  r = reconcileCall([beyond], [nextAtBoundary]);
  assert.strictEqual(r.ok, false);
  assert.ok(hasCode(r, /E_ENGINE_STATE_INVALID/));
});

check('T15.4 carried mass flow cannot exceed the new engine maximum', () => {
  const uid = 'uid-flow-limit';
  const oldEngine = reconcileEngine(uid, { massFlowRate: 100, targetMassFlowRate: 95 });
  const next = reconcileEngine(uid, { maxMassFlowRate: 99 });
  const r = reconcileCall([oldEngine], [next]);
  assert.strictEqual(r.ok, false);
  assert.ok(hasCode(r, /E_ENGINE_STATE_INVALID/));
});

// ============================================================================
// T16 — per-core fuel and capacity
// ============================================================================
check('T16.1 initial build requires exactly two explicit per-core fuel values', () => {
  const cases = [
    ['missing left', { 'side-right:0': 100 }],
    ['missing right', { 'side-left:0': 100 }],
    ['negative', { 'side-left:0': -1, 'side-right:0': 100 }],
    ['NaN', { 'side-left:0': NaN, 'side-right:0': 100 }],
    ['infinite', { 'side-left:0': Infinity, 'side-right:0': 100 }],
    ['string', { 'side-left:0': '100', 'side-right:0': 100 }],
    ['extra key', { 'side-left:0': 100, 'side-right:0': 100, 'center:0': 1 }],
  ];
  cases.forEach(([label, fuel]) => {
    const fx = makeRealFixture();
    fx.input.sideFuelKg = fuel;
    const result = P2.buildAssemblyRuntimeV2(fx.input);
    assert.strictEqual(result.ok, false, label + ' fuel accepted');
    assert.ok(hasCode(result, /E_FUEL_INVALID/), label + ': ' + codesOf(result).join(' | '));
    assert.strictEqual(result.runtime, null);
  });
});

check('T16.2 fuel above either side capacity rejects without clamping or redistribution', () => {
  const fx = makeRealFixture();
  fx.input.sideFuelKg['side-left:0'] = 5000.0001;
  const result = P2.buildAssemblyRuntimeV2(fx.input);
  assert.strictEqual(result.ok, false);
  assert.ok(hasCode(result, /E_FUEL_EXCEEDS_CAPACITY/));
  assert.strictEqual(result.runtime, null);
  assert.strictEqual(fx.input.sideFuelKg['side-left:0'], 5000.0001, 'input fuel changed');
});

check('T16.3 each side carries its own fuel and the centre binding owns no fuel or capacity', () => {
  const { r } = mustBuildReal();
  const rt = r.runtime;
  assert.strictEqual(rt.cores['side-left'].fuelKg, 1200);
  assert.strictEqual(rt.cores['side-right'].fuelKg, 1300);
  assert.notStrictEqual(rt.cores['side-left'].fuelKg, rt.cores['side-right'].fuelKg);
  ['fuelKg', 'capacityKg', 'memberFuel', 'fuelMass'].forEach((key) => {
    assert.strictEqual(hasOwn(rt.centerBinding, key), false, 'centre binding unexpectedly owns ' + key);
  });
});

check('T16.4 rebuild rejects a capacity reduction below carried fuel without clamping or mutating the predecessor', () => {
  const { fx, r } = mustBuildReal();
  const input = fx.makeRebuildInput(r.runtime);
  input.deps = Object.assign({}, input.deps, { memberMaxFuel() { return 1000; } });
  const before = norm(structuredClone(r.runtime));
  const rebuilt = P2.rebuildAssemblyRuntimeV2(input);
  assert.strictEqual(rebuilt.ok, false);
  assert.ok(hasCode(rebuilt, /E_FUEL_EXCEEDS_CAPACITY/), codesOf(rebuilt).join(' | '));
  assert.strictEqual(rebuilt.runtime, null);
  same(r.runtime, before, 'failed capacity rebuild mutated predecessor');
  assert.strictEqual(r.runtime.cores['side-left'].fuelKg, 1200);
});

check('T16.5 equal or larger capacities preserve carried fuel exactly on rebuild', () => {
  const { fx, r } = mustBuildReal();
  const input = fx.makeRebuildInput(r.runtime);
  input.deps = Object.assign({}, input.deps, { memberMaxFuel() { return 6000; } });
  const rebuilt = P2.rebuildAssemblyRuntimeV2(input);
  assert.strictEqual(rebuilt.ok, true, rebuilt.errors.join(' | '));
  assert.strictEqual(rebuilt.runtime.cores['side-left'].fuelKg, 1200);
  assert.strictEqual(rebuilt.runtime.cores['side-right'].fuelKg, 1300);
  assert.strictEqual(rebuilt.runtime.cores['side-left'].capacityKg, 6000);
  assert.strictEqual(rebuilt.runtime.cores['side-right'].capacityKg, 6000);
});

check('T16.6 detached fuel/capacity never enters rebuild: the explicit lifecycle gate rejects first', () => {
  const { fx, r } = mustBuildReal();
  const detached = mixedLifecycleFixture(r.runtime, ['side-left']);
  const input = fx.makeRebuildInput(detached);
  let modelCalls = 0;
  input.deps = Object.assign({}, input.deps, { assemblyPropulsion: {
    buildAssemblyPropulsionModel() { modelCalls += 1; throw new Error('must not reach builder'); },
    buildEngineUid: PROP.buildEngineUid,
  } });
  const rebuilt = P2.rebuildAssemblyRuntimeV2(input);
  assert.strictEqual(rebuilt.ok, false);
  assert.ok(hasCode(rebuilt, /E_REBUILD_LIFECYCLE/));
  assert.strictEqual(modelCalls, 0);
  assert.strictEqual(rebuilt.runtime, null);
});

// ============================================================================
// ADD T17+ GROUPS ABOVE THIS LINE (keep finish() last).


// ============================================================================
// BATCH 5 — T17..T19 (stamp ordering, revision overflow, duplicate identities)
// ============================================================================
function bindingFor(runtime, expectedStamp) {
  return {
    expectedStamp: expectedStamp === undefined ? runtime.stamp : expectedStamp,
    originalHostBodyId: runtime.originalHostBodyId,
    activeStackId: runtime.centralStackId,
    centerBodyId: runtime.centerBinding.bodyId,
  };
}

// ============================================================================
// T17 — stale/future generation and revision handling
// ============================================================================
check('T17.1 validateRuntimeBinding maps every non-equal P1 stamp status to the exact P2 error', () => {
  const { r } = mustBuildReal({ stamp: { epoch: 17, generation: 3, revision: 1 } });
  const rt = cloneRuntime(r.runtime);
  rt.stamp = { epoch: 17, generation: 3, revision: 5 };
  const cases = [
    [{ epoch: 18, generation: 3, revision: 5 }, 'epoch-mismatch', /E_STAMP_EPOCH_MISMATCH/],
    [{ epoch: 17, generation: 4, revision: 5 }, 'stale-generation', /E_STAMP_STALE_GENERATION/],
    [{ epoch: 17, generation: 2, revision: 5 }, 'future-generation', /E_STAMP_FUTURE_GENERATION/],
    [{ epoch: 17, generation: 3, revision: 6 }, 'stale-revision', /E_STAMP_STALE_REVISION/],
    [{ epoch: 17, generation: 3, revision: 4 }, 'future-revision', /E_STAMP_FUTURE_REVISION/],
  ];
  cases.forEach(([expected, status, code]) => {
    const result = P2.validateRuntimeBinding(rt, bindingFor(rt, expected), { identity: P1 });
    assert.strictEqual(result.ok, false, status + ' stamp accepted');
    assert.strictEqual(result.stampStatus, status);
    assert.ok(hasCode(result, code), status + ': ' + codesOf(result).join(' | '));
  });
  const invalid = P2.validateRuntimeBinding(rt, bindingFor(rt, { epoch: 17, generation: 3, revision: 1.5 }), { identity: P1 });
  assert.strictEqual(invalid.ok, false);
  assert.strictEqual(invalid.stampStatus, 'invalid');
  assert.ok(hasCode(invalid, /E_STAMP_INVALID/));
});

check('T17.2 rebuild rejects stale and future expected stamps without changing the runtime', () => {
  const { fx, r } = mustBuildReal({ stamp: { epoch: 17, generation: 3, revision: 1 } });
  const advancedBase = cloneRuntime(r.runtime);
  advancedBase.stamp = { epoch: 17, generation: 3, revision: 5 };
  const before = norm(structuredClone(advancedBase));
  const cases = [
    [{ epoch: 17, generation: 3, revision: 4 }, /E_STAMP_FUTURE_REVISION/],
    [{ epoch: 17, generation: 3, revision: 6 }, /E_STAMP_STALE_REVISION/],
    [{ epoch: 17, generation: 4, revision: 1 }, /E_STAMP_STALE_GENERATION/],
  ];
  cases.forEach(([expectedStamp, code]) => {
    const input = fx.makeRebuildInput(advancedBase);
    input.expectedStamp = expectedStamp;
    const result = P2.rebuildAssemblyRuntimeV2(input);
    assert.strictEqual(result.ok, false);
    assert.ok(hasCode(result, code), codesOf(result).join(' | '));
    assert.strictEqual(result.runtime, null);
    same(advancedBase, before, 'rejected stale rebuild mutated runtime');
  });
});

check('T17.3 a pre-rebuild runtime cannot be reused with the successor stamp', () => {
  const { fx, r } = mustBuildReal();
  const advanced = P2.rebuildAssemblyRuntimeV2(fx.makeRebuildInput(r.runtime, { options: { leftEngineType: 'leftV2' } }));
  assert.strictEqual(advanced.ok, true, advanced.errors.join(' | '));
  assert.strictEqual(advanced.runtime.stamp.revision, r.runtime.stamp.revision + 1);
  const staleUse = P2.rebuildAssemblyRuntimeV2(fx.makeRebuildInput(r.runtime));
  assert.strictEqual(staleUse.ok, true, 'the predecessor remains a valid immutable value with its own stamp');
  const wrongExpected = fx.makeRebuildInput(r.runtime);
  wrongExpected.expectedStamp = advanced.runtime.stamp;
  const rejected = P2.rebuildAssemblyRuntimeV2(wrongExpected);
  assert.strictEqual(rejected.ok, false);
  assert.ok(hasCode(rejected, /E_STAMP_STALE_REVISION/));
});

// ============================================================================
// T18 — revision/generation overflow
// ============================================================================
check('T18.1 unchanged rebuild succeeds at maximum revision without attempting an increment', () => {
  const { fx, r } = mustBuildReal();
  const atMax = cloneRuntime(r.runtime);
  atMax.stamp = { epoch: 17, generation: 1, revision: MAX_U32 };
  const valid = P2.validateRuntime(atMax, { identity: P1 });
  assert.strictEqual(valid.ok, true, valid.errors.join(' | '));
  const rebuilt = P2.rebuildAssemblyRuntimeV2(fx.makeRebuildInput(atMax));
  assert.strictEqual(rebuilt.ok, true, rebuilt.errors.join(' | '));
  assert.strictEqual(rebuilt.changed, false);
  assert.strictEqual(rebuilt.runtime.stamp.revision, MAX_U32);
});

check('T18.2 changed rebuild at maximum revision fails atomically with E_REVISION_OVERFLOW', () => {
  const { fx, r } = mustBuildReal();
  const atMax = cloneRuntime(r.runtime);
  atMax.stamp = { epoch: 17, generation: 1, revision: MAX_U32 };
  const before = norm(structuredClone(atMax));
  const rebuilt = P2.rebuildAssemblyRuntimeV2(fx.makeRebuildInput(atMax, { options: { leftEngineType: 'leftV2' } }));
  assert.strictEqual(rebuilt.ok, false);
  assert.ok(hasCode(rebuilt, /E_REVISION_OVERFLOW/), codesOf(rebuilt).join(' | '));
  assert.strictEqual(rebuilt.runtime, null);
  same(atMax, before, 'overflow failure mutated predecessor');
});

check('T18.3 a changed rebuild at MAX-1 advances exactly to MAX', () => {
  const { fx, r } = mustBuildReal();
  const atMaxMinusOne = cloneRuntime(r.runtime);
  atMaxMinusOne.stamp = { epoch: 17, generation: 1, revision: MAX_U32 - 1 };
  const rebuilt = P2.rebuildAssemblyRuntimeV2(fx.makeRebuildInput(atMaxMinusOne, { options: { leftEngineType: 'leftV2' } }));
  assert.strictEqual(rebuilt.ok, true, rebuilt.errors.join(' | '));
  assert.strictEqual(rebuilt.changed, true);
  assert.strictEqual(rebuilt.runtime.stamp.revision, MAX_U32);
});

check('T18.4 build rejects previousStamp generation overflow without wrapping', () => {
  const fx = makeRealFixture({ stamp: { epoch: 17, generation: 1, revision: 1 } });
  fx.input.previousStamp = { epoch: 17, generation: MAX_U32, revision: 1 };
  const result = P2.buildAssemblyRuntimeV2(fx.input);
  assert.strictEqual(result.ok, false);
  assert.ok(hasCode(result, /E_GENERATION_OVERFLOW/));
  assert.strictEqual(result.runtime, null);
});

// ============================================================================
// T19 — duplicate body ids, engine UIDs and engine object references
// ============================================================================
check('T19.1 generated detached body IDs are core-specific and duplicate/mismatched side IDs reject', () => {
  const { r } = mustBuildReal();
  const a = P1.buildDetachedBodyId({ epoch: 17, generation: 1, coreId: 'side-left' });
  const b = P1.buildDetachedBodyId({ epoch: 17, generation: 1, coreId: 'side-right' });
  const c = P1.buildDetachedBodyId({ epoch: 17, generation: 1, coreId: 'center' });
  assert.strictEqual(a.ok && b.ok && c.ok, true);
  assert.strictEqual(new Set([a.value, b.value, c.value]).size, 3);
  const duplicateSide = mixedLifecycleFixture(r.runtime, SIDE_IDS_FOR_FIXTURE);
  duplicateSide.cores['side-left'].bodyId = b.value;
  const v = P2.validateRuntime(duplicateSide, { identity: P1 });
  assert.strictEqual(v.ok, false);
  assert.ok(hasCode(v, /E_BODY_ID_MISMATCH|E_BODY_ID_DUPLICATE/), codesOf(v).join(' | '));
});

check('T19.2 duplicate side engine UIDs within a core and across cores reject', () => {
  const { r } = mustBuildReal({ leftSlots: ['L0', 'L1'] });
  const within = cloneRuntime(r.runtime);
  within.cores['side-left'].engines[1].uid = within.cores['side-left'].engines[0].uid;
  let v = P2.validateRuntime(within, { identity: P1 });
  assert.strictEqual(v.ok, false);
  assert.ok(hasCode(v, /E_ENGINE_UID_DUPLICATE|E_ENGINE_UID/), codesOf(v).join(' | '));

  const across = cloneRuntime(r.runtime);
  across.cores['side-right'].engines[0].uid = across.cores['side-left'].engines[0].uid;
  v = P2.validateRuntime(across, { identity: P1 });
  assert.strictEqual(v.ok, false);
  assert.ok(hasCode(v, /E_ENGINE_UID_DUPLICATE|E_ENGINE_UID/), codesOf(v).join(' | '));
});

check('T19.3 centre-versus-side duplicate UIDs and shared engine object references reject', () => {
  const { r } = mustBuildReal();
  const centreDup = cloneRuntime(r.runtime);
  centreDup.centerBinding.engineUids[0] = centreDup.cores['side-left'].engines[0].uid;
  let v = P2.validateRuntime(centreDup, { identity: P1 });
  assert.strictEqual(v.ok, false);
  assert.ok(hasCode(v, /E_ENGINE_UID_DUPLICATE|E_CENTER_UID_MISMATCH/), codesOf(v).join(' | '));

  const shared = cloneRuntime(r.runtime);
  shared.cores['side-right'].engines[0] = shared.cores['side-left'].engines[0];
  v = P2.validateRuntime(shared, { identity: P1 });
  assert.strictEqual(v.ok, false);
  assert.ok(hasCode(v, /E_ENGINE_SHARED_OBJECT/), codesOf(v).join(' | '));
});

// ============================================================================
// ADD T20+ GROUPS ABOVE THIS LINE (keep finish() last).


// ============================================================================
// BATCH 6 — T20..T25 (hostile inputs, atomicity, isolation, descriptors, v1 diff)
// ============================================================================
function failureShape(result, fields, label) {
  assert.ok(result && typeof result === 'object', label + ' must return an object');
  assert.strictEqual(result.ok, false, label + ' must fail closed');
  assert.ok(Array.isArray(result.errors), label + '.errors must be an array');
  fields.forEach((field) => {
    assert.ok(Object.prototype.hasOwnProperty.call(result, field), label + ' missing ' + field);
  });
}
function rebuildWith(runtime, expectedStamp, options) {
  const { fx } = makeRealFixture(options);
  return P2.rebuildAssemblyRuntimeV2(fx.makeRebuildInput(runtime, { options }));
}

// ============================================================================
// T20 — hostile input, getters and Proxy traps
// ============================================================================
check('T20.1 all public object-input APIs fail closed for undefined/null/symbol/function/BigInt atoms', () => {
  const atoms = [undefined, null, Symbol('hostile'), function hostile() {}, 1n];
  atoms.forEach((atom) => {
    let result;
    assert.doesNotThrow(() => { result = P2.validateRuntime(atom, { identity: P1 }); });
    failureShape(result, [], 'validateRuntime');
    assert.doesNotThrow(() => { result = P2.getCarrierBodyId(atom, { identity: P1 }); });
    failureShape(result, ['value'], 'getCarrierBodyId');
    assert.strictEqual(result.value, null);
    assert.doesNotThrow(() => { result = P2.deriveLayoutDescriptor(atom, { identity: P1 }); });
    failureShape(result, ['value'], 'deriveLayoutDescriptor');
    assert.strictEqual(result.value, null);
    assert.doesNotThrow(() => { result = P2.validateRuntimeBinding(atom, {}, { identity: P1 }); });
    failureShape(result, ['stampStatus'], 'validateRuntimeBinding');
    assert.doesNotThrow(() => { result = P2.validateCenterBinding(atom); });
    failureShape(result, [], 'validateCenterBinding');
    assert.doesNotThrow(() => { result = P2.buildAssemblyRuntimeV2(atom); });
    failureShape(result, ['runtime'], 'buildAssemblyRuntimeV2');
    assert.strictEqual(result.runtime, null);
    assert.doesNotThrow(() => { result = P2.rebuildAssemblyRuntimeV2(atom); });
    failureShape(result, ['runtime', 'changed', 'revisionAdvanced', 'reconciliation'], 'rebuildAssemblyRuntimeV2');
    assert.strictEqual(result.runtime, null);
    assert.doesNotThrow(() => { result = P2.reconcileSideCoreEngines(atom); });
    failureShape(result, ['engines', 'preservedUids', 'newUids', 'droppedUids'], 'reconcileSideCoreEngines');
    assert.strictEqual(P2.layoutDescriptorsEqual(atom, atom), false);
  });
});

check('T20.2 hostile Proxy ownKeys/getOwnPropertyDescriptor/get traps never escape public validators', () => {
  const ownKeysTrap = new Proxy({}, { ownKeys() { throw new Error('ownKeys trap'); } });
  const descriptorTrap = new Proxy({}, {
    ownKeys() { return ['schemaVersion']; },
    getOwnPropertyDescriptor() { throw new Error('descriptor trap'); },
  });
  const getTrap = new Proxy({}, {
    ownKeys() { return []; },
    get() { throw new Error('get trap must not be touched'); },
  });
  [ownKeysTrap, descriptorTrap, getTrap].forEach((proxy, i) => {
    let result;
    assert.doesNotThrow(() => { result = P2.validateRuntime(proxy, { identity: P1 }); }, 'proxy #' + i);
    failureShape(result, [], 'proxy validateRuntime #' + i);
    assert.doesNotThrow(() => { result = P2.deriveLayoutDescriptor(proxy, { identity: P1 }); });
    failureShape(result, ['value'], 'proxy deriveLayoutDescriptor #' + i);
  });
  assert.strictEqual(P2.layoutDescriptorsEqual(ownKeysTrap, {}), false);
});

check('T20.3 runtime accessors and engine-array holes/accessors reject without executing getters', () => {
  const { r } = mustBuildReal();
  const accessorRoot = cloneRuntime(r.runtime);
  let rootReads = 0;
  Object.defineProperty(accessorRoot, 'assemblyId', {
    enumerable: true, configurable: true,
    get() { rootReads += 1; return 'assembly-heavy-test'; },
  });
  let result = P2.validateRuntime(accessorRoot, { identity: P1 });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(rootReads, 0);

  const accessorArray = cloneRuntime(r.runtime);
  let indexReads = 0;
  const list = accessorArray.cores['side-left'].engines;
  Object.defineProperty(list, '0', {
    enumerable: true, configurable: true,
    get() { indexReads += 1; return reconcileEngine('uid-hidden'); },
  });
  result = P2.validateRuntime(accessorArray, { identity: P1 });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(indexReads, 0);

  const hole = cloneRuntime(r.runtime);
  hole.cores['side-left'].engines.length = 2;
  result = P2.validateRuntime(hole, { identity: P1 });
  assert.strictEqual(result.ok, false);
});

check('T20.4 cyclic/hostile design graphs reject before the propulsion model is invoked', () => {
  const fx = makeRealFixture();
  const cycle = { node: null };
  cycle.node = cycle;
  fx.input.fleet[0].hostileCycle = cycle;
  let modelCalls = 0;
  fx.input.deps = Object.assign({}, fx.input.deps, {
    assemblyPropulsion: Object.assign({}, PROP, {
      buildAssemblyPropulsionModel(input) { modelCalls += 1; return PROP.buildAssemblyPropulsionModel(input); },
    }),
  });
  const result = P2.buildAssemblyRuntimeV2(fx.input);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(modelCalls, 0);
  assert.strictEqual(result.runtime, null);

  const fx2 = makeRealFixture();
  let getterReads = 0;
  Object.defineProperty(fx2.input.fleet[0], 'hostileGetter', {
    enumerable: true, get() { getterReads += 1; throw new Error('getter executed'); },
  });
  const bad = P2.buildAssemblyRuntimeV2(fx2.input);
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(getterReads, 0);
});

check('T20.5 malformed descriptors compare false and valid descriptors compare safely', () => {
  const { r } = mustBuildReal();
  const descriptor = P2.deriveLayoutDescriptor(r.runtime, { identity: P1 });
  assert.strictEqual(descriptor.ok, true, descriptor.errors.join(' | '));
  assert.strictEqual(P2.layoutDescriptorsEqual(descriptor.value, structuredClone(descriptor.value)), true);
  assert.strictEqual(P2.layoutDescriptorsEqual(null, descriptor.value), false);
  assert.strictEqual(P2.layoutDescriptorsEqual([], descriptor.value), false);
  assert.strictEqual(P2.layoutDescriptorsEqual({ a: 1 }, { a: 1, extra: 2 }), false);
  assert.strictEqual(P2.layoutDescriptorsEqual({ schemaVersion: 2, a: NaN }, { schemaVersion: 2, a: NaN }), true);
  assert.strictEqual(P2.layoutDescriptorsEqual({ schemaVersion: 2, a: NaN }, { schemaVersion: 2, a: null }), false);
});

// ============================================================================
// T21 — input immutability and atomicity
// ============================================================================
check('T21.1 deeply frozen design inputs can build successfully and remain unchanged', () => {
  const fx = makeRealFixture();
  const before = callerSnapshot(fx.input);
  deepFreezeOuter(fx.input.assembly);
  deepFreezeOuter(fx.input.fleet);
  deepFreezeOuter(fx.input.stacks);
  deepFreezeOuter(fx.input.activeStack);
  deepFreezeOuter(fx.input.simStackMembers);
  deepFreezeOuter(fx.input.hostBody);
  deepFreezeOuter(fx.input.sideFuelKg);
  deepFreezeOuter(fx.input.stamp);
  const result = P2.buildAssemblyRuntimeV2(fx.input);
  assert.strictEqual(result.ok, true, result.errors.join(' | '));
  same(callerSnapshot(fx.input), before);
  assert.strictEqual(result.runtime.cores['side-left'].engines[0] === fx.input.hostBody.engines[0], false);
});

check('T21.2 failed build/rebuild/reconcile operations return no partial payload and preserve every predecessor/input', () => {
  const fx = makeRealFixture();
  const buildBefore = callerSnapshot(fx.input);
  fx.input.sideFuelKg['side-left:0'] = fx.input.sideFuelKg['side-left:0'] + 999999;
  const invalidFuelBefore = callerSnapshot(fx.input);
  const failedBuild = P2.buildAssemblyRuntimeV2(fx.input);
  assert.strictEqual(failedBuild.ok, false);
  assert.strictEqual(failedBuild.runtime, null);
  same(callerSnapshot(fx.input), invalidFuelBefore);
  assert.notDeepStrictEqual(callerSnapshot(fx.input), buildBefore);

  const good = mustBuildReal();
  const predecessor = norm(structuredClone(good.r.runtime));
  const wrongStampInput = good.fx.makeRebuildInput(good.r.runtime);
  wrongStampInput.expectedStamp = { epoch: 17, generation: 1, revision: 2 };
  const failedRebuild = P2.rebuildAssemblyRuntimeV2(wrongStampInput);
  assert.strictEqual(failedRebuild.ok, false);
  assert.strictEqual(failedRebuild.runtime, null);
  assert.strictEqual(failedRebuild.changed, false);
  assert.strictEqual(failedRebuild.revisionAdvanced, false);
  assert.strictEqual(failedRebuild.reconciliation, null);
  same(good.r.runtime, predecessor);

  const failedReconcile = reconcileCall([reconcileEngine('uid-bad', { massFlowRate: -1 })], [reconcileEngine('uid-bad')]);
  assert.strictEqual(failedReconcile.ok, false);
  assert.deepStrictEqual(Array.from(failedReconcile.engines), []);
});

check('T21.3 successful structural rebuild never mutates or aliases the predecessor runtime', () => {
  const { fx, r } = mustBuildReal();
  const predecessor = r.runtime;
  const before = norm(structuredClone(predecessor));
  const oldLeftEngine = predecessor.cores['side-left'].engines[0];
  const result = P2.rebuildAssemblyRuntimeV2(fx.makeRebuildInput(predecessor, { options: { leftEngineType: 'leftV2' } }));
  assert.strictEqual(result.ok, true, result.errors.join(' | '));
  assert.strictEqual(result.changed, true);
  same(predecessor, before);
  assert.notStrictEqual(result.runtime, predecessor);
  assert.notStrictEqual(result.runtime.cores['side-left'], predecessor.cores['side-left']);
  assert.notStrictEqual(result.runtime.cores['side-left'].engines, predecessor.cores['side-left'].engines);
  assert.notStrictEqual(result.runtime.cores['side-left'].engines[0], oldLeftEngine);
  assert.strictEqual(result.runtime.stamp.revision, predecessor.stamp.revision + 1);
});

check('T21.4 builder/model are called once per valid build and once per valid rebuild', () => {
  const fx = makeRealFixture();
  let buildModelCalls = 0;
  const original = PROP.buildAssemblyPropulsionModel;
  const wrapped = Object.assign({}, PROP, {
    buildAssemblyPropulsionModel(input) { buildModelCalls += 1; return original(input); },
  });
  fx.input.deps = Object.assign({}, fx.input.deps, { assemblyPropulsion: wrapped });
  const built = P2.buildAssemblyRuntimeV2(fx.input);
  assert.strictEqual(built.ok, true, built.errors.join(' | '));
  assert.strictEqual(buildModelCalls, 1);

  const rbInput = fx.makeRebuildInput(built.runtime);
  buildModelCalls = 0;
  rbInput.deps = Object.assign({}, rbInput.deps, { assemblyPropulsion: wrapped });
  const rebuilt = P2.rebuildAssemblyRuntimeV2(rbInput);
  assert.strictEqual(rebuilt.ok, true, rebuilt.errors.join(' | '));
  assert.strictEqual(buildModelCalls, 1);
});

// ============================================================================
// T22 — F9 and module isolation
// ============================================================================
check('T22.1 P2 source does not name the P1 global or transition functions; P1 global is isolated', () => {
  assert.strictEqual(SOURCES.p2.includes('AssemblyIdentity'), false, 'P2 source names the P1 global');
  assert.strictEqual(SOURCES.p2.includes('detachSideCore'), false);
  assert.strictEqual(SOURCES.p2.includes('remapCenterBinding'), false);
  assert.ok(!hasOwn(propCtx, 'AssemblyRuntimeV2'), 'P2 was loaded into the propulsion realm');
  assert.strictEqual(PROP, propCtx.AssemblyPropulsion);
});

check('T22.2 repository JS scan finds the P2 global only in the standalone P2 module', () => {
  const jsRoot = path.join(ROOT, 'js');
  const matches = [];
  function walk(dir) {
    fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.js$/i.test(entry.name) && fs.readFileSync(file, 'utf8').includes('AssemblyRuntimeV2')) {
        matches.push(path.relative(ROOT, file).replace(/\\/g, '/'));
      }
    });
  }
  walk(jsRoot);
  assert.deepStrictEqual(matches, ['js/simJs/core/assemblyRuntimeV2.js']);
});

// ============================================================================
// T23 — no global/DOM/storage/worker/physics dependency
// ============================================================================
check('T23.1 comment/string-stripped P2 code contains no DOM, storage, worker, clock, physics or simulation-state dependency', () => {
  let code = SOURCES.p2
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    .replace(/'(?:\\.|[^'\\])*'/g, ' ')
    .replace(/"(?:\\.|[^"\\])*"/g, ' ')
    .replace(/`(?:\\.|[^`\\])*`/g, ' ');
  const forbidden = [
    /\blocalStorage\b/, /\bsessionStorage\b/, /\bdocument\b/, /\bwindow\b/,
    /\bpostMessage\b/, /\bWorker\b/, /\bfetch\b/, /\bXMLHttpRequest\b/,
    /\bsetTimeout\b/, /\bsetInterval\b/, /\brequestAnimationFrame\b/,
    /\bDate\b/, /\bMath\s*\.\s*random\b/, /\bCONFIG\b/, /\bmemberFuel\b/,
    /\bfuelMass\b/, /\bphysics\b/, /\bbodies\b/,
  ];
  forbidden.forEach((re) => assert.strictEqual(re.test(code), false, 'forbidden source dependency: ' + re));
  const writes = code.match(/\broot\.[A-Za-z_$][\w$]*\s*=/g) || [];
  assert.deepStrictEqual(writes, ['root.AssemblyRuntimeV2 =']);
  assert.strictEqual((code.match(/\bglobalThis\b/g) || []).length, 1);
});

// ============================================================================
// T24 — semantic layout descriptor and revision policy
// ============================================================================
check('T24.1 descriptor is deeply frozen and excludes per-core fuel plus all eight hot state fields', () => {
  const { r } = mustBuildReal();
  const base = P2.deriveLayoutDescriptor(r.runtime, { identity: P1 });
  assert.strictEqual(base.ok, true, base.errors.join(' | '));
  function walk(v) {
    if (v === null || typeof v !== 'object') return;
    assert.strictEqual(Object.isFrozen(v), true);
    Reflect.ownKeys(v).forEach((k) => walk(v[k]));
  }
  walk(base.value);
  const hot = cloneRuntime(r.runtime);
  hot.cores['side-left'].fuelKg = 1;
  hot.cores['side-right'].fuelKg = 2;
  hot.cores['side-left'].engines.forEach((e) => P2.PRESERVED_ENGINE_STATE_FIELDS.forEach((field) => {
    e[field] = field === 'targetGimbalRateDegS' || field === 'targetGimbalAccelDegS2' ? NaN : 777;
  }));
  hot.cores['side-right'].engines.forEach((e) => P2.PRESERVED_ENGINE_STATE_FIELDS.forEach((field) => {
    e[field] = field === 'targetGimbalRateDegS' || field === 'targetGimbalAccelDegS2' ? NaN : 555;
  }));
  const afterHot = P2.deriveLayoutDescriptor(hot, { identity: P1 });
  assert.strictEqual(afterHot.ok, true, afterHot.errors.join(' | '));
  assert.strictEqual(P2.layoutDescriptorsEqual(base.value, afterHot.value), true,
    'fuel/hot state must not invalidate structural layout descriptor');
  const leftDescriptor = base.value.sides['side-left'];
  assert.strictEqual(hasOwn(leftDescriptor, 'fuelKg'), false, 'live fuel is excluded');
  assert.strictEqual(hasOwn(leftDescriptor, 'memberFuel'), false);
  assert.strictEqual(hasOwn(leftDescriptor, 'fuelMass'), false);
  assert.strictEqual(hasOwn(leftDescriptor, 'capacityKg'), true, 'tank capacity is structural');
  assert.ok(Array.isArray(leftDescriptor.engines), 'hardware/engine identity is structural');
  leftDescriptor.engines.forEach((engine) => {
    P2.PRESERVED_ENGINE_STATE_FIELDS.forEach((field) => {
      assert.strictEqual(hasOwn(engine, field), false, 'hot state leaked into descriptor: ' + field);
    });
  });
});

check('T24.2 descriptor includes capacity, hardware capability, lifecycle, provenance and body mapping', () => {
  const { r } = mustBuildReal();
  const base = P2.deriveLayoutDescriptor(r.runtime, { identity: P1 });
  assert.strictEqual(base.ok, true, base.errors.join(' | '));
  const mutations = [
    ['capacity', (t) => { t.cores['side-left'].capacityKg += 1; }],
    ['record provenance', (t) => { t.cores['side-left'].recordId += '-changed'; }],
    ['gimbal capability', (t) => { t.cores['side-left'].engines[0].gimbal = true; t.cores['side-left'].engines[0].gimbalMaxDeg = 5; }],
    ['gimbal limit', (t) => { t.cores['side-left'].engines[0].gimbalMaxDeg += 1; }],
    ['mass-flow hardware', (t) => { t.cores['side-left'].engines[0].maxMassFlowRate += 1; }],
  ];
  mutations.forEach(([label, mutate]) => {
    const t = cloneRuntime(r.runtime);
    mutate(t);
    const d = P2.deriveLayoutDescriptor(t, { identity: P1 });
    assert.strictEqual(d.ok, true, label + ': ' + codesOf(d).join(' | '));
    assert.strictEqual(P2.layoutDescriptorsEqual(base.value, d.value), false, label + ' not represented');
  });
  const staged = makeStagedValidatorFixture(r.runtime);
  const stagedDescriptor = P2.deriveLayoutDescriptor(staged, { identity: P1 });
  assert.strictEqual(stagedDescriptor.ok, true, stagedDescriptor.errors.join(' | '));
  assert.strictEqual(P2.layoutDescriptorsEqual(base.value, stagedDescriptor.value), false,
    'lifecycle/body mapping is structural');
});

check('T24.3 descriptor equality ignores object key order but preserves array order and NaN equality', () => {
  const { r } = mustBuildReal();
  const base = P2.deriveLayoutDescriptor(r.runtime, { identity: P1 }).value;
  function reverseObjectKeys(v) {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(reverseObjectKeys);
    const out = {};
    Reflect.ownKeys(v).reverse().forEach((k) => { out[k] = reverseObjectKeys(v[k]); });
    return out;
  }
  assert.strictEqual(P2.layoutDescriptorsEqual(base, reverseObjectKeys(base)), true);
  const orderedArrayDescriptor = { schemaVersion: 2, entries: [{ id: 'left' }, { id: 'right' }] };
  const reversedArrayDescriptor = { schemaVersion: 2, entries: [{ id: 'right' }, { id: 'left' }] };
  assert.strictEqual(P2.layoutDescriptorsEqual(orderedArrayDescriptor, reversedArrayDescriptor), false,
    'array order is semantic');
  assert.strictEqual(P2.layoutDescriptorsEqual({ schemaVersion: 2, v: NaN }, { schemaVersion: 2, v: NaN }), true);
  assert.strictEqual(P2.layoutDescriptorsEqual({ schemaVersion: 2, v: NaN }, { schemaVersion: 2, v: 0 }), false);
});

// ============================================================================
// T25 — differential compatibility with the frozen v1 reconcile behaviour
// ============================================================================
check('T25.1 v1 and P2 reconciliation produce equivalent state for shared valid UID fixtures', () => {
  const v1Ctx = newContext();
  loadInto(v1Ctx, 'v1');
  const V1 = v1Ctx.AssemblyRuntime;
  const oldEngines = [
    reconcileEngine('uid-a', { massFlowRate: 11, currentF: 110 }),
    reconcileEngine('uid-b', { massFlowRate: 22, currentF: 220 }),
  ];
  const newEngines = [
    reconcileEngine('uid-b', { massFlowRate: 0, currentF: 0, builderOnly: 'b-new' }),
    reconcileEngine('uid-c', { massFlowRate: 7, currentF: 70, builderOnly: 'c-new' }),
    reconcileEngine('uid-a', { massFlowRate: 0, currentF: 0, builderOnly: 'a-new' }),
  ];
  const a = V1.reconcileSideCoreEngines({ oldEngines, newEngines });
  const b = reconcileCall(oldEngines, newEngines);
  assert.strictEqual(a.ok, true, a.errors.join(' | '));
  assert.strictEqual(b.ok, true, b.errors.join(' | '));
  same(a.engines, b.engines, 'v1/P2 engine reconciliation differs');
  same(a.preservedUids, b.preservedUids);
  same(a.newUids, b.newUids);
  same(a.droppedUids, b.droppedUids);
});

check('T25.2 v1 still behaves the same when loaded before and after P2 in a shared sandbox', () => {
  const ctx1 = newContext();
  loadInto(ctx1, 'v1');
  const before = sortedKeys(ctx1.AssemblyRuntime);
  loadInto(ctx1, 'p2');
  assert.deepStrictEqual(sortedKeys(ctx1.AssemblyRuntime), before);
  assert.ok(ctx1.AssemblyRuntime);
  assert.ok(ctx1.AssemblyRuntimeV2);

  const ctx2 = newContext();
  loadInto(ctx2, 'p2');
  loadInto(ctx2, 'v1');
  assert.deepStrictEqual(sortedKeys(ctx2.AssemblyRuntime), before);
  assert.ok(ctx2.AssemblyRuntimeV2);
});

// ============================================================================
// P2 test suite complete: T01–T25 covered to the degree supported by the
// frozen P2 API. Physical detach/remap execution remains explicitly deferred
// to P4; no test here claims to execute a transition.


// ====================================================================
// DEFERRED TO P4 (transition-dependent; NOT implemented or claimed here):
//  - detach/remap execution, stale fromBodyId, second remap, remap collision
//    checks, and proving originalHostBodyId across an actual detach/remap.
// P2 exports no transition API (see T01.8).
// ====================================================================

// ====================================================================
// P2 acceptance suite complete. Transition execution remains in the separate
// P4 planner suite; worker integration remains in the W-phase suites.
// ====================================================================
finish();
