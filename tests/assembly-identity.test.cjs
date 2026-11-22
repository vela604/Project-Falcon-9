// Standalone regression tests for Falcon Heavy Phase P1 identity primitives.
// Run from the repository root:
//   node tests/assembly-identity.test.cjs
// Node built-ins only. Existing v1 modules are loaded in separate VM contexts.
const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const identityPath = path.join(root, 'js', 'simJs', 'core', 'assemblyIdentity.js');
const runtimePath = path.join(root, 'js', 'simJs', 'core', 'assemblyRuntime.js');
const propulsionPath = path.join(root, 'js', 'simJs', 'core', 'assemblyPropulsion.js');
const identitySource = fs.readFileSync(identityPath, 'utf8');
const runtimeSource = fs.readFileSync(runtimePath, 'utf8');
const propulsionSource = fs.readFileSync(propulsionPath, 'utf8');

const identityContext = {};
vm.createContext(identityContext);
vm.runInContext(identitySource, identityContext, { filename: identityPath });
const api = identityContext.AssemblyIdentity;

const runtimeContext = {};
vm.createContext(runtimeContext);
vm.runInContext(runtimeSource, runtimeContext, { filename: runtimePath });
const runtimeApi = runtimeContext.AssemblyRuntime;

const propulsionContext = {};
vm.createContext(propulsionContext);
vm.runInContext(propulsionSource, propulsionContext, { filename: propulsionPath });
const propulsionApi = propulsionContext.AssemblyPropulsion;

const MAX = 0xFFFFFFFF;
const CORES = ['center', 'side-left', 'side-right'];
const SIDE_CORES = ['side-left', 'side-right'];
const plain = (value) => JSON.parse(JSON.stringify(value));
const stamp = (epoch = 1, generation = 2, revision = 3) => ({ epoch, generation, revision });
const uidInput = (coreId = 'center', memberId = 'member-A', slotId = 'C', memberIndex = 0, slotIndex = 0) => ({
  coreId, memberIndex, memberId, slotIndex, slotId,
});
const descriptor = (memberId = 'member-A', slotId = 'C', memberIndex = 0, slotIndex = 0) => ({
  memberIndex, memberId, slotIndex, slotId,
});

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  process.stdout.write('PASS ' + name + '\n');
}
function mustFail(result, field) {
  assert.equal(result.ok, false);
  assert.ok(Array.isArray(result.errors) && result.errors.length > 0);
  assert.equal(result.value, null);
  if (field) assert.ok(result.errors.some((message) => message.includes(field)), result.errors.join(' | '));
}
function trackedArray(items) {
  const counts = { length: 0, indexes: Object.create(null) };
  const proxy = new Proxy(items, {
    get(target, property, receiver) {
      if (property === 'length') counts.length += 1;
      else if (typeof property === 'string' && /^(0|[1-9][0-9]*)$/.test(property)) {
        counts.indexes[property] = (counts.indexes[property] || 0) + 1;
      }
      return Reflect.get(target, property, receiver);
    },
  });
  return { proxy, counts };
}

// ---------------------------------------------------------------- structure
check('1. isolated VM export and frozen public API', () => {
  assert.deepEqual(Object.getOwnPropertyNames(identityContext), ['AssemblyIdentity']);
  assert.ok(Object.isFrozen(api));
  const expected = [
    'PHASE', 'CORE_IDS', 'SIDE_CORE_IDS', 'MAX_STAMP_VALUE', 'INITIAL_GENERATION',
    'INITIAL_REVISION', 'GENERATED_BODY_ID_PREFIX', 'STAMP_KIND', 'STAMP_ACTION',
    'STAMP_STATUS', 'validateStamp', 'makeInitialStamp', 'nextRevision', 'nextGeneration',
    'compareStamp', 'resolveStampAction', 'buildDetachedBodyId', 'parseGeneratedBodyId',
    'validateExternalBodyId', 'findDuplicateBodyIds', 'checkBodyIdAvailable',
    'deriveLogicalEngineUid', 'deriveEngineUidList', 'compareEngineUidLists',
    'readObjectEngineUid', 'deriveCarrierBodyId',
  ].sort();
  assert.deepEqual(Object.keys(api).sort(), expected);
  assert.equal(api.PHASE, 'P1');
  assert.ok(Object.isFrozen(api.CORE_IDS));
  assert.ok(Object.isFrozen(api.SIDE_CORE_IDS));
  assert.ok(Object.isFrozen(api.STAMP_KIND));
  assert.ok(Object.isFrozen(api.STAMP_ACTION));
  assert.ok(Object.isFrozen(api.STAMP_STATUS));
});

check('2. constants match v1 and expose exact values', () => {
  assert.deepEqual(plain(api.CORE_IDS), CORES);
  assert.deepEqual(plain(api.CORE_IDS), plain(runtimeApi.CORE_IDS));
  assert.deepEqual(plain(api.SIDE_CORE_IDS), SIDE_CORES);
  assert.deepEqual(plain(api.SIDE_CORE_IDS), plain(runtimeApi.SIDE_CORE_IDS));
  assert.equal(api.MAX_STAMP_VALUE, MAX);
  assert.equal(api.INITIAL_GENERATION, 1);
  assert.equal(api.INITIAL_REVISION, 1);
  assert.equal(api.GENERATED_BODY_ID_PREFIX, 'fh:');
  assert.deepEqual(plain(api.STAMP_KIND), { HOT: 'hot', DESCRIPTOR: 'descriptor' });
  assert.deepEqual(plain(api.STAMP_ACTION), { ACCEPT: 'accept', REJECT: 'reject', RESYNC: 'resync' });
  assert.deepEqual(plain(api.STAMP_STATUS), {
    EQUAL: 'equal', INVALID: 'invalid', EPOCH_MISMATCH: 'epoch-mismatch',
    STALE_GENERATION: 'stale-generation', FUTURE_GENERATION: 'future-generation',
    STALE_REVISION: 'stale-revision', FUTURE_REVISION: 'future-revision', INVALID_KIND: 'invalid-kind',
  });
});

// ------------------------------------------------------------------- stamps
check('3. validateStamp accepts realm-independent plain objects and returns a frozen copy', () => {
  const source = { epoch: 1, generation: 2, revision: 3, ignored: 'extra' };
  const result = api.validateStamp(source);
  assert.equal(result.ok, true);
  assert.deepEqual(plain(result.value), stamp(1, 2, 3));
  assert.ok(Object.isFrozen(result.value));
  assert.notStrictEqual(result.value, source);
  assert.equal(source.ignored, 'extra');
  const nullProto = Object.assign(Object.create(null), stamp(2, 3, 4));
  assert.equal(api.validateStamp(nullProto).ok, true);
  const testRealm = vm.runInNewContext('({epoch:3,generation:4,revision:5})');
  assert.equal(api.validateStamp(testRealm).ok, true);
  class Sample { constructor() { Object.assign(this, stamp()); } }
  mustFail(api.validateStamp(new Sample()));
  mustFail(api.validateStamp([]));
  mustFail(api.validateStamp(new Date()));
  const inheritedFromNullProto = Object.assign(Object.create(null), stamp());
  mustFail(api.validateStamp(Object.create(inheritedFromNullProto)), 'epoch');
});

check('4. validateStamp rejects invalid shape, inherited fields and invalid uint32 values', () => {
  [undefined, null, [], 1, 'x', () => {}, new Date()].forEach((value) => mustFail(api.validateStamp(value)));
  const inherited = Object.create({ epoch: 1, generation: 2, revision: 3 });
  mustFail(api.validateStamp(inherited));
  ['epoch', 'generation', 'revision'].forEach((field) => {
    const invalids = [0, -1, 1.5, NaN, Infinity, '1', true, 1n, 2 ** 32];
    invalids.forEach((value) => {
      const input = stamp();
      input[field] = value;
      mustFail(api.validateStamp(input), field);
    });
  });
  assert.equal(api.validateStamp(stamp(1, 1, 1)).ok, true);
  assert.equal(api.validateStamp(stamp(MAX, MAX, MAX)).ok, true);
  const missing = { generation: 1, revision: 1 };
  mustFail(api.validateStamp(missing), 'epoch');
});

check('5. validateStamp handles a throwing required getter without throwing', () => {
  const input = { generation: 1, revision: 1 };
  Object.defineProperty(input, 'epoch', { enumerable: true, get() { throw new Error('blocked'); } });
  assert.doesNotThrow(() => mustFail(api.validateStamp(input), 'epoch'));
});

check('6. makeInitialStamp validates externally supplied epoch and starts at one', () => {
  [1, MAX].forEach((epoch) => {
    const result = api.makeInitialStamp(epoch);
    assert.equal(result.ok, true);
    assert.deepEqual(plain(result.value), { epoch, generation: 1, revision: 1 });
    assert.ok(Object.isFrozen(result.value));
  });
  [undefined, null, 0, -1, 1.5, NaN, Infinity, '1', true, 1n, 2 ** 32].forEach((epoch) => mustFail(api.makeInitialStamp(epoch), 'epoch'));
});

check('7. nextRevision increments immutably and fails closed at overflow', () => {
  const source = stamp(7, 8, 9);
  const result = api.nextRevision(source);
  assert.equal(result.ok, true);
  assert.deepEqual(plain(result.value), stamp(7, 8, 10));
  assert.notStrictEqual(result.value, source);
  assert.ok(Object.isFrozen(result.value));
  assert.deepEqual(source, stamp(7, 8, 9));
  mustFail(api.nextRevision(stamp(1, 1, MAX)), 'revision');
  mustFail(api.nextRevision({ epoch: 1, generation: 0, revision: 1 }), 'generation');
});

check('8. nextGeneration increments, resets revision and fails only on generation overflow', () => {
  const source = stamp(7, 8, MAX);
  const result = api.nextGeneration(source);
  assert.equal(result.ok, true);
  assert.deepEqual(plain(result.value), stamp(7, 9, 1));
  assert.ok(Object.isFrozen(result.value));
  assert.deepEqual(source, stamp(7, 8, MAX));
  mustFail(api.nextGeneration(stamp(1, MAX, 1)), 'generation');
});

check('9. compareStamp classifies equality, stale/future values and precedence', () => {
  const base = stamp(1, 2, 3);
  assert.equal(api.compareStamp(base, stamp(1, 2, 3)), 'equal');
  assert.equal(api.compareStamp(base, stamp(2, 2, 3)), 'epoch-mismatch');
  assert.equal(api.compareStamp(stamp(2, 2, 3), base), 'epoch-mismatch');
  assert.equal(api.compareStamp(base, stamp(1, 1, MAX)), 'stale-generation');
  assert.equal(api.compareStamp(base, stamp(1, 3, 1)), 'future-generation');
  assert.equal(api.compareStamp(base, stamp(1, 2, 2)), 'stale-revision');
  assert.equal(api.compareStamp(base, stamp(1, 2, 4)), 'future-revision');
  assert.equal(api.compareStamp(base, stamp(2, 99, 99)), 'epoch-mismatch');
  assert.equal(api.compareStamp(base, stamp(1, 3, 1)), 'future-generation');
  assert.equal(api.compareStamp(base, stamp(1, 1, MAX)), 'stale-generation');
});

check('10. compareStamp returns invalid for malformed expected or received stamps', () => {
  assert.equal(api.compareStamp(null, stamp()), 'invalid');
  assert.equal(api.compareStamp(stamp(), null), 'invalid');
  assert.equal(api.compareStamp({ ...stamp(), epoch: 0 }, stamp()), 'invalid');
  assert.equal(api.compareStamp(stamp(), { ...stamp(), revision: 2 ** 32 }), 'invalid');
  const throwing = { generation: 1, revision: 1 };
  Object.defineProperty(throwing, 'epoch', { get() { throw new Error('blocked'); } });
  assert.equal(api.compareStamp(throwing, stamp()), 'invalid');
  assert.equal(api.compareStamp(stamp(), throwing), 'invalid');
});

// ----------------------------------------------------------- stamp policy
check('11. resolveStampAction applies the complete hot policy matrix', () => {
  const expected = stamp();
  const cases = [
    [stamp(), 'equal'], [stamp(2, 2, 3), 'epoch-mismatch'],
    [stamp(1, 1, 99), 'stale-generation'], [stamp(1, 3, 1), 'future-generation'],
    [stamp(1, 2, 2), 'stale-revision'], [stamp(1, 2, 4), 'future-revision'],
    [null, 'invalid'],
  ];
  cases.forEach(([received, status]) => {
    const result = api.resolveStampAction(expected, received, 'hot');
    assert.deepEqual(plain(result), { action: status === 'equal' ? 'accept' : 'reject', status });
    assert.ok(Object.isFrozen(result));
  });
});

check('12. resolveStampAction applies the complete descriptor policy matrix', () => {
  const expected = stamp();
  const cases = [
    [stamp(), 'equal', 'accept'], [stamp(2, 2, 3), 'epoch-mismatch', 'reject'],
    [stamp(1, 1, 99), 'stale-generation', 'reject'], [stamp(1, 3, 1), 'future-generation', 'resync'],
    [stamp(1, 2, 2), 'stale-revision', 'reject'], [stamp(1, 2, 4), 'future-revision', 'resync'],
    [null, 'invalid', 'reject'],
  ];
  cases.forEach(([received, status, action]) => {
    assert.deepEqual(plain(api.resolveStampAction(expected, received, 'descriptor')), { action, status });
  });
});

check('13. resolveStampAction rejects every unknown kind before inspecting stamps', () => {
  [undefined, null, '', 'HOT', ' hot', 'Descriptor', 123, {}].forEach((kind) => {
    const result = api.resolveStampAction(null, null, kind);
    assert.deepEqual(plain(result), { action: 'reject', status: 'invalid-kind' });
    assert.ok(Object.isFrozen(result));
  });
});

check('14. exhaustive stamp-action sweep never resyncs hot or accepts a different epoch', () => {
  const expected = stamp(3, 4, 5);
  const received = [
    stamp(3, 4, 5), stamp(3, 4, 4), stamp(3, 4, 6),
    stamp(3, 3, 99), stamp(3, 5, 1), stamp(4, 4, 5), null,
  ];
  received.forEach((value) => {
    const hot = api.resolveStampAction(expected, value, 'hot');
    const descriptorResult = api.resolveStampAction(expected, value, 'descriptor');
    assert.notEqual(hot.action, 'resync');
    if (value && value.epoch !== expected.epoch) {
      assert.equal(hot.action, 'reject');
      assert.equal(descriptorResult.action, 'reject');
    }
  });
});

// -------------------------------------------------------------- body IDs
check('15. buildDetachedBodyId emits exact IDs for all cores and uint32 boundaries', () => {
  CORES.forEach((coreId) => {
    assert.equal(api.buildDetachedBodyId({ epoch: 1, generation: 1, coreId }).value,
      'fh:e1:g1:' + coreId);
    assert.equal(api.buildDetachedBodyId({ epoch: MAX, generation: MAX, coreId }).value,
      'fh:e' + MAX + ':g' + MAX + ':' + coreId);
  });
});

check('16. buildDetachedBodyId rejects invalid values and non-plain or inherited inputs', () => {
  [undefined, null, [], new Date(), new (class Example { constructor() { Object.assign(this, { epoch: 1, generation: 1, coreId: 'center' }); } })()]
    .forEach((input) => mustFail(api.buildDetachedBodyId(input)));
  [0, -1, 1.1, NaN, Infinity, '1', true, 1n, 2 ** 32].forEach((epoch) =>
    mustFail(api.buildDetachedBodyId({ epoch, generation: 1, coreId: 'center' }), 'epoch'));
  [0, -1, 1.1, NaN, Infinity, '1', true, 1n, 2 ** 32].forEach((generation) =>
    mustFail(api.buildDetachedBodyId({ epoch: 1, generation, coreId: 'center' }), 'generation'));
  ['Center', 'side', null, 1, undefined].forEach((coreId) =>
    mustFail(api.buildDetachedBodyId({ epoch: 1, generation: 1, coreId }), 'coreId'));
  mustFail(api.buildDetachedBodyId({ generation: 1, coreId: 'center' }), 'epoch');
  const inherited = Object.create({ epoch: 1, generation: 1, coreId: 'center' });
  mustFail(api.buildDetachedBodyId(inherited));
  const inheritedViaNullProto = Object.create(Object.assign(Object.create(null), { epoch: 1, generation: 1, coreId: 'center' }));
  mustFail(api.buildDetachedBodyId(inheritedViaNullProto));
  assert.equal(api.buildDetachedBodyId(Object.assign(Object.create(null), { epoch: 1, generation: 1, coreId: 'center' })).ok, true);
  assert.equal(api.buildDetachedBodyId(vm.runInNewContext('({epoch:1,generation:1,coreId:"center"})')).ok, true);
});

check('17. generated body IDs differ across epochs, generations and core identities', () => {
  const a = api.buildDetachedBodyId({ epoch: 1, generation: 2, coreId: 'side-left' }).value;
  const b = api.buildDetachedBodyId({ epoch: 2, generation: 2, coreId: 'side-left' }).value;
  const c = api.buildDetachedBodyId({ epoch: 1, generation: 3, coreId: 'side-left' }).value;
  const d = api.buildDetachedBodyId({ epoch: 1, generation: 2, coreId: 'side-right' }).value;
  assert.equal(new Set([a, b, c, d]).size, 4);
});

check('18. left and right generated IDs differ and design record properties are ignored', () => {
  const left = api.buildDetachedBodyId({ epoch: 7, generation: 3, coreId: 'side-left', recordId: 'same-record', revision: 99 });
  const right = api.buildDetachedBodyId({ epoch: 7, generation: 3, coreId: 'side-right', recordId: 'same-record', revision: 99 });
  const leftWithoutExtras = api.buildDetachedBodyId({ epoch: 7, generation: 3, coreId: 'side-left' });
  assert.notEqual(left.value, right.value);
  assert.equal(left.value, leftWithoutExtras.value);
});

check('19. generated namespace is separate from discarded IDs and passes external validation', () => {
  const generated = api.buildDetachedBodyId({ epoch: 1, generation: 1, coreId: 'center' }).value;
  assert.ok(generated.startsWith('fh:'));
  assert.ok(!generated.startsWith('discarded-'));
  assert.equal(api.validateExternalBodyId(generated).ok, true);
});

check('20. generated body IDs parse and rebuild exactly, including boundaries', () => {
  const samples = [
    'fh:e1:g1:center', 'fh:e' + MAX + ':g1:side-left',
    'fh:e1:g' + MAX + ':side-right', 'fh:e' + MAX + ':g' + MAX + ':center',
  ];
  samples.forEach((id) => {
    const parsed = api.parseGeneratedBodyId(id);
    assert.equal(parsed.ok, true);
    assert.ok(Object.isFrozen(parsed.value));
    assert.equal(api.buildDetachedBodyId(parsed.value).value, id);
  });
});

check('21. parseGeneratedBodyId strictly rejects malformed, padded and out-of-range IDs', () => {
  [
    undefined, null, 1, '', 'x:e1:g1:center', 'fh:e1:center', 'fh:e1:g1',
    'fh:e01:g1:center', 'fh:e1:g01:center', 'fh:e+1:g1:center',
    'fh:e1e3:g1:center', ' fh:e1:g1:center', 'fh:e1:g1:center ',
    'fh:e1:g1:center\n', 'FH:e1:g1:center', 'fh:e1:g1:center:extra',
    'fh:e0:g1:center', 'fh:e1:g0:center', 'fh:e' + (MAX + 1) + ':g1:center',
    'fh:e1:g' + (MAX + 1) + ':center', 'fh:e12345678901:g1:center',
    'fh:e1:g12345678901:center', 'fh:e1:g1:Center', 'fh:e1:g1:side',
  ].forEach((id) => mustFail(api.parseGeneratedBodyId(id)));
});

check('22. validateExternalBodyId accepts ordinary Unicode and generated IDs but rejects unsafe strings', () => {
  ['body-host', 'discarded-x', 'booster-🚀', 'cœur', 'fh:e1:g1:center', 'id with middle spaces'].forEach((id) => {
    assert.equal(api.validateExternalBodyId(id).ok, true, id);
  });
  [undefined, null, 1, {}, '', '   ', ' padded', 'padded ', '\n', '\t', '\u0000', '\u007f', 'a\nb'].forEach((id) => {
    mustFail(api.validateExternalBodyId(id));
  });
});

check('23. findDuplicateBodyIds distinguishes clean, duplicate and invalid inputs', () => {
  const clean = api.findDuplicateBodyIds(['host', 'discarded-a', 'fh:e1:g1:center']);
  assert.equal(clean.ok, true);
  assert.deepEqual(plain(clean.value), []);
  assert.ok(Object.isFrozen(clean.value));
  assert.deepEqual(plain(api.findDuplicateBodyIds([]).value), []);
  const duplicates = api.findDuplicateBodyIds(['a', 'b', 'a', 'b', 'a', 'c', 'c']);
  assert.equal(duplicates.ok, false);
  assert.ok(duplicates.errors.length > 0);
  assert.deepEqual(plain(duplicates.value), ['a', 'b', 'c']);
  assert.ok(Object.isFrozen(duplicates.value));
  mustFail(api.findDuplicateBodyIds('not-array'));
  mustFail(api.findDuplicateBodyIds(['ok', '']));
  const source = ['a', 'b', 'a'];
  api.findDuplicateBodyIds(source);
  assert.deepEqual(source, ['a', 'b', 'a']);
});

check('24. checkBodyIdAvailable checks collisions, namespaces and exact case', () => {
  assert.equal(api.checkBodyIdAvailable('new-id', ['host', 'discarded-x']).ok, true);
  const hostCollision = api.checkBodyIdAvailable('body-host', ['other', 'body-host']);
  assert.equal(hostCollision.ok, false);
  assert.equal(hostCollision.value, 'body-host');
  const discardedCollision = api.checkBodyIdAvailable('discarded-x', ['discarded-x']);
  assert.equal(discardedCollision.ok, false);
  assert.equal(api.checkBodyIdAvailable('Host', ['host']).ok, true);
  assert.equal(api.checkBodyIdAvailable('new-id', []).ok, true);
  mustFail(api.checkBodyIdAvailable('', []));
  mustFail(api.checkBodyIdAvailable('candidate', ['ok', '\n']));
  mustFail(api.checkBodyIdAvailable('candidate', null));
});

// ------------------------------------------------------------- engine UIDs
check('25. deriveLogicalEngineUid emits exact logical identities for all cores', () => {
  CORES.forEach((coreId) => {
    const result = api.deriveLogicalEngineUid(uidInput(coreId, 'booster-1', 'E45', 2, 4));
    assert.equal(result.ok, true);
    assert.equal(result.value, coreId + '|m2|booster-1|s4|E45');
  });
});

check('26. derived UIDs match Phase 1B.4 buildEngineUid over encoded identifier cases', () => {
  const cases = [
    ['center', 'member-A', 'C'], ['side-left', 'a|b', 'E45'],
    ['side-right', 'm0:s1:% value', 'slot|:'], ['center', 'cœur', 'étoile'],
    ['side-left', 'emoji-🚀', 'bell-🚀'], ['side-right', '100%', 'E0'],
  ];
  cases.forEach(([coreId, memberId, slotId]) => {
    const input = uidInput(coreId, memberId, slotId, 3, 7);
    const expected = propulsionApi.buildEngineUid(coreId, 3, memberId, 7, slotId);
    const actual = api.deriveLogicalEngineUid(input);
    assert.equal(actual.ok, true, actual.errors.join(' | '));
    assert.equal(actual.value, expected);
  });
});

check('27. encoded delimiters keep distinct engine identities collision-free', () => {
  const identities = [
    uidInput('center', 'a|m0', 's1|x', 0, 0),
    uidInput('center', 'a', 's1|x', 0, 0),
    uidInput('side-left', 'a|m0', 's1|x', 0, 0),
    uidInput('center', 'a|m0', 's1', 0, 1),
    uidInput('center', 'm0|a', 's1:x', 0, 0),
  ];
  const uids = identities.map((input) => api.deriveLogicalEngineUid(input));
  uids.forEach((result) => assert.equal(result.ok, true));
  assert.equal(new Set(uids.map((result) => result.value)).size, uids.length);
});

check('28. deriveLogicalEngineUid rejects invalid fields, non-plain inputs and inherited fields', () => {
  [undefined, null, [], new Date(), new (class Example { constructor() { Object.assign(this, uidInput()); } })()]
    .forEach((input) => mustFail(api.deriveLogicalEngineUid(input)));
  mustFail(api.deriveLogicalEngineUid({ ...uidInput(), coreId: 'Center' }), 'coreId');
  ['memberIndex', 'slotIndex'].forEach((field) => {
    [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '0', true].forEach((value) => {
      const input = uidInput(); input[field] = value;
      mustFail(api.deriveLogicalEngineUid(input), field);
    });
  });
  ['memberId', 'slotId'].forEach((field) => {
    [undefined, null, 1, '', '   '].forEach((value) => {
      const input = uidInput(); input[field] = value;
      mustFail(api.deriveLogicalEngineUid(input), field);
    });
  });
  const inherited = Object.create(Object.assign(Object.create(null), uidInput()));
  mustFail(api.deriveLogicalEngineUid(inherited));
  const partial = { ...uidInput() }; delete partial.slotId;
  mustFail(api.deriveLogicalEngineUid(partial), 'slotId');
  assert.equal(api.deriveLogicalEngineUid(Object.assign(Object.create(null), uidInput())).ok, true);
  assert.equal(api.deriveLogicalEngineUid(vm.runInNewContext('({coreId:"center",memberIndex:0,memberId:"m",slotIndex:0,slotId:"C"})')).ok, true);
});

check('29. lone surrogate identifiers fail without throwing or normalising', () => {
  const badMember = uidInput('center', '\uD800', 'C');
  const badSlot = uidInput('center', 'member', '\uDC00');
  assert.doesNotThrow(() => mustFail(api.deriveLogicalEngineUid(badMember), 'memberId'));
  assert.doesNotThrow(() => mustFail(api.deriveLogicalEngineUid(badSlot), 'slotId'));
});

check('30. same engine design has distinct centre, left and right logical UIDs', () => {
  const uids = CORES.map((coreId) => api.deriveLogicalEngineUid(uidInput(coreId)).value);
  assert.equal(new Set(uids).size, 3);
});

check('31. deriveEngineUidList preserves order, freezes output and rejects malformed descriptors', () => {
  const descriptors = [descriptor('booster', 'C', 0, 0), descriptor('booster', 'E45', 0, 1)];
  const result = api.deriveEngineUidList('side-left', descriptors);
  assert.equal(result.ok, true);
  assert.deepEqual(plain(result.value), descriptors.map((item) => api.deriveLogicalEngineUid({ coreId: 'side-left', ...item }).value));
  assert.ok(Object.isFrozen(result.value));
  mustFail(api.deriveEngineUidList('side-left', []));
  mustFail(api.deriveEngineUidList('side-left', null));
  mustFail(api.deriveEngineUidList('invalid', descriptors), 'coreId');
  mustFail(api.deriveEngineUidList('side-left', [descriptor(), descriptor()]), 'duplicate');
  mustFail(api.deriveEngineUidList('side-left', [null]), 'descriptors[0]');
  mustFail(api.deriveEngineUidList('side-left', [,]), 'descriptors[0]');
  mustFail(api.deriveEngineUidList('side-left', [new Date()]), 'descriptors[0]');
  const inherited = Object.create(Object.assign(Object.create(null), descriptor()));
  mustFail(api.deriveEngineUidList('side-left', [inherited]), 'descriptors[0]');
  const withExtra = { ...descriptor(), extra: 'ignored' };
  assert.equal(api.deriveEngineUidList('side-left', [withExtra]).ok, true);
  const nullProto = Object.assign(Object.create(null), descriptor());
  assert.equal(api.deriveEngineUidList('side-left', [nullProto]).ok, true);
  assert.equal(api.deriveEngineUidList('side-left', [vm.runInNewContext('({memberIndex:0,memberId:"m",slotIndex:0,slotId:"C"})')]).ok, true);
  assert.deepEqual(descriptors, [descriptor('booster', 'C', 0, 0), descriptor('booster', 'E45', 0, 1)]);
});

check('32. compareEngineUidLists validates unique values, length and order', () => {
  const a = ['center|m0|m|s0|C', 'center|m0|m|s1|E45'];
  assert.equal(api.compareEngineUidLists(a, a.slice()).ok, true);
  assert.equal(api.compareEngineUidLists(a, ['center|m0|m|s0|C']).ok, false);
  assert.equal(api.compareEngineUidLists(a, a.slice().reverse()).ok, false);
  mustFail(api.compareEngineUidLists([], a));
  mustFail(api.compareEngineUidLists(a, null));
  mustFail(api.compareEngineUidLists(['x', 'x'], ['x', 'x']));
  mustFail(api.compareEngineUidLists([''], ['']));
  mustFail(api.compareEngineUidLists([1], ['1']));
  mustFail(api.compareEngineUidLists(['__proto__'], ['__proto__']));
  const expected = ['a', 'b'];
  const actual = ['a', 'b'];
  api.compareEngineUidLists(expected, actual);
  assert.deepEqual(expected, ['a', 'b']);
  assert.deepEqual(actual, ['a', 'b']);
});

check('33. readObjectEngineUid reads only own UID and accepts non-plain engine objects', () => {
  assert.deepEqual(plain(api.readObjectEngineUid({ id: 'legacy-engine' })), { ok: true, errors: [], value: null });
  assert.equal(api.readObjectEngineUid({ uid: 'center|m0|m|s0|C' }).value, 'center|m0|m|s0|C');
  const inheritedValid = Object.create({ uid: 'inherited-valid' });
  const inheritedInvalid = Object.create({ uid: '__proto__' });
  assert.equal(api.readObjectEngineUid(inheritedValid).value, null);
  assert.equal(api.readObjectEngineUid(inheritedInvalid).value, null);
  const nonEnumerable = {};
  Object.defineProperty(nonEnumerable, 'uid', { value: 'hidden-uid', enumerable: false });
  assert.equal(api.readObjectEngineUid(nonEnumerable).value, 'hidden-uid');
  [1, '', '   ', '__proto__'].forEach((uid) => mustFail(api.readObjectEngineUid({ uid }), 'uid'));
  const getter = {};
  Object.defineProperty(getter, 'uid', { get() { throw new Error('blocked'); } });
  mustFail(api.readObjectEngineUid(getter), 'uid');
  const proxy = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error('blocked'); } });
  mustFail(api.readObjectEngineUid(proxy));
  [null, [], 1, 'x', true, () => {}].forEach((input) => mustFail(api.readObjectEngineUid(input)));
  class Engine { constructor() { this.uid = 'class-own-uid'; } }
  assert.equal(api.readObjectEngineUid(new Engine()).value, 'class-own-uid');
});

// ---------------------------------------------------------------- carrier
check('34. deriveCarrierBodyId handles all attached-side combinations and valid records', () => {
  const center = 'body-host';
  [
    [{ 'side-left': true, 'side-right': false }, center],
    [{ 'side-left': false, 'side-right': true }, center],
    [{ 'side-left': true, 'side-right': true }, center],
    [{ 'side-left': false, 'side-right': false }, null],
    [{ 'side-right': true, 'side-left': false }, center],
  ].forEach(([flags, expected]) => {
    const result = api.deriveCarrierBodyId(center, flags);
    assert.equal(result.ok, true);
    assert.equal(result.value, expected);
  });
  const nullProto = Object.assign(Object.create(null), { 'side-left': true, 'side-right': false });
  assert.equal(api.deriveCarrierBodyId(center, nullProto).ok, true);
  assert.equal(api.deriveCarrierBodyId(center, Object.freeze({ 'side-left': false, 'side-right': false })).ok, true);
});

check('35. deriveCarrierBodyId rejects bad IDs, non-boolean flags and any non-exact own-key set', () => {
  mustFail(api.deriveCarrierBodyId('', { 'side-left': true, 'side-right': false }), 'centerCoreBodyId');
  mustFail(api.deriveCarrierBodyId('center', { 'side-left': true }), 'sideAttachedFlags');
  [1, 'true', undefined, null].forEach((value) => {
    mustFail(api.deriveCarrierBodyId('center', { 'side-left': value, 'side-right': false }), 'side-left');
  });
  mustFail(api.deriveCarrierBodyId('center', { 'side-left': false, 'side-right': false, center: true }));
  const nonEnumerable = { 'side-left': false, 'side-right': false };
  Object.defineProperty(nonEnumerable, 'extra', { value: 1, enumerable: false });
  mustFail(api.deriveCarrierBodyId('center', nonEnumerable));
  const symbolKey = { 'side-left': false, 'side-right': false };
  symbolKey[Symbol('extra')] = true;
  mustFail(api.deriveCarrierBodyId('center', symbolKey));
  const inheritedOnly = Object.create({ 'side-left': false, 'side-right': false });
  mustFail(api.deriveCarrierBodyId('center', inheritedOnly));
  const oneInherited = Object.create({ 'side-right': false });
  oneInherited['side-left'] = true;
  mustFail(api.deriveCarrierBodyId('center', oneInherited));
  [null, [], 1, 'x'].forEach((flags) => mustFail(api.deriveCarrierBodyId('center', flags)));
  const throwing = { 'side-right': false };
  Object.defineProperty(throwing, 'side-left', { enumerable: true, get() { throw new Error('blocked'); } });
  mustFail(api.deriveCarrierBodyId('center', throwing), 'side-left');
  const trap = new Proxy({ 'side-left': true, 'side-right': false }, { ownKeys() { throw new Error('blocked'); } });
  mustFail(api.deriveCarrierBodyId('center', trap));
});

check('36. carrier returns the exact supplied centre body ID when a side is attached', () => {
  ['body-host', 'fh:e1:g1:center'].forEach((center) => {
    const result = api.deriveCarrierBodyId(center, { 'side-left': true, 'side-right': false });
    assert.equal(result.ok, true);
    assert.strictEqual(result.value, center);
  });
});

// ---------------------------------------------------------- cross-cutting
check('37. hostile inputs never escape public functions or violate result shapes', () => {
  const cyclic = {}; cyclic.self = cyclic;
  const throwing = {};
  Object.defineProperty(throwing, 'epoch', { get() { throw new Error('blocked'); } });
  const ownKeysTrap = new Proxy({}, { ownKeys() { throw new Error('blocked'); } });
  const getTrap = new Proxy({ epoch: 1, generation: 1, revision: 1 }, { get() { throw new Error('blocked'); } });
  const hostile = [undefined, null, Symbol('s'), () => {}, 1n, throwing, ownKeysTrap, getTrap, cyclic];
  hostile.forEach((value) => {
    const calls = [
      () => api.validateStamp(value), () => api.makeInitialStamp(value),
      () => api.nextRevision(value), () => api.nextGeneration(value),
      () => api.compareStamp(value, value), () => api.resolveStampAction(value, value, 'hot'),
      () => api.buildDetachedBodyId(value), () => api.parseGeneratedBodyId(value),
      () => api.validateExternalBodyId(value), () => api.findDuplicateBodyIds(value),
      () => api.checkBodyIdAvailable(value, value), () => api.deriveLogicalEngineUid(value),
      () => api.deriveEngineUidList(value, value), () => api.compareEngineUidLists(value, value),
      () => api.readObjectEngineUid(value), () => api.deriveCarrierBodyId(value, value),
    ];
    calls.forEach((call, index) => {
      let result;
      assert.doesNotThrow(() => { result = call(); }, 'hostile call #' + index);
      if (index === 4) assert.equal(typeof result, 'string');
      else if (index === 5) assert.ok(result && typeof result.action === 'string' && typeof result.status === 'string');
      else assert.ok(result && typeof result.ok === 'boolean' && Array.isArray(result.errors) && Object.prototype.hasOwnProperty.call(result, 'value'));
    });
  });
});

check('38. inputs remain unchanged and returned values are fresh and frozen where required', () => {
  const frozenInput = Object.freeze(stamp());
  const first = api.validateStamp(frozenInput);
  const second = api.validateStamp(frozenInput);
  assert.equal(first.ok, true);
  assert.ok(Object.isFrozen(first.value));
  assert.notStrictEqual(first.value, second.value);
  assert.deepEqual(frozenInput, stamp());
  const ids = api.deriveEngineUidList('center', [Object.freeze(descriptor())]);
  assert.ok(Object.isFrozen(ids.value));
  const parsed = api.parseGeneratedBodyId('fh:e1:g1:center');
  assert.ok(Object.isFrozen(parsed.value));
  assert.ok(Object.isFrozen(api.resolveStampAction(stamp(), stamp(), 'hot')));
  assert.ok(Object.isFrozen(api.findDuplicateBodyIds([]).value));
  assert.notStrictEqual(api.validateStamp(stamp()).errors, api.validateStamp(stamp()).errors);
});

check('39. deterministic calls return equivalent results', () => {
  const input = uidInput('side-right', 'member-🚀', 'E45', 2, 3);
  assert.deepEqual(plain(api.deriveLogicalEngineUid(input)), plain(api.deriveLogicalEngineUid(input)));
  assert.deepEqual(plain(api.buildDetachedBodyId({ epoch: 2, generation: 4, coreId: 'side-left' })),
    plain(api.buildDetachedBodyId({ epoch: 2, generation: 4, coreId: 'side-left' })));
  assert.deepEqual(plain(api.resolveStampAction(stamp(), stamp(1, 3, 1), 'descriptor')),
    plain(api.resolveStampAction(stamp(), stamp(1, 3, 1), 'descriptor')));
});

check('40. module source contains no forbidden runtime dependencies or side effects', () => {
  const withoutComments = identitySource
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
  const forbidden = [
    /\bDate\b/, /\bMath\s*\.\s*random\b/, /\brequire\b/, /\bimport\b/, /\bexport\b/,
    /\bprocess\b/, /\bwindow\b/, /\bdocument\b/, /\bpostMessage\b/, /\blocalStorage\b/,
    /\bfetch\b/, /\bsetTimeout\b/, /\bperformance\b/, /\bcrypto\b/,
  ];
  forbidden.forEach((pattern) => assert.equal(pattern.test(withoutComments), false, String(pattern)));
});

check('41. no other JavaScript file references AssemblyIdentity', () => {
  const jsRoot = path.join(root, 'js');
  const excluded = path.resolve(identityPath);
  const matches = [];
  function walk(folder) {
    fs.readdirSync(folder, { withFileTypes: true }).forEach((entry) => {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /\.js$/i.test(entry.name) && path.resolve(full) !== excluded) {
        if (fs.readFileSync(full, 'utf8').includes('AssemblyIdentity')) matches.push(path.relative(root, full));
      }
    });
  }
  walk(jsRoot);
  assert.deepEqual(matches, []);
});

check('42. own-property, read-once and array snapshot discipline is enforced', () => {
  function accessorRecord(fields, invalidField, invalidValue = 0) {
    const counts = Object.create(null);
    const object = {};
    Object.keys(fields).forEach((key) => {
      counts[key] = 0;
      Object.defineProperty(object, key, {
        enumerable: true,
        get() {
          counts[key] += 1;
          return key === invalidField ? invalidValue : fields[key];
        },
      });
    });
    return { object, counts };
  }

  const stampFields = accessorRecord({ epoch: 1, generation: 2, revision: 3 }, 'generation');
  mustFail(api.validateStamp(stampFields.object), 'generation');
  assert.deepEqual({ ...stampFields.counts }, { epoch: 1, generation: 1, revision: 1 });

  let statefulCount = 0;
  const statefulStamp = { generation: 2, revision: 3 };
  Object.defineProperty(statefulStamp, 'epoch', { enumerable: true, get() { statefulCount += 1; return statefulCount === 1 ? 9 : 0; } });
  const statefulResult = api.validateStamp(statefulStamp);
  assert.equal(statefulResult.ok, true);
  assert.equal(statefulResult.value.epoch, 9);
  assert.equal(statefulCount, 1);

  const bodyFields = accessorRecord({ epoch: 1, generation: 2, coreId: 'center' }, 'generation');
  mustFail(api.buildDetachedBodyId(bodyFields.object), 'generation');
  assert.deepEqual({ ...bodyFields.counts }, { epoch: 1, generation: 1, coreId: 1 });

  const uidFields = accessorRecord({ coreId: 'center', memberIndex: 0, memberId: 'm', slotIndex: 0, slotId: 'C' }, 'memberIndex', -1);
  mustFail(api.deriveLogicalEngineUid(uidFields.object), 'memberIndex');
  assert.deepEqual({ ...uidFields.counts }, { coreId: 1, memberIndex: 1, memberId: 1, slotIndex: 1, slotId: 1 });

  const descriptorFields = accessorRecord({ memberIndex: 0, memberId: 'm', slotIndex: 0, slotId: 'C' }, 'memberId');
  mustFail(api.deriveEngineUidList('center', [descriptorFields.object]), 'descriptors[0]');
  assert.deepEqual({ ...descriptorFields.counts }, { memberIndex: 1, memberId: 1, slotIndex: 1, slotId: 1 });

  let extraReads = 0;
  const extra = { ...stamp() };
  Object.defineProperty(extra, 'extra', { get() { extraReads += 1; throw new Error('must not read'); } });
  assert.equal(api.validateStamp(extra).ok, true);
  const extraBody = { epoch: 1, generation: 1, coreId: 'center' };
  Object.defineProperty(extraBody, 'recordId', { get() { extraReads += 1; throw new Error('must not read'); } });
  assert.equal(api.buildDetachedBodyId(extraBody).ok, true);
  assert.equal(extraReads, 0);

  let inheritedReads = 0;
  const inheritedProto = Object.create(null);
  Object.defineProperty(inheritedProto, 'epoch', { get() { inheritedReads += 1; return 1; } });
  const inheritedFields = Object.create(inheritedProto);
  inheritedFields.generation = 1;
  inheritedFields.revision = 1;
  mustFail(api.validateStamp(inheritedFields), 'epoch');
  assert.equal(inheritedReads, 0);

  const nonEnumerable = {};
  Object.defineProperties(nonEnumerable, {
    epoch: { value: 1 }, generation: { value: 2 }, revision: { value: 3 },
  });
  assert.equal(api.validateStamp(nonEnumerable).ok, true);

  let ownUidReads = 0;
  const ownUid = {};
  Object.defineProperty(ownUid, 'uid', { get() { ownUidReads += 1; return 'own-uid'; } });
  assert.equal(api.readObjectEngineUid(ownUid).value, 'own-uid');
  assert.equal(ownUidReads, 1);
  let inheritedUidReads = 0;
  const inheritedUid = Object.create({ get uid() { inheritedUidReads += 1; return 'inherited'; } });
  assert.equal(api.readObjectEngineUid(inheritedUid).value, null);
  assert.equal(inheritedUidReads, 0);

  let leftReads = 0;
  let rightReads = 0;
  const flags = {};
  Object.defineProperties(flags, {
    'side-left': { enumerable: true, get() { leftReads += 1; return true; } },
    'side-right': { enumerable: true, get() { rightReads += 1; return false; } },
  });
  assert.equal(api.deriveCarrierBodyId('center', flags).ok, true);
  assert.equal(leftReads, 1);
  assert.equal(rightReads, 1);
  let inheritedFlagReads = 0;
  const inheritedFlags = Object.create({ get 'side-left'() { inheritedFlagReads += 1; return false; } });
  inheritedFlags['side-right'] = false;
  mustFail(api.deriveCarrierBodyId('center', inheritedFlags));
  assert.equal(inheritedFlagReads, 0);

  const trackedDescriptors = trackedArray([descriptor()]);
  assert.equal(api.deriveEngineUidList('center', trackedDescriptors.proxy).ok, true);
  assert.equal(trackedDescriptors.counts.length, 1);
  assert.deepEqual({ ...trackedDescriptors.counts.indexes }, { 0: 1 });

  const trackedDuplicateIds = trackedArray(['a', 'b']);
  assert.equal(api.findDuplicateBodyIds(trackedDuplicateIds.proxy).ok, true);
  assert.equal(trackedDuplicateIds.counts.length, 1);
  assert.deepEqual({ ...trackedDuplicateIds.counts.indexes }, { 0: 1, 1: 1 });

  const trackedExisting = trackedArray(['other']);
  assert.equal(api.checkBodyIdAvailable('candidate', trackedExisting.proxy).ok, true);
  assert.equal(trackedExisting.counts.length, 1);
  assert.deepEqual({ ...trackedExisting.counts.indexes }, { 0: 1 });

  const trackedExpected = trackedArray(['a', 'b']);
  const trackedActual = trackedArray(['a', 'b']);
  assert.equal(api.compareEngineUidLists(trackedExpected.proxy, trackedActual.proxy).ok, true);
  [trackedExpected, trackedActual].forEach((tracked) => {
    assert.equal(tracked.counts.length, 1);
    assert.deepEqual({ ...tracked.counts.indexes }, { 0: 1, 1: 1 });
  });
});

console.log('\n' + passed + ' test groups passed');
