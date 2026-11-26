// ============================================================================
// assemblyRuntimeBodyCapacityV2.js — Falcon Heavy W4 capacity / overflow gate.
//
// Pure fail-closed preflight. It does not create/remove bodies, resize buffers,
// halt a worker, or select a mission capacity. The caller supplies the
// explicitly reviewed maxBodies value. No 10/16-body assumption is embedded.
//
// When Heavy is inactive, both public checks are inert so existing F9 body
// creation and hot-buffer behaviour remain unchanged. When Heavy is active,
// candidate IDs and capacity must pass before any physical body is created.
// Any hot-state truncation is a hard rejection; callers must halt/resync and
// must never publish the partially encoded buffer as a complete Heavy state.
// ==========================================================================
(function (root) {
  'use strict';

  const PHASE = 'W4';
  const SCHEMA_VERSION = 1;
  const SIDE_IDS = Object.freeze(['side-left', 'side-right']);
  const BODY_PLAN_KEYS = Object.freeze(['heavyActive', 'currentBodyIds', 'candidateBodyIds', 'maxBodies', 'identity']);
  const ENCODE_KEYS = Object.freeze(['heavyActive', 'result', 'expectedBodyCount', 'encodedBodyCount']);

  function isObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
  function isPlainObject(value) {
    if (!isObject(value)) return false;
    const proto = Object.getPrototypeOf(value);
    if (proto === null) return true;
    if (Object.getPrototypeOf(proto) !== null) return false;
    const ctor = Object.getOwnPropertyDescriptor(proto, 'constructor');
    return !!ctor && 'value' in ctor && typeof ctor.value === 'function' && ctor.value.name === 'Object';
  }
  function sink() {
    const errors = [];
    return {
      errors,
      add(code, message) { errors.push('[' + code + '] ' + message); },
      get count() { return errors.length; },
    };
  }
  function success(extra) { return Object.assign({ ok: true, errors: [] }, extra || {}); }
  function fail(s, extra) { return Object.assign({ ok: false, errors: s.errors.slice() }, extra || {}); }
  function record(value, label, keys, s) {
    if (!isPlainObject(value)) { s.add('E_INPUT_SHAPE', label + ' must be a plain object.'); return null; }
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.some((key) => typeof key !== 'string')) { s.add('E_INPUT_SHAPE', label + ' must not contain symbol keys.'); return null; }
    const values = Object.create(null);
    ownKeys.forEach((key) => {
      const d = Object.getOwnPropertyDescriptor(value, key);
      if (!d || !('value' in d)) s.add('E_INPUT_ACCESSOR', label + '.' + key + ' must be an own data property.');
      else values[key] = d.value;
    });
    if (keys) {
      keys.forEach((key) => { if (!Object.prototype.hasOwnProperty.call(values, key)) s.add('E_INPUT_SHAPE', label + ' is missing "' + key + '".'); });
      ownKeys.forEach((key) => { if (!keys.includes(key)) s.add('E_INPUT_SHAPE', label + ' has unexpected key "' + key + '".'); });
    }
    return s.count ? null : values;
  }
  function array(value, label, allowEmpty, s) {
    if (!Array.isArray(value)) { s.add('E_INPUT_SHAPE', label + ' must be an array.'); return null; }
    const ld = Object.getOwnPropertyDescriptor(value, 'length');
    if (!ld || !('value' in ld) || !Number.isSafeInteger(ld.value) || ld.value < 0) { s.add('E_INPUT_SHAPE', label + ' has invalid length.'); return null; }
    const length = ld.value;
    if (!allowEmpty && length === 0) { s.add('E_INPUT_SHAPE', label + ' must not be empty.'); return null; }
    const keys = Reflect.ownKeys(value);
    if (keys.length !== length + 1 || keys.some((key) => typeof key !== 'string') || !keys.includes('length')) {
      s.add('E_INPUT_SHAPE', label + ' must be dense and have no extra or symbol keys.'); return null;
    }
    const out = [];
    for (let i = 0; i < length; i += 1) {
      const d = Object.getOwnPropertyDescriptor(value, String(i));
      if (!d || !('value' in d)) { s.add('E_INPUT_ACCESSOR', label + '[' + i + '] must be an own data element.'); out.push(undefined); }
      else out.push(d.value);
    }
    return s.count ? null : out;
  }
  function identityResult(identity, method, args, s) {
    let raw;
    try { raw = identity[method].apply(undefined, args); }
    catch (error) { s.add('E_DEP_THREW', 'P1 ' + method + ' threw.'); return null; }
    if (!isObject(raw)) { s.add('E_DEP_MALFORMED_RESULT', 'P1 ' + method + ' returned a non-object.'); return null; }
    const values = record(raw, 'P1 ' + method + ' result', ['ok', 'errors', 'value'], s);
    if (!values || typeof values.ok !== 'boolean' || !Array.isArray(values.errors) || values.errors.some((item) => typeof item !== 'string')) {
      if (!s.count) s.add('E_DEP_MALFORMED_RESULT', 'P1 ' + method + ' returned a malformed result envelope.');
      return null;
    }
    return { ok: values.ok, value: values.value };
  }
  function validateIds(ids, label, identity, s) {
    const values = array(ids, label, true, s);
    if (!values) return null;
    values.forEach((id, index) => {
      if (typeof id !== 'string' || id.length === 0) {
        s.add('E_BODY_ID_INVALID', label + '[' + index + '] must be a non-empty string.');
        return;
      }
      const checked = identityResult(identity, 'validateExternalBodyId', [id], s);
      if (checked && !checked.ok) s.add('E_BODY_ID_INVALID', label + '[' + index + '] failed P1 body-ID validation.');
    });
    if (s.count) return null;
    const duplicates = identityResult(identity, 'findDuplicateBodyIds', [values], s);
    if (!duplicates) return null;
    if (!duplicates.ok || !Array.isArray(duplicates.value) || duplicates.value.length !== 0) {
      s.add('E_BODY_ID_DUPLICATE', label + ' contains duplicate IDs.');
      return null;
    }
    return values;
  }

  function preflightBodyBatch(input) {
    const s = sink();
    try {
      const mode = record(input, 'input', null, s);
      if (!mode) return fail(s, { action: 'reject', totalBodyCount: null, capacityRemaining: null, haltRequired: false });
      if (mode.heavyActive === false) return success({ action: 'bypass', totalBodyCount: null, capacityRemaining: null, haltRequired: false });
      if (mode.heavyActive !== true) { s.add('E_MODE_INVALID', 'heavyActive must be a boolean.'); return fail(s, { action: 'reject', totalBodyCount: null, capacityRemaining: null, haltRequired: true }); }
      const v = record(input, 'input', BODY_PLAN_KEYS, s);
      if (!v) return fail(s, { action: 'reject', totalBodyCount: null, capacityRemaining: null, haltRequired: true });
      if (!Number.isSafeInteger(v.maxBodies) || v.maxBodies < 1) {
        s.add('E_CAPACITY_UNAPPROVED', 'an explicit positive maxBodies value is required; this module has no default or assumed capacity.');
      }
      const identity = v.identity;
      if (!isPlainObject(identity) || typeof identity.validateExternalBodyId !== 'function' || typeof identity.findDuplicateBodyIds !== 'function') {
        s.add('E_DEP_MISSING', 'P1 validateExternalBodyId and findDuplicateBodyIds are required.');
      }
      if (s.count) return fail(s, { action: 'reject', totalBodyCount: null, capacityRemaining: null, haltRequired: true });
      const current = validateIds(v.currentBodyIds, 'currentBodyIds', identity, s);
      const candidates = validateIds(v.candidateBodyIds, 'candidateBodyIds', identity, s);
      if (!current || !candidates) return fail(s, { action: 'reject', totalBodyCount: null, capacityRemaining: null, haltRequired: true });
      const currentSet = new Set(current);
      candidates.forEach((id) => { if (currentSet.has(id)) s.add('E_BODY_ID_COLLISION', 'candidate body ID already exists: ' + id); });
      const total = current.length + candidates.length;
      if (total > v.maxBodies) s.add('E_BODY_CAPACITY_EXCEEDED', 'body batch would produce ' + total + ' bodies, exceeding explicit capacity ' + v.maxBodies + '.');
      if (s.count) return fail(s, { action: 'reject', totalBodyCount: total, capacityRemaining: Math.max(0, v.maxBodies - current.length), haltRequired: true });
      return success({ action: 'allow', totalBodyCount: total, capacityRemaining: v.maxBodies - total, haltRequired: false });
    } catch (error) {
      s.add('E_INTERNAL', 'body-creation preflight failed while inspecting its inputs.');
      return fail(s, { action: 'reject', totalBodyCount: null, capacityRemaining: null, haltRequired: true });
    }
  }

  function validateHotStateEncoding(input) {
    const s = sink();
    try {
      const mode = record(input, 'input', null, s);
      if (!mode) return fail(s, { action: 'reject', haltRequired: false });
      if (mode.heavyActive === false) return success({ action: 'bypass', haltRequired: false });
      if (mode.heavyActive !== true) { s.add('E_MODE_INVALID', 'heavyActive must be a boolean.'); return fail(s, { action: 'reject', haltRequired: true }); }
      const v = record(input, 'input', ENCODE_KEYS, s);
      if (!v) return fail(s, { action: 'reject', haltRequired: true });
      const result = record(v.result, 'encodeResult', ['ok', 'truncatedBodies', 'truncatedEngines'], s);
      if (!result) return fail(s, { action: 'reject', haltRequired: true });
      if (typeof result.ok !== 'boolean' || typeof result.truncatedBodies !== 'boolean' || typeof result.truncatedEngines !== 'boolean') {
        s.add('E_ENCODE_RESULT_INVALID', 'encodeHotState result must contain boolean ok/truncatedBodies/truncatedEngines.');
      }
      if (!Number.isSafeInteger(v.expectedBodyCount) || v.expectedBodyCount < 0 || !Number.isSafeInteger(v.encodedBodyCount) || v.encodedBodyCount < 0) {
        s.add('E_BODY_COUNT_INVALID', 'expectedBodyCount and encodedBodyCount must be non-negative safe integers.');
      } else if (v.expectedBodyCount !== v.encodedBodyCount) {
        s.add('E_HOT_BUFFER_BODY_COUNT', 'encoded body count does not equal the complete live body count.');
      }
      if (result.truncatedBodies || result.truncatedEngines || result.ok !== true) {
        s.add('E_HOT_BUFFER_OVERFLOW', 'legacy hot-state encoding was incomplete; partial buffers must not be published for Heavy.');
      }
      if (s.count) return fail(s, { action: 'halt-and-resync', haltRequired: true });
      return success({ action: 'publish', haltRequired: false });
    } catch (error) {
      s.add('E_INTERNAL', 'hot-state encoding result could not be inspected.');
      return fail(s, { action: 'halt-and-resync', haltRequired: true });
    }
  }

  root.AssemblyRuntimeBodyCapacityV2 = Object.freeze({
    PHASE,
    SCHEMA_VERSION,
    SIDE_IDS,
    preflightBodyBatch,
    validateHotStateEncoding,
  });
})(globalThis);
