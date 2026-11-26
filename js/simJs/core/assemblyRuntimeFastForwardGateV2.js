// ============================================================================
// assemblyRuntimeFastForwardGateV2.js — Falcon Heavy W5 Fast Forward gate.
//
// This is a pure policy check, not a Fast Forward implementation. Heavy FF
// stays blocked while any assembly runtime is active because the current FF
// contract does not atomically capture/hydrate/apply runtime stamps, side
// ownership, body mapping, attached-side fuel/engine state, and guidance state.
//
// The no-Heavy path is explicitly allowed so the existing F9 Fast Forward flow
// is unchanged. Unknown runtime state fails closed; callers must initialise
// the holder to null before exposing FF controls.
// ==========================================================================
(function (root) {
  'use strict';

  const PHASE = 'W5';
  const SCHEMA_VERSION = 1;
  const ACTIONS = Object.freeze(['start', 'capture', 'apply', 'replace', 'restore', 'continue']);
  const INPUT_KEYS = Object.freeze(['assemblyRuntime', 'action']);

  function isObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
  function isPlainObject(value) {
    if (!isObject(value)) return false;
    const proto = Object.getPrototypeOf(value);
    if (proto === null) return true;
    if (Object.getPrototypeOf(proto) !== null) return false;
    const ctor = Object.getOwnPropertyDescriptor(proto, 'constructor');
    return !!ctor && 'value' in ctor && typeof ctor.value === 'function' && ctor.value.name === 'Object';
  }
  function fail(code, message, extra) {
    return Object.assign({ ok: false, allowed: false, errors: ['[' + code + '] ' + message] }, extra || {});
  }
  function success(extra) { return Object.assign({ ok: true, allowed: true, errors: [] }, extra || {}); }
  function evaluateFastForward(input) {
    try {
      if (!isPlainObject(input)) return fail('E_INPUT_SHAPE', 'input must be a plain object.');
      const keys = Reflect.ownKeys(input);
      if (keys.some((key) => typeof key !== 'string') || keys.length !== INPUT_KEYS.length || INPUT_KEYS.some((key) => !keys.includes(key))) {
        return fail('E_INPUT_SHAPE', 'input must contain exactly assemblyRuntime and action.');
      }
      const values = Object.create(null);
      let accessor = false;
      keys.forEach((key) => {
        const d = Object.getOwnPropertyDescriptor(input, key);
        if (!d || !('value' in d)) accessor = true;
        else values[key] = d.value;
      });
      if (accessor) return fail('E_INPUT_ACCESSOR', 'input fields must be own data properties.');
      if (!ACTIONS.includes(values.action)) return fail('E_ACTION_INVALID', 'action must be one of the supported Fast Forward operations.');
      if (values.assemblyRuntime === undefined) {
        return fail('E_RUNTIME_STATE_UNKNOWN', 'runtime holder must be explicitly initialised to null or a validated Heavy runtime.');
      }
      if (values.assemblyRuntime !== null) {
        return fail('E_HEAVY_FAST_FORWARD_DISABLED', 'Fast Forward is disabled while a Heavy assembly runtime is active.', {
          action: 'blocked', operation: values.action, reason: 'heavy-runtime-active',
        });
      }
      return success({ action: 'allow', operation: values.action, reason: 'no-heavy-runtime' });
    } catch (error) {
      return fail('E_INTERNAL', 'Fast Forward policy could not inspect its inputs.');
    }
  }

  function evaluateUiAvailability(input) {
    const decision = evaluateFastForward(input);
    return Object.freeze({
      ok: decision.ok,
      enabled: decision.allowed,
      action: decision.action || (decision.allowed ? 'allow' : 'blocked'),
      reason: decision.reason || 'invalid-or-unknown-state',
      errors: Object.freeze(decision.errors.slice()),
    });
  }

  root.AssemblyRuntimeFastForwardGateV2 = Object.freeze({
    PHASE,
    SCHEMA_VERSION,
    ACTIONS,
    evaluateFastForward,
    evaluateUiAvailability,
  });
})(globalThis);
