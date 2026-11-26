// ============================================================================
// assemblyRuntimeTransitions.js — Falcon Heavy P4 pure lifecycle planners.
//
// Standalone planners only. These functions build immutable transition
// candidates/plans; they do NOT create physics bodies, mutate state.bodies,
// move live worker state, choose spawn kinematics, set collision grace, or
// commit a transition. A later physics-worker phase must install the handoff
// and replace the runtime pointer atomically in one synchronous commit.
//
// Side detach is a move-not-copy plan: handoff.engines is the exact array held
// by the predecessor runtime (same engine object references), while the
// successor runtime contains only detached provenance + bodyId. The
// predecessor is retired by the future caller only if the whole worker commit
// succeeds. This module does not make the handoff authoritative by itself.
//
// Centre remap is an on-host -> staged compare-and-swap. It is permitted only
// after BOTH sides are detached. The centre body id is minted by the injected
// identity module and the observed centre body is validated against the
// candidate successor runtime. The original host id is never changed.
//
// All IDs are checked against the caller-supplied knownBodyIds set and against
// IDs already represented inside the runtime. Completeness of knownBodyIds
// (all bodies + persisted trajectories, except the body currently being
// registered) remains the caller/worker's responsibility.
// ============================================================================
(function (root) {
  'use strict';

  const PHASE = 'P4';
  const SCHEMA_VERSION = 1;
  const SIDE_CORE_IDS = Object.freeze(['side-left', 'side-right']);
  const TRANSITION_KINDS = Object.freeze({ SIDE_DETACH: 'side-detach', CENTER_REMAP: 'center-remap' });
  const IDENTITY_FUNCTIONS = Object.freeze([
    'validateStamp', 'nextRevision', 'nextGeneration', 'compareStamp',
    'buildDetachedBodyId', 'parseGeneratedBodyId', 'validateExternalBodyId',
    'findDuplicateBodyIds', 'checkBodyIdAvailable', 'deriveEngineUidList',
    'compareEngineUidLists', 'readObjectEngineUid', 'deriveCarrierBodyId',
  ]);

  function isObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
  function isPlainObject(value) {
    if (!isObject(value)) return false;
    const proto = Object.getPrototypeOf(value);
    if (proto === null) return true;
    if (Object.getPrototypeOf(proto) !== null) return false;
    const ctor = Object.getOwnPropertyDescriptor(proto, 'constructor');
    return !!ctor && 'value' in ctor && typeof ctor.value === 'function' && ctor.value.name === 'Object';
  }
  function ownData(object, key) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (!descriptor) return { state: 'missing' };
    if (!('value' in descriptor)) return { state: 'accessor' };
    return { state: 'ok', value: descriptor.value };
  }
  function sink() {
    const errors = [];
    return {
      errors,
      add(code, message) { errors.push('[' + code + '] ' + message); },
      get count() { return errors.length; },
    };
  }
  function fail(s, extra) { return Object.assign({ ok: false, errors: s.errors.slice() }, extra || {}); }
  function success(extra) { return Object.assign({ ok: true, errors: [] }, extra || {}); }
  function record(value, label, s, expectedKeys) {
    if (!isPlainObject(value)) { s.add('E_INPUT_SHAPE', label + ' must be a plain object.'); return null; }
    const keys = Reflect.ownKeys(value);
    if (keys.some((key) => typeof key !== 'string')) { s.add('E_INPUT_SHAPE', label + ' must not contain symbol keys.'); return null; }
    const values = Object.create(null);
    keys.forEach((key) => {
      const d = Object.getOwnPropertyDescriptor(value, key);
      if (!d || !('value' in d)) s.add('E_INPUT_ACCESSOR', label + '.' + key + ' must be an own data property.');
      else values[key] = d.value;
    });
    if (expectedKeys) {
      expectedKeys.forEach((key) => { if (!Object.prototype.hasOwnProperty.call(values, key)) s.add('E_INPUT_SHAPE', label + ' is missing "' + key + '".'); });
      keys.forEach((key) => { if (!expectedKeys.includes(key)) s.add('E_INPUT_SHAPE', label + ' has unexpected key "' + key + '".'); });
    }
    return s.count ? null : { values, keys };
  }
  function array(value, label, s, allowEmpty) {
    if (!Array.isArray(value)) { s.add('E_INPUT_SHAPE', label + ' must be an array.'); return null; }
    const ld = Object.getOwnPropertyDescriptor(value, 'length');
    if (!ld || !('value' in ld) || !Number.isSafeInteger(ld.value) || ld.value < 0 || (!allowEmpty && ld.value === 0)) {
      s.add('E_INPUT_SHAPE', label + ' has an invalid length.'); return null;
    }
    const keys = Reflect.ownKeys(value);
    if (keys.length !== ld.value + 1 || !keys.includes('length')) { s.add('E_INPUT_SHAPE', label + ' must be dense and have no extra properties.'); return null; }
    const values = [];
    for (let i = 0; i < ld.value; i += 1) {
      const d = Object.getOwnPropertyDescriptor(value, String(i));
      if (!d || !('value' in d)) s.add('E_INPUT_ACCESSOR', label + '[' + i + '] must be an own data element.');
      else values.push(d.value);
    }
    return s.count ? null : values;
  }
  function read(object, key, label, s) {
    const result = ownData(object, key);
    if (result.state !== 'ok') {
      s.add(result.state === 'missing' ? 'E_INPUT_SHAPE' : 'E_INPUT_ACCESSOR', label + '.' + key + ' is ' + result.state + '.');
      return undefined;
    }
    return result.value;
  }
  function identityCall(identity, name, args, s) {
    let raw;
    try { raw = identity[name].apply(undefined, args); }
    catch (error) { s.add('E_DEP_THREW', 'identity.' + name + ' threw.'); return null; }
    if (!isObject(raw)) { s.add('E_DEP_MALFORMED_RESULT', 'identity.' + name + ' returned a non-object result.'); return null; }
    const r = record(raw, 'identity.' + name + ' result', s, ['ok', 'errors', 'value']);
    if (!r) return null;
    const errorList = array(r.values.errors, 'identity.' + name + '.errors', s, true);
    if (!errorList || errorList.some((entry) => typeof entry !== 'string') || typeof r.values.ok !== 'boolean') {
      s.add('E_DEP_MALFORMED_RESULT', 'identity.' + name + ' returned a malformed result envelope.'); return null;
    }
    return { ok: r.values.ok, errors: errorList, value: r.values.value };
  }
  function p2Call(api, name, args, s) {
    let raw;
    try { raw = api[name].apply(api, args); }
    catch (error) { s.add('E_DEP_THREW', 'P2 ' + name + ' threw.'); return null; }
    if (!isObject(raw) || typeof raw.ok !== 'boolean' || !Array.isArray(raw.errors)) {
      s.add('E_DEP_MALFORMED_RESULT', 'P2 ' + name + ' returned a malformed result envelope.'); return null;
    }
    if (!raw.ok) {
      s.add('E_RUNTIME_INVALID', 'P2 ' + name + ' rejected the runtime. ' + raw.errors.slice(0, 8).map(String).join(' | '));
      return null;
    }
    return raw;
  }
  function resolve(input, s, expectedInputKeys) {
    const ir = record(input, 'input', s, expectedInputKeys);
    if (!ir) return null;
    const deps = record(ir.values.deps, 'deps', s, ['identity', 'runtimeV2']);
    if (!deps) return null;
    const identity = deps.values.identity;
    const api = deps.values.runtimeV2;
    if (!isPlainObject(identity)) { s.add('E_DEP_MISSING', 'deps.identity must be the P1 API object.'); return null; }
    IDENTITY_FUNCTIONS.forEach((key) => {
      const fn = ownData(identity, key);
      if (fn.state !== 'ok' || typeof fn.value !== 'function') {
        s.add('E_DEP_MISSING', 'deps.identity.' + key + ' must be an own function.');
      }
    });
    if (s.count) return null;
    if (!isPlainObject(api) || typeof api.validateRuntime !== 'function' || typeof api.validateCenterBinding !== 'function') {
      s.add('E_DEP_MISSING', 'deps.runtimeV2 must provide validateRuntime and validateCenterBinding.'); return null;
    }
    const runtime = ir.values.runtime;
    const validation = p2Call(api, 'validateRuntime', [runtime, { identity }], s);
    if (!validation) return null;
    const rr = record(runtime, 'runtime', s, [
      'schemaVersion', 'stamp', 'assemblyId', 'centralStackId', 'originalHostBodyId', 'centerBinding', 'cores',
    ]);
    if (!rr || rr.values.schemaVersion !== 2) { if (!s.count) s.add('E_SCHEMA_VERSION', 'runtime schemaVersion must be 2.'); return null; }
    const stamp = record(rr.values.stamp, 'runtime.stamp', s, ['epoch', 'generation', 'revision']);
    const center = record(rr.values.centerBinding, 'runtime.centerBinding', s, [
      'coreInstanceId', 'phase', 'bodyId', 'memberId', 'memberIndex', 'tankKey', 'engineSlotIds', 'engineUids',
    ]);
    const cores = record(rr.values.cores, 'runtime.cores', s, SIDE_CORE_IDS);
    if (!stamp || !center || !cores) return null;
    const sides = Object.create(null);
    SIDE_CORE_IDS.forEach((coreId) => {
      const side = record(cores.values[coreId], 'runtime.cores.' + coreId, s, null);
      if (!side) return;
      sides[coreId] = side.values;
    });
    if (s.count) return null;
    return { input: ir.values, identity, api, runtime, stamp: stamp.values, center: center.values, sides };
  }
  function compareExpected(identity, expectedStamp, actualStamp, s) {
    let status;
    try { status = identity.compareStamp(expectedStamp, actualStamp); }
    catch (error) { s.add('E_DEP_THREW', 'identity.compareStamp threw.'); return false; }
    if (status !== 'equal') { s.add('E_STAMP_STALE', 'expectedStamp does not exactly match runtime.stamp (status: ' + String(status) + ').'); return false; }
    return true;
  }
  function readKnownIds(raw, identity, s) {
    const ids = array(raw, 'knownBodyIds', s, true);
    if (!ids) return null;
    if (ids.some((id) => typeof id !== 'string')) { s.add('E_BODY_ID_INVALID', 'knownBodyIds must contain only strings.'); return null; }
    const dup = identityCall(identity, 'findDuplicateBodyIds', [ids], s);
    if (!dup) return null;
    if (!dup.ok) { s.add('E_BODY_ID_DUPLICATE', 'knownBodyIds contains duplicate body IDs.'); return null; }
    return ids;
  }
  function bodyIdAvailable(identity, candidate, knownIds, s) {
    const result = identityCall(identity, 'checkBodyIdAvailable', [candidate, knownIds], s);
    if (!result) return false;
    if (!result.ok) { s.add('E_BODY_ID_COLLISION', 'generated body ID is already present in knownBodyIds.'); return false; }
    return result.value === candidate || (s.add('E_DEP_MALFORMED_RESULT', 'checkBodyIdAvailable returned an unexpected value.'), false);
  }
  function internalBodyIds(runtime) {
    const ids = [runtime.originalHostBodyId, runtime.centerBinding.bodyId];
    SIDE_CORE_IDS.forEach((id) => {
      const side = runtime.cores[id];
      if (side.lifecycle === 'detached') ids.push(side.bodyId);
    });
    return Array.from(new Set(ids));
  }
  function noInternalCollision(candidate, runtime, s) {
    if (internalBodyIds(runtime).includes(candidate)) {
      s.add('E_BODY_ID_COLLISION', 'generated body ID collides with an ID already represented by the runtime.'); return false;
    }
    return true;
  }
  function advanceRevision(identity, stamp, s) {
    const result = identityCall(identity, 'nextRevision', [stamp], s);
    if (!result) return null;
    if (!result.ok) { s.add('E_REVISION_OVERFLOW', 'runtime revision cannot advance.'); return null; }
    const next = result.value;
    const validated = identityCall(identity, 'validateStamp', [next], s);
    if (!validated || !validated.ok) { s.add('E_DEP_MALFORMED_RESULT', 'nextRevision did not return a valid P1 stamp.'); return null; }
    return next;
  }
  function validateSuccessor(api, identity, runtime, s) {
    const result = p2Call(api, 'validateRuntime', [runtime, { identity }], s);
    return !!result;
  }
  function deriveCarrier(identity, runtime, s) {
    const flags = {
      'side-left': runtime.cores['side-left'].lifecycle === 'attached',
      'side-right': runtime.cores['side-right'].lifecycle === 'attached',
    };
    const result = identityCall(identity, 'deriveCarrierBodyId', [runtime.centerBinding.bodyId, flags], s);
    if (!result || !result.ok || !(result.value === null || typeof result.value === 'string')) {
      if (result && !result.ok) s.add('E_DEP_REJECTED', 'P1 could not derive the carrier ID.');
      else if (result) s.add('E_DEP_MALFORMED_RESULT', 'deriveCarrierBodyId returned an invalid value.');
      return null;
    }
    return result.value;
  }
  function failDetach(s) { return fail(s, { runtime: null, handoff: null, carrierBodyId: null, transition: null }); }
  function detachSideCore(input) {
    const s = sink();
    try {
      const ctx = resolve(input, s, ['runtime', 'expectedStamp', 'coreId', 'knownBodyIds', 'deps']);
      if (!ctx) return failDetach(s);
      if (!compareExpected(ctx.identity, ctx.input.expectedStamp, ctx.stamp, s)) return failDetach(s);
      const coreId = ctx.input.coreId;
      if (!SIDE_CORE_IDS.includes(coreId)) { s.add('E_CORE_ID', 'coreId must be side-left or side-right.'); return failDetach(s); }
      const side = ctx.sides[coreId];
      if (side.lifecycle !== 'attached') { s.add('E_ALREADY_DETACHED', coreId + ' is not attached.'); return failDetach(s); }
      const knownIds = readKnownIds(ctx.input.knownBodyIds, ctx.identity, s);
      if (!knownIds) return failDetach(s);
      const idResult = identityCall(ctx.identity, 'buildDetachedBodyId', [{
        epoch: ctx.stamp.epoch, generation: ctx.stamp.generation, coreId,
      }], s);
      if (!idResult) return failDetach(s);
      if (!idResult.ok || typeof idResult.value !== 'string' || !idResult.value) {
        s.add('E_BODY_ID_INVALID', 'P1 could not build the detached side body ID.'); return failDetach(s);
      }
      const bodyId = idResult.value;
      if (!bodyIdAvailable(ctx.identity, bodyId, knownIds, s) || !noInternalCollision(bodyId, ctx.runtime, s)) return failDetach(s);
      const nextStamp = advanceRevision(ctx.identity, ctx.stamp, s);
      if (!nextStamp || s.count) return failDetach(s);

      const detachedRecord = Object.freeze({
        coreInstanceId: side.coreInstanceId, slotId: side.slotId, lifecycle: 'detached',
        recordId: side.recordId, memberId: side.memberId, memberIndex: side.memberIndex,
        tankKey: side.tankKey, bodyId,
      });
      const successor = {
        schemaVersion: 2, stamp: nextStamp,
        assemblyId: ctx.runtime.assemblyId, centralStackId: ctx.runtime.centralStackId,
        originalHostBodyId: ctx.runtime.originalHostBodyId,
        centerBinding: ctx.runtime.centerBinding,
        cores: {
          'side-left': coreId === 'side-left' ? detachedRecord : ctx.runtime.cores['side-left'],
          'side-right': coreId === 'side-right' ? detachedRecord : ctx.runtime.cores['side-right'],
        },
      };
      if (!validateSuccessor(ctx.api, ctx.identity, successor, s)) return failDetach(s);
      const engineRefs = array(side.engines, coreId + '.engines', s, false);
      if (!engineRefs) return failDetach(s);
      const engineUids = engineRefs.map((engine, index) => {
        if (!isPlainObject(engine)) { s.add('E_ENGINE_SHAPE', coreId + '.engines[' + index + '] must be a plain object.'); return null; }
        const uid = ownData(engine, 'uid');
        if (uid.state !== 'ok' || typeof uid.value !== 'string' || uid.value.length === 0) {
          s.add('E_ENGINE_UID', coreId + '.engines[' + index + '] has no own valid UID for the handoff.');
          return null;
        }
        return uid.value;
      });
      if (s.count) return failDetach(s);
      const handoff = Object.freeze({
        coreId, bodyId, engines: side.engines, engineUids: Object.freeze(engineUids),
        fuelKg: side.fuelKg, capacityKg: side.capacityKg,
        recordId: side.recordId, memberId: side.memberId,
      });
      const carrierBodyId = deriveCarrier(ctx.identity, successor, s);
      if (s.count) return failDetach(s);
      const transition = Object.freeze({
        kind: TRANSITION_KINDS.SIDE_DETACH, coreId, bodyId,
        fromStamp: ctx.runtime.stamp, toStamp: nextStamp, externalAvailabilityChecked: true,
      });
      return success({ runtime: successor, handoff, carrierBodyId, transition });
    } catch (error) {
      s.add('E_INTERNAL', 'detachSideCore failed while preparing a transition plan.');
      return failDetach(s);
    }
  }

  function failRemap(s) { return fail(s, { runtime: null, transition: null }); }
  function remapCenterBinding(input) {
    const s = sink();
    try {
      const ctx = resolve(input, s, ['runtime', 'expectedStamp', 'fromBodyId', 'centerBody', 'knownBodyIds', 'deps']);
      if (!ctx) return failRemap(s);
      if (!compareExpected(ctx.identity, ctx.input.expectedStamp, ctx.stamp, s)) return failRemap(s);
      if (ctx.center.phase !== 'on-host') { s.add('E_CENTER_ALREADY_STAGED', 'centre binding is already staged.'); return failRemap(s); }
      if (SIDE_CORE_IDS.some((id) => ctx.sides[id].lifecycle !== 'detached')) {
        s.add('E_CENTER_REMAP_SIDES_ATTACHED', 'both side cores must be detached before centre remap.'); return failRemap(s);
      }
      if (typeof ctx.input.fromBodyId !== 'string' || ctx.input.fromBodyId !== ctx.center.bodyId) {
        s.add('E_CENTER_REMAP_FROM_MISMATCH', 'fromBodyId does not match the current centre binding bodyId.'); return failRemap(s);
      }
      const knownIds = readKnownIds(ctx.input.knownBodyIds, ctx.identity, s);
      if (!knownIds) return failRemap(s);
      const idResult = identityCall(ctx.identity, 'buildDetachedBodyId', [{
        epoch: ctx.stamp.epoch, generation: ctx.stamp.generation, coreId: 'center',
      }], s);
      if (!idResult) return failRemap(s);
      if (!idResult.ok || typeof idResult.value !== 'string' || !idResult.value) {
        s.add('E_BODY_ID_INVALID', 'P1 could not build the staged centre body ID.'); return failRemap(s);
      }
      const toBodyId = idResult.value;
      if (!isPlainObject(ctx.input.centerBody)) {
        s.add('E_INPUT_SHAPE', 'centerBody must be a plain observed body object.'); return failRemap(s);
      }
      const centerBodyId = ownData(ctx.input.centerBody, 'id');
      if (centerBodyId.state !== 'ok' || centerBodyId.value !== toBodyId) {
        s.add('E_CENTER_REMAP_ID_MISMATCH', 'centerBody.id must equal the P1-generated centre body ID.'); return failRemap(s);
      }
      if (!bodyIdAvailable(ctx.identity, toBodyId, knownIds, s) || !noInternalCollision(toBodyId, ctx.runtime, s)) {
        if (!s.errors.some((entry) => entry.includes('E_BODY_ID_COLLISION'))) s.add('E_BODY_ID_COLLISION', 'staged centre body ID is not available.');
        return failRemap(s);
      }
      const nextStamp = advanceRevision(ctx.identity, ctx.stamp, s);
      if (!nextStamp || s.count) return failRemap(s);
      const centerBinding = Object.freeze(Object.assign({}, ctx.runtime.centerBinding, {
        phase: 'staged', bodyId: toBodyId,
      }));
      const successor = {
        schemaVersion: 2, stamp: nextStamp,
        assemblyId: ctx.runtime.assemblyId, centralStackId: ctx.runtime.centralStackId,
        originalHostBodyId: ctx.runtime.originalHostBodyId,
        centerBinding,
        cores: ctx.runtime.cores,
      };
      if (!validateSuccessor(ctx.api, ctx.identity, successor, s)) return failRemap(s);
      const centerValidation = p2Call(ctx.api, 'validateCenterBinding', [{
        runtime: successor, expectedStamp: nextStamp, centerBody: ctx.input.centerBody, deps: { identity: ctx.identity },
      }], s);
      if (!centerValidation) {
        s.add('E_CENTER_BODY_INVALID', 'new centre body does not match the staged centre binding.');
        return failRemap(s);
      }
      const transition = Object.freeze({
        kind: TRANSITION_KINDS.CENTER_REMAP, fromBodyId: ctx.center.bodyId, toBodyId,
        fromStamp: ctx.runtime.stamp, toStamp: nextStamp, externalAvailabilityChecked: true,
      });
      return success({ runtime: successor, transition });
    } catch (error) {
      s.add('E_INTERNAL', 'remapCenterBinding failed while preparing a transition plan.');
      return failRemap(s);
    }
  }

  root.AssemblyRuntimeTransitions = Object.freeze({
    PHASE,
    SCHEMA_VERSION,
    SIDE_CORE_IDS,
    TRANSITION_KINDS,
    detachSideCore,
    remapCenterBinding,
  });
})(globalThis);
