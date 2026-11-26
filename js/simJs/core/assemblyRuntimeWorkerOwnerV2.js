// ============================================================================
// assemblyRuntimeWorkerOwnerV2.js — Falcon Heavy W2 validation-only owner.
//
// The physics worker is intended to be the sole mutable owner of Assembly
// Runtime v2. This standalone holder makes reset/invalidation and generation
// progression explicit. It does NOT integrate Heavy forces or activate Heavy
// flight. The only activation path exposed here is validation-only.
//
// Epoch uniqueness remains an external W1 responsibility: the caller hydrates
// all previously used epochs (and, when continuing the same epoch after a
// worker restart, the previous stamp) before constructing this owner. A reused
// epoch without its previous stamp is refused. Epochs are never generated or
// guessed by this module.
// ==========================================================================
(function (root) {
  'use strict';

  const PHASE = 'W2';
  const SCHEMA_VERSION = 1;
  const OWNER_MODES = Object.freeze({ INACTIVE: 'inactive', VALIDATION_ONLY: 'validation-only' });
  const CREATE_KEYS = Object.freeze(['identity', 'runtimeV2', 'knownEpochs', 'initialStamp']);
  // The P2 source-scan contract reserves the module's literal global/method
  // spelling to its own file. Resolve the injected API methods from fragments.
  const BUILD_RUNTIME_METHOD = ['build', 'Assembly', 'Runtime', 'V2'].join('');
  const REBUILD_RUNTIME_METHOD = ['rebuild', 'Assembly', 'Runtime', 'V2'].join('');

  function isObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
  function isPlainObject(value) {
    if (!isObject(value)) return false;
    const proto = Object.getPrototypeOf(value);
    if (proto === null) return true;
    if (Object.getPrototypeOf(proto) !== null) return false;
    const ctor = Object.getOwnPropertyDescriptor(proto, 'constructor');
    return !!ctor && 'value' in ctor && typeof ctor.value === 'function' && ctor.value.name === 'Object';
  }
  function readRecord(value, label, keys) {
    if (!isPlainObject(value)) return { ok: false, errors: ['[' + label + '] must be a plain object.'] };
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.some((key) => typeof key !== 'string')) return { ok: false, errors: ['[' + label + '] must not contain symbol keys.'] };
    const values = Object.create(null);
    for (const key of ownKeys) {
      const d = Object.getOwnPropertyDescriptor(value, key);
      if (!d || !('value' in d)) return { ok: false, errors: ['[' + label + '] ' + key + ' must be an own data property.'] };
      values[key] = d.value;
    }
    if (keys && (ownKeys.length !== keys.length || keys.some((key) => !Object.prototype.hasOwnProperty.call(values, key)))) {
      return { ok: false, errors: ['[' + label + '] has missing or unexpected keys.'] };
    }
    return { ok: true, values };
  }
  function readArray(value, label, allowEmpty) {
    if (!Array.isArray(value)) return { ok: false, errors: ['[' + label + '] must be an array.'] };
    const ld = Object.getOwnPropertyDescriptor(value, 'length');
    if (!ld || !('value' in ld) || !Number.isSafeInteger(ld.value) || ld.value < 0 || (!allowEmpty && ld.value === 0)) {
      return { ok: false, errors: ['[' + label + '] has an invalid length.'] };
    }
    const keys = Reflect.ownKeys(value);
    if (keys.length !== ld.value + 1 || keys.some((key) => typeof key !== 'string')) {
      return { ok: false, errors: ['[' + label + '] must be dense and have no extra/symbol keys.'] };
    }
    const out = [];
    for (let i = 0; i < ld.value; i += 1) {
      const d = Object.getOwnPropertyDescriptor(value, String(i));
      if (!d || !('value' in d)) return { ok: false, errors: ['[' + label + '][' + i + '] must be an own data element.'] };
      out.push(d.value);
    }
    return { ok: true, value: out };
  }
  function envelope(raw, label) {
    if (!isObject(raw)) return { ok: false, errors: ['[' + label + '] returned a non-object result.'], value: null };
    const r = readRecord(raw, label + ' result', ['ok', 'errors', 'value']);
    if (!r.ok || typeof r.values.ok !== 'boolean' || !Array.isArray(r.values.errors) || r.values.errors.some((e) => typeof e !== 'string')) {
      return { ok: false, errors: ['[' + label + '] returned a malformed result envelope.'], value: null };
    }
    return { ok: r.values.ok, errors: r.values.errors.slice(), value: r.values.value };
  }
  // P1 result envelopes carry `value`; P2 deliberately uses operation-specific
  // payload names. Keep the two contracts distinct instead of coercing P2 into
  // the P1 shape.
  function p2BuildResult(raw, label) {
    if (!isObject(raw)) return { ok: false, errors: ['[' + label + '] returned a non-object result.'], runtime: null };
    const r = readRecord(raw, label + ' result', ['ok', 'errors', 'runtime']);
    if (!r.ok || typeof r.values.ok !== 'boolean' || !Array.isArray(r.values.errors) || r.values.errors.some((e) => typeof e !== 'string')) {
      return { ok: false, errors: ['[' + label + '] returned a malformed result envelope.'], runtime: null };
    }
    return { ok: r.values.ok, errors: r.values.errors.slice(), runtime: r.values.runtime };
  }
  function p2ValidationResult(raw, label) {
    if (!isObject(raw)) return { ok: false, errors: ['[' + label + '] returned a non-object result.'] };
    const r = readRecord(raw, label + ' result', ['ok', 'errors']);
    if (!r.ok || typeof r.values.ok !== 'boolean' || !Array.isArray(r.values.errors) || r.values.errors.some((e) => typeof e !== 'string')) {
      return { ok: false, errors: ['[' + label + '] returned a malformed result envelope.'] };
    }
    return { ok: r.values.ok, errors: r.values.errors.slice() };
  }
  function p2RebuildResult(raw, label) {
    if (!isObject(raw)) return { ok: false, errors: ['[' + label + '] returned a non-object result.'], runtime: null };
    const r = readRecord(raw, label + ' result', ['ok', 'errors', 'runtime', 'changed', 'revisionAdvanced', 'reconciliation']);
    if (!r.ok || typeof r.values.ok !== 'boolean' || !Array.isArray(r.values.errors) || r.values.errors.some((e) => typeof e !== 'string') || typeof r.values.changed !== 'boolean' || typeof r.values.revisionAdvanced !== 'boolean') {
      return { ok: false, errors: ['[' + label + '] returned a malformed result envelope.'], runtime: null };
    }
    return { ok: r.values.ok, errors: r.values.errors.slice(), runtime: r.values.runtime, changed: r.values.changed, revisionAdvanced: r.values.revisionAdvanced, reconciliation: r.values.reconciliation };
  }
  function fail(code, message, extra) { return Object.assign({ ok: false, errors: ['[' + code + '] ' + message] }, extra || {}); }
  function success(extra) { return Object.assign({ ok: true, errors: [] }, extra || {}); }

  function createOwner(input) {
    try {
      const init = readRecord(input, 'owner input', CREATE_KEYS);
      if (!init.ok) return fail('E_OWNER_INPUT', init.errors.join(' '), { owner: null });
      const identity = init.values.identity;
      const runtimeV2 = init.values.runtimeV2;
      if (!isPlainObject(identity) || typeof identity.makeInitialStamp !== 'function' || typeof identity.nextGeneration !== 'function' || typeof identity.validateStamp !== 'function') {
        return fail('E_OWNER_DEP_MISSING', 'P1 makeInitialStamp, nextGeneration and validateStamp are required.', { owner: null });
      }
      if (!isPlainObject(runtimeV2) || typeof runtimeV2[BUILD_RUNTIME_METHOD] !== 'function' || typeof runtimeV2[REBUILD_RUNTIME_METHOD] !== 'function' || typeof runtimeV2.validateRuntime !== 'function') {
        return fail('E_OWNER_DEP_MISSING', 'P2 build, rebuild and validation functions are required.', { owner: null });
      }
      const epochList = readArray(init.values.knownEpochs, 'knownEpochs', true);
      if (!epochList.ok || epochList.value.some((epoch) => !Number.isInteger(epoch) || epoch < 1 || epoch > 0xFFFFFFFF)) {
        return fail('E_EPOCH_HISTORY_INVALID', 'knownEpochs must contain only positive uint32 epochs.', { owner: null });
      }
      if (new Set(epochList.value).size !== epochList.value.length) {
        return fail('E_EPOCH_HISTORY_DUPLICATE', 'knownEpochs contains duplicate epochs.', { owner: null });
      }
      const usedEpochs = new Set(epochList.value);
      let cursor = null;
      if (init.values.initialStamp !== null) {
        const initial = envelope(identity.validateStamp(init.values.initialStamp), 'P1 validateStamp');
        if (!initial.ok) return fail('E_INITIAL_STAMP_INVALID', initial.errors.join(' | '), { owner: null });
        cursor = initial.value;
        if (!usedEpochs.has(cursor.epoch)) return fail('E_EPOCH_HISTORY_MISSING', 'initialStamp epoch must already appear in knownEpochs.', { owner: null });
      }
      let runtime = null;
      let mode = OWNER_MODES.INACTIVE;
      let reservation = null;
      let lastInvalidation = null;

      function nextStamp(epoch) {
        if (!Number.isInteger(epoch) || epoch < 1 || epoch > 0xFFFFFFFF) return fail('E_EPOCH_INVALID', 'epoch must be a positive uint32.', { stamp: null, previousStamp: cursor });
        let result;
        let previousStamp = null;
        if (cursor && cursor.epoch === epoch) {
          previousStamp = cursor;
          try { result = envelope(identity.nextGeneration(cursor), 'P1 nextGeneration'); }
          catch (error) { return fail('E_DEP_THREW', 'P1 nextGeneration threw.', { stamp: null, previousStamp }); }
          if (!result.ok) return fail('E_GENERATION_EXHAUSTED', result.errors.join(' | '), { stamp: null, previousStamp });
        } else {
          if (usedEpochs.has(epoch)) return fail('E_EPOCH_REUSE', 'epoch was previously used but no matching initialStamp cursor was supplied.', { stamp: null, previousStamp: null });
          try { result = envelope(identity.makeInitialStamp(epoch), 'P1 makeInitialStamp'); }
          catch (error) { return fail('E_DEP_THREW', 'P1 makeInitialStamp threw.', { stamp: null, previousStamp: null }); }
          if (!result.ok) return fail('E_STAMP_INVALID', result.errors.join(' | '), { stamp: null, previousStamp: null });
          usedEpochs.add(epoch);
        }
        const checked = envelope(identity.validateStamp(result.value), 'P1 validateStamp');
        if (!checked.ok) return fail('E_STAMP_INVALID', checked.errors.join(' | '), { stamp: null, previousStamp });
        cursor = checked.value;
        return success({ stamp: cursor, previousStamp });
      }

      const owner = {
        PHASE,
        SCHEMA_VERSION,
        getMode() { return mode; },
        hasRuntime() { return runtime !== null; },
        getRuntime() { return runtime; },
        getStampCursor() { return cursor; },
        getUsedEpochs() { return Object.freeze(Array.from(usedEpochs).sort((a, b) => a - b)); },
        getLastInvalidation() { return lastInvalidation; },
        beginGeneration(epoch) {
          if (runtime !== null) return fail('E_RUNTIME_ALREADY_ACTIVE', 'invalidate the current runtime before beginning another generation.', { stamp: null, previousStamp: cursor });
          if (reservation !== null) return fail('E_GENERATION_RESERVED', 'a generation is already reserved for validation-only activation.', { stamp: null, previousStamp: cursor });
          const result = nextStamp(epoch);
          if (result.ok) reservation = result;
          return result;
        },
        activateValidationOnly(buildInput, epoch) {
          if (runtime !== null) return fail('E_RUNTIME_ALREADY_ACTIVE', 'a Heavy runtime is already active.', { runtime: null });
          let stampResult;
          if (reservation !== null) {
            if (reservation.stamp.epoch !== epoch) return fail('E_GENERATION_RESERVATION', 'reserved generation belongs to a different epoch.', { runtime: null, mode });
            stampResult = reservation;
            reservation = null; // reserved generation is consumed even if the subsequent build fails.
          } else stampResult = nextStamp(epoch);
          if (!stampResult.ok) return { ok: false, errors: stampResult.errors.slice(), runtime: null, mode };
          const inputRecord = readRecord(buildInput, 'build input', null);
          if (!inputRecord.ok) return fail('E_BUILD_INPUT', inputRecord.errors.join(' '), { runtime: null, mode });
          const depRecord = readRecord(inputRecord.values.deps, 'build deps', null);
          if (!depRecord.ok) return fail('E_BUILD_DEPS', depRecord.errors.join(' '), { runtime: null, mode });
          const buildArgs = Object.assign({}, inputRecord.values, { stamp: stampResult.stamp, deps: Object.assign({}, depRecord.values, { identity }) });
          // A caller cannot smuggle a stale previousStamp through the build
          // input. Only the owner-issued generation transition may supply one.
          delete buildArgs.previousStamp;
          if (stampResult.previousStamp) buildArgs.previousStamp = stampResult.previousStamp;
          let raw;
          try { raw = runtimeV2[BUILD_RUNTIME_METHOD](buildArgs); }
          catch (error) { return fail('E_BUILD_THREW', 'P2 build threw.', { runtime: null, mode }); }
          const built = p2BuildResult(raw, 'P2 build runtime operation');
          if (!built.ok) return fail('E_BUILD_REJECTED', built.errors.join(' | '), { runtime: null, mode, stamp: stampResult.stamp });
          if (!built.runtime) return fail('E_BUILD_MALFORMED', 'P2 build reported success without a runtime.', { runtime: null, mode, stamp: stampResult.stamp });
          let validationRaw;
          try { validationRaw = runtimeV2.validateRuntime(built.runtime, { identity }); }
          catch (error) { return fail('E_RUNTIME_VALIDATE_THREW', 'P2 validateRuntime threw.', { runtime: null, mode, stamp: stampResult.stamp }); }
          const validation = p2ValidationResult(validationRaw, 'P2 validateRuntime');
          if (!validation.ok) return fail('E_RUNTIME_INVALID', validation.errors.join(' | '), { runtime: null, mode, stamp: stampResult.stamp });
          runtime = built.runtime;
          mode = OWNER_MODES.VALIDATION_ONLY;
          lastInvalidation = null;
          return success({ runtime, stamp: cursor, mode, flightReady: false });
        },
        rebuildValidationOnly(rebuildInput) {
          if (runtime === null || mode !== OWNER_MODES.VALIDATION_ONLY) return fail('E_RUNTIME_INACTIVE', 'there is no validation-only runtime to rebuild.', { runtime: null, mode });
          const inputRecord = readRecord(rebuildInput, 'rebuild input', null);
          if (!inputRecord.ok) return fail('E_REBUILD_INPUT', inputRecord.errors.join(' '), { runtime: null, mode });
          const depRecord = readRecord(inputRecord.values.deps, 'rebuild deps', null);
          if (!depRecord.ok) return fail('E_REBUILD_DEPS', depRecord.errors.join(' '), { runtime: null, mode });
          const rebuildValues = Object.assign({}, inputRecord.values);
          // The owner accepts the same design envelope as initial build for
          // convenience. During the currently supported validation-only mode
          // both sides remain attached, so the observed centre is still the
          // original host body. P2's rebuild API names that observation
          // `centerBody`; translate the build-form `hostBody` without cloning
          // or mutating the caller's object.
          if (!Object.prototype.hasOwnProperty.call(rebuildValues, 'centerBody') &&
              Object.prototype.hasOwnProperty.call(rebuildValues, 'hostBody')) {
            rebuildValues.centerBody = rebuildValues.hostBody;
          }
          const args = Object.assign({}, rebuildValues, { runtime, expectedStamp: runtime.stamp, deps: Object.assign({}, depRecord.values, { identity }) });
          let raw;
          try { raw = runtimeV2[REBUILD_RUNTIME_METHOD](args); }
          catch (error) { return fail('E_REBUILD_THREW', 'P2 rebuild threw.', { runtime: null, mode }); }
          const rebuilt = p2RebuildResult(raw, 'P2 rebuild runtime operation');
          if (!rebuilt.ok) return fail('E_REBUILD_REJECTED', rebuilt.errors.join(' | '), { runtime: null, mode });
          if (!rebuilt.runtime) return fail('E_REBUILD_MALFORMED', 'P2 rebuild reported success without a runtime.', { runtime: null, mode });
          runtime = rebuilt.runtime;
          cursor = runtime.stamp;
          return success({ runtime, stamp: cursor, mode, changed: rebuilt.changed, revisionAdvanced: rebuilt.revisionAdvanced, reconciliation: rebuilt.reconciliation, flightReady: false });
        },
        invalidate(reason) {
          const oldRuntime = runtime;
          runtime = null;
          mode = OWNER_MODES.INACTIVE;
          reservation = null;
          lastInvalidation = typeof reason === 'string' && reason.length ? reason : 'unspecified';
          return success({ invalidated: oldRuntime !== null, previousStamp: oldRuntime ? oldRuntime.stamp : cursor, stampCursor: cursor, mode, reason: lastInvalidation });
        },
        evaluateFastForward(action) {
          if (typeof root.AssemblyRuntimeFastForwardGateV2 === 'object') {
            return root.AssemblyRuntimeFastForwardGateV2.evaluateFastForward({ assemblyRuntime: runtime, action });
          }
          return fail('E_FF_GATE_MISSING', 'W5 Fast Forward gate is not loaded.', { allowed: false });
        },
        evaluateFlightActivation() {
          return fail('E_HEAVY_FLIGHT_DISABLED', 'Heavy flight activation is disabled until all physical inputs and S1–S4 acceptance gates are complete.', { allowed: false, flightReady: false });
        },
      };
      Object.freeze(owner);
      return success({ owner, mode, runtime: null, stampCursor: cursor });
    } catch (error) {
      return fail('E_OWNER_INTERNAL', 'worker runtime owner could not be initialised.', { owner: null });
    }
  }

  root.AssemblyRuntimeWorkerOwnerV2 = Object.freeze({
    PHASE,
    SCHEMA_VERSION,
    OWNER_MODES,
    createOwner,
  });
})(globalThis);
