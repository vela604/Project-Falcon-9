// ============================================================================
// assemblyRuntimeTransportV2.js — Falcon Heavy W3 transport acceptance gate.
//
// Standalone, pure protocol helper. It does not post messages, transfer
// buffers, mutate worker state, update body arrays, or render anything.
// The physics worker / main-thread bridge / render worker will call these
// helpers around their own snapshot application boundary.
//
// Key safety rule: a newer descriptor may PREPARE a resync, but it does not
// advance the accepted stamp. The caller must apply and validate the complete
// structural body/runtime snapshot first, then call commitDescriptorResync.
// Hot packets are accepted only against the currently committed stamp and
// layout signature. A future hot packet is rejected; it never requests a
// resync. A sequence number belongs to this transport envelope, not P3's
// Float64 codec payload.
//
// Render resync is determined by stamp + semantic layout signature, never by
// body count. A same-count lifecycle/layout change still requires a cold clone.
// ============================================================================
(function (root) {
  'use strict';

  const PHASE = 'W3';
  const SCHEMA_VERSION = 1;
  const CURRENT_KEYS = Object.freeze(['schemaVersion', 'stamp', 'layoutDescriptor', 'layoutSignature', 'lastSequence']);
  const PLAN_KEYS = Object.freeze(['schemaVersion', 'baseStamp', 'baseLayoutSignature', 'targetStamp', 'layoutDescriptor', 'layoutSignature', 'reason']);
  const ACCEPT_KEYS = Object.freeze(['schemaVersion', 'stamp', 'layoutSignature', 'sequence', 'attachedSideIds', 'engineCounts']);
  const MAX_ERRORS = 32;
  const preparedPlans = new WeakMap();
  const pendingHotAcceptances = new WeakMap();

  function isObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
  function isPlainObject(value) {
    if (!isObject(value)) return false;
    const proto = Object.getPrototypeOf(value);
    if (proto === null) return true;
    if (Object.getPrototypeOf(proto) !== null) return false;
    const ctor = Object.getOwnPropertyDescriptor(proto, 'constructor');
    return !!ctor && 'value' in ctor && typeof ctor.value === 'function' && ctor.value.name === 'Object';
  }
  function own(object, key) {
    const d = Object.getOwnPropertyDescriptor(object, key);
    if (!d) return { state: 'missing' };
    if (!('value' in d)) return { state: 'accessor' };
    return { state: 'ok', value: d.value };
  }
  function sink() {
    const errors = [];
    return {
      errors,
      add(code, message) { if (errors.length < MAX_ERRORS) errors.push('[' + code + '] ' + message); },
      get count() { return errors.length; },
    };
  }
  function fail(s, extra) { return Object.assign({ ok: false, errors: s.errors.slice() }, extra || {}); }
  function success(extra) { return Object.assign({ ok: true, errors: [] }, extra || {}); }
  function snapRecord(value, label, s, keys) {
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
    return s.count ? null : { values, keys: ownKeys };
  }
  function snapStamp(value, label, s, allowNull) {
    if (allowNull && value === null) return null;
    const r = snapRecord(value, label, s, ['epoch', 'generation', 'revision']);
    if (!r) return null;
    const v = r.values;
    for (const key of ['epoch', 'generation', 'revision']) {
      if (!Number.isInteger(v[key]) || v[key] < 1 || v[key] > 0xFFFFFFFF) {
        s.add('E_STAMP_INVALID', label + '.' + key + ' must be a positive uint32.');
      }
    }
    return s.count ? null : Object.freeze({ epoch: v.epoch, generation: v.generation, revision: v.revision });
  }
  function snapArray(value, label, s, allowEmpty) {
    if (!Array.isArray(value)) { s.add('E_INPUT_SHAPE', label + ' must be an array.'); return null; }
    const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
    if (!lengthDescriptor || !('value' in lengthDescriptor) || !Number.isSafeInteger(lengthDescriptor.value) || lengthDescriptor.value < 0) {
      s.add('E_INPUT_SHAPE', label + ' has an invalid length.'); return null;
    }
    const length = lengthDescriptor.value;
    if (!allowEmpty && length === 0) { s.add('E_INPUT_SHAPE', label + ' must not be empty.'); return null; }
    const keys = Reflect.ownKeys(value);
    if (keys.length !== length + 1 || keys.some((key) => typeof key !== 'string') || !keys.includes('length')) {
      s.add('E_INPUT_SHAPE', label + ' must be dense and must not have extra or symbol keys.'); return null;
    }
    const out = [];
    for (let i = 0; i < length; i += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
      if (!descriptor || !('value' in descriptor)) {
        s.add('E_INPUT_ACCESSOR', label + '[' + i + '] must be an own data element.');
        out.push(undefined);
      } else out.push(descriptor.value);
    }
    return s.count ? null : out;
  }
  function canonical(value, depth) {
    if (depth > 32) throw new Error('descriptor nesting exceeds 32 levels');
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new Error('descriptor contains non-finite number');
      return value;
    }
    if (Array.isArray(value)) {
      const ld = Object.getOwnPropertyDescriptor(value, 'length');
      if (!ld || !('value' in ld) || !Number.isSafeInteger(ld.value)) throw new Error('invalid descriptor array');
      const keys = Reflect.ownKeys(value);
      if (keys.length !== ld.value + 1 || !keys.includes('length')) throw new Error('sparse or decorated descriptor array');
      const out = [];
      for (let i = 0; i < ld.value; i += 1) {
        const d = Object.getOwnPropertyDescriptor(value, String(i));
        if (!d || !('value' in d)) throw new Error('descriptor array contains accessor');
        out.push(canonical(d.value, depth + 1));
      }
      return out;
    }
    if (!isPlainObject(value)) throw new Error('descriptor contains non-plain object');
    const keys = Reflect.ownKeys(value);
    if (keys.some((key) => typeof key !== 'string')) throw new Error('descriptor contains symbol key');
    keys.sort();
    const out = {};
    keys.forEach((key) => {
      const d = Object.getOwnPropertyDescriptor(value, key);
      if (!d || !('value' in d)) throw new Error('descriptor contains accessor');
      Object.defineProperty(out, key, { value: canonical(d.value, depth + 1), enumerable: true, configurable: false, writable: false });
    });
    return out;
  }
  function deepFreeze(value) {
    if (!value || typeof value !== 'object') return value;
    Reflect.ownKeys(value).forEach((key) => deepFreeze(value[key]));
    return Object.isFrozen(value) ? value : Object.freeze(value);
  }
  function descriptorSignature(descriptor) { return JSON.stringify(canonical(descriptor, 0)); }
  function identityCall(identity, method, args, s) {
    let raw;
    try { raw = identity[method].apply(undefined, args); }
    catch (error) { s.add('E_DEP_THREW', 'P1 ' + method + ' threw.'); return null; }
    if (!isObject(raw)) { s.add('E_DEP_MALFORMED_RESULT', 'P1 ' + method + ' returned a non-object.'); return null; }
    const r = snapRecord(raw, 'P1 ' + method + ' result', s, ['ok', 'errors', 'value']);
    if (!r) return null;
    const e = r.values.errors;
    if (typeof r.values.ok !== 'boolean' || !Array.isArray(e) || e.some((x) => typeof x !== 'string')) {
      s.add('E_DEP_MALFORMED_RESULT', 'P1 ' + method + ' returned a malformed result envelope.'); return null;
    }
    return { ok: r.values.ok, errors: e.slice(), value: r.values.value };
  }
  function p2Call(api, method, args, s) {
    let raw;
    try { raw = api[method].apply(api, args); }
    catch (error) { s.add('E_DEP_THREW', 'P2 ' + method + ' threw.'); return null; }
    if (!isObject(raw) || typeof raw.ok !== 'boolean' || !Array.isArray(raw.errors)) {
      s.add('E_DEP_MALFORMED_RESULT', 'P2 ' + method + ' returned a malformed envelope.'); return null;
    }
    if (!raw.ok) {
      s.add('E_RUNTIME_INVALID', 'P2 ' + method + ' rejected the runtime: ' + raw.errors.slice(0, 8).map(String).join(' | '));
      return null;
    }
    return raw;
  }
  function resolveDeps(raw, s) {
    const d = snapRecord(raw, 'deps', s, ['identity', 'runtimeV2', 'codecV2']);
    if (!d) return null;
    const identity = d.values.identity, runtimeV2 = d.values.runtimeV2, codecV2 = d.values.codecV2;
    if (!isPlainObject(identity)) { s.add('E_DEP_MISSING', 'deps.identity must be the P1 API object.'); return null; }
    if (typeof identity.validateStamp !== 'function' || typeof identity.resolveStampAction !== 'function' || typeof identity.compareStamp !== 'function') {
      s.add('E_DEP_MISSING', 'P1 validateStamp, resolveStampAction and compareStamp are required.'); return null;
    }
    if (!isPlainObject(runtimeV2) || typeof runtimeV2.deriveLayoutDescriptor !== 'function' || typeof runtimeV2.layoutDescriptorsEqual !== 'function') {
      s.add('E_DEP_MISSING', 'P2 deriveLayoutDescriptor and layoutDescriptorsEqual are required.'); return null;
    }
    if (!isPlainObject(codecV2) || typeof codecV2.validateAssemblyHotStatePacketV2 !== 'function') {
      s.add('E_DEP_MISSING', 'P3 validateAssemblyHotStatePacketV2 is required.'); return null;
    }
    return { identity, runtimeV2, codecV2 };
  }
  function derive(runtime, deps, s) {
    const r = p2Call(deps.runtimeV2, 'deriveLayoutDescriptor', [runtime, { identity: deps.identity }], s);
    if (!r) return null;
    let signature;
    try { signature = descriptorSignature(r.value); }
    catch (error) { s.add('E_LAYOUT_DESCRIPTOR', 'P2 descriptor could not be canonicalised.'); return null; }
    const stampRecord = snapRecord(runtime, 'runtime', s, null);
    if (!stampRecord) return null;
    const stamp = snapStamp(stampRecord.values.stamp, 'runtime.stamp', s, false);
    if (!stamp) return null;
    const descriptor = deepFreeze(canonical(r.value, 0));
    return { stamp, descriptor, signature };
  }
  function currentState(value, deps, s) {
    if (value === null) return null;
    const r = snapRecord(value, 'current', s, CURRENT_KEYS);
    if (!r) return null;
    if (r.values.schemaVersion !== SCHEMA_VERSION) s.add('E_STATE_SCHEMA', 'current.schemaVersion must be 1.');
    const stamp = snapStamp(r.values.stamp, 'current.stamp', s, false);
    let descriptor, signature;
    try {
      descriptor = deepFreeze(canonical(r.values.layoutDescriptor, 0));
      signature = descriptorSignature(descriptor);
    } catch (error) { s.add('E_LAYOUT_DESCRIPTOR', 'current.layoutDescriptor is malformed.'); }
    if (signature !== r.values.layoutSignature) s.add('E_LAYOUT_SIGNATURE', 'current.layoutSignature does not match its descriptor.');
    if (!Number.isSafeInteger(r.values.lastSequence) || r.values.lastSequence < -1) s.add('E_SEQUENCE_INVALID', 'current.lastSequence must be -1 or a non-negative safe integer.');
    return s.count ? null : { schemaVersion: SCHEMA_VERSION, stamp, layoutDescriptor: descriptor, layoutSignature: signature, lastSequence: r.values.lastSequence };
  }
  function sameStamp(identity, a, b, s) {
    let result;
    try { result = identity.compareStamp(a, b); }
    catch (error) { s.add('E_DEP_THREW', 'P1 compareStamp threw.'); return false; }
    if (result !== 'equal') { s.add('E_RESYNC_RACE', 'accepted stamp changed while the protocol operation was pending.'); return false; }
    return true;
  }
  function prepareDescriptorResync(input) {
    const s = sink();
    try {
      const ir = snapRecord(input, 'input', s, ['current', 'runtime', 'deps']);
      if (!ir) return fail(s, { action: 'reject', plan: null, status: 'invalid' });
      const deps = resolveDeps(ir.values.deps, s);
      if (!deps) return fail(s, { action: 'reject', plan: null, status: 'invalid' });
      const current = currentState(ir.values.current, deps, s);
      if (s.count) return fail(s, { action: 'reject', plan: null, status: 'invalid' });
      const target = derive(ir.values.runtime, deps, s);
      if (!target || s.count) return fail(s, { action: 'reject', plan: null, status: 'invalid' });
      const stampValidation = identityCall(deps.identity, 'validateStamp', [target.stamp], s);
      if (!stampValidation || !stampValidation.ok) {
        if (stampValidation && !stampValidation.ok) s.add('E_STAMP_INVALID', 'target runtime stamp failed P1 validation.');
        return fail(s, { action: 'reject', plan: null, status: 'invalid' });
      }
      let status = 'initial';
      let action = 'resync';
      if (current) {
        let decision;
        try { decision = deps.identity.resolveStampAction(current.stamp, target.stamp, 'descriptor'); }
        catch (error) { s.add('E_DEP_THREW', 'P1 resolveStampAction threw.'); return fail(s, { action: 'reject', plan: null, status: 'invalid' }); }
        if (!isPlainObject(decision) || !['accept', 'reject', 'resync'].includes(decision.action) || typeof decision.status !== 'string') {
          s.add('E_DEP_MALFORMED_RESULT', 'P1 resolveStampAction returned a malformed decision.');
          return fail(s, { action: 'reject', plan: null, status: 'invalid' });
        }
        status = decision.status;
        if (decision.action === 'reject') {
          s.add('E_DESCRIPTOR_STALE', 'descriptor stamp is not acceptable under P1 policy (' + status + ').');
          return fail(s, { action: 'reject', plan: null, status });
        }
        if (decision.action === 'accept') {
          let equal = false;
          try { equal = deps.runtimeV2.layoutDescriptorsEqual(current.layoutDescriptor, target.descriptor); }
          catch (error) { s.add('E_DEP_THREW', 'P2 layoutDescriptorsEqual threw.'); }
          if (!equal || current.layoutSignature !== target.signature) {
            s.add('E_DESCRIPTOR_SAME_STAMP_CHANGED', 'layout changed without advancing the runtime stamp.');
            return fail(s, { action: 'reject', plan: null, status });
          }
          return success({ action: 'unchanged', plan: null, status });
        }
      }
      if (s.count) return fail(s, { action: 'reject', plan: null, status });
      const baseStamp = current ? current.stamp : null;
      const plan = deepFreeze({
        schemaVersion: SCHEMA_VERSION,
        baseStamp,
        baseLayoutSignature: current ? current.layoutSignature : null,
        targetStamp: target.stamp,
        layoutDescriptor: target.descriptor,
        layoutSignature: target.signature,
        reason: status,
      });
      preparedPlans.set(plan, {
        baseStamp: baseStamp ? { epoch: baseStamp.epoch, generation: baseStamp.generation, revision: baseStamp.revision } : null,
        baseLayoutSignature: current ? current.layoutSignature : null,
        targetStamp: { epoch: target.stamp.epoch, generation: target.stamp.generation, revision: target.stamp.revision },
        layoutSignature: target.signature,
      });
      return success({ action: 'resync', plan, status });
    } catch (error) {
      s.add('E_INTERNAL', 'prepareDescriptorResync failed while inspecting its inputs.');
      return fail(s, { action: 'reject', plan: null, status: 'invalid' });
    }
  }
  function commitDescriptorResync(input) {
    const s = sink();
    try {
      const ir = snapRecord(input, 'input', s, ['current', 'plan', 'appliedRuntime', 'appliedBodyIds', 'deps']);
      if (!ir) return fail(s, { state: null });
      const deps = resolveDeps(ir.values.deps, s);
      if (!deps) return fail(s, { state: null });
      const current = currentState(ir.values.current, deps, s);
      const planRecord = snapRecord(ir.values.plan, 'plan', s, PLAN_KEYS);
      if (!planRecord || planRecord.values.schemaVersion !== SCHEMA_VERSION) {
        if (!s.count) s.add('E_PLAN_SCHEMA', 'plan.schemaVersion must be 1.');
        return fail(s, { state: null });
      }
      const plan = planRecord.values;
      const planCapability = ir.values.plan && typeof ir.values.plan === 'object' ? preparedPlans.get(ir.values.plan) : null;
      if (!planCapability) s.add('E_PLAN_UNTRUSTED', 'descriptor plan was not produced by prepareDescriptorResync in this transport instance.');
      const baseStamp = snapStamp(plan.baseStamp, 'plan.baseStamp', s, true);
      const targetStamp = snapStamp(plan.targetStamp, 'plan.targetStamp', s, false);
      if (plan.reason !== 'initial' && typeof plan.reason !== 'string') s.add('E_PLAN_SHAPE', 'plan.reason must be a string.');
      if (plan.baseLayoutSignature !== null && typeof plan.baseLayoutSignature !== 'string') s.add('E_PLAN_SHAPE', 'plan.baseLayoutSignature must be string or null.');
      let planSignature;
      try { planSignature = descriptorSignature(plan.layoutDescriptor); }
      catch (error) { s.add('E_LAYOUT_DESCRIPTOR', 'plan layout descriptor is malformed.'); }
      if (planSignature !== plan.layoutSignature) s.add('E_LAYOUT_SIGNATURE', 'plan signature does not match its descriptor.');
      if (planCapability) {
        if (planCapability.baseLayoutSignature !== plan.baseLayoutSignature ||
            planCapability.layoutSignature !== plan.layoutSignature ||
            !targetStamp || planCapability.targetStamp.epoch !== targetStamp.epoch ||
            planCapability.targetStamp.generation !== targetStamp.generation ||
            planCapability.targetStamp.revision !== targetStamp.revision) {
          s.add('E_PLAN_TAMPERED', 'descriptor plan fields differ from the prepared capability.');
        }
        const expectedBase = planCapability.baseStamp;
        if ((expectedBase === null) !== (baseStamp === null) ||
            (expectedBase && baseStamp && (expectedBase.epoch !== baseStamp.epoch || expectedBase.generation !== baseStamp.generation || expectedBase.revision !== baseStamp.revision))) {
          s.add('E_PLAN_TAMPERED', 'descriptor plan base stamp differs from the prepared capability.');
        }
      }

      // Do not accept a caller-supplied `applied: true` assertion. Re-derive
      // the descriptor from the actual runtime installed by the caller, and
      // validate the physical body-ID set that was installed with it.
      const applied = derive(ir.values.appliedRuntime, deps, s);
      if (applied && targetStamp && !sameStamp(deps.identity, targetStamp, applied.stamp, s)) {
        s.add('E_APPLIED_RUNTIME_STALE', 'applied runtime stamp does not match plan.targetStamp.');
      }
      if (applied && planSignature !== applied.signature) {
        s.add('E_APPLIED_RUNTIME_LAYOUT', 'applied runtime descriptor does not match the prepared plan.');
      }

      const bodyIdsRaw = snapArray(ir.values.appliedBodyIds, 'appliedBodyIds', s, true);
      if (!bodyIdsRaw) {
        if (!s.count) s.add('E_BODY_IDS_INVALID', 'appliedBodyIds must be an array of body IDs from the applied structural snapshot.');
      } else {
        const bodyIds = [];
        const seen = new Set();
        bodyIdsRaw.forEach((id, index) => {
          if (typeof id !== 'string' || !id.length) {
            s.add('E_BODY_ID_INVALID', 'appliedBodyIds[' + index + '] must be a non-empty string.');
            return;
          }
          if (seen.has(id)) s.add('E_BODY_ID_DUPLICATE', 'appliedBodyIds contains duplicate ID "' + id + '".');
          seen.add(id); bodyIds.push(id);
          const check = identityCall(deps.identity, 'validateExternalBodyId', [id], s);
          if (check && !check.ok) s.add('E_BODY_ID_INVALID', 'appliedBodyIds[' + index + '] failed P1 external-ID validation.');
        });
        if (applied) {
          const runtime = ir.values.appliedRuntime;
          const required = new Set([runtime.originalHostBodyId, runtime.centerBinding.bodyId]);
          ['side-left', 'side-right'].forEach((sideId) => {
            const side = runtime.cores[sideId];
            if (side && side.lifecycle === 'detached') required.add(side.bodyId);
          });
          required.forEach((id) => {
            if (!seen.has(id)) s.add('E_BODY_ID_MISSING', 'applied structural snapshot is missing runtime body ID "' + id + '".');
          });
        }
      }

      if (plan.baseStamp === null) {
        if (current) s.add('E_RESYNC_RACE', 'a current state appeared after the initial descriptor plan was prepared.');
        if (plan.baseLayoutSignature !== null) s.add('E_PLAN_TAMPERED', 'initial descriptor plan must have a null baseLayoutSignature.');
      } else if (!current || !baseStamp || !sameStamp(deps.identity, baseStamp, current.stamp, s)) {
        if (!s.count) s.add('E_RESYNC_RACE', 'current state no longer matches plan.baseStamp.');
      } else {
        if (plan.baseLayoutSignature !== current.layoutSignature) s.add('E_RESYNC_RACE', 'current layout signature changed after descriptor preparation.');
        let action;
        try { action = deps.identity.resolveStampAction(current.stamp, targetStamp, 'descriptor'); }
        catch (error) { s.add('E_DEP_THREW', 'P1 resolveStampAction threw while committing descriptor resync.'); }
        if (!action || action.action !== 'resync' || !['future-revision', 'future-generation'].includes(action.status)) {
          s.add('E_DESCRIPTOR_STALE', 'target stamp is not a forward descriptor resync under P1 policy.');
        }
      }
      if (s.count || !targetStamp || !applied) return fail(s, { state: null });
      const descriptor = deepFreeze(canonical(plan.layoutDescriptor, 0));
      const state = deepFreeze({
        schemaVersion: SCHEMA_VERSION,
        stamp: targetStamp,
        layoutDescriptor: descriptor,
        layoutSignature: planSignature,
        lastSequence: -1,
      });
      preparedPlans.delete(ir.values.plan);
      return success({ state });
    } catch (error) {
      s.add('E_INTERNAL', 'commitDescriptorResync failed while inspecting its inputs.');
      return fail(s, { state: null });
    }
  }
  function validateHotPacketForTransport(input) {
    const s = sink();
    try {
      const ir = snapRecord(input, 'input', s, ['current', 'runtime', 'packet', 'sequence', 'deps']);
      if (!ir) return fail(s, { acceptance: null, action: 'reject', status: 'invalid' });
      const deps = resolveDeps(ir.values.deps, s);
      const current = currentState(ir.values.current, deps, s);
      if (!deps || !current || s.count) return fail(s, { acceptance: null, action: 'reject', status: 'invalid' });
      const runtime = derive(ir.values.runtime, deps, s);
      if (!runtime || s.count) return fail(s, { acceptance: null, action: 'reject', status: 'invalid' });
      if (!sameStamp(deps.identity, current.stamp, runtime.stamp, s) || runtime.signature !== current.layoutSignature) {
        s.add('E_RUNTIME_STALE', 'supplied runtime does not match the currently committed descriptor stamp and signature.');
        return fail(s, { acceptance: null, action: 'reject', status: 'runtime-mismatch' });
      }
      const sequence = ir.values.sequence;
      if (!Number.isSafeInteger(sequence) || sequence < 0) {
        s.add('E_SEQUENCE_INVALID', 'sequence must be a non-negative safe integer.');
        return fail(s, { acceptance: null, action: 'reject', status: 'invalid' });
      }
      if (sequence <= current.lastSequence) {
        s.add('E_SEQUENCE_STALE', 'hot packet sequence is not newer than the last committed sequence.');
        return fail(s, { acceptance: null, action: 'reject', status: 'stale-sequence' });
      }
      const packetRecord = snapRecord(ir.values.packet, 'packet', s, [
        'schemaVersion', 'stamp', 'layoutSignature', 'sideMask', 'attachedSideIds', 'engineCounts',
        'payloadOffsets', 'floatLength', 'byteLength', 'buffer',
      ]);
      if (!packetRecord) return fail(s, { acceptance: null, action: 'reject', status: 'invalid' });
      const packetStamp = snapStamp(packetRecord.values.stamp, 'packet.stamp', s, false);
      if (!packetStamp) return fail(s, { acceptance: null, action: 'reject', status: 'invalid' });
      let decision;
      try { decision = deps.identity.resolveStampAction(current.stamp, packetStamp, 'hot'); }
      catch (error) { s.add('E_DEP_THREW', 'P1 resolveStampAction threw.'); return fail(s, { acceptance: null, action: 'reject', status: 'invalid' }); }
      if (!isPlainObject(decision) || !['accept', 'reject', 'resync'].includes(decision.action) || typeof decision.status !== 'string') {
        s.add('E_DEP_MALFORMED_RESULT', 'P1 resolveStampAction returned a malformed hot decision.');
        return fail(s, { acceptance: null, action: 'reject', status: 'invalid' });
      }
      if (decision.action !== 'accept') {
        s.add('E_HOT_STAMP_REJECTED', 'hot packet rejected by P1 hot policy (' + decision.status + '); hot packets never request descriptor resync.');
        return fail(s, { acceptance: null, action: 'reject', status: decision.status });
      }
      if (packetRecord.values.schemaVersion !== 2) s.add('E_PACKET_SCHEMA', 'P3 packet schemaVersion must be 2.');
      if (packetRecord.values.layoutSignature !== current.layoutSignature) {
        s.add('E_HOT_LAYOUT_STALE', 'hot packet layout signature differs from the committed descriptor.');
      }
      const attached = snapArray(packetRecord.values.attachedSideIds, 'packet.attachedSideIds', s, true);
      const counts = packetRecord.values.engineCounts;
      if (attached && attached.some((id) => id !== 'side-left' && id !== 'side-right')) {
        s.add('E_PACKET_LAYOUT', 'packet.attachedSideIds must contain only side core IDs.');
      }
      const countRecord = snapRecord(counts, 'packet.engineCounts', s, ['side-left', 'side-right']);
      if (countRecord) ['side-left', 'side-right'].forEach((id) => {
        if (!Number.isSafeInteger(countRecord.values[id]) || countRecord.values[id] < 0) s.add('E_PACKET_LAYOUT', 'packet.engineCounts.' + id + ' must be a non-negative safe integer.');
      });
      let validated;
      try { validated = deps.codecV2.validateAssemblyHotStatePacketV2(ir.values.packet, { runtime: ir.values.runtime, deps: { identity: deps.identity, runtimeV2: deps.runtimeV2 } }); }
      catch (error) { s.add('E_DEP_THREW', 'P3 packet validator threw.'); }
      if (!isObject(validated) || validated.ok !== true || !Array.isArray(validated.errors)) {
        s.add('E_CODEC_RESULT', 'P3 packet validator returned a malformed or rejecting result.');
      }
      if (s.count || !attached) return fail(s, { acceptance: null, action: 'reject', status: 'packet-invalid' });
      const acceptance = deepFreeze({
        schemaVersion: SCHEMA_VERSION, stamp: current.stamp,
        layoutSignature: current.layoutSignature, sequence,
        attachedSideIds: attached.slice(),
        engineCounts: { 'side-left': counts['side-left'], 'side-right': counts['side-right'] },
      });
      pendingHotAcceptances.set(acceptance, {
        epoch: current.stamp.epoch, generation: current.stamp.generation, revision: current.stamp.revision,
        layoutSignature: current.layoutSignature, sequence,
        attachedSideIds: attached.slice(),
        engineCounts: { 'side-left': counts['side-left'], 'side-right': counts['side-right'] },
      });
      return success({ acceptance, action: 'accept', status: 'equal' });
    } catch (error) {
      s.add('E_INTERNAL', 'validateHotPacketForTransport failed while inspecting its inputs.');
      return fail(s, { acceptance: null, action: 'reject', status: 'invalid' });
    }
  }
  function commitHotPacket(input) {
    const s = sink();
    try {
      const ir = snapRecord(input, 'input', s, ['current', 'acceptance', 'decodeResult']);
      if (!ir) return fail(s, { state: null });
      const current = currentState(ir.values.current, null, s);
      const acceptance = snapRecord(ir.values.acceptance, 'acceptance', s, ACCEPT_KEYS);
      const decoded = snapRecord(ir.values.decodeResult, 'decodeResult', s, ['ok', 'errors', 'decoded']);
      if (!decoded || decoded.values.ok !== true || !Array.isArray(decoded.values.errors) || decoded.values.errors.length !== 0) {
        s.add('E_HOT_NOT_DECODED', 'sequence cannot commit without a successful P3 decode result.');
      }
      if (!acceptance || acceptance.values.schemaVersion !== SCHEMA_VERSION) {
        if (!s.count) s.add('E_ACCEPTANCE_SCHEMA', 'acceptance.schemaVersion must be 1.');
        return fail(s, { state: null });
      }
      const a = acceptance.values;
      const capability = ir.values.acceptance && typeof ir.values.acceptance === 'object' ? pendingHotAcceptances.get(ir.values.acceptance) : null;
      if (!capability) s.add('E_ACCEPTANCE_UNTRUSTED', 'hot acceptance was not issued by validateHotPacketForTransport in this transport instance.');
      const acceptedStamp = snapStamp(a.stamp, 'acceptance.stamp', s, false);
      if (!current || !acceptedStamp || !sameStamp({ compareStamp: (x,y) => {
        return x.epoch === y.epoch && x.generation === y.generation && x.revision === y.revision ? 'equal' : 'different';
      } }, acceptedStamp, current.stamp, s)) {
        if (!s.count) s.add('E_HOT_COMMIT_RACE', 'accepted packet no longer matches current stamp.');
        return fail(s, { state: null });
      }
      if (a.layoutSignature !== current.layoutSignature) s.add('E_HOT_LAYOUT_STALE', 'accepted packet no longer matches current layout.');
      if (!Number.isSafeInteger(a.sequence) || a.sequence < 0 || a.sequence <= current.lastSequence) s.add('E_SEQUENCE_STALE', 'accepted packet sequence is no longer newer.');
      if (capability && (!acceptedStamp || capability.epoch !== acceptedStamp.epoch || capability.generation !== acceptedStamp.generation || capability.revision !== acceptedStamp.revision || capability.layoutSignature !== a.layoutSignature || capability.sequence !== a.sequence || JSON.stringify(capability.attachedSideIds) !== JSON.stringify(a.attachedSideIds) || capability.engineCounts['side-left'] !== a.engineCounts['side-left'] || capability.engineCounts['side-right'] !== a.engineCounts['side-right'])) {
        s.add('E_ACCEPTANCE_TAMPERED', 'hot acceptance fields differ from the validation result.');
      }
      const payload = decoded && decoded.values.decoded;
      const payloadRecord = snapRecord(payload, 'decodeResult.decoded', s, ['attachedSideIds', 'engineCounts', 'sideFuelKg']);
      if (payloadRecord) {
        const attached = snapArray(payloadRecord.values.attachedSideIds, 'decodeResult.decoded.attachedSideIds', s, true);
        const acceptedAttached = snapArray(a.attachedSideIds, 'acceptance.attachedSideIds', s, true);
        if (!attached || !acceptedAttached || attached.length !== acceptedAttached.length || attached.some((id, i) => id !== acceptedAttached[i])) {
          s.add('E_DECODE_LAYOUT', 'P3 decoded attachedSideIds do not match the accepted packet.');
        }
        const counts = snapRecord(payloadRecord.values.engineCounts, 'decodeResult.decoded.engineCounts', s, ['side-left', 'side-right']);
        if (counts && (counts.values['side-left'] !== a.engineCounts['side-left'] || counts.values['side-right'] !== a.engineCounts['side-right'])) {
          s.add('E_DECODE_LAYOUT', 'P3 decoded engineCounts do not match the accepted packet.');
        }
        const fuel = payloadRecord.values.sideFuelKg;
        if (!isPlainObject(fuel)) s.add('E_DECODE_LAYOUT', 'P3 decoded sideFuelKg must be a plain object.');
        else {
          const fuelKeys = Reflect.ownKeys(fuel);
          const expectedKeys = a.attachedSideIds.slice().sort();
          const actualKeys = fuelKeys.slice().sort();
          if (fuelKeys.some((key) => typeof key !== 'string') || JSON.stringify(actualKeys) !== JSON.stringify(expectedKeys)) {
            s.add('E_DECODE_LAYOUT', 'P3 decoded sideFuelKg keys do not match attachedSideIds.');
          }
          expectedKeys.forEach((id) => {
            const entry = own(fuel, id);
            if (entry.state !== 'ok' || typeof entry.value !== 'number' || !Number.isFinite(entry.value) || entry.value < 0) {
              s.add('E_DECODE_LAYOUT', 'P3 decoded fuel for ' + id + ' is invalid.');
            }
          });
        }
      }
      if (s.count) return fail(s, { state: null });
      const state = deepFreeze({
        schemaVersion: SCHEMA_VERSION,
        stamp: current.stamp,
        layoutDescriptor: current.layoutDescriptor,
        layoutSignature: current.layoutSignature,
        lastSequence: a.sequence,
      });
      pendingHotAcceptances.delete(ir.values.acceptance);
      return success({ state });
    } catch (error) {
      s.add('E_INTERNAL', 'commitHotPacket failed while inspecting its inputs.');
      return fail(s, { state: null });
    }
  }
  function compareStampValues(expected, received) {
    if (expected.epoch !== received.epoch) return 'epoch-mismatch';
    if (received.generation < expected.generation) return 'stale-generation';
    if (received.generation > expected.generation) return 'future-generation';
    if (received.revision < expected.revision) return 'stale-revision';
    if (received.revision > expected.revision) return 'future-revision';
    return 'equal';
  }
  function shouldResyncRender(previous, incoming) {
    const s = sink();
    try {
      if (previous === null) return success({ action: 'resync', resync: true, reason: 'initial', status: 'initial' });
      const old = snapRecord(previous, 'previous render layout', s, ['stamp', 'layoutDescriptor', 'layoutSignature']);
      const next = snapRecord(incoming, 'incoming render layout', s, ['stamp', 'layoutDescriptor', 'layoutSignature']);
      if (!old || !next) return fail(s, { action: 'reject', resync: false, reason: 'invalid-layout', status: 'invalid' });
      const oldStamp = snapStamp(old.values.stamp, 'previous.stamp', s, false);
      const newStamp = snapStamp(next.values.stamp, 'incoming.stamp', s, false);
      let oldSignature, newSignature;
      try {
        oldSignature = descriptorSignature(old.values.layoutDescriptor);
        newSignature = descriptorSignature(next.values.layoutDescriptor);
      } catch (error) { s.add('E_LAYOUT_DESCRIPTOR', 'render descriptor is malformed.'); }
      if (oldSignature !== old.values.layoutSignature || newSignature !== next.values.layoutSignature) {
        s.add('E_LAYOUT_SIGNATURE', 'render layout signature does not match its descriptor.');
      }
      if (s.count || !oldStamp || !newStamp) return fail(s, { action: 'reject', resync: false, reason: 'invalid-layout', status: 'invalid' });
      const status = compareStampValues(oldStamp, newStamp);
      if (status === 'equal') {
        if (oldSignature !== newSignature) {
          s.add('E_RENDER_SAME_STAMP_LAYOUT_CHANGED', 'layout cannot change without a new committed stamp.');
          return fail(s, { action: 'reject', resync: false, reason: 'same-stamp-layout-change', status });
        }
        return success({ action: 'accept', resync: false, reason: 'same-layout', status });
      }
      if (status === 'future-generation' || status === 'future-revision') {
        return success({ action: 'resync', resync: true, reason: status, status });
      }
      s.add('E_RENDER_STALE', 'render snapshot is stale or belongs to a different epoch (' + status + ').');
      return fail(s, { action: 'reject', resync: false, reason: status, status });
    } catch (error) {
      s.add('E_INTERNAL', 'shouldResyncRender failed while inspecting layouts.');
      return fail(s, { action: 'reject', resync: false, reason: 'invalid-layout', status: 'invalid' });
    }
  }

  root.AssemblyRuntimeTransportV2 = Object.freeze({
    PHASE,
    SCHEMA_VERSION,
    prepareDescriptorResync,
    commitDescriptorResync,
    validateHotPacketForTransport,
    commitHotPacket,
    shouldResyncRender,
  });
})(globalThis);
