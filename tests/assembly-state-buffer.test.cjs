// Standalone regression tests for Falcon Heavy Phase 1B.5b (variable-shape
// assembly hot-state codec). Run from the repository root:
//   node tests/assembly-state-buffer.test.cjs
// Node built-ins only (node:test, assert, fs, path, vm). All fixture values are
// SYNTHETIC test data; none is a real Falcon Heavy or Falcon 9 measurement.
//
// The codec is loaded in its OWN empty vm context with trap accessors on every
// forbidden global. The real Phase 1B.5a validator (assemblyRuntime.js) and the
// legacy Falcon 9 codec (stateBuffer.js) are each loaded in separate contexts.
// Nothing here modifies any project file.
const test = require('node:test');
const baseAssert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const codecPath = path.join(root, 'js', 'simJs', 'core', 'assemblyStateBuffer.js');
const runtimePath = path.join(root, 'js', 'simJs', 'core', 'assemblyRuntime.js');
const legacyPath = path.join(root, 'js', 'simJs', 'core', 'stateBuffer.js');
const codecSource = fs.readFileSync(codecPath, 'utf8');
const runtimeSource = fs.readFileSync(runtimePath, 'utf8');
const legacySource = fs.readFileSync(legacyPath, 'utf8');

// Objects created inside a vm context carry another realm's prototypes, so
// deep comparisons go through JSON-normalised copies (NaN-sensitive checks use
// Object.is explicitly).
const plain = (v) => JSON.parse(JSON.stringify(v));
const assert = Object.assign((...a) => baseAssert(...a), baseAssert, {
  deepEqual: (a, b, m) => baseAssert.deepEqual(plain(a), plain(b), m),
});

// ------------------------------------------------------------ codec sandbox
const FORBIDDEN_GLOBALS = ['localStorage', 'sessionStorage', 'document', 'window', 'self', 'state', 'CONFIG',
  'postMessage', 'Worker', 'fetch', 'XMLHttpRequest', 'performance', 'crypto', 'Date',
  'computeMainThrustForBody', 'applyActuatorRateLimitsForBody', 'buildEnginesForRecord', 'memberMaxFuel',
  'getComponentType', 'validateVehicleAssembly', 'AssemblyRuntime', 'AssemblyPropulsion', 'validateRuntime',
  'stateBuffer', 'encodeHotState', 'decodeHotState', 'createHotStateBuffer', 'loadFleet', 'loadStacks'];

function loadCodec(extra) {
  const accessed = [];
  const sandbox = Object.assign({}, extra || {});
  FORBIDDEN_GLOBALS.forEach((name) => {
    if (Object.prototype.hasOwnProperty.call(sandbox, name)) return;
    Object.defineProperty(sandbox, name, {
      configurable: true, enumerable: false,
      get() { accessed.push(name); throw new Error('forbidden global read: ' + name); },
      set() { accessed.push(name); throw new Error('forbidden global write: ' + name); },
    });
  });
  vm.createContext(sandbox);
  vm.runInContext(codecSource, sandbox, { filename: codecPath });
  return { sandbox, accessed, api: sandbox.AssemblyStateBuffer };
}

const codec = loadCodec();
const api = codec.api;

// Real Phase 1B.5a validator, loaded in a separate context.
const runtimeSandbox = vm.createContext({});
vm.runInContext(runtimeSource, runtimeSandbox, { filename: runtimePath });
const realValidate = runtimeSandbox.AssemblyRuntime.validateRuntime;
const DEPS = { validateRuntime: realValidate };
const PERMISSIVE = { validateRuntime: () => ({ ok: true, errors: [] }) };

// ------------------------------------------------------------------ fixtures
// Phase 1B.4 uid format, replicated: core|m<idx>|enc(member)|s<idx>|enc(slot).
function uidOf(core, memberId, i, slotId) {
  return [core, 'm0', encodeURIComponent(memberId), 's' + i, encodeURIComponent(slotId)].join('|');
}
function slotIds(n) {
  return Array.from({ length: n }, (_, i) => (i === 0 ? 'C' : 'E' + ((i - 1) * 45)));
}
function makeEngine(extra) {
  return Object.assign({
    id: 'C', angleDeg: 0, x: 0, y: 0, isCenter: false, gimbal: true, gimbalMaxDeg: 8,
    Fmax: 750000, Fmin: 300000, Ve: 3000, veVacuum: 3000, maxMassFlowRate: 250, minMassFlowRate: 100,
    massFlowRate: 0, targetMassFlowRate: 0, gimbalDeg: 0, gimbalRateActDegS: 0, targetGimbalDeg: 0,
    targetGimbalRateDegS: NaN, targetGimbalAccelDegS2: NaN, currentF: 0,
  }, extra || {});
}
function makeFixture(o) {
  o = o || {};
  const c = o.center === undefined ? 9 : o.center;
  const l = o.left === undefined ? 9 : o.left;
  const r = o.right === undefined ? 9 : o.right;
  const centerMember = o.centerMember || 'center-booster';
  const sideMember = o.sideMember || 'side-rocket';
  const centerSlots = o.centerSlots || slotIds(c);
  const leftSlots = o.leftSlots || slotIds(l);
  const rightSlots = o.rightSlots || slotIds(r);
  const centerEngines = centerSlots.map((id) => makeEngine({ id }));
  const sideCore = (coreId, slotId, slots, fuel) => ({
    coreInstanceId: coreId, slotId, recordId: 'side-rocket', memberId: sideMember, memberIndex: 0,
    tankKey: coreId + ':0', capacityKg: 80000, fuelKg: fuel,
    engines: slots.map((id, i) => makeEngine({
      id, uid: uidOf(coreId, sideMember, i, id), coreInstanceId: coreId,
      tankKey: coreId + ':0', memberId: sideMember, memberIndex: 0,
    })),
  });
  const runtime = {
    schemaVersion: 1, assemblyId: o.assemblyId || 'asm-test', centralStackId: 'central-stack',
    hostBodyId: 'body-center', runtimeGeneration: o.generation || 1, layoutRevision: o.revision || 1,
    centerBinding: {
      coreInstanceId: 'center', memberId: centerMember, memberIndex: 0, tankKey: 'center:0',
      engineSlotIds: centerSlots.slice(),
      engineUids: centerSlots.map((id, i) => uidOf('center', centerMember, i, id)),
    },
    cores: {
      'side-left': sideCore('side-left', 'left', leftSlots, 1000),
      'side-right': sideCore('side-right', 'right', rightSlots, 2000),
    },
  };
  return { runtime, centerEngines, deps: DEPS, centerFuelKg: 50000 };
}
function allEngines(fx) {
  return fx.centerEngines.concat(fx.runtime.cores['side-left'].engines, fx.runtime.cores['side-right'].engines);
}
// Distinct deterministic hot values on every engine + distinct fuels.
function setValues(fx, salt) {
  const s = salt || 0;
  allEngines(fx).forEach((e, k) => {
    e.massFlowRate = 10 + (k + s) * 0.5;
    e.currentF = 1000 + (k + s) * 7.25;
    e.gimbalDeg = e.gimbal ? (((k + s) % 9) - 4) * 0.5 : 0;
    e.gimbalRateActDegS = e.gimbal ? (((k + s) % 5) - 2) * 0.25 + 0.125 : 0;
  });
  fx.runtime.cores['side-left'].fuelKg = 1234.5 + s;
  fx.runtime.cores['side-right'].fuelKg = 2345.25 + s;
  fx.centerFuelKg = 54321.75 + s;
  return fx;
}
function zeroHot(fx) {
  allEngines(fx).forEach((e) => { e.massFlowRate = 0; e.currentF = 0; e.gimbalDeg = 0; e.gimbalRateActDegS = 0; });
  fx.runtime.cores['side-left'].fuelKg = 0;
  fx.runtime.cores['side-right'].fuelKg = 0;
}
const encOpts = (fx) => ({ runtime: fx.runtime, centerEngines: fx.centerEngines, centerFuelKg: fx.centerFuelKg, deps: fx.deps });
const ctxOpts = (fx) => ({ runtime: fx.runtime, centerEngines: fx.centerEngines, deps: fx.deps });
function makePacket(fx) {
  const r = api.createAssemblyHotStateBuffer(ctxOpts(fx));
  assert.equal(r.ok, true, 'create failed: ' + JSON.stringify(r.errors));
  return r.packet;
}
function readyPacket(fx) {
  const p = makePacket(fx);
  const r = api.encodeAssemblyHotState(p, encOpts(fx));
  assert.equal(r.ok, true, 'encode failed: ' + JSON.stringify(r.errors));
  return p;
}
const snap = (v) => JSON.stringify(v, (k, x) => (typeof x === 'number' && !Number.isFinite(x) ? 'num:' + x : x));
const bufSnap = (buf) => Array.from(buf, (x) => (Object.is(x, -0) ? '-0' : String(x))).join(',');
function stateSnap(fx) { return snap({ c: fx.centerEngines, r: fx.runtime }); }
function failsWith(res, re, msg) {
  assert.equal(res.ok, false, (msg || 'expected failure') + ' but got ok');
  assert.ok(res.errors.length > 0, 'errors must not be empty');
  assert.ok(res.errors.some((e) => re.test(e)), (msg || '') + ' expected /' + re.source + '/ in ' + JSON.stringify(res.errors));
}
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

// =========================================================== module & isolation
test('01 exposes a frozen globalThis.AssemblyStateBuffer and defines no other global', () => {
  assert.ok(Object.isFrozen(api));
  assert.ok(Object.isFrozen(api.HOT_ENGINE_FIELDS));
  assert.deepEqual(Object.keys(codec.sandbox), ['AssemblyStateBuffer']);
  assert.throws(() => { 'use strict'; api.PHASE = 'x'; }, TypeError);
});

test('02 exact public API, constants and hot field order', () => {
  assert.deepEqual(Object.keys(api).sort(), [
    'FLOATS_PER_ENGINE', 'HEADER_FLOATS', 'HOT_ENGINE_FIELDS', 'PHASE', 'SCHEMA_VERSION',
    'createAssemblyHotStateBuffer', 'decodeAssemblyHotState', 'encodeAssemblyHotState',
    'validateAssemblyHotStatePacket']);
  assert.equal(api.PHASE, '1B.5b');
  assert.equal(api.SCHEMA_VERSION, 1);
  assert.equal(api.HEADER_FLOATS, 13);
  assert.equal(api.FLOATS_PER_ENGINE, 4);
  assert.deepEqual(api.HOT_ENGINE_FIELDS, ['massFlowRate', 'currentF', 'gimbalDeg', 'gimbalRateActDegS']);
  ['createAssemblyHotStateBuffer', 'encodeAssemblyHotState', 'validateAssemblyHotStatePacket',
    'decodeAssemblyHotState'].forEach((n) => assert.equal(typeof api[n], 'function', n));
});

test('03 never touches storage/DOM/worker/CONFIG/physics/clock/legacy globals (runtime trap + source scan)', () => {
  const t = loadCodec();
  const fx = setValues(makeFixture());
  const p = t.api.createAssemblyHotStateBuffer(ctxOpts(fx)).packet;
  assert.equal(t.api.encodeAssemblyHotState(p, encOpts(fx)).ok, true);
  assert.equal(t.api.validateAssemblyHotStatePacket(p, ctxOpts(fx)).ok, true);
  zeroHot(fx);
  assert.equal(t.api.decodeAssemblyHotState(p, ctxOpts(fx)).ok, true);
  assert.deepEqual(t.accessed, []);
  const code = stripComments(codecSource);
  const banned = /\b(localStorage|sessionStorage|document|window|postMessage|Worker|CONFIG|fetch|XMLHttpRequest|Date|performance|crypto|require|import|XMLHttp)\b|Math\.random|encodeHotState|decodeHotState|createHotStateBuffer|HOT_STATE_/;
  assert.equal(banned.test(code), false, 'banned token found in codec source: ' + (code.match(banned) || [])[0]);
});

test('04 validator must be injected: no global fallback, ever', () => {
  const t = loadCodec();
  const fx = makeFixture();
  [undefined, null, {}, { validateRuntime: 'nope' }, { validateRuntime: null }, 'deps', []].forEach((deps) => {
    const o = { runtime: fx.runtime, centerEngines: fx.centerEngines, centerFuelKg: 1, deps };
    failsWith(t.api.createAssemblyHotStateBuffer(o), /validateRuntime|deps/, 'create');
    failsWith(t.api.encodeAssemblyHotState({}, o), /validateRuntime|deps/, 'encode');
    failsWith(t.api.validateAssemblyHotStatePacket({}, o), /validateRuntime|deps/, 'validate');
    failsWith(t.api.decodeAssemblyHotState({}, o), /validateRuntime|deps/, 'decode');
  });
  // A same-named global (and a real AssemblyRuntime) exist in this context but must never be read.
  const t2 = loadCodec();
  failsWith(t2.api.createAssemblyHotStateBuffer({ runtime: fx.runtime, centerEngines: fx.centerEngines }), /deps/);
  assert.deepEqual(t.accessed, []);
  assert.deepEqual(t2.accessed, []);
});

test('05 a throwing, malformed or rejecting validator fails closed', () => {
  const fx = makeFixture();
  const mk = (validateRuntime) => ({ runtime: fx.runtime, centerEngines: fx.centerEngines, deps: { validateRuntime } });
  failsWith(api.createAssemblyHotStateBuffer(mk(() => { throw new Error('boom'); })), /validateRuntime threw: boom/);
  failsWith(api.createAssemblyHotStateBuffer(mk(() => null)), /malformed/);
  failsWith(api.createAssemblyHotStateBuffer(mk(() => ({ ok: 'yes' }))), /malformed/);
  failsWith(api.createAssemblyHotStateBuffer(mk(() => ({ ok: false, errors: ['bad thing'] }))), /Runtime validation failed.*bad thing/);
  failsWith(api.createAssemblyHotStateBuffer(mk(() => ({ ok: false }))), /Runtime validation failed/);
});

test('06 runtime shape errors fail closed with real validator and with a permissive one', () => {
  const base = makeFixture();
  failsWith(api.createAssemblyHotStateBuffer({ runtime: null, centerEngines: base.centerEngines, deps: DEPS }), /runtime/);
  failsWith(api.createAssemblyHotStateBuffer(null), /Options must be an object/);
  failsWith(api.createAssemblyHotStateBuffer({ runtime: [], centerEngines: base.centerEngines, deps: DEPS }), /runtime/);
  const noSides = makeFixture(); delete noSides.runtime.cores['side-right'];
  failsWith(api.createAssemblyHotStateBuffer(ctxOpts(noSides)), /side-right/);
  const noSidesP = makeFixture(); delete noSidesP.runtime.cores['side-right']; noSidesP.deps = PERMISSIVE;
  failsWith(api.createAssemblyHotStateBuffer(ctxOpts(noSidesP)), /side-right/);
  const noBinding = makeFixture(); delete noBinding.runtime.centerBinding; noBinding.deps = PERMISSIVE;
  failsWith(api.createAssemblyHotStateBuffer(ctxOpts(noBinding)), /centerBinding/);
  const emptySide = makeFixture(); emptySide.runtime.cores['side-left'].engines = []; emptySide.deps = PERMISSIVE;
  failsWith(api.createAssemblyHotStateBuffer(ctxOpts(emptySide)), /non-empty array/);
  [0, -1, 1.5, NaN, '1', Number.MAX_SAFE_INTEGER + 2].forEach((g) => {
    const f = makeFixture(); f.runtime.runtimeGeneration = g; f.deps = PERMISSIVE;
    failsWith(api.createAssemblyHotStateBuffer(ctxOpts(f)), /runtimeGeneration/, 'generation ' + g);
    const f2 = makeFixture(); f2.runtime.layoutRevision = g; f2.deps = PERMISSIVE;
    failsWith(api.createAssemblyHotStateBuffer(ctxOpts(f2)), /layoutRevision/, 'revision ' + g);
  });
});

test('07 create, validate and failed encode never mutate caller inputs', () => {
  const fx = setValues(makeFixture());
  const before = stateSnap(fx);
  const p = makePacket(fx);
  assert.equal(stateSnap(fx), before);
  api.validateAssemblyHotStatePacket(p, ctxOpts(fx));
  assert.equal(stateSnap(fx), before);
  const bad = { ...encOpts(fx), centerFuelKg: -5 };
  assert.equal(api.encodeAssemblyHotState(p, bad).ok, false);
  assert.equal(stateSnap(fx), before);
  assert.equal(api.encodeAssemblyHotState(p, encOpts(fx)).ok, true);   // a successful encode only reads engines
  assert.equal(stateSnap(fx), before);
});

// ================================================================ variable layout
const LAYOUTS = [
  { name: '1 engine per core', counts: [1, 1, 1] },
  { name: '9 engines per core', counts: [9, 9, 9] },
  { name: '16 engines per core', counts: [16, 16, 16] },
  { name: '27+ engines, centre heavy', counts: [30, 2, 7] },
  { name: '27+ engines, side heavy', counts: [3, 33, 12] },
  { name: 'asymmetric 1/40/1', counts: [1, 40, 1] },
  { name: 'every core above the legacy 16 limit', counts: [17, 20, 25] },
];
LAYOUTS.forEach(({ name, counts }, idx) => {
  test('08.' + (idx + 1) + ' layout "' + name + '": exact length, offsets, no truncation, full round trip', () => {
    const [c, l, r] = counts;
    const fx = setValues(makeFixture({ center: c, left: l, right: r }));
    const p = makePacket(fx);
    const total = c + l + r;
    assert.equal(p.buffer.length, api.HEADER_FLOATS + api.FLOATS_PER_ENGINE * total);
    assert.equal(p.floatLength, p.buffer.length);
    assert.equal(p.byteLength, p.buffer.byteLength);
    assert.equal(p.byteLength, 8 * (13 + 4 * total));
    assert.deepEqual(p.engineCounts, { center: c, 'side-left': l, 'side-right': r });
    assert.deepEqual(p.payloadOffsets, { center: 13, 'side-left': 13 + 4 * c, 'side-right': 13 + 4 * (c + l) });
    assert.equal(api.encodeAssemblyHotState(p, encOpts(fx)).ok, true);
    // every engine, in strict centre -> left -> right order, at its documented offset
    let k = 0;
    [['center', fx.centerEngines], ['side-left', fx.runtime.cores['side-left'].engines],
      ['side-right', fx.runtime.cores['side-right'].engines]].forEach(([id, list]) => {
      list.forEach((e, i) => {
        const o = p.payloadOffsets[id] + 4 * i;
        assert.equal(o, 13 + 4 * k);
        assert.deepEqual([p.buffer[o], p.buffer[o + 1], p.buffer[o + 2], p.buffer[o + 3]],
          [e.massFlowRate, e.currentF, e.gimbalDeg, e.gimbalRateActDegS]);
        k += 1;
      });
    });
    assert.equal(k, total);
    const expected = stateSnap(fx);
    zeroHot(fx);
    allEngines(fx).forEach((e) => assert.equal(e.massFlowRate, 0));
    const d = api.decodeAssemblyHotState(p, ctxOpts(fx));
    assert.equal(d.ok, true, JSON.stringify(d.errors));
    assert.equal(stateSnap(fx), expected, 'round trip must restore every engine and side fuel exactly');
    assert.equal(d.centerFuelKg, 54321.75);
  });
});

test('09 header documents and stores every identity field at its fixed index', () => {
  const fx = setValues(makeFixture({ center: 4, left: 5, right: 6, generation: 7, revision: 3 }));
  const p = readyPacket(fx);
  const b = p.buffer;
  assert.equal(b[0], 0x46483542);
  assert.equal(b[1], 1);
  assert.equal(b[2], 7);
  assert.equal(b[3], 3);
  assert.equal(b[4], 3);
  assert.deepEqual([b[5], b[6], b[7]], [4, 5, 6]);
  assert.deepEqual([b[8], b[9], b[10]], [54321.75, 1234.5, 2345.25]);
  assert.equal(b[11], 15);
  assert.ok(Number.isInteger(b[12]) && b[12] >= 0 && b[12] <= 0xffffffff);
  assert.equal(p.schemaVersion, 1);
  assert.equal(p.runtimeGeneration, 7);
  assert.equal(p.layoutRevision, 3);
  assert.equal(typeof p.layoutSignature, 'string');
  assert.equal(Object.prototype.toString.call(b), '[object Float64Array]');
});

test('10 buffer and descriptor identity are stable across repeated encodes; packet is frozen', () => {
  const fx = setValues(makeFixture());
  const p = makePacket(fx);
  const buf = p.buffer; const ab = p.buffer.buffer; const desc = snap({ ...p, buffer: null });
  for (let s = 0; s < 5; s += 1) {
    setValues(fx, s);
    const r = api.encodeAssemblyHotState(p, encOpts(fx));
    assert.equal(r.ok, true);
    assert.equal(r.packet, p);
    assert.equal(p.buffer, buf);
    assert.equal(p.buffer.buffer, ab);
    assert.equal(snap({ ...p, buffer: null }), desc);
    assert.equal(buf.length, p.floatLength);
  }
  assert.ok(Object.isFrozen(p));
  assert.ok(Object.isFrozen(p.engineCounts));
  assert.throws(() => { 'use strict'; p.buffer = new Float64Array(1); }, TypeError);
});

test('11 the buffer is allocated exactly once at create time, never during encode/validate/decode', () => {
  let allocations = 0;
  class CountingF64 extends Float64Array { constructor(...a) { super(...a); allocations += 1; } }
  const t = loadCodec({ Float64Array: CountingF64 });
  const fx = setValues(makeFixture({ center: 3, left: 4, right: 5 }));
  const p = t.api.createAssemblyHotStateBuffer(ctxOpts(fx)).packet;
  assert.equal(allocations, 1);
  for (let i = 0; i < 4; i += 1) {
    assert.equal(t.api.encodeAssemblyHotState(p, encOpts(fx)).ok, true);
    assert.equal(t.api.validateAssemblyHotStatePacket(p, ctxOpts(fx)).ok, true);
    assert.equal(t.api.decodeAssemblyHotState(p, ctxOpts(fx)).ok, true);
  }
  assert.equal(allocations, 1);
});

test('12 allocation failure returns a useful failure result instead of throwing', () => {
  const t = loadCodec({ Float64Array: function ThrowingF64() { throw new RangeError('Array buffer allocation failed'); } });
  const r = t.api.createAssemblyHotStateBuffer(ctxOpts(makeFixture()));
  failsWith(r, /allocation .*failed.*Array buffer allocation failed/);
  assert.equal(r.packet, null);
});

test('13 invalid or unsafe allocation lengths are rejected before any element is iterated', () => {
  const fx = makeFixture({ center: 2, left: 2, right: 2 });
  fx.deps = PERMISSIVE;
  fx.runtime.cores['side-left'].engines = new Array(67108864);   // sparse, 2^26 entries
  const r = api.createAssemblyHotStateBuffer(ctxOpts(fx));
  failsWith(r, /safe allocation limit/);
  assert.equal(r.packet, null);
  failsWith(api.encodeAssemblyHotState({}, { ...encOpts(fx) }), /safe allocation limit/);
});

// ====================================================================== identity
test('14 centre array: non-array, wrong count, holes and non-objects are rejected', () => {
  const fx = makeFixture({ center: 5 });
  const base = { runtime: fx.runtime, deps: DEPS };
  [undefined, null, {}, 'abc'].forEach((v) => failsWith(api.createAssemblyHotStateBuffer({ ...base, centerEngines: v }), /centerEngines must be/));
  failsWith(api.createAssemblyHotStateBuffer({ ...base, centerEngines: fx.centerEngines.slice(0, 4) }), /count mismatch.*has 4.*expects 5/);
  failsWith(api.createAssemblyHotStateBuffer({ ...base, centerEngines: fx.centerEngines.concat([makeEngine({ id: 'X' })]) }), /count mismatch.*has 6/);
  failsWith(api.createAssemblyHotStateBuffer({ ...base, centerEngines: [] }), /count mismatch/);
  const holey = fx.centerEngines.slice(); holey[2] = null;
  failsWith(api.createAssemblyHotStateBuffer({ ...base, centerEngines: holey }), /not an object/);
  // the same checks protect encode / validate / decode on an existing packet
  const p = readyPacket(setValues(makeFixture({ center: 5 })));
  const fx2 = setValues(makeFixture({ center: 5 }));
  const short = fx2.centerEngines.slice(0, 3);
  failsWith(api.encodeAssemblyHotState(p, { runtime: fx2.runtime, centerEngines: short, centerFuelKg: 1, deps: DEPS }), /count mismatch/);
  failsWith(api.validateAssemblyHotStatePacket(p, { runtime: fx2.runtime, centerEngines: short, deps: DEPS }), /count mismatch/);
  failsWith(api.decodeAssemblyHotState(p, { runtime: fx2.runtime, centerEngines: short, deps: DEPS }), /count mismatch/);
});

test('15 centre engine slot order and ids are verified against centerBinding', () => {
  const fx = makeFixture({ center: 5 });
  const swapped = fx.centerEngines.slice(); [swapped[1], swapped[2]] = [swapped[2], swapped[1]];
  const r = api.createAssemblyHotStateBuffer({ runtime: fx.runtime, centerEngines: swapped, deps: DEPS });
  failsWith(r, /slot mismatch at index 1.*"E45".*"E0"/);
  const renamed = fx.centerEngines.map((e, i) => (i === 3 ? makeEngine({ id: 'WRONG' }) : e));
  failsWith(api.createAssemblyHotStateBuffer({ runtime: fx.runtime, centerEngines: renamed, deps: DEPS }), /slot mismatch at index 3/);
  // centre engines need NO uid metadata: the fixture centre engines carry none
  assert.equal(fx.centerEngines.every((e) => !('uid' in e)), true);
  assert.equal(api.createAssemblyHotStateBuffer(ctxOpts(fx)).ok, true);
});

test('16 the same engine object may not appear twice or be shared across cores', () => {
  const fx = makeFixture({ center: 3, left: 3, right: 3 });
  const dup = fx.centerEngines.slice(); dup[2] = dup[1];
  failsWith(api.createAssemblyHotStateBuffer({ runtime: fx.runtime, centerEngines: dup, deps: PERMISSIVE }), /shared/);
  const fx2 = makeFixture({ center: 3, left: 3, right: 3 });
  fx2.runtime.cores['side-right'].engines[1] = fx2.runtime.cores['side-left'].engines[1];
  failsWith(api.createAssemblyHotStateBuffer({ ...ctxOpts(fx2), deps: PERMISSIVE }), /shared/);
  const fx3 = makeFixture({ center: 3, left: 3, right: 3 });
  fx3.centerEngines[0] = fx3.runtime.cores['side-left'].engines[0];
  fx3.centerEngines[0].id = 'C';
  failsWith(api.createAssemblyHotStateBuffer({ ...ctxOpts(fx3), deps: PERMISSIVE }), /shared/);
});

test('17 duplicate or malformed side uids are rejected (real validator)', () => {
  const dupInCore = makeFixture(); dupInCore.runtime.cores['side-left'].engines[3].uid = dupInCore.runtime.cores['side-left'].engines[2].uid;
  failsWith(api.createAssemblyHotStateBuffer(ctxOpts(dupInCore)), /uid/);
  const dupAcross = makeFixture(); dupAcross.runtime.cores['side-right'].engines[0].uid = dupAcross.runtime.cores['side-left'].engines[0].uid;
  failsWith(api.createAssemblyHotStateBuffer(ctxOpts(dupAcross)), /uid/);
  [undefined, null, '', '   ', 42, '__proto__', 'side-left|m0|rocket|s0|WRONG'].forEach((bad) => {
    const f = makeFixture(); f.runtime.cores['side-left'].engines[1].uid = bad;
    failsWith(api.createAssemblyHotStateBuffer(ctxOpts(f)), /uid/, 'uid ' + String(bad));
  });
});

test('18 codec re-checks uids itself even if an injected validator is permissive', () => {
  const dup = makeFixture({ center: 2, left: 3, right: 3 }); dup.deps = PERMISSIVE;
  dup.runtime.cores['side-right'].engines[2].uid = dup.runtime.cores['side-left'].engines[1].uid;
  failsWith(api.createAssemblyHotStateBuffer(ctxOpts(dup)), /Duplicate engine uid/);
  const centreDup = makeFixture({ center: 2, left: 2, right: 2 }); centreDup.deps = PERMISSIVE;
  centreDup.runtime.centerBinding.engineUids[1] = centreDup.runtime.cores['side-left'].engines[0].uid;
  failsWith(api.createAssemblyHotStateBuffer(ctxOpts(centreDup)), /Duplicate engine uid/);
  [undefined, '', 7, '__proto__'].forEach((bad) => {
    const f = makeFixture({ left: 3 }); f.deps = PERMISSIVE;
    f.runtime.cores['side-left'].engines[1].uid = bad;
    failsWith(api.createAssemblyHotStateBuffer(ctxOpts(f)), /no valid uid/, 'uid ' + String(bad));
  });
  const lenMismatch = makeFixture({ center: 3 }); lenMismatch.deps = PERMISSIVE;
  lenMismatch.runtime.centerBinding.engineUids.pop();
  failsWith(api.createAssemblyHotStateBuffer(ctxOpts(lenMismatch)), /same length/);
  const badSlot = makeFixture({ center: 3 }); badSlot.deps = PERMISSIVE;
  badSlot.runtime.centerBinding.engineSlotIds[1] = '';
  failsWith(api.createAssemblyHotStateBuffer(ctxOpts(badSlot)), /engineSlotIds\[1\]/);
});

test('19 layout signature is a canonical JSON array of the full ordered identity', () => {
  const fx = makeFixture({ center: 2, left: 2, right: 3 });
  const sig = makePacket(fx).layoutSignature;
  const arr = JSON.parse(sig);
  assert.ok(Array.isArray(arr));
  assert.deepEqual(arr.slice(0, 9), ['AssemblyStateBuffer', '1B.5b', 1, 1, 'asm-test', 'central-stack', 'body-center', 1, 1]);
  const [cb, sides] = [arr[9], arr[10]];
  assert.deepEqual(cb, ['center', 'center-booster', 0, 'center:0', fx.runtime.centerBinding.engineSlotIds, fx.runtime.centerBinding.engineUids]);
  assert.equal(sides.length, 2);
  assert.deepEqual(sides[0].slice(0, 6), ['side-left', 'left', 'side-rocket', 'side-rocket', 0, 'side-left:0']);
  assert.deepEqual(sides[0][6], fx.runtime.cores['side-left'].engines.map((e) => e.uid));
  assert.deepEqual(sides[0][7], fx.runtime.cores['side-left'].engines.map((e) => e.id));
  assert.deepEqual(sides[1].slice(0, 6), ['side-right', 'right', 'side-rocket', 'side-rocket', 0, 'side-right:0']);
  assert.deepEqual(sides[1][6], fx.runtime.cores['side-right'].engines.map((e) => e.uid));
  // deterministic across separately built, structurally identical runtimes
  assert.equal(makePacket(makeFixture({ center: 2, left: 2, right: 3 })).layoutSignature, sig);
  assert.equal(makePacket(fx).layoutSignature, sig);
});

test('20 identical engine counts but different ordered uids give different signatures and hashes', () => {
  const base = makeFixture({ center: 4, left: 4, right: 4 });
  const reordered = makeFixture({ center: 4, left: 4, right: 4, leftSlots: ['C', 'E45', 'E0', 'E90'] });
  const renamed = makeFixture({ center: 4, left: 4, right: 4, rightSlots: ['C', 'E0', 'E45', 'EXTRA'] });
  const centreRe = makeFixture({ center: 4, left: 4, right: 4, centerSlots: ['E0', 'C', 'E45', 'E90'] });
  const pa = makePacket(base);
  const variants = [reordered, renamed, centreRe].map(makePacket);
  variants.forEach((v) => {
    assert.equal(v.floatLength, pa.floatLength);
    assert.equal(v.byteLength, pa.byteLength);
    assert.deepEqual(v.engineCounts, pa.engineCounts);
    assert.notEqual(v.layoutSignature, pa.layoutSignature);
  });
  assert.equal(new Set([pa].concat(variants).map((v) => v.layoutSignature)).size, 4);
  assert.equal(new Set([pa].concat(variants).map((v) => v.buffer[12])).size, 4, 'header hash should also differ for these cases');
});

test('21 signature cannot collide through delimiter-laden or quote-laden identifiers', () => {
  const odd1 = makeFixture({ center: 2, left: 2, right: 2, leftSlots: ['C', 'a|b'], rightSlots: ['c', 'd'] });
  const odd2 = makeFixture({ center: 2, left: 2, right: 2, leftSlots: ['C', 'a'], rightSlots: ['b|c', 'd'] });
  const odd3 = makeFixture({ center: 2, left: 2, right: 2, leftSlots: ['C', 'a","b'], rightSlots: ['c', 'd'] });
  const odd4 = makeFixture({ center: 2, left: 2, right: 2, leftSlots: ['C', 'a%7Cb'], rightSlots: ['c', 'd'] });
  const sigs = [odd1, odd2, odd3, odd4].map((f) => makePacket(f).layoutSignature);
  assert.equal(new Set(sigs).size, 4);
  sigs.forEach((s) => assert.ok(Array.isArray(JSON.parse(s))));
});

test('22 every identity input changes the signature (assembly, stack, host, generation, revision, members, tanks, cores)', () => {
  const sig = (mut) => {
    const f = makeFixture({ center: 2, left: 2, right: 2 }); f.deps = PERMISSIVE; mut(f.runtime, f);
    const r = api.createAssemblyHotStateBuffer(ctxOpts(f)); assert.equal(r.ok, true, JSON.stringify(r.errors));
    return r.packet.layoutSignature;
  };
  const base = sig(() => {});
  const mutations = {
    assemblyId: (r) => { r.assemblyId = 'asm-other'; },
    centralStackId: (r) => { r.centralStackId = 'stack-other'; },
    hostBodyId: (r) => { r.hostBodyId = 'host-other'; },
    runtimeGeneration: (r) => { r.runtimeGeneration = 2; },
    layoutRevision: (r) => { r.layoutRevision = 2; },
    centerMember: (r) => { r.centerBinding.memberId = 'other-booster'; },
    centerTank: (r) => { r.centerBinding.tankKey = 'center:1'; },
    centerSlotIds: (r, f) => { r.centerBinding.engineSlotIds[0] = 'Z'; f.centerEngines[0].id = 'Z'; },
    centerUids: (r) => { r.centerBinding.engineUids[0] = 'Z|uid'; },
    leftRecord: (r) => { r.cores['side-left'].recordId = 'other-rocket'; },
    leftMember: (r) => { r.cores['side-left'].memberId = 'other-member'; },
    leftTank: (r) => { r.cores['side-left'].tankKey = 'side-left:9'; },
    leftSlot: (r) => { r.cores['side-left'].slotId = 'left2'; },
    rightRecord: (r) => { r.cores['side-right'].recordId = 'other-rocket'; },
    rightEngineUid: (r) => { r.cores['side-right'].engines[1].uid = 'changed'; },
    rightEngineId: (r) => { r.cores['side-right'].engines[1].id = 'changed'; },
  };
  const seen = new Set([base]);
  Object.keys(mutations).forEach((k) => {
    const s = sig(mutations[k]);
    assert.notEqual(s, base, k + ' must change the signature');
    seen.add(s);
  });
  assert.equal(seen.size, Object.keys(mutations).length + 1, 'each mutation yields a distinct signature');
});

test('23 the same member design used by both side cores stays independent and correctly ordered', () => {
  const fx = setValues(makeFixture({ center: 3, left: 4, right: 4 }));
  const L = fx.runtime.cores['side-left']; const R = fx.runtime.cores['side-right'];
  assert.equal(L.memberId, R.memberId);
  assert.equal(L.recordId, R.recordId);
  assert.ok(L.engines.every((e, i) => e.uid.startsWith('side-left|') && e.uid !== R.engines[i].uid));
  const p = readyPacket(fx);
  const ids = JSON.parse(p.layoutSignature)[10];
  assert.notDeepEqual(ids[0][6], ids[1][6]);
  // identical slot ids in both cores: values must still land on the right core
  zeroHot(fx);
  const before = bufSnap(p.buffer);
  assert.equal(api.decodeAssemblyHotState(p, ctxOpts(fx)).ok, true);
  assert.equal(bufSnap(p.buffer), before);
  assert.notEqual(L.engines[0].massFlowRate, R.engines[0].massFlowRate);
  assert.equal(L.engines[0].massFlowRate, p.buffer[p.payloadOffsets['side-left']]);
  assert.equal(R.engines[0].massFlowRate, p.buffer[p.payloadOffsets['side-right']]);
  assert.equal(L.fuelKg, 1234.5);
  assert.equal(R.fuelKg, 2345.25);
});

test('24 per-core regions are independent: changing one core only rewrites its own region', () => {
  const fx = setValues(makeFixture({ center: 3, left: 4, right: 5 }));
  const p = readyPacket(fx);
  const before = Array.from(p.buffer);
  fx.runtime.cores['side-right'].engines[4].massFlowRate = 99;
  fx.runtime.cores['side-right'].fuelKg = 4321;
  assert.equal(api.encodeAssemblyHotState(p, encOpts(fx)).ok, true);
  const after = Array.from(p.buffer);
  const changed = after.map((v, i) => (v !== before[i] ? i : -1)).filter((i) => i >= 0);
  assert.deepEqual(changed, [10, p.payloadOffsets['side-right'] + 4 * 4]);
  assert.equal(after[10], 4321);
  assert.equal(after[p.payloadOffsets['side-right'] + 16], 99);
});

// ====================================================================== round trip
test('25 all four hot fields survive encode/decode, including fractional and negative gimbal values', () => {
  const fx = makeFixture({ center: 3, left: 3, right: 3 });
  const vals = [[0, 0, 0, 0], [249.999999, 0.1 + 0.2, -7.999999, -1e-9], [1e-300, 123456789.123456789, 8, 12345.5]];
  allEngines(fx).forEach((e, k) => {
    const v = vals[k % 3];
    [e.massFlowRate, e.currentF, e.gimbalDeg, e.gimbalRateActDegS] = v;
  });
  const want = allEngines(fx).map((e) => [e.massFlowRate, e.currentF, e.gimbalDeg, e.gimbalRateActDegS]);
  const p = readyPacket(fx);
  zeroHot(fx);
  assert.equal(api.decodeAssemblyHotState(p, ctxOpts(fx)).ok, true);
  allEngines(fx).forEach((e, k) => {
    const got = [e.massFlowRate, e.currentF, e.gimbalDeg, e.gimbalRateActDegS];
    got.forEach((g, i) => assert.ok(Object.is(g, want[k][i]), 'engine ' + k + ' field ' + i + ': ' + g + ' vs ' + want[k][i]));
  });
});

test('26 all three fuel values survive; centre fuel is RETURNED, side fuel is written to the runtime', () => {
  const fx = setValues(makeFixture());
  const p = readyPacket(fx);
  fx.runtime.cores['side-left'].fuelKg = 0;
  fx.runtime.cores['side-right'].fuelKg = 0;
  const d = api.decodeAssemblyHotState(p, ctxOpts(fx));
  assert.equal(d.ok, true);
  assert.equal(d.centerFuelKg, 54321.75);
  assert.deepEqual(plain(d.sideFuelKg), { 'side-left': 1234.5, 'side-right': 2345.25 });
  assert.equal(fx.runtime.cores['side-left'].fuelKg, 1234.5);
  assert.equal(fx.runtime.cores['side-right'].fuelKg, 2345.25);
  assert.deepEqual(plain(d.engineCounts), { center: 9, 'side-left': 9, 'side-right': 9 });
  // no body/fuel property was invented anywhere on the supplied objects
  assert.equal('centerFuelKg' in fx.runtime, false);
  assert.equal('fuelKg' in fx.runtime.centerBinding, false);
  assert.equal(fx.centerEngines.some((e) => 'fuelKg' in e || 'centerFuelKg' in e), false);
  assert.equal(fx.runtime.centerBinding.engineUids.length, 9);
});

test('27 cold/command fields (NaN sentinels, targets, design values) are untouched by encode and decode', () => {
  const fx = setValues(makeFixture({ center: 3, left: 3, right: 3 }));
  allEngines(fx).forEach((e, k) => { e.targetMassFlowRate = 111 + k; e.targetGimbalDeg = -3 - k; e.targetGimbalRateDegS = k % 2 ? NaN : 4.5; e.targetGimbalAccelDegS2 = NaN; });
  const cold = () => snap(allEngines(fx).map((e) => ({
    t: [e.targetMassFlowRate, e.targetGimbalDeg, e.targetGimbalRateDegS, e.targetGimbalAccelDegS2],
    d: [e.Fmax, e.Fmin, e.Ve, e.maxMassFlowRate, e.gimbalMaxDeg, e.gimbal, e.id, e.uid],
  })));
  const before = cold();
  const p = readyPacket(fx);
  assert.equal(cold(), before);
  setValues(fx, 3);
  assert.equal(api.decodeAssemblyHotState(p, ctxOpts(fx)).ok, true);
  assert.equal(cold(), before);
  assert.ok(Number.isNaN(fx.centerEngines[1].targetGimbalRateDegS));
  assert.ok(Number.isNaN(fx.centerEngines[0].targetGimbalAccelDegS2));
  assert.ok(Object.is(fx.runtime.cores['side-left'].engines[0].targetGimbalRateDegS, NaN));
  // the buffer carries nothing but the 4 hot fields: header + 4 floats per engine
  assert.equal(p.buffer.length, 13 + 4 * 9);
});

test('28 engine objects, arrays and runtime keep their identity; decode adds no properties', () => {
  const fx = setValues(makeFixture({ center: 4, left: 5, right: 6 }));
  const p = readyPacket(fx);
  const L = fx.runtime.cores['side-left']; const R = fx.runtime.cores['side-right'];
  const refs = {
    runtime: fx.runtime, cores: fx.runtime.cores, L, R, ce: fx.centerEngines, le: L.engines, re: R.engines,
    centerObjs: fx.centerEngines.slice(), leftObjs: L.engines.slice(), rightObjs: R.engines.slice(), cb: fx.runtime.centerBinding,
  };
  const keys = allEngines(fx).map((e) => Object.keys(e).join(','));
  const runtimeKeys = Object.keys(fx.runtime).join(',') + '|' + Object.keys(L).join(',') + '|' + Object.keys(R).join(',');
  setValues(fx, 7);
  assert.equal(api.decodeAssemblyHotState(p, ctxOpts(fx)).ok, true);
  assert.equal(fx.runtime, refs.runtime);
  assert.equal(fx.runtime.cores, refs.cores);
  assert.equal(fx.runtime.cores['side-left'], refs.L);
  assert.equal(fx.runtime.cores['side-right'], refs.R);
  assert.equal(fx.runtime.centerBinding, refs.cb);
  assert.equal(fx.centerEngines, refs.ce);
  assert.equal(L.engines, refs.le);
  assert.equal(R.engines, refs.re);
  fx.centerEngines.forEach((e, i) => assert.equal(e, refs.centerObjs[i]));
  L.engines.forEach((e, i) => assert.equal(e, refs.leftObjs[i]));
  R.engines.forEach((e, i) => assert.equal(e, refs.rightObjs[i]));
  assert.deepEqual(allEngines(fx).map((e) => Object.keys(e).join(',')), keys);
  assert.equal(Object.keys(fx.runtime).join(',') + '|' + Object.keys(L).join(',') + '|' + Object.keys(R).join(','), runtimeKeys);
});

test('29 a packet encoded from one runtime can be decoded into a structurally identical separate runtime', () => {
  const src = setValues(makeFixture({ center: 5, left: 7, right: 3 }), 2);
  const dst = makeFixture({ center: 5, left: 7, right: 3 });   // fresh objects, same identity/layout
  const p = readyPacket(src);
  assert.equal(api.validateAssemblyHotStatePacket(p, ctxOpts(dst)).ok, true);
  const d = api.decodeAssemblyHotState(p, ctxOpts(dst));
  assert.equal(d.ok, true);
  assert.equal(snap(allEngines(dst).map((e) => [e.massFlowRate, e.currentF, e.gimbalDeg, e.gimbalRateActDegS])),
    snap(allEngines(src).map((e) => [e.massFlowRate, e.currentF, e.gimbalDeg, e.gimbalRateActDegS])));
  assert.equal(dst.runtime.cores['side-left'].fuelKg, src.runtime.cores['side-left'].fuelKg);
  assert.equal(d.centerFuelKg, src.centerFuelKg);
});

test('30 validateAssemblyHotStatePacket accepts a good packet without side effects and rejects bad inputs', () => {
  const fx = setValues(makeFixture());
  const p = readyPacket(fx);
  const before = stateSnap(fx); const bb = bufSnap(p.buffer);
  const r = api.validateAssemblyHotStatePacket(p, ctxOpts(fx));
  assert.equal(r.ok, true);
  assert.deepEqual(plain(r.errors), []);
  assert.equal(stateSnap(fx), before);
  assert.equal(bufSnap(p.buffer), bb);
  [null, undefined, 5, 'x', [], {}].forEach((bad) => failsWith(api.validateAssemblyHotStatePacket(bad, ctxOpts(fx)), /packet must be an object|schemaVersion/));
  failsWith(api.validateAssemblyHotStatePacket(p, null), /Options must be an object/);
  failsWith(api.validateAssemblyHotStatePacket(makePacket(fx), ctxOpts(fx)), /finite number/, 'never-encoded buffer');
});

// =================================================== stale and malformed packets
function rebuilt(over) { return setValues(makeFixture(over)); }
function mustReject(p, fx, re, msg) {
  failsWith(api.validateAssemblyHotStatePacket(p, ctxOpts(fx)), re, msg + ' [validate]');
  failsWith(api.encodeAssemblyHotState(p, encOpts(fx)), re, msg + ' [encode]');
  const before = stateSnap(fx);
  failsWith(api.decodeAssemblyHotState(p, ctxOpts(fx)), re, msg + ' [decode]');
  assert.equal(stateSnap(fx), before, msg + ': decode must not modify anything');
}

// Corrupted PAYLOAD cells: validate and decode must reject; encode simply overwrites them.
function payloadReject(p, fx, re, msg) {
  failsWith(api.validateAssemblyHotStatePacket(p, ctxOpts(fx)), re, msg + ' [validate]');
  const before = stateSnap(fx);
  failsWith(api.decodeAssemblyHotState(p, ctxOpts(fx)), re, msg + ' [decode]');
  assert.equal(stateSnap(fx), before, msg + ': decode must not modify anything');
}

test('31 a packet from an older runtime generation is rejected everywhere', () => {
  const old = readyPacket(rebuilt({ generation: 1 }));
  mustReject(old, rebuilt({ generation: 2 }), /Stale packet: runtimeGeneration/, 'older generation');
  const newer = readyPacket(rebuilt({ generation: 5 }));
  mustReject(newer, rebuilt({ generation: 4 }), /runtimeGeneration/, 'newer generation');
});

test('32 a packet from an older layout revision is rejected everywhere', () => {
  const old = readyPacket(rebuilt({ revision: 1 }));
  mustReject(old, rebuilt({ revision: 2 }), /Stale packet: layoutRevision/, 'older revision');
});

test('33 same-count structural rebuild with different uids is rejected even with identical lengths', () => {
  const a = rebuilt({ center: 4, left: 4, right: 4 });
  const pa = readyPacket(a);
  const b = rebuilt({ center: 4, left: 4, right: 4, leftSlots: ['C', 'E45', 'E0', 'E90'] });   // same counts, reordered uids
  assert.equal(makePacket(b).byteLength, pa.byteLength);
  mustReject(pa, b, /layoutSignature/, 'reordered left uids');
  const c = rebuilt({ center: 4, left: 4, right: 4, rightSlots: ['C', 'E0', 'E45', 'E999'] });
  mustReject(pa, c, /layoutSignature/, 'renamed right slot');
  const d = rebuilt({ center: 4, left: 4, right: 4, centerSlots: ['C', 'E0', 'E90', 'E45'] });
  mustReject(pa, d, /layoutSignature/, 'reordered centre slots');
  const e = rebuilt({ center: 4, left: 4, right: 4, sideMember: 'other-side-rocket' });
  mustReject(pa, e, /layoutSignature/, 'different side member (all side uids change)');
  const f = rebuilt({ center: 4, left: 4, right: 4, assemblyId: 'asm-other' });
  mustReject(pa, f, /layoutSignature/, 'different assembly id');
});

test('34 forged metadata is rejected: wrong layoutSignature, schema, counts, offsets, float and byte length', () => {
  const fx = rebuilt({ center: 3, left: 4, right: 5 });
  const p = readyPacket(fx);
  const forge = (patch) => Object.assign({}, p, patch);
  mustReject(forge({ layoutSignature: 'x' }), fx, /layoutSignature/, 'wrong signature');
  mustReject(forge({ layoutSignature: p.layoutSignature + ' ' }), fx, /layoutSignature/, 'signature + space');
  mustReject(forge({ layoutSignature: undefined }), fx, /layoutSignature/, 'missing signature');
  mustReject(forge({ schemaVersion: 2 }), fx, /schemaVersion/, 'wrong schema');
  mustReject(forge({ runtimeGeneration: 2 }), fx, /runtimeGeneration/, 'metadata generation');
  mustReject(forge({ layoutRevision: 2 }), fx, /layoutRevision/, 'metadata revision');
  mustReject(forge({ engineCounts: { center: 3, 'side-left': 5, 'side-right': 4 } }), fx, /engineCounts/, 'swapped counts');
  mustReject(forge({ engineCounts: { center: 3, 'side-left': 4 } }), fx, /engineCounts/, 'missing count');
  mustReject(forge({ engineCounts: { center: 3, 'side-left': 4, 'side-right': 5, extra: 1 } }), fx, /engineCounts/, 'extra count key');
  mustReject(forge({ engineCounts: undefined }), fx, /engineCounts/, 'no counts');
  mustReject(forge({ payloadOffsets: { center: 13, 'side-left': 25, 'side-right': 40 } }), fx, /payloadOffsets/, 'bad offsets');
  mustReject(forge({ floatLength: p.floatLength + 1 }), fx, /floatLength/, 'wrong float length');
  mustReject(forge({ floatLength: '73' }), fx, /floatLength/, 'string float length');
  mustReject(forge({ byteLength: p.byteLength + 8 }), fx, /byteLength/, 'wrong byte length');
  mustReject(forge({ byteLength: p.floatLength }), fx, /byteLength/, 'byteLength equals floats');
});

test('35 engine-count mismatch between packet and runtime (different counts, different length)', () => {
  const p = readyPacket(rebuilt({ center: 3, left: 4, right: 5 }));
  mustReject(p, rebuilt({ center: 3, left: 4, right: 6 }), /engineCounts|floatLength|layoutSignature/, 'extra right engine');
  mustReject(p, rebuilt({ center: 2, left: 4, right: 5 }), /engineCounts/, 'fewer centre engines');
  mustReject(p, rebuilt({ center: 3, left: 5, right: 4 }), /engineCounts/, 'same total, shifted counts');
  const sameTotal = rebuilt({ center: 3, left: 5, right: 4 });
  assert.equal(makePacket(sameTotal).floatLength, p.floatLength, 'same total length, different shape');
});

test('36 wrong Float64Array length and wrong typed-array types are rejected', () => {
  const fx = rebuilt({ center: 2, left: 2, right: 2 });
  const p = readyPacket(fx);
  const n = p.floatLength;
  const withBuf = (buffer) => Object.assign({}, p, { buffer });
  mustReject(withBuf(new Float64Array(n - 1)), fx, /requires exactly/, 'one float short');
  mustReject(withBuf(new Float64Array(n + 1)), fx, /requires exactly/, 'one float long');
  mustReject(withBuf(new Float64Array(n * 2)), fx, /requires exactly/, 'double length');
  mustReject(withBuf(new Float32Array(n)), fx, /must be a Float64Array/, 'Float32Array');
  mustReject(withBuf(new Uint8Array(n * 8)), fx, /must be a Float64Array/, 'Uint8Array same bytes');
  mustReject(withBuf(new Int32Array(n * 2)), fx, /must be a Float64Array/, 'Int32Array same bytes');
  mustReject(withBuf(Array.from(p.buffer)), fx, /must be a Float64Array/, 'plain array');
  mustReject(withBuf(p.buffer.buffer), fx, /must be a Float64Array/, 'bare ArrayBuffer');
  mustReject(withBuf(null), fx, /must be a Float64Array/, 'null');
  mustReject(withBuf({ length: n, byteLength: n * 8, [Symbol.toStringTag]: 'Float64Array' }), fx, /must be a Float64Array/, 'spoofed tag');
  // a sub-view into a larger ArrayBuffer: right length, wrong backing store
  const big = new Float64Array(n + 8); big.set(p.buffer, 8);
  mustReject(withBuf(big.subarray(8)), fx, /whole-ArrayBuffer view/, 'offset sub-view');
  const padded = new Float64Array(new ArrayBuffer((n + 4) * 8), 0, n); padded.set(p.buffer);
  mustReject(withBuf(padded), fx, /whole-ArrayBuffer view/, 'view over larger buffer');
});

test('37 wrong magic, schema or header values are rejected (validate/encode/decode, nothing modified)', () => {
  const fx = rebuilt({ center: 2, left: 3, right: 4 });
  const p = readyPacket(fx);
  const names = { 0: /magic/, 1: /schemaVersion/, 2: /runtimeGeneration/, 3: /layoutRevision/, 4: /coreCount/,
    5: /centerEngineCount/, 6: /leftEngineCount/, 7: /rightEngineCount/, 11: /totalEngineCount/, 12: /layoutHash/ };
  Object.keys(names).forEach((i) => {
    const orig = p.buffer[i];
    [orig + 1, orig - 1, NaN, Infinity, -orig, 0.5].forEach((bad) => {
      if (Object.is(bad, orig)) return;
      p.buffer[i] = bad;
      mustReject(p, fx, names[i], 'header[' + i + ']=' + bad);
    });
    p.buffer[i] = orig;
  });
  assert.equal(api.validateAssemblyHotStatePacket(p, ctxOpts(fx)).ok, true, 'restored packet is valid again');
});

test('38 detached or empty buffers are rejected, not crashed on', () => {
  const fx = rebuilt({ center: 2, left: 2, right: 2 });
  const p = readyPacket(fx);
  mustReject(Object.assign({}, p, { buffer: new Float64Array(0) }), fx, /empty or detached/, 'empty');
  const victim = readyPacket(fx);
  structuredClone(victim.buffer.buffer, { transfer: [victim.buffer.buffer] });   // detaches victim.buffer
  assert.equal(victim.buffer.length, 0);
  mustReject(victim, fx, /empty or detached/, 'detached');
});

test('39 non-finite payload and fuel values in the buffer are rejected on decode/validate', () => {
  const fx = rebuilt({ center: 2, left: 2, right: 2 });
  const p = readyPacket(fx);
  const cells = [8, 9, 10, 13, 14, 15, 16, p.payloadOffsets['side-left'] + 2, p.payloadOffsets['side-right'] + 7];
  cells.forEach((i) => {
    const orig = p.buffer[i];
    [NaN, Infinity, -Infinity].forEach((bad) => {
      p.buffer[i] = bad;
      payloadReject(p, fx, /finite number/, 'cell ' + i + '=' + bad);
    });
    p.buffer[i] = orig;
  });
  assert.equal(api.decodeAssemblyHotState(p, ctxOpts(fx)).ok, true);
});

test('40 negative flow/force/fuel and over-capacity side fuel are rejected from the buffer (decode) and from sources (encode)', () => {
  const fx = rebuilt({ center: 2, left: 2, right: 2 });
  const p = readyPacket(fx);
  const L = p.payloadOffsets['side-left'];
  const poke = (i, v, re, msg) => { const o = p.buffer[i]; p.buffer[i] = v; payloadReject(p, fx, re, msg); p.buffer[i] = o; };
  poke(13, -0.001, /massFlowRate must be >= 0/, 'negative flow centre');
  poke(L, -1, /massFlowRate must be >= 0/, 'negative flow left');
  poke(13, 250.0001, /exceeds maxMassFlowRate/, 'flow above max');
  poke(14, -1, /currentF must be >= 0/, 'negative force');
  poke(8, -1, /centerFuelKg must be >= 0/, 'negative centre fuel');
  poke(9, -1, /side-left: fuelKg must be >= 0/, 'negative left fuel');
  poke(10, -1, /side-right: fuelKg must be >= 0/, 'negative right fuel');
  poke(9, 80000.001, /exceeds capacityKg/, 'left fuel over capacity');
  poke(10, 1e12, /exceeds capacityKg/, 'right fuel over capacity');
  const enc = (mut, re, msg) => {
    const f = rebuilt({ center: 2, left: 2, right: 2 }); const pp = makePacket(f);
    mut(f); const before = bufSnap(pp.buffer);
    failsWith(api.encodeAssemblyHotState(pp, encOpts(f)), re, msg);
    assert.equal(bufSnap(pp.buffer), before, msg + ': buffer untouched');
  };
  enc((f) => { f.centerEngines[0].massFlowRate = -1; }, /massFlowRate must be >= 0/, 'encode negative flow');
  enc((f) => { f.centerEngines[0].massFlowRate = 250.5; }, /exceeds maxMassFlowRate/, 'encode flow > max');
  enc((f) => { f.centerEngines[1].currentF = -5; }, /currentF must be >= 0/, 'encode negative force');
  enc((f) => { f.centerFuelKg = -1; }, /centerFuelKg must be >= 0/, 'encode negative centre fuel');
  enc((f) => { f.runtime.cores['side-left'].fuelKg = -1; }, /fuelKg/, 'encode negative side fuel (real validator)');
  enc((f) => { f.runtime.cores['side-left'].fuelKg = 80001; }, /fuelKg/, 'encode over capacity (real validator)');
  enc((f) => { f.deps = PERMISSIVE; f.runtime.cores['side-right'].fuelKg = 80001; }, /exceeds capacityKg/, 'codec over-capacity check on its own');
  enc((f) => { f.deps = PERMISSIVE; f.runtime.cores['side-right'].fuelKg = -2; }, /must be >= 0/, 'codec negative side fuel on its own');
  enc((f) => { f.deps = PERMISSIVE; f.runtime.cores['side-right'].capacityKg = 0; }, /capacityKg must be a finite number > 0/, 'unusable capacity');
});

test('41 centerFuelKg must be a finite non-negative number; no upper bound or inference', () => {
  const fx = rebuilt({ center: 2, left: 2, right: 2 });
  const p = makePacket(fx);
  [undefined, null, '5', NaN, Infinity, -Infinity, -0.0001, {}, [], true].forEach((bad) => {
    failsWith(api.encodeAssemblyHotState(p, { ...encOpts(fx), centerFuelKg: bad }), /centerFuelKg/, 'centerFuelKg ' + String(bad));
  });
  assert.equal(api.encodeAssemblyHotState(p, { ...encOpts(fx), centerFuelKg: 0 }).ok, true);
  assert.equal(p.buffer[8], 0);
  assert.equal(api.encodeAssemblyHotState(p, { ...encOpts(fx), centerFuelKg: 9.9e9 }).ok, true, 'no invented centre capacity');
  assert.equal(p.buffer[8], 9.9e9);
  const missing = { runtime: fx.runtime, centerEngines: fx.centerEngines, deps: fx.deps };
  failsWith(api.encodeAssemblyHotState(p, missing), /centerFuelKg/, 'omitted centerFuelKg is never inferred');
});

test('42 invalid engine values are rejected on encode: missing, non-numeric, non-finite, accessors', () => {
  const fields = ['massFlowRate', 'currentF', 'gimbalDeg', 'gimbalRateActDegS'];
  fields.forEach((field) => {
    [NaN, Infinity, -Infinity, '1', null, undefined, {}, [], true].forEach((bad) => {
      const fx = setValues(rebuilt({ center: 2, left: 2, right: 2 })); const p = readyPacket(fx);
      fx.runtime.cores['side-right'].engines[1][field] = bad;
      const before = bufSnap(p.buffer);
      failsWith(api.encodeAssemblyHotState(p, encOpts(fx)), new RegExp(field + ' must be a finite number'), field + '=' + String(bad));
      assert.equal(bufSnap(p.buffer), before);
    });
    const fx = setValues(rebuilt({ center: 2, left: 2, right: 2 })); const p = readyPacket(fx);
    delete fx.centerEngines[1][field];
    failsWith(api.encodeAssemblyHotState(p, encOpts(fx)), new RegExp(field + ' is missing'), field + ' missing');
    const fx2 = setValues(rebuilt({ center: 2, left: 2, right: 2 })); const p2 = readyPacket(fx2);
    Object.defineProperty(fx2.centerEngines[0], field, { get() { return 1; }, enumerable: true, configurable: true });
    failsWith(api.encodeAssemblyHotState(p2, encOpts(fx2)), /plain data property/, field + ' accessor');
  });
});

test('43 gimbal rules: fixed engines must be neutral; gimballed engines are checked against gimbalMaxDeg (no clamping)', () => {
  const fx = setValues(rebuilt({ center: 3, left: 3, right: 3 }));
  fx.runtime.cores['side-right'].engines[2].gimbal = false;
  fx.centerEngines[2].gimbal = false;
  setValues(fx);   // neutral for fixed engines
  const p = readyPacket(fx);
  const fixedR = fx.runtime.cores['side-right'].engines[2];
  fixedR.gimbalDeg = 0.1;
  failsWith(api.encodeAssemblyHotState(p, encOpts(fx)), /fixed \(non-gimballed\) engine has non-neutral gimbalDeg/);
  fixedR.gimbalDeg = 0; fixedR.gimbalRateActDegS = -0.1;
  failsWith(api.encodeAssemblyHotState(p, encOpts(fx)), /non-neutral gimbalRateActDegS/);
  fixedR.gimbalRateActDegS = -0;   // negative zero is neutral
  assert.equal(api.encodeAssemblyHotState(p, encOpts(fx)).ok, true);
  const fixedC = fx.centerEngines[2];
  fixedC.gimbalDeg = 1;
  failsWith(api.encodeAssemblyHotState(p, encOpts(fx)), /center engine #2.*non-neutral/);
  fixedC.gimbalDeg = 0;
  // limit: exactly +/- gimbalMaxDeg is fine, anything beyond is rejected and never clamped
  const g = fx.runtime.cores['side-left'].engines[1];
  g.gimbalDeg = 8; assert.equal(api.encodeAssemblyHotState(p, encOpts(fx)).ok, true);
  g.gimbalDeg = -8; assert.equal(api.encodeAssemblyHotState(p, encOpts(fx)).ok, true);
  g.gimbalDeg = 8.0000001; failsWith(api.encodeAssemblyHotState(p, encOpts(fx)), /exceeds gimbalMaxDeg 8/);
  g.gimbalDeg = -9; failsWith(api.encodeAssemblyHotState(p, encOpts(fx)), /exceeds gimbalMaxDeg/);
  g.gimbalDeg = 0.5;
  [undefined, NaN, -1, Infinity, '8'].forEach((bad) => {
    g.gimbalMaxDeg = bad;
    failsWith(api.encodeAssemblyHotState(p, encOpts(fx)), /gimbalMaxDeg is not a finite number >= 0/, 'gimbalMaxDeg ' + String(bad));
  });
  g.gimbalMaxDeg = 0; g.gimbalDeg = 0; assert.equal(api.encodeAssemblyHotState(p, encOpts(fx)).ok, true, 'zero travel, zero angle');
  g.gimbalDeg = 0.001; failsWith(api.encodeAssemblyHotState(p, encOpts(fx)), /exceeds gimbalMaxDeg 0/);
  // decode applies the same rules to values carried by the buffer
  g.gimbalMaxDeg = 8; g.gimbalDeg = 0.5;
  const q = readyPacket(fx);
  const gi = q.payloadOffsets['side-left'] + 4 + 2;
  q.buffer[gi] = 8.5; payloadReject(q, fx, /exceeds gimbalMaxDeg/, 'buffer gimbal over limit');
  q.buffer[gi] = 0.5;
  q.buffer[q.payloadOffsets['side-right'] + 8 + 2] = 0.25; payloadReject(q, fx, /fixed \(non-gimballed\) engine/, 'buffer gimbal on fixed engine');
});

// ============================================================================ atomicity
test('44 a failed encode leaves the previous buffer contents byte-for-byte unchanged', () => {
  const fx = setValues(makeFixture({ center: 4, left: 5, right: 6 }));
  const p = readyPacket(fx);
  const good = bufSnap(p.buffer);
  setValues(fx, 4);
  const lastRight = fx.runtime.cores['side-right'].engines[5];
  lastRight.gimbalRateActDegS = NaN;   // a LATE invalid field
  failsWith(api.encodeAssemblyHotState(p, encOpts(fx)), /side-right engine #5: gimbalRateActDegS/);
  assert.equal(bufSnap(p.buffer), good);
  lastRight.gimbalRateActDegS = 0.5;
  failsWith(api.encodeAssemblyHotState(p, { ...encOpts(fx), centerFuelKg: NaN }), /centerFuelKg/);
  assert.equal(bufSnap(p.buffer), good);
  fx.deps = PERMISSIVE; fx.runtime.cores['side-right'].fuelKg = 123456789;
  failsWith(api.encodeAssemblyHotState(p, encOpts(fx)), /exceeds capacityKg/);
  assert.equal(bufSnap(p.buffer), good);
  fx.runtime.cores['side-right'].fuelKg = 2000; fx.deps = DEPS;
  const stale = readyPacket(rebuilt({ center: 4, left: 5, right: 6, generation: 9 }));
  const staleBefore = bufSnap(stale.buffer);
  failsWith(api.encodeAssemblyHotState(stale, encOpts(fx)), /Stale packet/);
  assert.equal(bufSnap(stale.buffer), staleBefore);
  fx.runtime.cores['side-right'].fuelKg = 2000;
  assert.equal(api.encodeAssemblyHotState(p, encOpts(fx)).ok, true, 'valid encode succeeds afterwards');
  assert.notEqual(bufSnap(p.buffer), good);
});

test('45 a failed decode modifies no engine and no fuel, even when the invalid field is the very last one', () => {
  const fx = setValues(makeFixture({ center: 4, left: 5, right: 6 }));
  const p = readyPacket(fx);
  setValues(fx, 50);                           // different live values: any partial decode would be visible
  fx.runtime.cores['side-left'].fuelKg = 777;
  const before = stateSnap(fx);
  const last = p.payloadOffsets['side-right'] + 4 * 5;
  const cases = [
    [last + 3, NaN, /gimbalRateActDegS must be a finite/],
    [last + 2, 8.5, /exceeds gimbalMaxDeg/],
    [last, -1, /massFlowRate must be >= 0/],
    [last + 1, Infinity, /currentF must be a finite/],
    [10, 80001, /side-right: fuelKg .* exceeds capacityKg/],
    [8, -3, /centerFuelKg must be >= 0/],
  ];
  cases.forEach(([i, bad, re]) => {
    const orig = p.buffer[i]; p.buffer[i] = bad;
    failsWith(api.decodeAssemblyHotState(p, ctxOpts(fx)), re, 'late invalid cell ' + i);
    assert.equal(stateSnap(fx), before, 'cell ' + i + ': no engine/fuel may change');
    p.buffer[i] = orig;
  });
  assert.equal(api.decodeAssemblyHotState(p, ctxOpts(fx)).ok, true);
  assert.notEqual(stateSnap(fx), before);
});

test('46 decode refuses (without partial writes) when any target cannot be written', () => {
  const mk = () => { const f = setValues(makeFixture({ center: 3, left: 3, right: 3 })); const p = readyPacket(f); setValues(f, 40); return { f, p }; };
  let { f, p } = mk();
  Object.freeze(f.runtime.cores['side-right'].engines[2]);
  let before = stateSnap(f);
  failsWith(api.decodeAssemblyHotState(p, ctxOpts(f)), /side-right engine #2: massFlowRate is not writable/);
  assert.equal(stateSnap(f), before);
  ({ f, p } = mk());
  Object.defineProperty(f.centerEngines[2], 'currentF', { value: 5, writable: false, enumerable: true, configurable: true });
  before = stateSnap(f);
  failsWith(api.decodeAssemblyHotState(p, ctxOpts(f)), /center engine #2: currentF is not writable/);
  assert.equal(stateSnap(f), before);
  ({ f, p } = mk());
  Object.defineProperty(f.runtime.cores['side-left'], 'fuelKg', { value: 1, writable: false, enumerable: true, configurable: true });
  before = stateSnap(f);
  failsWith(api.decodeAssemblyHotState(p, ctxOpts(f)), /side-left: fuelKg is not writable/);
  assert.equal(stateSnap(f), before);
  ({ f, p } = mk());
  Object.defineProperty(f.centerEngines[0], 'gimbalDeg', { get() { return 0; }, set() { throw new Error('setter'); }, enumerable: true, configurable: true });
  failsWith(api.decodeAssemblyHotState(p, ctxOpts(f)), /accessor property/);
  assert.equal(f.centerEngines[1].massFlowRate !== p.buffer[13 + 4], true, 'earlier/later engines untouched');
});

test('47 decode rejects stale metadata even when the numeric data looks perfectly valid', () => {
  const a = setValues(makeFixture({ center: 3, left: 3, right: 3 }), 1);
  const stale = readyPacket(a);                                  // numerically valid, current-looking data
  const numericOk = api.validateAssemblyHotStatePacket(stale, ctxOpts(a)); assert.equal(numericOk.ok, true);
  const b = setValues(makeFixture({ center: 3, left: 3, right: 3, generation: 2, revision: 2 }), 9);
  const before = stateSnap(b);
  failsWith(api.decodeAssemblyHotState(stale, ctxOpts(b)), /Stale packet/);
  assert.equal(stateSnap(b), before);
  // and a hand-patched header that "looks" current but keeps the old signature/hash is still caught
  const forged = Object.assign({}, stale, { runtimeGeneration: 2, layoutRevision: 2 });
  const copy = new Float64Array(stale.buffer); copy[2] = 2; copy[3] = 2;
  forged.buffer = copy;
  failsWith(api.decodeAssemblyHotState(forged, ctxOpts(b)), /layoutSignature|layoutHash/);
  assert.equal(stateSnap(b), before);
});

test('48 a never-encoded (freshly created) buffer is rejected on decode instead of zeroing live state', () => {
  const fx = setValues(makeFixture({ center: 2, left: 2, right: 2 }));
  const p = makePacket(fx);
  assert.equal(Number.isNaN(p.buffer[8]), true);
  assert.equal(Number.isNaN(p.buffer[13]), true);
  const before = stateSnap(fx);
  failsWith(api.decodeAssemblyHotState(p, ctxOpts(fx)), /finite number/);
  assert.equal(stateSnap(fx), before);
});

// ====================================================================== legacy codec
function loadLegacy() {
  const ctx = vm.createContext({});
  vm.runInContext(legacySource, ctx, { filename: legacyPath });
  const consts = vm.runInContext(`({
    HOT_STATE_MAX_BODIES, HOT_STATE_MAX_ENGINES_PER_BODY, HOT_STATE_BODY_HEADER_FLOATS,
    HOT_STATE_FLOATS_PER_ENGINE, HOT_STATE_BODY_STRIDE, HOT_STATE_HEADER_FLOATS, HOT_STATE_TOTAL_FLOATS })`, ctx);
  return { ctx, consts };
}
function legacyBody(nEngines) {
  return {
    rx: 100.5, ry: -200.25, vx: 3.5, vy: -4.5, theta: 0.125, omega: -0.0625, fuelMass: 12345.5,
    legs: { progress: 0.5, deployed: true },
    slosh: { offset: 0.1, velocity: -0.2, omega: 3.5, zeta: 0.05 },
    chute: { progress: 0.25 },
    gridFins: { L: { deploy: 10 }, R: { deploy: -20 }, FB: { deploy: 30, control: 4 } },
    engines: Array.from({ length: nEngines }, (_, i) => ({
      massFlowRate: 100 + i, currentF: 300000 + i, gimbalDeg: 0.5 * i, gimbalRateActDegS: -i,
    })),
  };
}
const emptyLegacyBody = (n) => ({ engines: Array.from({ length: n }, () => ({ massFlowRate: 0, currentF: 0, gimbalDeg: 0, gimbalRateActDegS: 0 })) });

test('49 legacy stateBuffer.js constants and fixed Falcon 9 layout are unchanged', () => {
  const { ctx, consts } = loadLegacy();
  assert.equal(consts.HOT_STATE_MAX_BODIES, 10);
  assert.equal(consts.HOT_STATE_MAX_ENGINES_PER_BODY, 16);
  assert.equal(consts.HOT_STATE_BODY_HEADER_FLOATS, 19);
  assert.equal(consts.HOT_STATE_FLOATS_PER_ENGINE, 4);
  assert.equal(consts.HOT_STATE_BODY_STRIDE, 19 + 16 * 4);
  assert.equal(consts.HOT_STATE_HEADER_FLOATS, 1);
  assert.equal(consts.HOT_STATE_TOTAL_FLOATS, 1 + 10 * 83);
  const buf = ctx.createHotStateBuffer();
  assert.equal(buf.length, 831);
  assert.equal(Object.prototype.toString.call(buf), '[object Float64Array]');
  ['createHotStateBuffer', 'encodeHotState', 'decodeHotState'].forEach((n) => assert.equal(typeof ctx[n], 'function', n));
});

test('50 legacy encode/decode still round-trips a representative Falcon 9 body', () => {
  const { ctx } = loadLegacy();
  const buf = ctx.createHotStateBuffer();
  const src = legacyBody(9);
  const enc = ctx.encodeHotState(buf, [src]);
  assert.deepEqual(plain(enc), { ok: true, truncatedBodies: false, truncatedEngines: false });
  assert.equal(buf[0], 1);
  assert.equal(buf[1 + 7], 9, 'engineCount slot');
  const dst = emptyLegacyBody(9);
  const dec = ctx.decodeHotState(buf, [dst]);
  assert.equal(dec.bodyCountMatches, true);
  assert.equal(dst.rx, 100.5); assert.equal(dst.fuelMass, 12345.5);
  assert.equal(dst.legs.deployed, true); assert.equal(dst.legs.progress, 0.5);
  assert.equal(dst.slosh.zeta, 0.05); assert.equal(dst.chute.progress, 0.25);
  assert.equal(dst.gridFins.FB.control, 4);
  dst.engines.forEach((e, i) => {
    assert.deepEqual([e.massFlowRate, e.currentF, e.gimbalDeg, e.gimbalRateActDegS], [100 + i, 300000 + i, 0.5 * i, -i]);
  });
});

test('51 legacy hot-field order equals HOT_ENGINE_FIELDS and legacy keeps its 16-engine truncation behaviour', () => {
  const { ctx } = loadLegacy();
  const buf = ctx.createHotStateBuffer();
  ctx.encodeHotState(buf, [legacyBody(3)]);
  const eb = 1 + 19;
  const legacyOrder = { massFlowRate: buf[eb], currentF: buf[eb + 1], gimbalDeg: buf[eb + 2], gimbalRateActDegS: buf[eb + 3] };
  assert.deepEqual(plain(api.HOT_ENGINE_FIELDS.map((f) => legacyOrder[f])), [100, 300000, 0, 0]);
  assert.deepEqual(plain(api.HOT_ENGINE_FIELDS), ['massFlowRate', 'currentF', 'gimbalDeg', 'gimbalRateActDegS']);
  const big = legacyBody(17);
  const enc = ctx.encodeHotState(buf, [big]);
  assert.deepEqual(plain(enc), { ok: false, truncatedBodies: false, truncatedEngines: true });
  assert.equal(buf[1 + 7], 16);
  const eleven = Array.from({ length: 11 }, () => legacyBody(1));
  assert.equal(ctx.encodeHotState(buf, eleven).truncatedBodies, true);
  // the new codec has no such limit on the same data
  const fx = setValues(makeFixture({ center: 17, left: 1, right: 1 }));
  assert.equal(api.encodeAssemblyHotState(makePacket(fx), encOpts(fx)).ok, true);
});

test('52 the legacy file and the new codec are fully decoupled', () => {
  const legacyCode = stripComments(legacySource);
  assert.equal(/AssemblyStateBuffer|assemblyStateBuffer|validateRuntime|centerBinding|side-left/.test(legacyCode), false);
  const { ctx } = loadLegacy();
  assert.equal('AssemblyStateBuffer' in ctx, false, 'loading the legacy codec defines no assembly global');
  assert.equal(Object.keys(codec.sandbox).includes('createHotStateBuffer'), false, 'loading the new codec defines no legacy global');
  assert.equal(codecSource.includes("require("), false);
});

// ================================================= mandatory engine attributes
const BAD_MAX = [['missing', undefined, true], ['undefined', undefined, false], ['null', null, false], ['NaN', NaN, false],
  ['Infinity', Infinity, false], ['-Infinity', -Infinity, false], ['negative', -1, false], ['string', '250', false],
  ['boolean', true, false], ['object', {}, false], ['array', [250], false]];
const BAD_GIMBAL = [['missing', undefined, true], ['undefined', undefined, false], ['null', null, false], ['0', 0, false],
  ['1', 1, false], ['string "true"', 'true', false], ['object', {}, false], ['NaN', NaN, false]];
function setAttr(engine, key, value, remove) { if (remove) delete engine[key]; else engine[key] = value; }
// Targets: first centre engine, a middle left engine, and the very LAST right engine (late-failure case).
const ATTR_TARGETS = [
  ['center engine #0', (fx) => fx.centerEngines[0]],
  ['side-left engine #1', (fx) => fx.runtime.cores['side-left'].engines[1]],
  ['side-right engine #2', (fx) => fx.runtime.cores['side-right'].engines[2]],
];

test('53 encode: maxMassFlowRate is mandatory and must be a finite number >= 0 (all cores, atomic)', () => {
  ATTR_TARGETS.forEach(([name, pick]) => BAD_MAX.forEach(([kind, value, remove]) => {
    const fx = setValues(makeFixture({ center: 2, left: 3, right: 3 }));
    const p = readyPacket(fx);
    setValues(fx, 5);
    setAttr(pick(fx), 'maxMassFlowRate', value, remove);
    const before = bufSnap(p.buffer);
    failsWith(api.encodeAssemblyHotState(p, encOpts(fx)), new RegExp(name + ': maxMassFlowRate must be a finite number >= 0'), name + ' ' + kind);
    assert.equal(bufSnap(p.buffer), before, name + ' ' + kind + ': buffer untouched');
  }));
  // zero is a valid limit, but then only zero flow is allowed
  const fx = setValues(makeFixture({ center: 2, left: 2, right: 2 }));
  const p = makePacket(fx);
  fx.centerEngines[0].maxMassFlowRate = 0;
  failsWith(api.encodeAssemblyHotState(p, encOpts(fx)), /massFlowRate .* exceeds maxMassFlowRate 0/);
  fx.centerEngines[0].massFlowRate = 0;
  assert.equal(api.encodeAssemblyHotState(p, encOpts(fx)).ok, true);
  // exactly at the limit is accepted, one ulp above is rejected
  fx.centerEngines[0].maxMassFlowRate = 100; fx.centerEngines[0].massFlowRate = 100;
  assert.equal(api.encodeAssemblyHotState(p, encOpts(fx)).ok, true);
  fx.centerEngines[0].massFlowRate = 100 + 1e-12;
  failsWith(api.encodeAssemblyHotState(p, encOpts(fx)), /exceeds maxMassFlowRate 100/);
});

test('54 decode: malformed or missing maxMassFlowRate on any target engine rejects the whole packet, nothing modified', () => {
  ATTR_TARGETS.forEach(([name, pick]) => BAD_MAX.forEach(([kind, value, remove]) => {
    const fx = setValues(makeFixture({ center: 2, left: 3, right: 3 }));
    const p = readyPacket(fx);
    setValues(fx, 60);                       // live values differ: a partial decode would be visible
    fx.runtime.cores['side-left'].fuelKg = 777;
    setAttr(pick(fx), 'maxMassFlowRate', value, remove);
    const before = stateSnap(fx); const bb = bufSnap(p.buffer);
    const opts = ctxOpts(fx);
    failsWith(api.decodeAssemblyHotState(p, opts), new RegExp(name + ': maxMassFlowRate must be a finite number >= 0'), name + ' ' + kind + ' [decode]');
    assert.equal(stateSnap(fx), before, name + ' ' + kind + ': no engine/fuel modified');
    assert.equal(bufSnap(p.buffer), bb);
    failsWith(api.validateAssemblyHotStatePacket(p, opts), /maxMassFlowRate must be/, name + ' ' + kind + ' [validate]');
  }));
  // decode still enforces the upper bound against the packet value
  const fx = setValues(makeFixture({ center: 2, left: 2, right: 2 }));
  const p = readyPacket(fx);
  const last = p.payloadOffsets['side-right'] + 4;
  p.buffer[last] = 250.0000001;
  payloadReject(p, fx, /exceeds maxMassFlowRate 250/, 'packet flow above limit');
});

test('55 encode: gimbal must be an explicit boolean; missing/malformed is never treated as fixed (all cores, atomic)', () => {
  ATTR_TARGETS.forEach(([name, pick]) => BAD_GIMBAL.forEach(([kind, value, remove]) => {
    const fx = setValues(makeFixture({ center: 2, left: 3, right: 3 }));
    const p = readyPacket(fx);
    setValues(fx, 5);
    setAttr(pick(fx), 'gimbal', value, remove);
    const before = bufSnap(p.buffer);
    failsWith(api.encodeAssemblyHotState(p, encOpts(fx)), new RegExp(name + ': gimbal must be an explicit boolean'), name + ' ' + kind);
    assert.equal(bufSnap(p.buffer), before, name + ' ' + kind + ': buffer untouched');
  }));
  // a malformed flag is reported even when the gimbal values are neutral (zero), i.e. it is not "fixed by default"
  const fx = makeFixture({ center: 2, left: 2, right: 2 });
  const p = makePacket(fx);
  delete fx.centerEngines[1].gimbal;
  failsWith(api.encodeAssemblyHotState(p, encOpts(fx)), /center engine #1: gimbal must be an explicit boolean \(got undefined\)/);
  fx.centerEngines[1].gimbal = false;                 // explicit false + neutral state is valid
  assert.equal(api.encodeAssemblyHotState(p, encOpts(fx)).ok, true);
  fx.centerEngines[1].gimbal = true;                  // explicit true + zero angle is valid
  assert.equal(api.encodeAssemblyHotState(p, encOpts(fx)).ok, true);
});

test('56 decode: malformed or missing gimbal on any target engine rejects the whole packet, nothing modified', () => {
  ATTR_TARGETS.forEach(([name, pick]) => BAD_GIMBAL.forEach(([kind, value, remove]) => {
    const fx = setValues(makeFixture({ center: 2, left: 3, right: 3 }));
    const p = readyPacket(fx);
    setValues(fx, 60);
    fx.runtime.cores['side-right'].fuelKg = 888;
    setAttr(pick(fx), 'gimbal', value, remove);
    const before = stateSnap(fx); const bb = bufSnap(p.buffer);
    failsWith(api.decodeAssemblyHotState(p, ctxOpts(fx)), new RegExp(name + ': gimbal must be an explicit boolean'), name + ' ' + kind + ' [decode]');
    assert.equal(stateSnap(fx), before, name + ' ' + kind + ': no engine/fuel modified');
    assert.equal(bufSnap(p.buffer), bb);
    failsWith(api.validateAssemblyHotStatePacket(p, ctxOpts(fx)), /gimbal must be an explicit boolean/, name + ' ' + kind + ' [validate]');
  }));
});

test('57 malformed attributes combine with other errors, are all reported, and a clean engine set still round-trips', () => {
  const fx = setValues(makeFixture({ center: 2, left: 2, right: 2 }));
  const p = readyPacket(fx);
  delete fx.centerEngines[0].maxMassFlowRate;
  fx.runtime.cores['side-left'].engines[0].gimbal = 'yes';
  fx.runtime.cores['side-right'].engines[1].massFlowRate = NaN;
  const before = bufSnap(p.buffer);
  const r = api.encodeAssemblyHotState(p, encOpts(fx));
  failsWith(r, /center engine #0: maxMassFlowRate/);
  assert.ok(r.errors.some((e) => /side-left engine #0: gimbal must be an explicit boolean/.test(e)));
  assert.ok(r.errors.some((e) => /side-right engine #1: massFlowRate must be a finite/.test(e)));
  assert.equal(bufSnap(p.buffer), before);
  const ok = setValues(makeFixture({ center: 3, left: 3, right: 3 }));
  const q = readyPacket(ok);
  zeroHot(ok);
  assert.equal(api.decodeAssemblyHotState(q, ctxOpts(ok)).ok, true);
  assert.equal(ok.centerEngines[0].massFlowRate, 10);
});
