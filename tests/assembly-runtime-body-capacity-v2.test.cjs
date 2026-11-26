'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const identityPath = path.join(root, 'js/simJs/core/assemblyIdentity.js');
const guardPath = path.join(root, 'js/simJs/core/assemblyRuntimeBodyCapacityV2.js');
for (const file of [identityPath, guardPath]) assert.ok(fs.existsSync(file), 'missing ' + file);
const context = vm.createContext({});
vm.runInContext(fs.readFileSync(identityPath, 'utf8'), context, { filename: identityPath });
vm.runInContext(fs.readFileSync(guardPath, 'utf8'), context, { filename: guardPath });
const P1 = context.AssemblyIdentity;
const W4 = context.AssemblyRuntimeBodyCapacityV2;
function codes(result) { return result.errors.map((entry) => /^\[([^\]]+)\]/.exec(entry)?.[1] || ''); }
function check(name, fn) { fn(); console.log('PASS ' + name); }

check('W4.1 isolated load creates only AssemblyRuntimeBodyCapacityV2 and freezes its API', () => {
  const fresh = vm.createContext({});
  const before = Array.from(vm.runInContext('Reflect.ownKeys(globalThis)', fresh)).map(String);
  vm.runInContext(fs.readFileSync(guardPath, 'utf8'), fresh);
  const after = Array.from(vm.runInContext('Reflect.ownKeys(globalThis)', fresh)).map(String);
  assert.deepEqual(after.filter((key) => !before.includes(key)), ['AssemblyRuntimeBodyCapacityV2']);
  assert.equal(Object.isFrozen(fresh.AssemblyRuntimeBodyCapacityV2), true);
});
check('W4.2 F9-inactive path is an inert bypass and needs no Heavy dependencies', () => {
  const body = W4.preflightBodyBatch({ heavyActive: false });
  assert.equal(body.ok, true);
  assert.equal(body.action, 'bypass');
  const encoder = W4.validateHotStateEncoding({ heavyActive: false });
  assert.equal(encoder.ok, true);
  assert.equal(encoder.action, 'bypass');
});
check('W4.3 no body capacity is silently assumed', () => {
  const result = W4.preflightBodyBatch({
    heavyActive: true,
    currentBodyIds: ['host'],
    candidateBodyIds: ['side'],
    identity: P1,
  });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('E_INPUT_SHAPE') || codes(result).includes('E_CAPACITY_UNAPPROVED'));
});
check('W4.4 a candidate batch fits exactly when current plus candidate count equals explicit capacity', () => {
  const result = W4.preflightBodyBatch({
    heavyActive: true,
    currentBodyIds: ['host', 'payload'],
    candidateBodyIds: ['side-detached'],
    maxBodies: 3,
    identity: P1,
  });
  assert.equal(result.ok, true, result.errors.join(' | '));
  assert.equal(result.totalBodyCount, 3);
  assert.equal(result.capacityRemaining, 0);
  assert.equal(result.action, 'allow');
});
check('W4.5 every retained physical body counts, regardless of active/settled/crashed role', () => {
  const retained = ['host', 'discarded-center', 'payload', 'fairing-left', 'crashed-side'];
  const result = W4.preflightBodyBatch({
    heavyActive: true, currentBodyIds: retained, candidateBodyIds: ['new-eject'],
    maxBodies: retained.length, identity: P1,
  });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('E_BODY_CAPACITY_EXCEEDED'));
  assert.equal(result.totalBodyCount, retained.length + 1);
  assert.equal(result.haltRequired, true);
});
check('W4.6 over-capacity batch is rejected before any body creation is authorised', () => {
  const result = W4.preflightBodyBatch({
    heavyActive: true, currentBodyIds: ['host'], candidateBodyIds: ['left', 'right'],
    maxBodies: 2, identity: P1,
  });
  assert.equal(result.ok, false);
  assert.equal(result.action, 'reject');
  assert.equal(result.haltRequired, true);
  assert.ok(codes(result).includes('E_BODY_CAPACITY_EXCEEDED'));
});
check('W4.7 existing and candidate IDs are checked with the real P1 identity validator', () => {
  const result = W4.preflightBodyBatch({
    heavyActive: true, currentBodyIds: ['host', 'bad\nID'], candidateBodyIds: [],
    maxBodies: 8, identity: P1,
  });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('E_BODY_ID_INVALID'));
});
check('W4.8 duplicate existing and duplicate candidate IDs fail closed', () => {
  const existing = W4.preflightBodyBatch({
    heavyActive: true, currentBodyIds: ['host', 'host'], candidateBodyIds: [], maxBodies: 8, identity: P1,
  });
  assert.equal(existing.ok, false);
  assert.ok(codes(existing).includes('E_BODY_ID_DUPLICATE'));
  const candidates = W4.preflightBodyBatch({
    heavyActive: true, currentBodyIds: ['host'], candidateBodyIds: ['new', 'new'], maxBodies: 8, identity: P1,
  });
  assert.equal(candidates.ok, false);
  assert.ok(codes(candidates).includes('E_BODY_ID_DUPLICATE'));
});
check('W4.9 candidate ID collision with a currently existing physical body is rejected', () => {
  const result = W4.preflightBodyBatch({
    heavyActive: true, currentBodyIds: ['host', 'retained-discarded'],
    candidateBodyIds: ['retained-discarded'], maxBodies: 8, identity: P1,
  });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('E_BODY_ID_COLLISION'));
});
check('W4.10 maxBodies must be a positive safe integer', () => {
  for (const maxBodies of [0, -1, 1.5, Infinity, NaN, '16', Number.MAX_SAFE_INTEGER + 1]) {
    const result = W4.preflightBodyBatch({
      heavyActive: true, currentBodyIds: [], candidateBodyIds: [], maxBodies, identity: P1,
    });
    assert.equal(result.ok, false, 'accepted maxBodies=' + String(maxBodies));
    assert.ok(codes(result).includes('E_CAPACITY_UNAPPROVED'));
  }
});
check('W4.11 no default silently assumes either 10 or 16 bodies', () => {
  const source = fs.readFileSync(guardPath, 'utf8');
  assert.doesNotMatch(source, /maxBodies\s*=\s*(10|16)|HOT_STATE_MAX_BODIES\s*=\s*(10|16)/);
  assert.match(source, /no default or assumed capacity/);
});
check('W4.12 clean legacy hot-buffer encoding can be published for Heavy', () => {
  const result = W4.validateHotStateEncoding({
    heavyActive: true,
    result: { ok: true, truncatedBodies: false, truncatedEngines: false },
    expectedBodyCount: 5,
    encodedBodyCount: 5,
  });
  assert.equal(result.ok, true, result.errors.join(' | '));
  assert.equal(result.action, 'publish');
});
check('W4.13 truncated bodies force a hard halt-and-resync decision', () => {
  const result = W4.validateHotStateEncoding({
    heavyActive: true,
    result: { ok: false, truncatedBodies: true, truncatedEngines: false },
    expectedBodyCount: 11,
    encodedBodyCount: 10,
  });
  assert.equal(result.ok, false);
  assert.equal(result.action, 'halt-and-resync');
  assert.equal(result.haltRequired, true);
  assert.ok(codes(result).includes('E_HOT_BUFFER_OVERFLOW'));
  assert.ok(codes(result).includes('E_HOT_BUFFER_BODY_COUNT'));
});
check('W4.14 truncated engines fail even when body count fits', () => {
  const result = W4.validateHotStateEncoding({
    heavyActive: true,
    result: { ok: false, truncatedBodies: false, truncatedEngines: true },
    expectedBodyCount: 3,
    encodedBodyCount: 3,
  });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('E_HOT_BUFFER_OVERFLOW'));
});
check('W4.15 inconsistent encode success flag fails even when truncation flags are false', () => {
  const result = W4.validateHotStateEncoding({
    heavyActive: true,
    result: { ok: false, truncatedBodies: false, truncatedEngines: false },
    expectedBodyCount: 3,
    encodedBodyCount: 3,
  });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('E_HOT_BUFFER_OVERFLOW'));
});
check('W4.16 body count mismatch fails closed even when encoder reports no truncation', () => {
  const result = W4.validateHotStateEncoding({
    heavyActive: true,
    result: { ok: true, truncatedBodies: false, truncatedEngines: false },
    expectedBodyCount: 4,
    encodedBodyCount: 3,
  });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('E_HOT_BUFFER_BODY_COUNT'));
});
check('W4.17 malformed encoder result shape and malformed dependency envelopes reject', () => {
  const malformed = W4.validateHotStateEncoding({
    heavyActive: true, result: { ok: 1, truncatedBodies: false, truncatedEngines: false },
    expectedBodyCount: 2, encodedBodyCount: 2,
  });
  assert.equal(malformed.ok, false);
  assert.ok(codes(malformed).includes('E_ENCODE_RESULT_INVALID'));
  const missing = W4.preflightBodyBatch({
    heavyActive: true, currentBodyIds: [], candidateBodyIds: [], maxBodies: 4, identity: {},
  });
  assert.equal(missing.ok, false);
  assert.ok(codes(missing).includes('E_DEP_MISSING'));
});
check('W4.18 body ID list accessors and sparse arrays are rejected without getter execution', () => {
  let reads = 0;
  const ids = ['host'];
  Object.defineProperty(ids, '0', { enumerable: true, configurable: true, get() { reads += 1; return 'host'; } });
  const accessor = W4.preflightBodyBatch({
    heavyActive: true, currentBodyIds: ids, candidateBodyIds: [], maxBodies: 4, identity: P1,
  });
  assert.equal(accessor.ok, false);
  assert.equal(reads, 0);
  assert.ok(codes(accessor).includes('E_INPUT_ACCESSOR'));
  const sparse = new Array(1);
  const hole = W4.preflightBodyBatch({
    heavyActive: true, currentBodyIds: sparse, candidateBodyIds: [], maxBodies: 4, identity: P1,
  });
  assert.equal(hole.ok, false);
  assert.ok(codes(hole).includes('E_INPUT_SHAPE'));
});
check('W4.19 API is standalone and writes only its named global', () => {
  const before = Array.from(vm.runInContext('Reflect.ownKeys(globalThis)', context)).map(String);
  // The current context already contains both P1 and this module, so assert the source contract.
  const source = fs.readFileSync(guardPath, 'utf8');
  assert.equal((source.match(/root\.[A-Za-z_$][\w$]*\s*=/g) || []).length, 1);
  assert.doesNotMatch(source, /\b(postMessage|MessagePort|Worker|document|localStorage|physicsStep|Date\.now|performance\.now)\b/);
  assert.equal(Object.isFrozen(W4), true);
  assert.ok(before.includes('AssemblyRuntimeBodyCapacityV2'));
});

console.log('\n19 W4 body-capacity check groups passed');
