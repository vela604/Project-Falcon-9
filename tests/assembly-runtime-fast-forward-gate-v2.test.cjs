'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const file = path.join(__dirname, '..', 'js/simJs/core/assemblyRuntimeFastForwardGateV2.js');
assert.ok(fs.existsSync(file), 'missing ' + file);
const sandbox = vm.createContext({});
const before = Array.from(vm.runInContext('Reflect.ownKeys(globalThis)', sandbox)).map(String);
vm.runInContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
const after = Array.from(vm.runInContext('Reflect.ownKeys(globalThis)', sandbox)).map(String);
const Gate = sandbox.AssemblyRuntimeFastForwardGateV2;
function codes(result) { return result.errors.map((entry) => /^\[([^\]]+)\]/.exec(entry)?.[1] || ''); }
function check(name, fn) { fn(); console.log('PASS ' + name); }

check('W5.1 isolated load creates only the frozen Fast Forward gate', () => {
  assert.deepEqual(after.filter((key) => !before.includes(key)), ['AssemblyRuntimeFastForwardGateV2']);
  assert.equal(Object.isFrozen(Gate), true);
});
check('W5.2 API exposes the documented finite operation set', () => {
  assert.deepEqual(Reflect.ownKeys(Gate).map(String), ['PHASE', 'SCHEMA_VERSION', 'ACTIONS', 'evaluateFastForward', 'evaluateUiAvailability']);
  assert.equal(Gate.PHASE, 'W5');
  assert.equal(Gate.SCHEMA_VERSION, 1);
  assert.equal(Object.isFrozen(Gate.ACTIONS), true);
  assert.deepEqual(Array.from(Gate.ACTIONS), ['start', 'capture', 'apply', 'replace', 'restore', 'continue']);
});
check('W5.3 explicitly null runtime preserves all existing F9 Fast Forward operations', () => {
  for (const action of Gate.ACTIONS) {
    const result = Gate.evaluateFastForward({ assemblyRuntime: null, action });
    assert.equal(result.ok, true, action + ': ' + result.errors.join(' | '));
    assert.equal(result.allowed, true);
    assert.equal(result.reason, 'no-heavy-runtime');
  }
});
check('W5.4 every Fast Forward operation is blocked while any Heavy runtime object exists', () => {
  const runtime = { schemaVersion: 2, stamp: { epoch: 1, generation: 1, revision: 1 } };
  for (const action of Gate.ACTIONS) {
    const result = Gate.evaluateFastForward({ assemblyRuntime: runtime, action });
    assert.equal(result.ok, false, action);
    assert.equal(result.allowed, false, action);
    assert.equal(result.action, 'blocked', action);
    assert.ok(codes(result).includes('E_HEAVY_FAST_FORWARD_DISABLED'));
  }
});
check('W5.5 malformed non-null runtime fails closed and never falls through to F9 behaviour', () => {
  const result = Gate.evaluateFastForward({ assemblyRuntime: {}, action: 'capture' });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('E_HEAVY_FAST_FORWARD_DISABLED'));
});
check('W5.6 missing runtime-holder state is not mistaken for an inactive Heavy runtime', () => {
  const result = Gate.evaluateFastForward({ action: 'capture' });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('E_INPUT_SHAPE'));
});
check('W5.7 explicit undefined runtime state is rejected as unknown', () => {
  const result = Gate.evaluateFastForward({ assemblyRuntime: undefined, action: 'capture' });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('E_RUNTIME_STATE_UNKNOWN'));
});
check('W5.8 unsupported operation names reject rather than silently allowing Fast Forward', () => {
  const result = Gate.evaluateFastForward({ assemblyRuntime: null, action: 'teleport' });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('E_ACTION_INVALID'));
});
check('W5.9 UI availability directly reflects the same policy result', () => {
  const active = Gate.evaluateUiAvailability({ assemblyRuntime: {}, action: 'continue' });
  assert.equal(active.enabled, false);
  assert.equal(active.action, 'blocked');
  const inactive = Gate.evaluateUiAvailability({ assemblyRuntime: null, action: 'continue' });
  assert.equal(inactive.enabled, true);
  assert.equal(inactive.reason, 'no-heavy-runtime');
  assert.equal(Object.isFrozen(inactive.errors), true);
});
check('W5.10 accessors, symbols and extra keys are rejected without executing getters', () => {
  let reads = 0;
  const accessor = { action: 'capture' };
  Object.defineProperty(accessor, 'assemblyRuntime', { enumerable: true, get() { reads += 1; return null; } });
  const getter = Gate.evaluateFastForward(accessor);
  assert.equal(getter.ok, false);
  assert.equal(reads, 0);
  assert.ok(codes(getter).includes('E_INPUT_ACCESSOR'));
  const symbol = Gate.evaluateFastForward({ assemblyRuntime: null, action: 'capture', [Symbol('x')]: true });
  assert.equal(symbol.ok, false);
  assert.ok(codes(symbol).includes('E_INPUT_SHAPE'));
  const extra = Gate.evaluateFastForward({ assemblyRuntime: null, action: 'capture', enabled: true });
  assert.equal(extra.ok, false);
  assert.ok(codes(extra).includes('E_INPUT_SHAPE'));
});
check('W5.11 policy module has no worker, DOM, storage, clock or Fast Forward side effects', () => {
  const source = fs.readFileSync(file, 'utf8');
  assert.equal((source.match(/root\.[A-Za-z_$][\w$]*\s*=/g) || []).length, 1);
  assert.doesNotMatch(source, /\b(postMessage|MessagePort|Worker|document|localStorage|Date\.now|performance\.now|pauseAndCapture|captureFullState|replaceState)\b/);
});

console.log('\n11 W5 Fast Forward gate check groups passed');
