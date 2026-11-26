// ============================================================================
// assemblyRuntimeV2.js - Falcon Heavy Phase P2: independent core RUNTIME DATA
// MODEL, schema version 2 (standalone; no live integration).
//
// NOT flight-ready. This module is not loaded by any page, is not connected to
// any runtime loop, renderer or command path, and never applies a force. It
// only builds, rebuilds and validates plain data that a LATER phase may attach.
// Falcon Heavy remains NOT flyable.
//
// The only global effect of loading this file is defining the frozen
// globalThis.AssemblyRuntimeV2. Every function is pure and deterministic. All
// dependencies are INJECTED through a deps object; nothing is looked up on a
// global. Identity primitives come from the P1 identity module, passed as
// deps.identity (13 functions, each checked with typeof === 'function').
//
// SCOPE
//   Provided: build (fresh, both sides attached, centre on-host), rebuild
//   (both sides attached only), engine reconciliation, structural validation of
//   every valid lifecycle shape (including detached sides and a staged centre),
//   identity-level binding checks, derived carrier id, layout descriptor.
//   NOT provided (later phase P4): any function that detaches a side core or
//   remaps the centre binding. Detached and staged shapes are validated only.
//
// OWNERSHIP
//   centre core   Engines, members and fuel stay owned by the existing centre
//                 simulation body. centerBinding is a non-owning reference.
//   attached side The runtime owns engines[] and fuelKg. They stay mutable.
//   detached side The runtime keeps lifecycle identity, provenance and the id
//                 of the body that now owns the hardware. Nothing physical.
//
// FREEZING
//   Frozen: stamp, centerBinding (and its arrays), detached records, layout
//   descriptor, reconciliation envelopes and metadata, exported constants.
//   Not frozen: root, cores container, attached records, fuelKg, engine arrays,
//   engine objects. The root's fixed identity properties (schemaVersion, stamp,
//   assemblyId, centralStackId, originalHostBodyId, centerBinding) and an
//   attached record's fixed identity/provenance properties plus capacityKg are
//   defined non-writable and non-configurable (still enumerable). Only fuelKg,
//   engines, and the cores container stay writable. A rebuild replaces a record
//   rather than editing its capacity.
//
// EXTERNAL INPUT DISCIPLINE
//   Control records (runtime, identity, sideFuelKg, stamps) are read through
//   own-data-property snapshots; a rejected snapshot is never passed on to an
//   injected function. Design and observation records are read field by field
//   as own data properties (accessors rejected, each read once) and arrays are
//   snapshotted by length then index. The exact-object identity of activeStack
//   within stacks is preserved: original references are compared, never copies.
//
// UNRESOLVED (marked, not assumed):
//   U-1 No stable code exists for an unexpected internal failure; E_INPUT_SHAPE
//       is used with a generic message.
//   U-2 Spec 5.3 also forbids unnamed "mass-property keys" on a detached
//       record. Only the explicitly named physical keys are classified as
//       E_DETACHED_PAYLOAD; any other unknown key is E_UNEXPECTED_KEY.
// ============================================================================
(function (root) {
  'use strict';

  const PHASE = 'P2';
  const SCHEMA_VERSION = 2;
  const MAX_STAMP_VALUE = 0xFFFFFFFF;

  const CORE_CENTER = 'center';
  const CORE_SIDE_LEFT = 'side-left';
  const CORE_SIDE_RIGHT = 'side-right';
  const CORE_IDS = Object.freeze([CORE_CENTER, CORE_SIDE_LEFT, CORE_SIDE_RIGHT]);
  const SIDE_CORE_IDS = Object.freeze([CORE_SIDE_LEFT, CORE_SIDE_RIGHT]);
  const SLOT_BY_SIDE_CORE = Object.freeze({ [CORE_SIDE_LEFT]: 'left', [CORE_SIDE_RIGHT]: 'right' });
  const TANK_KEY_BY_CORE = Object.freeze({
    [CORE_CENTER]: 'center:0',
    [CORE_SIDE_LEFT]: 'side-left:0',
    [CORE_SIDE_RIGHT]: 'side-right:0',
  });
  const CORE_BY_SIDE_TANK_KEY = Object.freeze({
    'side-left:0': CORE_SIDE_LEFT,
    'side-right:0': CORE_SIDE_RIGHT,
  });
  const SIDE_TANK_KEYS = Object.freeze(['side-left:0', 'side-right:0']);

  const LIFECYCLE = Object.freeze({ ATTACHED: 'attached', DETACHED: 'detached' });
  const CENTER_PHASE = Object.freeze({ ON_HOST: 'on-host', STAGED: 'staged' });

  const PRESERVED_ENGINE_STATE_FIELDS = Object.freeze([
    'massFlowRate',
    'targetMassFlowRate',
    'gimbalDeg',
    'gimbalRateActDegS',
    'targetGimbalDeg',
    'targetGimbalRateDegS',
    'targetGimbalAccelDegS2',
    'currentF',
  ]);
  const NAN_ALLOWED_FIELDS = Object.freeze(['targetGimbalRateDegS', 'targetGimbalAccelDegS2']);

  const IDENTITY_FUNCTIONS = Object.freeze([
    'validateStamp', 'nextRevision', 'nextGeneration', 'compareStamp',
    'buildDetachedBodyId', 'parseGeneratedBodyId', 'validateExternalBodyId',
    'findDuplicateBodyIds', 'checkBodyIdAvailable', 'deriveEngineUidList',
    'compareEngineUidLists', 'readObjectEngineUid', 'deriveCarrierBodyId',
  ]);
  const DESIGN_FUNCTIONS = Object.freeze([
    'validateVehicleAssembly', 'buildEnginesForRecord', 'memberMaxFuel', 'getComponentType',
  ]);

  const ROOT_KEYS = Object.freeze([
    'schemaVersion', 'stamp', 'assemblyId', 'centralStackId',
    'originalHostBodyId', 'centerBinding', 'cores',
  ]);
  const STAMP_KEYS = Object.freeze(['epoch', 'generation', 'revision']);
  const CENTER_KEYS = Object.freeze([
    'coreInstanceId', 'phase', 'bodyId', 'memberId', 'memberIndex',
    'tankKey', 'engineSlotIds', 'engineUids',
  ]);
  const PROVENANCE_KEYS = Object.freeze([
    'coreInstanceId', 'slotId', 'lifecycle', 'recordId', 'memberId', 'memberIndex', 'tankKey',
  ]);
  const ATTACHED_KEYS = Object.freeze(PROVENANCE_KEYS.concat(['capacityKg', 'fuelKg', 'engines']));
  const DETACHED_KEYS = Object.freeze(PROVENANCE_KEYS.concat(['bodyId']));
  // Only the schema-known payload keys are named here. The closed detached
  // record allow-list rejects every other key as E_UNEXPECTED_KEY; keeping
  // physical implementation-field names out of this source is intentional.
  const DETACHED_PAYLOAD_KEYS = Object.freeze([
    'engines', 'engineUids', 'fuelKg', 'capacityKg', 'attached',
  ]);

  const STAMP_STATUS_CODE = Object.freeze({
    'invalid': 'E_STAMP_INVALID',
    'epoch-mismatch': 'E_STAMP_EPOCH_MISMATCH',
    'stale-generation': 'E_STAMP_STALE_GENERATION',
    'future-generation': 'E_STAMP_FUTURE_GENERATION',
    'stale-revision': 'E_STAMP_STALE_REVISION',
    'future-revision': 'E_STAMP_FUTURE_REVISION',
  });

  // ------------------------------------------------------------------ helpers
  function E(code, message) { return '[' + code + '] ' + message; }
  function isObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
  function isNonBlank(v) { return typeof v === 'string' && v.trim().length > 0; }
  function isFiniteNumber(v) { return typeof v === 'number' && Number.isFinite(v); }
  function hasOwn(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
  function describe(v) {
    if (typeof v === 'number') return String(v);
    if (typeof v === 'string') return JSON.stringify(v);
    if (Array.isArray(v)) return 'array';
    return v === null ? 'null' : typeof v;
  }
  function isPlainObject(v) {
    if (!isObject(v)) return false;
    const p = Object.getPrototypeOf(v);
    if (p === null) return true;
    return Object.getPrototypeOf(p) === null;
  }
  function deepFreeze(v) {
    if (v !== null && typeof v === 'object' && !Object.isFrozen(v)) {
      Object.freeze(v);
      Object.keys(v).forEach((k) => deepFreeze(v[k]));
    }
    return v;
  }
  function unexpected(errors) {
    errors.push(E('E_INPUT_SHAPE', 'An unexpected failure occurred while processing the input.'));
  }

  // Reads one own DATA property of an object (accessors rejected, read once).
  // A missing property is an error unless `optional`. Returns undefined on any
  // failure; callers compare errors.length before/after to detect it.
  function ownField(obj, key, label, errors, code, optional) {
    try {
      const d = Object.getOwnPropertyDescriptor(obj, key);
      if (!d) {
        if (!optional) errors.push(E(code, label + '.' + key + ' must be an own property.'));
        return undefined;
      }
      if (!('value' in d)) {
        errors.push(E(code, label + '.' + key + ' must be an own data property.'));
        return undefined;
      }
      return d.value;
    } catch (err) {
      errors.push(E(code, label + '.' + key + ' could not be read.'));
      return undefined;
    }
  }

  // Own-data-property snapshot of a plain record. Returns null (a rejected
  // snapshot) if anything is unreadable, an accessor, or not a plain object.
  function snapshotRecord(value, label, errors, code, ignoreSymbols) {
    const c = code || 'E_RUNTIME_SHAPE';
    try {
      if (!isPlainObject(value)) {
        errors.push(E(c, label + ' must be a plain object.'));
        return null;
      }
      const values = Object.create(null);
      const names = [];
      let failed = false;
      Reflect.ownKeys(value).forEach((key) => {
        if (typeof key !== 'string') {
          if (!ignoreSymbols) {
            errors.push(E('E_UNEXPECTED_KEY', label + ' has a symbol-keyed property.'));
            failed = true;
          }
          return;
        }
        const d = Object.getOwnPropertyDescriptor(value, key);
        if (!d || !('value' in d)) {
          errors.push(E(c, label + '.' + key + ' must be an own data property.'));
          failed = true;
          return;
        }
        values[key] = d.value;
        names.push(key);
      });
      return failed ? null : { values, names };
    } catch (err) {
      errors.push(E(c, label + ' could not be read.'));
      return null;
    }
  }

  function snapshotArray(value, label, errors, code) {
    try {
      if (!Array.isArray(value)) {
        errors.push(E(code, label + ' must be an array.'));
        return null;
      }
      // Use the own length descriptor rather than `value.length`, so a Proxy
      // get trap is never consulted. Indexes are then captured exactly once.
      const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
      if (!lengthDescriptor || !('value' in lengthDescriptor)) {
        errors.push(E(code, label + ' has an invalid length descriptor.'));
        return null;
      }
      const length = lengthDescriptor.value;
      if (!Number.isSafeInteger(length) || length < 0) {
        errors.push(E(code, label + ' has an invalid length.'));
        return null;
      }
      const out = [];
      for (let i = 0; i < length; i += 1) {
        const d = Object.getOwnPropertyDescriptor(value, String(i));
        if (!d || !('value' in d)) {
          errors.push(E(code, label + '[' + i + '] must be an own data element.'));
          return null;
        }
        out.push(d.value);
      }
      return out;
    } catch (err) {
      errors.push(E(code, label + ' could not be read.'));
      return null;
    }
  }

  // Recursively snapshot the plain-data design graph passed to the propulsion
  // builder. A shared WeakMap preserves aliases (in particular the active
  // stack's identity inside stacks); an active-path set rejects cycles. Arrays
  // are copied by length and own index descriptors, never by indexed reads.
  function snapshotDesignGraph(value, label, errors, state) {
    const before = errors.length;
    const memo = state || { seen: new WeakMap(), active: new WeakSet() };
    try {
      if (value === null || typeof value !== 'object') {
        if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
          errors.push(E('E_INPUT_SHAPE', label + ' contains a non-data value.'));
          return null;
        }
        return value;
      }
      if (memo.active.has(value)) {
        errors.push(E('E_INPUT_SHAPE', label + ' contains a cyclic reference.'));
        return null;
      }
      if (memo.seen.has(value)) return memo.seen.get(value);

      if (Array.isArray(value)) {
        const ld = Object.getOwnPropertyDescriptor(value, 'length');
        if (!ld || !('value' in ld) || !Number.isSafeInteger(ld.value) || ld.value < 0) {
          errors.push(E('E_INPUT_SHAPE', label + ' has an invalid array length.'));
          return null;
        }
        const out = new Array(ld.value);
        memo.seen.set(value, out);
        memo.active.add(value);
        for (let i = 0; i < ld.value; i += 1) {
          const d = Object.getOwnPropertyDescriptor(value, String(i));
          if (!d || !('value' in d)) {
            errors.push(E('E_INPUT_SHAPE', label + '[' + i + '] must be an own data element.'));
            continue;
          }
          const child = snapshotDesignGraph(d.value, label + '[' + i + ']', errors, memo);
          Object.defineProperty(out, String(i), {
            value: child, writable: true, enumerable: true, configurable: true,
          });
        }
        memo.active.delete(value);
        return errors.length === before ? out : null;
      }

      if (!isPlainObject(value)) {
        errors.push(E('E_INPUT_SHAPE', label + ' must contain only plain data records and arrays.'));
        return null;
      }
      const proto = Object.getPrototypeOf(value);
      const out = proto === null ? Object.create(null) : {};
      memo.seen.set(value, out);
      memo.active.add(value);
      Reflect.ownKeys(value).forEach((key) => {
        if (typeof key !== 'string') {
          errors.push(E('E_INPUT_SHAPE', label + ' has a symbol-keyed property.'));
          return;
        }
        const d = Object.getOwnPropertyDescriptor(value, key);
        if (!d || !('value' in d)) {
          errors.push(E('E_INPUT_SHAPE', label + '.' + key + ' must be an own data property.'));
          return;
        }
        const child = snapshotDesignGraph(d.value, label + '.' + key, errors, memo);
        Object.defineProperty(out, key, {
          value: child, writable: true, enumerable: !!d.enumerable, configurable: true,
        });
      });
      memo.active.delete(value);
      return errors.length === before ? out : null;
    } catch (err) {
      errors.push(E('E_INPUT_SHAPE', label + ' could not be safely snapshotted.'));
      return null;
    }
  }

  function checkKeys(snap, allowed, label, errors, detachedMode) {
    snap.names.forEach((k) => {
      if (allowed.indexOf(k) !== -1) return;
      if (detachedMode && DETACHED_PAYLOAD_KEYS.indexOf(k) !== -1) {
        errors.push(E('E_DETACHED_PAYLOAD', label + ' must not carry "' + k + '".'));
      } else {
        errors.push(E('E_UNEXPECTED_KEY', label + ' has an unexpected key "' + k + '".'));
      }
    });
    allowed.forEach((k) => {
      if (!hasOwn(snap.values, k)) errors.push(E('E_MISSING_KEY', label + ' is missing "' + k + '".'));
    });
  }

  // ----------------------------------------------------- injected identity API
  function resolveIdentity(deps, errors) {
    const before = errors.length;
    if (!isObject(deps)) {
      errors.push(E('E_DEP_MISSING', 'deps must be an object containing "identity".'));
      return null;
    }
    const identityRaw = ownField(deps, 'identity', 'deps', errors, 'E_DEP_MISSING');
    if (errors.length > before) return null;
    const snap = snapshotRecord(identityRaw, 'deps.identity', errors, 'E_DEP_MISSING', true);
    if (!snap) return null;
    const out = {};
    IDENTITY_FUNCTIONS.forEach((name) => {
      const fn = snap.values[name];
      if (typeof fn === 'function') out[name] = fn;
      else errors.push(E('E_DEP_MISSING', 'deps.identity.' + name + ' is missing or not a function.'));
    });
    return errors.length === before ? out : null;
  }

  // For identity functions that return { ok, errors, value }. The envelope is
  // captured through own data descriptors: an injected implementation cannot
  // smuggle a getter into `ok`, `errors`, or `value` and execute it here.
  function callResult(I, name, args, errors) {
    try {
      const raw = I[name].apply(undefined, args);
      if (!isObject(raw)) {
        errors.push(E('E_DEP_MALFORMED_RESULT', 'identity.' + name + ' returned a malformed result.'));
        return null;
      }
      const local = [];
      const ok = ownField(raw, 'ok', 'identity.' + name + ' result', local, 'E_DEP_MALFORMED_RESULT');
      const errorsRaw = ownField(raw, 'errors', 'identity.' + name + ' result', local, 'E_DEP_MALFORMED_RESULT');
      const resultErrors = local.length === 0
        ? snapshotArray(errorsRaw, 'identity.' + name + '.errors', local, 'E_DEP_MALFORMED_RESULT')
        : null;
      if (resultErrors && resultErrors.some((entry) => typeof entry !== 'string')) {
        local.push(E('E_DEP_MALFORMED_RESULT', 'identity.' + name + '.errors must contain only strings.'));
      }
      const value = ownField(raw, 'value', 'identity.' + name + ' result', local, 'E_DEP_MALFORMED_RESULT');
      let safeValue = value;
      if (value !== null && typeof value === 'object') {
        const valueSnapshot = snapshotComparable(value);
        if (!valueSnapshot.ok) local.push(E('E_DEP_MALFORMED_RESULT', 'identity.' + name + '.value is not safe plain data.'));
        else safeValue = valueSnapshot.value;
      }
      if (local.length || typeof ok !== 'boolean' || resultErrors === null) {
        errors.push(E('E_DEP_MALFORMED_RESULT', 'identity.' + name + ' returned a malformed result.'));
        return null;
      }
      return { ok, errors: resultErrors, value: safeValue };
    } catch (err) {
      errors.push(E('E_DEP_THREW', 'identity.' + name + ' threw.'));
      return null;
    }
  }

  // Read an engine UID without ever handing the external engine object to
  // P1. An absent own UID is represented by {}, while a present data UID is
  // copied to a fresh plain object. Accessor UIDs are rejected without running
  // their getter; Proxy descriptor failures are converted to a normal error.
  function readOwnEngineUid(I, engine, label, code, errors) {
    let descriptor;
    try {
      descriptor = Object.getOwnPropertyDescriptor(engine, 'uid');
    } catch (err) {
      errors.push(E(code, label + '.uid could not be inspected.'));
      return null;
    }
    if (!descriptor) return callResult(I, 'readObjectEngineUid', [{}], errors);
    if (!('value' in descriptor)) {
      errors.push(E(code, label + '.uid must be an own data property.'));
      return null;
    }
    return callResult(I, 'readObjectEngineUid', [{ uid: descriptor.value }], errors);
  }

  // compareStamp returns a status string, not an object.
  function callCompare(I, expected, received, errors) {
    try {
      const s = I.compareStamp(expected, received);
      if (s !== 'equal' && !hasOwn(STAMP_STATUS_CODE, s)) {
        errors.push(E('E_DEP_MALFORMED_RESULT', 'identity.compareStamp returned an unknown status.'));
        return null;
      }
      return s;
    } catch (err) {
      errors.push(E('E_DEP_THREW', 'identity.compareStamp threw.'));
      return null;
    }
  }

  // `expectedRaw` is caller data: it is snapshotted first and only a clean
  // copy ever reaches the injected compare function.
  function checkStampEqual(I, expectedRaw, actual, errors) {
    const expected = readStamp(I, expectedRaw, 'expectedStamp', errors);
    if (!expected) return { ok: false, status: 'invalid' };
    const status = callCompare(I, expected, actual, errors);
    if (status === null) return { ok: false, status: null };
    if (status !== 'equal') {
      errors.push(E(STAMP_STATUS_CODE[status], 'Stamp check failed with status "' + status + '".'));
      return { ok: false, status };
    }
    return { ok: true, status };
  }

  function messages(r) { return r.errors.length ? ' ' + r.errors.join(' | ') : ''; }

  // Snapshot first; the injected validator only sees a clean copy, and only
  // when the snapshot and the closed key check both succeeded.
  function readStamp(I, value, label, errors) {
    const snap = snapshotRecord(value, label, errors, 'E_STAMP_INVALID');
    if (!snap) return null;
    const before = errors.length;
    checkKeys(snap, STAMP_KEYS, label, errors, false);
    if (errors.length > before) return null;
    const copy = {
      epoch: snap.values.epoch, generation: snap.values.generation, revision: snap.values.revision,
    };
    const r = callResult(I, 'validateStamp', [copy], errors);
    if (!r) return null;
    if (!r.ok) {
      errors.push(E('E_STAMP_INVALID', label + ' is not a valid stamp.' + messages(r)));
      return null;
    }
    return Object.freeze({ epoch: copy.epoch, generation: copy.generation, revision: copy.revision });
  }

  function checkExternalId(I, id, label, code, errors) {
    const r = callResult(I, 'validateExternalBodyId', [id], errors);
    if (!r) return false;
    if (!r.ok) { errors.push(E(code, label + ' is not a valid body id.' + messages(r))); return false; }
    return true;
  }

  // Returns the parsed { epoch, generation, coreId } or null (no error pushed
  // when the id is simply not a generated id).
  function parseGenerated(I, id, errors) {
    const r = callResult(I, 'parseGeneratedBodyId', [id], errors);
    if (!r || !r.ok || !isObject(r.value)) return null;
    return r.value;
  }

  function derivedId(I, stamp, coreId, errors) {
    const r = callResult(I, 'buildDetachedBodyId', [{ epoch: stamp.epoch, generation: stamp.generation, coreId }], errors);
    if (!r) return null;
    if (!r.ok || typeof r.value !== 'string') {
      errors.push(E('E_BODY_ID_INVALID', 'A body id could not be derived for ' + coreId + '.' + messages(r)));
      return null;
    }
    return r.value;
  }

  function expectedUidList(I, coreId, memberIndex, memberId, slotIds, errors, code) {
    const descriptors = slotIds.map((slotId, i) => ({ memberIndex, memberId, slotIndex: i, slotId }));
    const r = callResult(I, 'deriveEngineUidList', [coreId, descriptors], errors);
    if (!r) return null;
    if (!r.ok || !Array.isArray(r.value)) {
      errors.push(E(code, coreId + ': engine uids could not be derived.' + messages(r)));
      return null;
    }
    return r.value.slice();
  }

  function compareUidLists(I, expected, actual, label, code, errors) {
    const r = callResult(I, 'compareEngineUidLists', [expected, actual], errors);
    if (!r) return false;
    if (!r.ok) { errors.push(E(code, label + ': engine uid lists differ.' + messages(r))); return false; }
    return true;
  }

  // ------------------------------------------------------ runtime inspection
  // Structural validation of every valid lifecycle shape. Needs only the
  // identity dependency. Returns { errors, model }; model is non-null only when
  // there are no errors.
  function inspectSide(I, coreId, value, stamp, ctx, errors) {
    const label = 'cores.' + coreId;
    const snap = snapshotRecord(value, label, errors);
    if (!snap) return null;
    const v = snap.values;
    const lifecycle = v.lifecycle;
    if (lifecycle !== LIFECYCLE.ATTACHED && lifecycle !== LIFECYCLE.DETACHED) {
      errors.push(E('E_LIFECYCLE_INVALID', label + '.lifecycle must be "attached" or "detached".'));
      return null;
    }
    const attached = lifecycle === LIFECYCLE.ATTACHED;
    checkKeys(snap, attached ? ATTACHED_KEYS : DETACHED_KEYS, label, errors, !attached);

    if (v.coreInstanceId !== coreId) errors.push(E('E_SIDE_PROVENANCE', label + '.coreInstanceId mismatch.'));
    if (v.slotId !== SLOT_BY_SIDE_CORE[coreId]) errors.push(E('E_SIDE_PROVENANCE', label + '.slotId must be "' + SLOT_BY_SIDE_CORE[coreId] + '".'));
    if (!isNonBlank(v.recordId)) errors.push(E('E_SIDE_PROVENANCE', label + '.recordId must be a non-empty string.'));
    if (!isNonBlank(v.memberId)) errors.push(E('E_SIDE_PROVENANCE', label + '.memberId must be a non-empty string.'));
    if (v.memberIndex !== 0) errors.push(E('E_SIDE_PROVENANCE', label + '.memberIndex must be 0.'));
    if (v.tankKey !== TANK_KEY_BY_CORE[coreId]) errors.push(E('E_SIDE_PROVENANCE', label + '.tankKey must be "' + TANK_KEY_BY_CORE[coreId] + '".'));

    const side = { lifecycle, values: v, engines: null, hw: null, bodyId: null };

    if (!attached) {
      if (hasOwn(v, 'bodyId')) {
        if (checkExternalId(I, v.bodyId, label + '.bodyId', 'E_BODY_ID_INVALID', errors)) {
          const want = derivedId(I, stamp, coreId, errors);
          if (want !== null && v.bodyId !== want) {
            errors.push(E('E_BODY_ID_MISMATCH', label + '.bodyId must equal the id derived from the runtime stamp (' + want + ').'));
          } else {
            side.bodyId = v.bodyId;
          }
        }
      }
      return side;
    }

    if (!(isFiniteNumber(v.capacityKg) && v.capacityKg > 0)) {
      errors.push(E('E_CAPACITY_INVALID', label + '.capacityKg must be a finite number > 0.'));
    }
    if (!(isFiniteNumber(v.fuelKg) && v.fuelKg >= 0)) {
      errors.push(E('E_FUEL_INVALID', label + '.fuelKg must be a finite number >= 0.'));
    } else if (isFiniteNumber(v.capacityKg) && v.fuelKg > v.capacityKg) {
      errors.push(E('E_FUEL_EXCEEDS_CAPACITY', label + '.fuelKg exceeds capacityKg.'));
    }

    const sourceEngines = snapshotArray(v.engines, label + '.engines', errors, 'E_ENGINE_LIST');
    if (!sourceEngines) return side;
    if (sourceEngines.length === 0) {
      errors.push(E('E_ENGINE_LIST', label + '.engines must not be empty.'));
      return side;
    }

    // Capture each external engine's own descriptors once. Validation,
    // identity checks and later rebuild reconciliation operate on these safe
    // copies rather than revisiting the original engine or its Proxy traps.
    const engines = [];
    side.engines = engines;
    const hw = [];
    side.hw = hw;
    const slotIds = [];
    const uids = [];
    let identityComplete = true;
    sourceEngines.forEach((engine, i) => {
      const eLabel = label + ' engine #' + i;
      if (!isObject(engine)) {
        errors.push(E('E_ENGINE_IDENTITY', eLabel + ' is not an object.'));
        identityComplete = false;
        return;
      }
      if (ctx.objects.has(engine)) errors.push(E('E_ENGINE_SHARED_OBJECT', eLabel + ' object is shared with another engine slot.'));
      ctx.objects.add(engine);
      const captured = snapshotReconcileEngine(engine, eLabel, errors);
      if (!captured) { identityComplete = false; return; }
      const safeEngine = captured.copy;
      const values = captured.values;
      engines.push(safeEngine);

      const uidResult = callResult(I, 'readObjectEngineUid', [{ uid: captured.uid }], errors);
      let uid = null;
      if (!uidResult || !uidResult.ok || uidResult.value !== captured.uid) {
        if (uidResult) errors.push(E('E_ENGINE_UID', eLabel + ' has an invalid uid.' + (uidResult.ok ? '' : messages(uidResult))));
      } else {
        uid = captured.uid;
      }
      if (uid === null) identityComplete = false;
      else {
        if (ctx.uids.has(uid)) errors.push(E('E_ENGINE_UID_DUPLICATE', 'Duplicate engine uid: ' + uid));
        ctx.uids.add(uid);
      }
      uids.push(uid);

      const id = values.id;
      const eCore = values.coreInstanceId;
      const eTank = values.tankKey;
      const eMember = values.memberId;
      const eIndex = values.memberIndex;
      const gimbal = values.gimbal;
      const limit = values.gimbalMaxDeg;
      const flow = values.maxMassFlowRate;
      if (!hasOwn(values, 'id')) errors.push(E('E_ENGINE_IDENTITY', eLabel + '.id must be an own data property.'));
      if (!hasOwn(values, 'coreInstanceId')) errors.push(E('E_ENGINE_IDENTITY', eLabel + '.coreInstanceId must be an own data property.'));
      if (!hasOwn(values, 'tankKey')) errors.push(E('E_ENGINE_IDENTITY', eLabel + '.tankKey must be an own data property.'));
      if (!hasOwn(values, 'memberId')) errors.push(E('E_ENGINE_IDENTITY', eLabel + '.memberId must be an own data property.'));
      if (!hasOwn(values, 'memberIndex')) errors.push(E('E_ENGINE_IDENTITY', eLabel + '.memberIndex must be an own data property.'));
      if (!hasOwn(values, 'gimbal')) errors.push(E('E_ENGINE_IDENTITY', eLabel + '.gimbal must be an own data property.'));
      if (!hasOwn(values, 'maxMassFlowRate')) errors.push(E('E_ENGINE_IDENTITY', eLabel + '.maxMassFlowRate must be an own data property.'));
      if (!isNonBlank(id)) {
        errors.push(E('E_ENGINE_IDENTITY', eLabel + ' has no valid id (slot id).'));
        identityComplete = false;
      }
      if (typeof gimbal !== 'boolean') {
        errors.push(E('E_ENGINE_IDENTITY', eLabel + ': gimbal must be an explicit boolean.'));
        identityComplete = false;
      }
      if (!(isFiniteNumber(flow) && flow > 0)) {
        errors.push(E('E_ENGINE_IDENTITY', eLabel + ': maxMassFlowRate must be a finite number > 0.'));
        identityComplete = false;
      }
      if (gimbal === true && !(isFiniteNumber(limit) && limit >= 0)) {
        errors.push(E('E_ENGINE_STATE_INVALID', eLabel + ': a gimballed engine requires a finite gimbalMaxDeg >= 0.'));
        identityComplete = false;
      }
      if (eCore !== coreId) errors.push(E('E_ENGINE_IDENTITY', eLabel + ': coreInstanceId does not match its core.'));
      if (eTank !== TANK_KEY_BY_CORE[coreId]) errors.push(E('E_ENGINE_IDENTITY', eLabel + ': tankKey does not match its core.'));
      if (eMember !== v.memberId) errors.push(E('E_ENGINE_IDENTITY', eLabel + ': memberId does not match its core.'));
      if (eIndex !== 0) errors.push(E('E_ENGINE_IDENTITY', eLabel + ': memberIndex must be 0.'));
      slotIds.push(id);
      hw.push({ uid, slotId: id, gimbal, gimbalMaxDeg: limit, maxMassFlowRate: flow });
    });
    if (identityComplete && isNonBlank(v.memberId) && v.memberIndex === 0) {
      const want = expectedUidList(I, coreId, 0, v.memberId, slotIds, errors, 'E_ENGINE_UID');
      if (want) compareUidLists(I, want, uids, label, 'E_ENGINE_UID', errors);
    }
    return side;
  }

  function inspectRuntime(runtime, I) {
    const errors = [];
    const rootSnap = snapshotRecord(runtime, 'runtime', errors);
    if (!rootSnap) return { errors, model: null };
    checkKeys(rootSnap, ROOT_KEYS, 'runtime', errors, false);
    const rv = rootSnap.values;

    if (hasOwn(rv, 'schemaVersion') && rv.schemaVersion !== SCHEMA_VERSION) {
      errors.push(E('E_SCHEMA_VERSION', 'Unsupported schemaVersion ' + describe(rv.schemaVersion) + '.'));
    }
    const stamp = hasOwn(rv, 'stamp') ? readStamp(I, rv.stamp, 'runtime.stamp', errors) : null;

    ['assemblyId', 'centralStackId'].forEach((k) => {
      if (hasOwn(rv, k) && !isNonBlank(rv[k])) errors.push(E('E_ASSEMBLY_ID', 'runtime.' + k + ' must be a non-empty string.'));
    });
    let hostOk = false;
    if (hasOwn(rv, 'originalHostBodyId')) {
      if (checkExternalId(I, rv.originalHostBodyId, 'runtime.originalHostBodyId', 'E_HOST_ID_INVALID', errors)) {
        if (parseGenerated(I, rv.originalHostBodyId, errors) !== null) {
          errors.push(E('E_BODY_ID_NAMESPACE', 'runtime.originalHostBodyId must not be a generated body id.'));
        } else {
          hostOk = true;
        }
      }
    }

    const ctx = { objects: new Set(), uids: new Set() };

    // ---- centre binding
    let center = null;
    const cbSnap = hasOwn(rv, 'centerBinding') ? snapshotRecord(rv.centerBinding, 'centerBinding', errors) : null;
    if (cbSnap) {
      checkKeys(cbSnap, CENTER_KEYS, 'centerBinding', errors, false);
      const c = cbSnap.values;
      if (c.coreInstanceId !== CORE_CENTER) errors.push(E('E_CENTER_PHASE', 'centerBinding.coreInstanceId must be "center".'));
      if (!isNonBlank(c.memberId)) errors.push(E('E_CENTER_MEMBER_MISMATCH', 'centerBinding.memberId must be a non-empty string.'));
      if (c.memberIndex !== 0) errors.push(E('E_CENTER_MEMBER_MISMATCH', 'centerBinding.memberIndex must be 0.'));
      if (c.tankKey !== TANK_KEY_BY_CORE[CORE_CENTER]) errors.push(E('E_CENTER_MEMBER_MISMATCH', 'centerBinding.tankKey must be "center:0".'));
      const phaseOk = c.phase === CENTER_PHASE.ON_HOST || c.phase === CENTER_PHASE.STAGED;
      if (!phaseOk) errors.push(E('E_CENTER_PHASE', 'centerBinding.phase must be "on-host" or "staged".'));
      const bodyOk = checkExternalId(I, c.bodyId, 'centerBinding.bodyId', 'E_BODY_ID_INVALID', errors);

      const slotIds = snapshotArray(c.engineSlotIds, 'centerBinding.engineSlotIds', errors, 'E_CENTER_ENGINE_MISMATCH');
      const uids = snapshotArray(c.engineUids, 'centerBinding.engineUids', errors, 'E_CENTER_UID_MISMATCH');
      let listsOk = false;
      if (slotIds && uids) {
        if (slotIds.length === 0 || !slotIds.every(isNonBlank)) {
          errors.push(E('E_CENTER_ENGINE_MISMATCH', 'centerBinding.engineSlotIds must be a non-empty array of non-empty strings.'));
        } else if (slotIds.length !== uids.length) {
          errors.push(E('E_CENTER_UID_MISMATCH', 'centerBinding.engineSlotIds and engineUids must have the same length.'));
        } else if (isNonBlank(c.memberId)) {
          const want = expectedUidList(I, CORE_CENTER, 0, c.memberId, slotIds, errors, 'E_CENTER_UID_MISMATCH');
          if (want && compareUidLists(I, want, uids, 'centerBinding', 'E_CENTER_UID_MISMATCH', errors)) {
            listsOk = true;
            uids.forEach((u) => ctx.uids.add(u));
          }
        }
      }
      if (phaseOk && bodyOk && hostOk) {
        if (c.phase === CENTER_PHASE.ON_HOST && c.bodyId !== rv.originalHostBodyId) {
          errors.push(E('E_CENTER_BODY_MISMATCH', 'An on-host centre binding must use originalHostBodyId.'));
        }
        if (c.phase === CENTER_PHASE.STAGED && c.bodyId === rv.originalHostBodyId) {
          errors.push(E('E_CENTER_BODY_MISMATCH', 'A staged centre binding must not use originalHostBodyId.'));
        }
      }
      if (phaseOk && bodyOk && stamp && c.phase === CENTER_PHASE.STAGED) {
        const parsed = parseGenerated(I, c.bodyId, errors);
        if (!parsed || parsed.coreId !== CORE_CENTER || parsed.epoch !== stamp.epoch || parsed.generation !== stamp.generation) {
          errors.push(E('E_BODY_ID_MISMATCH', 'A staged centre bodyId must be the generated centre id for the runtime stamp.'));
        }
      }
      center = { values: c, slotIds: listsOk ? slotIds : null, uids: listsOk ? uids : null };
    }

    // ---- side cores
    const sides = {};
    const coresSnap = hasOwn(rv, 'cores') ? snapshotRecord(rv.cores, 'cores', errors) : null;
    if (coresSnap) {
      const keys = coresSnap.names.slice().sort().join(',');
      if (keys !== 'side-left,side-right') {
        errors.push(E('E_RUNTIME_SHAPE', 'cores must contain exactly "side-left" and "side-right" (got ' + keys + ').'));
      }
      SIDE_CORE_IDS.forEach((coreId) => {
        if (!hasOwn(coresSnap.values, coreId) || !stamp) return;
        sides[coreId] = inspectSide(I, coreId, coresSnap.values[coreId], stamp, ctx, errors);
      });
    }

    // ---- cross-record rules
    if (center && sides[CORE_SIDE_LEFT] && sides[CORE_SIDE_RIGHT] &&
        center.values.phase === CENTER_PHASE.STAGED) {
      SIDE_CORE_IDS.forEach((coreId) => {
        if (sides[coreId].lifecycle !== LIFECYCLE.DETACHED) {
          errors.push(E('E_CENTER_PHASE', 'A staged centre requires ' + coreId + ' to be detached.'));
        }
      });
    }
    if (hostOk && center && isNonBlank(center.values.bodyId)) {
      const ids = [rv.originalHostBodyId];
      if (center.values.phase === CENTER_PHASE.STAGED) ids.push(center.values.bodyId);
      SIDE_CORE_IDS.forEach((coreId) => {
        if (sides[coreId] && sides[coreId].bodyId !== null) ids.push(sides[coreId].bodyId);
      });
      const dup = callResult(I, 'findDuplicateBodyIds', [ids], errors);
      if (dup && !dup.ok) {
        if (Array.isArray(dup.value) && dup.value.length) {
          errors.push(E('E_BODY_ID_DUPLICATE', 'Physical body ids are not unique: ' + dup.value.join(', ') + '.'));
        } else {
          errors.push(E('E_BODY_ID_INVALID', 'Physical body ids could not be checked.' + messages(dup)));
        }
      }
    }

    let carrierBodyId = null;
    if (!errors.length) {
      const flags = {
        [CORE_SIDE_LEFT]: sides[CORE_SIDE_LEFT].lifecycle === LIFECYCLE.ATTACHED,
        [CORE_SIDE_RIGHT]: sides[CORE_SIDE_RIGHT].lifecycle === LIFECYCLE.ATTACHED,
      };
      const cr = callResult(I, 'deriveCarrierBodyId', [center.values.bodyId, flags], errors);
      if (cr && !cr.ok) errors.push(E('E_BODY_ID_INVALID', 'The carrier body id is not derivable.' + messages(cr)));
      else if (cr) carrierBodyId = cr.value === null ? null : cr.value;
    }
    if (errors.length) return { errors, model: null };
    return {
      errors,
      model: {
        stamp, assemblyId: rv.assemblyId, centralStackId: rv.centralStackId,
        originalHostBodyId: rv.originalHostBodyId, center, sides, carrierBodyId,
      },
    };
  }

  function validateRuntime(runtime, deps) {
    const errors = [];
    try {
      const I = resolveIdentity(deps, errors);
      if (!I) return { ok: false, errors };
      const r = inspectRuntime(runtime, I);
      return { ok: r.errors.length === 0, errors: r.errors };
    } catch (err) {
      unexpected(errors);
      return { ok: false, errors };
    }
  }

  // ------------------------------------------------------ binding validation
  // binding = { expectedStamp, originalHostBodyId, activeStackId, centerBodyId }
  function validateRuntimeBinding(runtime, binding, deps) {
    const errors = [];
    let stampStatus = null;
    try {
      const I = resolveIdentity(deps, errors);
      if (!I) return { ok: false, errors, stampStatus };
      const r = inspectRuntime(runtime, I);
      r.errors.forEach((e) => errors.push(e));
      if (!isObject(binding)) {
        errors.push(E('E_INPUT_SHAPE', 'binding must be an object { expectedStamp, originalHostBodyId, activeStackId, centerBodyId }.'));
        return { ok: false, errors, stampStatus };
      }
      const readBefore = errors.length;
      const expectedRaw = ownField(binding, 'expectedStamp', 'binding', errors, 'E_INPUT_SHAPE');
      const host = ownField(binding, 'originalHostBodyId', 'binding', errors, 'E_INPUT_SHAPE');
      const stackId = ownField(binding, 'activeStackId', 'binding', errors, 'E_INPUT_SHAPE');
      const centerId = ownField(binding, 'centerBodyId', 'binding', errors, 'E_INPUT_SHAPE');
      if (errors.length > readBefore) return { ok: false, errors, stampStatus };
      if (!isNonBlank(host)) errors.push(E('E_INPUT_SHAPE', 'binding.originalHostBodyId must be a non-empty string.'));
      if (!isNonBlank(stackId)) errors.push(E('E_INPUT_SHAPE', 'binding.activeStackId must be a non-empty string.'));
      if (!isNonBlank(centerId)) errors.push(E('E_INPUT_SHAPE', 'binding.centerBodyId must be a non-empty string.'));
      if (!r.model) return { ok: false, errors, stampStatus };
      const m = r.model;
      const st = checkStampEqual(I, expectedRaw, m.stamp, errors);
      stampStatus = st.status;
      if (isNonBlank(host) && host !== m.originalHostBodyId) {
        errors.push(E('E_BODY_ID_MISMATCH', 'Original host mismatch: runtime is bound to "' + m.originalHostBodyId + '".'));
      }
      if (isNonBlank(stackId) && stackId !== m.centralStackId) {
        errors.push(E('E_DESIGN_MISMATCH', 'Active stack mismatch: runtime central stack is "' + m.centralStackId + '".'));
      }
      if (isNonBlank(centerId) && centerId !== m.center.values.bodyId) {
        errors.push(E('E_CENTER_BODY_MISMATCH', 'Centre body mismatch: runtime centre body is "' + m.center.values.bodyId + '".'));
      }
      return { ok: errors.length === 0, errors, stampStatus };
    } catch (err) {
      unexpected(errors);
      return { ok: false, errors, stampStatus };
    }
  }

  // Read-only comparison of the non-owning centre binding with an observed
  // body { id, members, engines }. Observed data is read as own data
  // properties; a failed read is reported and never passed to an identity
  // function.
  function checkCenterObservation(I, binding, observed, errors) {
    if (!isObject(observed)) {
      errors.push(E('E_INPUT_SHAPE', 'centerBody must be an object { id, members, engines }.'));
      return;
    }
    const readBefore = errors.length;
    const id = ownField(observed, 'id', 'centerBody', errors, 'E_INPUT_SHAPE');
    const membersRaw = ownField(observed, 'members', 'centerBody', errors, 'E_INPUT_SHAPE');
    const enginesRaw = ownField(observed, 'engines', 'centerBody', errors, 'E_INPUT_SHAPE');
    if (errors.length > readBefore) return;
    if (id !== binding.bodyId) {
      errors.push(E('E_CENTER_BODY_MISMATCH', 'Observed centre body id ' + describe(id) + ' is not the bound id "' + binding.bodyId + '".'));
    }
    const members = snapshotArray(membersRaw, 'centerBody.members', errors, 'E_CENTER_MEMBER_MISMATCH');
    if (members) {
      let firstId;
      if (members.length > 0 && isObject(members[0])) {
        const b = errors.length;
        firstId = ownField(members[0], 'id', 'centerBody.members[0]', errors, 'E_CENTER_MEMBER_MISMATCH');
        if (errors.length > b) firstId = undefined;
      }
      if (firstId !== binding.memberId) {
        errors.push(E('E_CENTER_MEMBER_MISMATCH', 'Observed centre members[0] is not the bound member "' + binding.memberId + '".'));
      }
    }
    const engines = snapshotArray(enginesRaw, 'centerBody.engines', errors, 'E_CENTER_ENGINE_MISMATCH');
    if (!engines) return;
    if (engines.length !== binding.slotIds.length) {
      errors.push(E('E_CENTER_ENGINE_MISMATCH', 'Observed centre engine count ' + engines.length + ' differs from the binding (' + binding.slotIds.length + ').'));
      return;
    }
    binding.slotIds.forEach((slotId, i) => {
      const engine = engines[i];
      if (!isObject(engine)) {
        errors.push(E('E_CENTER_ENGINE_MISMATCH', 'Observed centre engine slot mismatch at index ' + i + '.'));
        return;
      }
      const b = errors.length;
      const eid = ownField(engine, 'id', 'centerBody.engines[' + i + ']', errors, 'E_CENTER_ENGINE_MISMATCH');
      if (errors.length > b) return;
      if (eid !== slotId) {
        errors.push(E('E_CENTER_ENGINE_MISMATCH', 'Observed centre engine slot mismatch at index ' + i + '.'));
        return;
      }
      const ur = readOwnEngineUid(I, engine, 'centerBody.engines[' + i + ']', 'E_CENTER_UID_MISMATCH', errors);
      if (!ur) return;
      if (!ur.ok) errors.push(E('E_CENTER_UID_MISMATCH', 'Observed centre engine #' + i + ' has an invalid uid.' + messages(ur)));
      else if (ur.value !== null && ur.value !== binding.uids[i]) {
        errors.push(E('E_CENTER_UID_MISMATCH', 'Observed centre engine #' + i + ' uid does not match the binding.'));
      }
    });
  }

  function validateCenterBinding(input) {
    const errors = [];
    try {
      if (!isObject(input)) {
        errors.push(E('E_INPUT_SHAPE', 'Input must be an object { runtime, expectedStamp, centerBody, deps }.'));
        return { ok: false, errors };
      }
      const readBefore = errors.length;
      const depsRaw = ownField(input, 'deps', 'input', errors, 'E_DEP_MISSING');
      const runtimeRaw = ownField(input, 'runtime', 'input', errors, 'E_INPUT_SHAPE');
      const expectedRaw = ownField(input, 'expectedStamp', 'input', errors, 'E_INPUT_SHAPE');
      const bodyRaw = ownField(input, 'centerBody', 'input', errors, 'E_INPUT_SHAPE');
      if (errors.length > readBefore) return { ok: false, errors };
      const I = resolveIdentity(depsRaw, errors);
      if (!I) return { ok: false, errors };
      const r = inspectRuntime(runtimeRaw, I);
      if (!r.model) return { ok: false, errors: r.errors };
      checkStampEqual(I, expectedRaw, r.model.stamp, errors);
      const c = r.model.center;
      checkCenterObservation(I, {
        bodyId: c.values.bodyId, memberId: c.values.memberId, slotIds: c.slotIds, uids: c.uids,
      }, bodyRaw, errors);
      return { ok: errors.length === 0, errors };
    } catch (err) {
      unexpected(errors);
      return { ok: false, errors };
    }
  }

  // ------------------------------------------------------- derived accessors
  function getCarrierBodyId(runtime, deps) {
    const errors = [];
    try {
      const I = resolveIdentity(deps, errors);
      if (!I) return { ok: false, errors, value: null };
      const r = inspectRuntime(runtime, I);
      if (!r.model) return { ok: false, errors: r.errors, value: null };
      return { ok: true, errors: [], value: r.model.carrierBodyId };
    } catch (err) {
      unexpected(errors);
      return { ok: false, errors, value: null };
    }
  }

  function descriptorFromModel(model) {
    const sides = {};
    SIDE_CORE_IDS.forEach((coreId) => {
      const side = model.sides[coreId];
      const v = side.values;
      if (side.lifecycle === LIFECYCLE.DETACHED) {
        sides[coreId] = {
          lifecycle: LIFECYCLE.DETACHED, recordId: v.recordId, memberId: v.memberId,
          tankKey: v.tankKey, bodyId: v.bodyId,
        };
      } else {
        sides[coreId] = {
          lifecycle: LIFECYCLE.ATTACHED, recordId: v.recordId, memberId: v.memberId,
          tankKey: v.tankKey, capacityKg: v.capacityKg,
          engines: side.hw.map((h) => ({
            uid: h.uid,
            slotId: h.slotId,
            gimbal: h.gimbal === true,
            gimbalMaxDeg: isFiniteNumber(h.gimbalMaxDeg) ? h.gimbalMaxDeg : null,
            maxMassFlowRate: isFiniteNumber(h.maxMassFlowRate) ? h.maxMassFlowRate : null,
          })),
        };
      }
    });
    return deepFreeze({
      schemaVersion: SCHEMA_VERSION,
      assemblyId: model.assemblyId,
      centralStackId: model.centralStackId,
      originalHostBodyId: model.originalHostBodyId,
      center: {
        phase: model.center.values.phase,
        bodyId: model.center.values.bodyId,
        memberId: model.center.values.memberId,
        engineSlotIds: model.center.slotIds.slice(),
        engineUids: model.center.uids.slice(),
      },
      carrierBodyId: model.carrierBodyId,
      sides,
    });
  }

  function deriveLayoutDescriptor(runtime, deps) {
    const errors = [];
    try {
      const I = resolveIdentity(deps, errors);
      if (!I) return { ok: false, errors, value: null };
      const r = inspectRuntime(runtime, I);
      if (!r.model) return { ok: false, errors: r.errors, value: null };
      return { ok: true, errors: [], value: descriptorFromModel(r.model) };
    } catch (err) {
      unexpected(errors);
      return { ok: false, errors, value: null };
    }
  }

  function dataEqual(a, b, depth) {
    if (depth > 8) return false;
    if (typeof a === 'number' && typeof b === 'number') return Object.is(a, b);
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
      return (a === null || typeof a === 'string' || typeof a === 'boolean') && a === b;
    }
    if (Array.isArray(a) || Array.isArray(b)) {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i += 1) {
        if (!dataEqual(a[i], b[i], depth + 1)) return false;
      }
      return true;
    }
    if (!isPlainObject(a) || !isPlainObject(b)) return false;
    const ka = Reflect.ownKeys(a);
    const kb = Reflect.ownKeys(b);
    if (ka.length !== kb.length || ka.some((k) => typeof k !== 'string') || kb.some((k) => typeof k !== 'string')) return false;
    ka.sort();
    kb.sort();
    for (let i = 0; i < ka.length; i += 1) {
      const k = ka[i];
      if (k !== kb[i]) return false;
      const da = Object.getOwnPropertyDescriptor(a, k);
      const db = Object.getOwnPropertyDescriptor(b, k);
      if (!da || !db || !('value' in da) || !('value' in db)) return false;
      if (!dataEqual(da.value, db.value, depth + 1)) return false;
    }
    return true;
  }

  // A descriptor may cross a worker boundary or be supplied by a caller. Make
  // a getter-free, cycle-free copy before comparing; malformed descriptors
  // return false without invoking accessors.
  function snapshotComparable(value, active) {
    if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') {
      return { ok: true, value };
    }
    if (typeof value !== 'object' || value === null) return { ok: false };
    const seen = active || new WeakSet();
    if (seen.has(value)) return { ok: false };
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        const ld = Object.getOwnPropertyDescriptor(value, 'length');
        if (!ld || !('value' in ld) || !Number.isSafeInteger(ld.value) || ld.value < 0) return { ok: false };
        const keys = Reflect.ownKeys(value);
        if (keys.length !== ld.value + 1 || keys.indexOf('length') === -1) return { ok: false };
        const out = [];
        for (let i = 0; i < ld.value; i += 1) {
          const d = Object.getOwnPropertyDescriptor(value, String(i));
          if (!d || !('value' in d)) return { ok: false };
          const child = snapshotComparable(d.value, seen);
          if (!child.ok) return { ok: false };
          out.push(child.value);
        }
        return { ok: true, value: out };
      }
      if (!isPlainObject(value)) return { ok: false };
      const snap = snapshotRecord(value, 'descriptor', [], 'E_INPUT_SHAPE');
      if (!snap) return { ok: false };
      const out = {};
      for (const key of snap.names) {
        const child = snapshotComparable(snap.values[key], seen);
        if (!child.ok) return { ok: false };
        Object.defineProperty(out, key, { value: child.value, enumerable: true, writable: true, configurable: true });
      }
      return { ok: true, value: out };
    } catch (err) {
      return { ok: false };
    } finally {
      seen.delete(value);
    }
  }

  function layoutDescriptorsEqual(a, b) {
    try {
      const left = snapshotComparable(a);
      const right = snapshotComparable(b);
      if (!left.ok || !right.ok || !isPlainObject(left.value) || !isPlainObject(right.value)) return false;
      if (left.value.schemaVersion !== SCHEMA_VERSION || right.value.schemaVersion !== SCHEMA_VERSION) return false;
      return dataEqual(left.value, right.value, 0);
    } catch (err) {
      return false;
    }
  }

  // ------------------------------------------------------------ reconciliation
  // Capture engine own keys/descriptors once. The same captured values supply
  // UID indexing, preserved-state reads and the fresh shallow copy, so a Proxy
  // cannot return one identity during indexing and another during copying.
  function snapshotReconcileEngine(engine, label, errors) {
    try {
      if (!isObject(engine)) {
        errors.push(E('E_ENGINE_LIST', label + ' is not an object.'));
        return null;
      }
      const keys = Reflect.ownKeys(engine);
      const values = Object.create(null);
      const copy = {};
      let uidFound = false;
      let uid = null;
      let ok = true;
      keys.forEach((key) => {
        const d = Object.getOwnPropertyDescriptor(engine, key);
        if (!d) {
          errors.push(E('E_ENGINE_LIST', label + ' changed while its properties were being snapshotted.'));
          ok = false;
          return;
        }
        if (!('value' in d)) {
          if (key === 'uid') errors.push(E('E_ENGINE_UID', label + '.uid must be an own data property, not an accessor.'));
          else errors.push(E('E_ENGINE_LIST', label + ' has an accessor property; it cannot be reconciled.'));
          ok = false;
          return;
        }
        if (key === 'uid') {
          uidFound = true;
          uid = d.value;
        }
        if (typeof key === 'string') values[key] = d.value;
        const requiredField = typeof key === 'string' && (
          key === 'uid' || key === 'id' || key === 'coreInstanceId' || key === 'tankKey' ||
          key === 'memberId' || key === 'memberIndex' || key === 'gimbal' ||
          key === 'gimbalMaxDeg' || key === 'maxMassFlowRate' ||
          PRESERVED_ENGINE_STATE_FIELDS.indexOf(key) !== -1
        );
        if (d.enumerable || requiredField) {
          Object.defineProperty(copy, key, {
            value: d.value, writable: true, enumerable: true, configurable: true,
          });
        }
      });
      if (!uidFound) {
        errors.push(E('E_ENGINE_UID', label + ' has no own data UID.'));
        ok = false;
      } else if (!hasOwn(copy, 'uid')) {
        // P1 accepts any own UID descriptor. Preserve a valid non-enumerable
        // UID explicitly so the new runtime's required identity is not lost by
        // the otherwise shallow/enumerable copy.
        Object.defineProperty(copy, 'uid', { value: uid, writable: true, enumerable: true, configurable: true });
      }
      return ok ? { uid, values, copy } : null;
    } catch (err) {
      errors.push(E('E_ENGINE_LIST', label + ' could not be safely snapshotted.'));
      return null;
    }
  }

  function indexEngines(I, label, list, errors) {
    const engines = snapshotArray(list, label, errors, 'E_ENGINE_LIST');
    if (!engines) return null;
    if (engines.length === 0) {
      errors.push(E('E_ENGINE_LIST', label + ' must not be empty.'));
      return null;
    }
    const byUid = new Map();
    const snapshots = [];
    let ok = true;
    engines.forEach((engine, i) => {
      const snap = snapshotReconcileEngine(engine, label + '[' + i + ']', errors);
      if (!snap) { ok = false; return; }
      const uidResult = callResult(I, 'readObjectEngineUid', [{ uid: snap.uid }], errors);
      if (!uidResult || !uidResult.ok || uidResult.value !== snap.uid) {
        if (uidResult) errors.push(E('E_ENGINE_UID', label + '[' + i + '] has an invalid own uid.' + (uidResult.ok ? '' : messages(uidResult))));
        ok = false;
        return;
      }
      if (byUid.has(snap.uid)) {
        errors.push(E('E_ENGINE_UID_DUPLICATE', label + ' has duplicate engine uid: ' + snap.uid));
        ok = false;
        return;
      }
      byUid.set(snap.uid, snap);
      snapshots.push(snap);
    });
    return ok ? { snapshots, byUid } : null;
  }

  // Build-time shallow copy of each propulsion-builder engine. Reconciliation
  // uses the stronger combined snapshot above because it also indexes UIDs.
  function copyEngine(engine, label, errors) {
    try {
      if (!isObject(engine)) {
        errors.push(E('E_ENGINE_LIST', label + ' is not an object.'));
        return null;
      }
      const copy = {};
      let ok = true;
      Reflect.ownKeys(engine).forEach((key) => {
        const d = Object.getOwnPropertyDescriptor(engine, key);
        if (!d || !d.enumerable) return;
        if (!('value' in d)) {
          errors.push(E('E_ENGINE_LIST', label + ' has an accessor property; it cannot be copied.'));
          ok = false;
          return;
        }
        Object.defineProperty(copy, key, { value: d.value, writable: true, enumerable: true, configurable: true });
      });
      return ok ? copy : null;
    } catch (err) {
      errors.push(E('E_ENGINE_LIST', label + ' could not be copied.'));
      return null;
    }
  }

  function copyEngines(list, label, errors) {
    const out = [];
    let ok = true;
    list.forEach((e, i) => {
      const c = copyEngine(e, label + '[' + i + ']', errors);
      if (c === null) ok = false; else out.push(c);
    });
    return ok ? out : null;
  }

  function checkPreservedState(uid, old, next, errors) {
    const before = errors.length;
    const bad = (msg) => errors.push(E('E_ENGINE_STATE_INVALID', 'Engine ' + uid + ': ' + msg));
    PRESERVED_ENGINE_STATE_FIELDS.forEach((field) => {
      const v = old[field];
      if (NAN_ALLOWED_FIELDS.indexOf(field) >= 0) {
        if (!(typeof v === 'number' && (Number.isNaN(v) || Number.isFinite(v)))) {
          bad(field + ' must be NaN or a finite number (got ' + describe(v) + ').');
        }
      } else if (!isFiniteNumber(v)) {
        bad(field + ' must be a finite number (got ' + describe(v) + ').');
      }
    });
    if (errors.length > before) return;
    ['massFlowRate', 'targetMassFlowRate'].forEach((field) => {
      const v = old[field];
      if (v < 0) bad(field + ' must be >= 0 (got ' + v + ').');
      if (isFiniteNumber(next.maxMassFlowRate) && v > next.maxMassFlowRate) {
        bad('preserved ' + field + ' exceeds the new maxMassFlowRate (' + v + ' > ' + next.maxMassFlowRate + ').');
      }
    });
    if (next.gimbal) {
      const limit = next.gimbalMaxDeg;
      if (!(isFiniteNumber(limit) && limit >= 0)) {
        bad('new engine is gimballed but gimbalMaxDeg is not a finite number >= 0 (got ' + describe(limit) + ').');
      } else {
        ['gimbalDeg', 'targetGimbalDeg'].forEach((field) => {
          if (Math.abs(old[field]) > limit) {
            bad('preserved ' + field + ' exceeds the new gimbalMaxDeg (' + old[field] + ' vs limit ' + limit + ').');
          }
        });
      }
    } else {
      ['gimbalDeg', 'targetGimbalDeg', 'gimbalRateActDegS'].forEach((field) => {
        if (old[field] !== 0) bad('new engine is not gimballed but preserved ' + field + ' is non-neutral (' + old[field] + ').');
      });
      NAN_ALLOWED_FIELDS.forEach((field) => {
        if (!Number.isNaN(old[field])) bad('new engine is not gimballed but ' + field + ' holds an active gimbal command (' + old[field] + ').');
      });
    }
  }

  // Returns { engines, preservedUids, newUids, droppedUids } or null.
  function reconcileInternal(I, oldList, newList, errors) {
    const before = errors.length;
    const oldIndex = indexEngines(I, 'oldEngines', oldList, errors);
    const newIndex = indexEngines(I, 'newEngines', newList, errors);
    if (!oldIndex || !newIndex) return null;
    const preservedUids = [];
    const newUids = [];
    const engines = [];
    newIndex.snapshots.forEach((newSnapshot, i) => {
      const uid = newSnapshot.uid;
      const copy = newSnapshot.copy;
      const oldSnapshot = oldIndex.byUid.get(uid);
      if (oldSnapshot) {
        const old = {};
        PRESERVED_ENGINE_STATE_FIELDS.forEach((f) => { old[f] = oldSnapshot.values[f]; });
        checkPreservedState(uid, old, {
          gimbal: copy.gimbal, gimbalMaxDeg: copy.gimbalMaxDeg, maxMassFlowRate: copy.maxMassFlowRate,
        }, errors);
        PRESERVED_ENGINE_STATE_FIELDS.forEach((f) => { copy[f] = old[f]; });
        preservedUids.push(uid);
      } else {
        newUids.push(uid);
      }
      engines.push(copy);
    });
    const droppedUids = [];
    oldIndex.byUid.forEach((snapshot, uid) => { if (!newIndex.byUid.has(uid)) droppedUids.push(uid); });
    if (errors.length > before) return null;
    return {
      engines,
      preservedUids: Object.freeze(preservedUids),
      newUids: Object.freeze(newUids),
      droppedUids: Object.freeze(droppedUids),
    };
  }

  // input = { oldEngines, newEngines, deps }. The result envelope and its uid
  // arrays are frozen; the returned engines array and engine objects are not.
  function reconcileSideCoreEngines(input) {
    const errors = [];
    const failure = () => Object.freeze({
      ok: false, errors, engines: [], preservedUids: [], newUids: [], droppedUids: [],
    });
    try {
      if (!isObject(input)) {
        errors.push(E('E_INPUT_SHAPE', 'Input must be an object { oldEngines, newEngines, deps }.'));
        return failure();
      }
      const readBefore = errors.length;
      const depsRaw = ownField(input, 'deps', 'input', errors, 'E_DEP_MISSING');
      const oldRaw = ownField(input, 'oldEngines', 'input', errors, 'E_INPUT_SHAPE');
      const newRaw = ownField(input, 'newEngines', 'input', errors, 'E_INPUT_SHAPE');
      if (errors.length > readBefore) return failure();
      const I = resolveIdentity(depsRaw, errors);
      if (!I) return failure();
      const r = reconcileInternal(I, oldRaw, newRaw, errors);
      if (!r) return failure();
      return Object.freeze({
        ok: true, errors: [], engines: r.engines,
        preservedUids: r.preservedUids, newUids: r.newUids, droppedUids: r.droppedUids,
      });
    } catch (err) {
      unexpected(errors);
      return failure();
    }
  }

  // ------------------------------------------------- shared design preparation
  function resolveDesignDeps(deps, errors) {
    const before = errors.length;
    if (!isObject(deps)) {
      errors.push(E('E_DEP_MISSING', 'deps must be an object of injected dependencies.'));
      return null;
    }
    const out = { functions: {}, propulsion: null, buildModel: null, buildUid: null };
    DESIGN_FUNCTIONS.forEach((name) => {
      const b = errors.length;
      const fn = ownField(deps, name, 'deps', errors, 'E_DEP_MISSING');
      if (errors.length > b) return;
      if (typeof fn === 'function') out.functions[name] = fn;
      else errors.push(E('E_DEP_MISSING', 'Required injected dependency "' + name + '" is missing or not a function.'));
    });
    const pb = errors.length;
    const p = ownField(deps, 'assemblyPropulsion', 'deps', errors, 'E_DEP_MISSING');
    if (errors.length === pb) {
      if (!isObject(p)) {
        errors.push(E('E_DEP_MISSING', 'Required injected dependency "assemblyPropulsion" is missing.'));
      } else {
        out.propulsion = p;
        ['buildAssemblyPropulsionModel', 'buildEngineUid'].forEach((name) => {
          const b = errors.length;
          const fn = ownField(p, name, 'deps.assemblyPropulsion', errors, 'E_DEP_MISSING');
          if (errors.length > b) return;
          if (typeof fn !== 'function') {
            errors.push(E('E_DEP_MISSING', 'Injected assemblyPropulsion.' + name + ' is missing or not a function.'));
          } else if (name === 'buildAssemblyPropulsionModel') {
            out.buildModel = fn;
          } else if (name === 'buildEngineUid') {
            out.buildUid = fn;
          }
        });
      }
    }
    return errors.length === before ? out : null;
  }

  function idsOf(label, raw, errors) {
    const list = snapshotArray(raw, label, errors, 'E_DESIGN_MISMATCH');
    if (!list) return null;
    const ids = [];
    let ok = true;
    list.forEach((item, i) => {
      if (!isObject(item)) {
        errors.push(E('E_DESIGN_MISMATCH', label + '[' + i + '] has no valid id.'));
        ok = false;
        return;
      }
      const b = errors.length;
      const id = ownField(item, 'id', label + '[' + i + ']', errors, 'E_DESIGN_MISMATCH');
      if (errors.length > b) { ok = false; return; }
      if (!isNonBlank(id)) {
        errors.push(E('E_DESIGN_MISMATCH', label + '[' + i + '] has no valid id.'));
        ok = false;
        return;
      }
      ids.push(id);
    });
    return ok ? ids : null;
  }
  function sameOrdered(a, b) { return a.length === b.length && a.every((id, i) => id === b[i]); }

  // Reads one propulsion-model pack as own data properties.
  function readPack(I, p, label, errors) {
    if (!isObject(p)) {
      errors.push(E('E_PROPULSION_MODEL', label + ' is not an object.'));
      return null;
    }
    const b = errors.length;
    const coreId = ownField(p, 'coreInstanceId', label, errors, 'E_PROPULSION_MODEL');
    const memberId = ownField(p, 'memberId', label, errors, 'E_PROPULSION_MODEL');
    const memberIndex = ownField(p, 'memberIndex', label, errors, 'E_PROPULSION_MODEL');
    const tankKey = ownField(p, 'tankKey', label, errors, 'E_PROPULSION_MODEL');
    const recordId = ownField(p, 'recordId', label, errors, 'E_PROPULSION_MODEL');
    const enginesRaw = ownField(p, 'engines', label, errors, 'E_PROPULSION_MODEL');
    if (errors.length > b) return null;
    const engines = snapshotArray(enginesRaw, label + '.engines', errors, 'E_PROPULSION_MODEL');
    if (!engines) return null;
    const slotIds = [];
    const uids = [];
    const engineCopies = [];
    engines.forEach((e, i) => {
      const snap = snapshotReconcileEngine(e, label + '.engines[' + i + ']', errors);
      if (!snap) return;
      const uidResult = callResult(I, 'readObjectEngineUid', [{ uid: snap.uid }], errors);
      if (!uidResult || !uidResult.ok || uidResult.value !== snap.uid) {
        if (uidResult) errors.push(E('E_ENGINE_UID', label + '.engines[' + i + '] has an invalid own uid.' + (uidResult.ok ? '' : messages(uidResult))));
        return;
      }
      const id = snap.values.id;
      slotIds.push(id);
      uids.push(snap.uid);
      engineCopies.push(snap.copy);
    });
    if (errors.length > b) return null;
    return { coreId, memberId, memberIndex, tankKey, recordId, engines: engineCopies, slotIds, uids };
  }

  // f = { assembly, fleet, stacks, activeStack, activeStackId, simStackMembers, centerBody }
  // The centre observation here is the on-host check only. Design and
  // observation records are read as own data properties; the exact-object
  // identity of activeStack within stacks is checked on original references.
  function prepareContext(I, design, f, errors) {
    const start = errors.length;
    const { assembly, activeStack, centerBody, activeStackId } = f;
    if (!isObject(assembly)) errors.push(E('E_INPUT_SHAPE', 'assembly must be an object.'));
    if (!isObject(activeStack)) errors.push(E('E_INPUT_SHAPE', 'activeStack must be the exact active stack object.'));
    if (!isObject(centerBody)) errors.push(E('E_INPUT_SHAPE', 'centre body must be an object { id, members, engines }.'));
    if (!isNonBlank(activeStackId)) errors.push(E('E_INPUT_SHAPE', 'activeStackId must be a non-empty string.'));
    if (!isNonBlank(f.centerBodyId)) errors.push(E('E_INPUT_SHAPE', 'centre body id must be a non-empty string.'));
    if (errors.length > start) return null;

    // Take shallow, own-index snapshots of each incoming array first. These
    // copies preserve the original element references for the exact-object
    // activeStack check below; the recursive graph snapshot then captures each
    // referenced record once and preserves aliases across all roots.
    const assemblySnap = snapshotRecord(assembly, 'assembly', errors, 'E_INPUT_SHAPE');
    const fleetShallow = snapshotArray(f.fleet, 'fleet', errors, 'E_INPUT_SHAPE');
    const stacksShallow = snapshotArray(f.stacks, 'stacks', errors, 'E_INPUT_SHAPE');
    const simMembersShallow = snapshotArray(f.simStackMembers, 'simStackMembers', errors, 'E_INPUT_SHAPE');

    const bodyReadBefore = errors.length;
    const centerMembersRaw = ownField(centerBody, 'members', 'centre body', errors, 'E_INPUT_SHAPE');
    const centerEnginesRaw = ownField(centerBody, 'engines', 'centre body', errors, 'E_INPUT_SHAPE');
    if (errors.length > bodyReadBefore) return null;
    const centerMembersShallow = snapshotArray(centerMembersRaw, 'centre body members', errors, 'E_CENTER_MEMBER_MISMATCH');
    const centerEnginesShallow = snapshotArray(centerEnginesRaw, 'centre body engines', errors, 'E_CENTER_ENGINE_MISMATCH');
    if (!assemblySnap || !fleetShallow || !stacksShallow || !simMembersShallow ||
        !centerMembersShallow || !centerEnginesShallow || errors.length > start) return null;

    const activeIndexes = [];
    stacksShallow.forEach((record, i) => { if (record === activeStack) activeIndexes.push(i); });
    if (activeIndexes.length !== 1) {
      errors.push(E('E_DESIGN_MISMATCH', 'activeStack must be the exact stack record appearing once in stacks.'));
      return null;
    }

    // One recursive capture across design + centre observation. If a Fleet
    // record is shared by stacks, simStackMembers or centreBody.members, its
    // original descriptors are read once and every safe root retains the same
    // cloned reference. No original nested object is sent to propulsion.
    const graphState = { seen: new WeakMap(), active: new WeakSet() };
    const graph = snapshotDesignGraph({
      assembly: assemblySnap.values,
      fleet: fleetShallow,
      stacks: stacksShallow,
      simStackMembers: simMembersShallow,
      centerMembers: centerMembersShallow,
      centerEngines: centerEnginesShallow,
    }, 'designInput', errors, graphState);
    if (!graph || errors.length > start) return null;

    const safeAssembly = graph.assembly;
    const safeFleet = graph.fleet;
    const safeStacks = graph.stacks;
    const safeActiveStack = safeStacks[activeIndexes[0]];
    const safeSimMembers = graph.simStackMembers;
    const safeCenterMembers = graph.centerMembers;
    const safeCenterEngines = graph.centerEngines;

    const assemblyId = safeAssembly.id;
    const assemblyStackId = safeAssembly.centralStackId;
    const stackId = safeActiveStack && safeActiveStack.id;
    const stackMembersRaw = safeActiveStack && safeActiveStack.members;
    if (!isNonBlank(assemblyId)) errors.push(E('E_INPUT_SHAPE', 'assembly.id must be a non-empty string.'));
    if (!isNonBlank(assemblyStackId)) errors.push(E('E_INPUT_SHAPE', 'assembly.centralStackId must be a non-empty string.'));
    if (!isNonBlank(stackId)) errors.push(E('E_INPUT_SHAPE', 'activeStack.id must be a non-empty string.'));
    if (f.expectedAssemblyId !== undefined && assemblyId !== f.expectedAssemblyId) {
      errors.push(E('E_DESIGN_MISMATCH', 'assembly.id does not match the runtime assemblyId "' + f.expectedAssemblyId + '".'));
    }
    if (assemblyStackId !== activeStackId) {
      errors.push(E('E_DESIGN_MISMATCH', 'assembly.centralStackId "' + assemblyStackId + '" does not equal the active stack id "' + activeStackId + '".'));
    }
    if (stackId !== activeStackId) {
      errors.push(E('E_DESIGN_MISMATCH', 'activeStack.id "' + stackId + '" does not equal activeStackId "' + activeStackId + '".'));
    }
    if (activeIndexes[0] < 0 || safeActiveStack !== safeStacks[activeIndexes[0]]) {
      errors.push(E('E_DESIGN_MISMATCH', 'activeStack identity was not preserved in the captured stacks graph.'));
    }
    if (errors.length > start) return null;

    const sameId = [];
    safeStacks.forEach((record, i) => {
      if (isObject(record) && record.id === activeStackId) sameId.push(i);
    });
    if (sameId.length !== 1 || sameId[0] !== activeIndexes[0]) {
      errors.push(E('E_DESIGN_MISMATCH', 'Expected exactly one stack record with id "' + activeStackId + '" in stacks, and it must be the exact activeStack object.'));
      return null;
    }

    const stackMembers = snapshotArray(stackMembersRaw, 'activeStack.members', errors, 'E_DESIGN_MISMATCH');
    if (!stackMembers) return null;
    if (stackMembers.length === 0 || !stackMembers.every(isNonBlank)) {
      errors.push(E('E_DESIGN_MISMATCH', 'activeStack.members must be a non-empty array of member ids.'));
      return null;
    }
    const stackIds = stackMembers.slice();
    const simIds = idsOf('simStackMembers', safeSimMembers, errors);
    const hostIds = idsOf('centre body members', safeCenterMembers, errors);
    if (!simIds || !hostIds) return null;
    if (!sameOrdered(simIds, stackIds)) {
      errors.push(E('E_DESIGN_MISMATCH', 'simStackMembers ids [' + simIds.join(', ') + '] do not match the active stack members [' + stackIds.join(', ') + '] in order.'));
    }
    if (!sameOrdered(hostIds, stackIds)) {
      errors.push(E('E_CENTER_MEMBER_MISMATCH', 'centre body members [' + hostIds.join(', ') + '] do not match the active stack members [' + stackIds.join(', ') + '] in order.'));
    }
    let hasBottom = false;
    safeFleet.forEach((record) => {
      if (isObject(record) && record.id === stackIds[0]) hasBottom = true;
    });
    if (!hasBottom) {
      errors.push(E('E_DESIGN_MISMATCH', 'Central bottom member "' + stackIds[0] + '" was not found in the supplied fleet.'));
    }
    if (errors.length > start) return null;

    // Side provenance is design identity, not something an injected model may
    // silently substitute. The assembly graph above is already a safe snapshot.
    const sideDesignByCore = Object.create(null);
    const sideSlots = snapshotArray(safeAssembly.sideCores, 'assembly.sideCores', errors, 'E_DESIGN_MISMATCH');
    if (sideSlots) {
      if (sideSlots.length !== 2) {
        errors.push(E('E_DESIGN_MISMATCH', 'assembly.sideCores must contain exactly the left and right design records.'));
      } else {
        sideSlots.forEach((slot, i) => {
          const sb = errors.length;
          const snap = snapshotRecord(slot, 'assembly.sideCores[' + i + ']', errors, 'E_DESIGN_MISMATCH');
          if (!snap) return;
          checkKeys(snap, ['slotId', 'recordId'], 'assembly.sideCores[' + i + ']', errors, false);
          const slotId = snap.values.slotId;
          const recordId = snap.values.recordId;
          const coreId = slotId === 'left' ? CORE_SIDE_LEFT : (slotId === 'right' ? CORE_SIDE_RIGHT : null);
          if (!coreId || !isNonBlank(recordId) || hasOwn(sideDesignByCore, coreId)) {
            errors.push(E('E_DESIGN_MISMATCH', 'assembly.sideCores[' + i + '] has an invalid or duplicate slot/record identity.'));
          } else {
            sideDesignByCore[coreId] = recordId;
          }
          if (errors.length > sb && coreId && hasOwn(sideDesignByCore, coreId)) delete sideDesignByCore[coreId];
        });
      }
    }
    if (!sideSlots || errors.length > start || !hasOwn(sideDesignByCore, CORE_SIDE_LEFT) || !hasOwn(sideDesignByCore, CORE_SIDE_RIGHT)) {
      if (!errors.some((e) => e.indexOf('[E_DESIGN_MISMATCH]') === 0)) {
        errors.push(E('E_DESIGN_MISMATCH', 'assembly.sideCores must define exactly one record for each side slot.'));
      }
      return null;
    }

    let model;
    try {
      model = design.buildModel.call(design.propulsion, {
        assembly: safeAssembly, fleet: safeFleet, stacks: safeStacks,
        deps: {
          validateVehicleAssembly: design.functions.validateVehicleAssembly,
          buildEnginesForRecord: design.functions.buildEnginesForRecord,
          memberMaxFuel: design.functions.memberMaxFuel,
          getComponentType: design.functions.getComponentType,
        },
      });
    } catch (err) {
      errors.push(E('E_PROPULSION_MODEL', 'Propulsion model threw.'));
      return null;
    }
    if (!isObject(model)) {
      errors.push(E('E_PROPULSION_MODEL', 'Propulsion model failed.'));
      return null;
    }
    const mb = errors.length;
    const mok = ownField(model, 'ok', 'model', errors, 'E_PROPULSION_MODEL');
    if (errors.length > mb) return null;
    if (mok !== true) {
      const tmp = [];
      const reasons = ownField(model, 'errors', 'model', tmp, 'E_PROPULSION_MODEL', true);
      const list = tmp.length === 0 && reasons !== undefined
        ? snapshotArray(reasons, 'model.errors', tmp, 'E_PROPULSION_MODEL') : [];
      if (list && list.some((entry) => typeof entry !== 'string')) {
        tmp.push(E('E_PROPULSION_MODEL', 'model.errors must contain only strings.'));
      }
      errors.push(E('E_PROPULSION_MODEL', 'Propulsion model failed.' + (list && list.length ? ' ' + list.join(' | ') : '')));
      tmp.forEach((e) => errors.push(e));
      return null;
    }
    const packsRaw = ownField(model, 'packs', 'model', errors, 'E_PROPULSION_MODEL');
    if (errors.length > mb) return null;
    const packsList = snapshotArray(packsRaw, 'model.packs', errors, 'E_PROPULSION_MODEL');
    if (!packsList) return null;
    const packByCore = Object.create(null);
    let packsOk = true;
    packsList.forEach((pack, i) => {
      const parsed = readPack(I, pack, 'model.packs[' + i + ']', errors);
      if (!parsed) { packsOk = false; return; }
      if (hasOwn(packByCore, parsed.coreId)) {
        errors.push(E('E_PROPULSION_MODEL', 'Propulsion model returned a duplicate pack for ' + parsed.coreId + '.'));
        packsOk = false;
        return;
      }
      packByCore[parsed.coreId] = parsed;
    });
    if (!packsOk) return null;
    if (packsList.length !== 3 || CORE_IDS.some((id) => !hasOwn(packByCore, id))) {
      errors.push(E('E_PROPULSION_MODEL', 'Propulsion model did not return exactly the packs center, side-left, side-right.'));
      return null;
    }
    const capRaw = ownField(model, 'capacityByTankKey', 'model', errors, 'E_PROPULSION_MODEL', true);
    const capacity = Object.create(null);
    CORE_IDS.forEach((id) => {
      const key = TANK_KEY_BY_CORE[id];
      let c;
      if (isObject(capRaw)) {
        const b = errors.length;
        c = ownField(capRaw, key, 'model.capacityByTankKey', errors, 'E_CAPACITY_INVALID', true);
        if (errors.length > b) return;
      }
      if (!(isFiniteNumber(c) && c > 0)) errors.push(E('E_CAPACITY_INVALID', 'Missing or invalid capacity for tank ' + key + '.'));
      else capacity[key] = c;
    });
    if (errors.length > start) return null;

    // Identity cross-check: P1 is the formula owner; the injected builder must agree.
    CORE_IDS.forEach((coreId) => {
      const pack = packByCore[coreId];
      if (!isNonBlank(pack.memberId) || !isNonBlank(pack.recordId)) {
        errors.push(E('E_DESIGN_MISMATCH', coreId + ': pack memberId and recordId must be non-empty strings.'));
        return;
      }
      if (pack.memberIndex !== 0 || pack.tankKey !== TANK_KEY_BY_CORE[coreId]) {
        errors.push(E('E_DESIGN_MISMATCH', coreId + ': pack memberIndex or tankKey does not match its logical core.'));
        return;
      }
      const expectedRecordId = coreId === CORE_CENTER ? stackIds[0] : sideDesignByCore[coreId];
      if (pack.recordId !== expectedRecordId || pack.memberId !== expectedRecordId) {
        errors.push(E('E_DESIGN_MISMATCH', coreId + ': propulsion pack provenance does not match the assembly design record.'));
        return;
      }
      if (!pack.slotIds.every(isNonBlank)) {
        errors.push(E('E_ENGINE_IDENTITY', coreId + ': a builder engine has no valid id (slot id).'));
        return;
      }
      const want = expectedUidList(I, coreId, pack.memberIndex, pack.memberId, pack.slotIds, errors, 'E_ENGINE_UID_DIVERGENCE');
      if (want) {
        const propulsionUids = [];
        pack.slotIds.forEach((slotId, slotIndex) => {
          let builtUid;
          try {
            builtUid = design.buildUid.call(design.propulsion,
              coreId, pack.memberIndex, pack.memberId, slotIndex, slotId);
          } catch (err) {
            errors.push(E('E_DEP_THREW', coreId + ': propulsion UID builder threw at slot ' + slotIndex + '.'));
            return;
          }
          if (!isNonBlank(builtUid) || builtUid === '__proto__') {
            errors.push(E('E_ENGINE_UID_DIVERGENCE', coreId + ': propulsion UID builder returned an invalid UID at slot ' + slotIndex + '.'));
            return;
          }
          propulsionUids.push(builtUid);
        });
        if (propulsionUids.length === pack.slotIds.length) {
          compareUidLists(I, want, propulsionUids, coreId + ' propulsion builder', 'E_ENGINE_UID_DIVERGENCE', errors);
          compareUidLists(I, propulsionUids, pack.uids, coreId + ' model pack', 'E_ENGINE_UID_DIVERGENCE', errors);
        }
      }
    });
    if (errors.length > start) return null;

    const centerPack = packByCore[CORE_CENTER];
    if (centerPack.memberId !== stackIds[0] || centerPack.memberIndex !== 0 ||
        centerPack.tankKey !== TANK_KEY_BY_CORE[CORE_CENTER]) {
      errors.push(E('E_DESIGN_MISMATCH', 'Centre pack identity does not match the active stack bottom member.'));
      return null;
    }
    if (safeCenterEngines.length !== centerPack.engines.length) {
      errors.push(E('E_CENTER_ENGINE_MISMATCH', 'Central engine count mismatch: centre body has ' + safeCenterEngines.length + ', expected ' + centerPack.engines.length + '.'));
      return null;
    }
    const engineSlotIds = [];
    const engineUids = [];
    centerPack.slotIds.forEach((slotId, i) => {
      const actual = safeCenterEngines[i];
      if (!isObject(actual)) {
        errors.push(E('E_CENTER_ENGINE_MISMATCH', 'Central engine slot mismatch at index ' + i + '.'));
        return;
      }
      if (actual.id !== slotId) {
        errors.push(E('E_CENTER_ENGINE_MISMATCH', 'Central engine slot mismatch at index ' + i + '.'));
        return;
      }
      engineSlotIds.push(slotId);
      engineUids.push(centerPack.uids[i]);
    });
    if (errors.length > start) return null;
    return {
      packByCore, capacity, assemblyId, centralStackId: assemblyStackId,
      stackIds, engineSlotIds, engineUids,
    };
  }

  function defineFixed(target, props) {
    Object.keys(props).forEach((k) => {
      Object.defineProperty(target, k, {
        value: props[k], writable: false, enumerable: true, configurable: false,
      });
    });
  }

  // Attached record: not frozen. Identity, provenance and capacityKg are
  // non-writable and non-configurable; fuelKg and engines stay writable, and
  // the engine array and engine objects are never frozen.
  function makeAttachedRecord(coreId, pack, capacityKg, fuelKg, engines) {
    const rec = {};
    defineFixed(rec, {
      coreInstanceId: coreId,
      slotId: SLOT_BY_SIDE_CORE[coreId],
      lifecycle: LIFECYCLE.ATTACHED,
      recordId: pack.recordId,
      memberId: pack.memberId,
      memberIndex: 0,
      tankKey: TANK_KEY_BY_CORE[coreId],
      capacityKg,
    });
    rec.fuelKg = fuelKg;
    rec.engines = engines;
    return rec;
  }

  // Root and cores container are not frozen; the root's fixed identity
  // properties are non-writable and non-configurable.
  function assembleRuntime(ctx, stamp, originalHostBodyId, fuelByCore, enginesByCore) {
    const cores = {};
    SIDE_CORE_IDS.forEach((coreId) => {
      cores[coreId] = makeAttachedRecord(
        coreId, ctx.packByCore[coreId], ctx.capacity[TANK_KEY_BY_CORE[coreId]],
        fuelByCore[coreId], enginesByCore[coreId]);
    });
    const runtime = {};
    defineFixed(runtime, {
      schemaVersion: SCHEMA_VERSION,
      stamp,
      assemblyId: ctx.assemblyId,
      centralStackId: ctx.centralStackId,
      originalHostBodyId,
      centerBinding: Object.freeze({
        coreInstanceId: CORE_CENTER,
        phase: CENTER_PHASE.ON_HOST,
        bodyId: originalHostBodyId,
        memberId: ctx.stackIds[0],
        memberIndex: 0,
        tankKey: TANK_KEY_BY_CORE[CORE_CENTER],
        engineSlotIds: Object.freeze(ctx.engineSlotIds.slice()),
        engineUids: Object.freeze(ctx.engineUids.slice()),
      }),
    });
    runtime.cores = cores;
    return runtime;
  }

  const DESIGN_INPUT_FIELDS = Object.freeze([
    'assembly', 'fleet', 'stacks', 'activeStack', 'activeStackId', 'simStackMembers',
  ]);

  // ------------------------------------------------------------------ building
  // input = { assembly, fleet, stacks, activeStack, activeStackId, simStackMembers,
  //           hostBody: { id, members, engines }, stamp, previousStamp?,
  //           sideFuelKg: { 'side-left:0': kg, 'side-right:0': kg },
  //           deps: { identity, validateVehicleAssembly, buildEnginesForRecord,
  //                   memberMaxFuel, getComponentType, assemblyPropulsion } }
  function buildAssemblyRuntimeV2(input) {
    const errors = [];
    const fail = () => ({ ok: false, errors: errors.slice(), runtime: null });
    try {
      if (!isObject(input)) {
        errors.push(E('E_INPUT_SHAPE', 'Input must be an object.'));
        return fail();
      }
      const depsRaw = ownField(input, 'deps', 'input', errors, 'E_DEP_MISSING');
      if (errors.length) return fail();
      const I = resolveIdentity(depsRaw, errors);
      if (!I) return fail();
      const design = resolveDesignDeps(depsRaw, errors);
      if (!design) return fail();

      const sb = errors.length;
      const stampRaw = ownField(input, 'stamp', 'input', errors, 'E_STAMP_INVALID');
      const stamp = errors.length === sb ? readStamp(I, stampRaw, 'stamp', errors) : null;
      if (stamp && stamp.revision !== 1) {
        errors.push(E('E_STAMP_REVISION_NOT_INITIAL', 'A new runtime must start at revision 1.'));
      }
      let hasPrev = false;
      try { hasPrev = hasOwn(input, 'previousStamp'); } catch (err) {
        errors.push(E('E_INPUT_SHAPE', 'input could not be inspected.'));
      }
      if (hasPrev) {
        const pb = errors.length;
        const prevRaw = ownField(input, 'previousStamp', 'input', errors, 'E_STAMP_INVALID');
        const prev = errors.length === pb ? readStamp(I, prevRaw, 'previousStamp', errors) : null;
        if (prev && stamp) {
          if (prev.generation === MAX_STAMP_VALUE) {
            errors.push(E('E_GENERATION_OVERFLOW', 'previousStamp generation cannot advance.'));
          } else {
            const nr = callResult(I, 'nextGeneration', [prev], errors);
            if (nr && !nr.ok) errors.push(E('E_STAMP_SUCCESSION', 'nextGeneration failed.' + messages(nr)));
            else if (nr) {
              const status = callCompare(I, nr.value, stamp, errors);
              if (status !== null && status !== 'equal') {
                errors.push(E('E_STAMP_SUCCESSION', 'stamp is not the exact successor of previousStamp.'));
              }
            }
          }
        }
      }

      const fb = errors.length;
      const fuelRaw = ownField(input, 'sideFuelKg', 'input', errors, 'E_FUEL_INVALID');
      const fuelSnap = errors.length === fb ? snapshotRecord(fuelRaw, 'sideFuelKg', errors, 'E_FUEL_INVALID') : null;
      if (fuelSnap) {
        fuelSnap.names.forEach((k) => {
          if (!hasOwn(CORE_BY_SIDE_TANK_KEY, k)) errors.push(E('E_FUEL_INVALID', 'sideFuelKg contains an unexpected key: ' + JSON.stringify(k) + '.'));
        });
        SIDE_TANK_KEYS.forEach((k) => {
          if (!hasOwn(fuelSnap.values, k)) errors.push(E('E_FUEL_INVALID', 'sideFuelKg is missing an explicit value for "' + k + '".'));
          else if (!isFiniteNumber(fuelSnap.values[k]) || fuelSnap.values[k] < 0) {
            errors.push(E('E_FUEL_INVALID', 'Fuel for ' + k + ' must be a finite number >= 0 (got ' + describe(fuelSnap.values[k]) + ').'));
          }
        });
      }

      const hb = errors.length;
      const hostBody = ownField(input, 'hostBody', 'input', errors, 'E_INPUT_SHAPE');
      let hostId = null;
      if (errors.length === hb) {
        if (!isObject(hostBody)) {
          errors.push(E('E_INPUT_SHAPE', 'hostBody must be an object { id, members, engines }.'));
        } else {
          const ib = errors.length;
          hostId = ownField(hostBody, 'id', 'hostBody', errors, 'E_INPUT_SHAPE');
          if (errors.length === ib && checkExternalId(I, hostId, 'hostBody.id', 'E_HOST_ID_INVALID', errors) &&
              parseGenerated(I, hostId, errors) !== null) {
            errors.push(E('E_BODY_ID_NAMESPACE', 'hostBody.id must not be a generated body id.'));
          }
        }
      }
      const f = { centerBody: hostBody, centerBodyId: hostId };
      DESIGN_INPUT_FIELDS.forEach((k) => { f[k] = ownField(input, k, 'input', errors, 'E_INPUT_SHAPE'); });
      if (errors.length) return fail();

      const ctx = prepareContext(I, design, f, errors);
      if (!ctx || errors.length) return fail();

      const fuelByCore = {};
      SIDE_TANK_KEYS.forEach((k) => {
        const v = fuelSnap.values[k];
        if (v > ctx.capacity[k]) {
          errors.push(E('E_FUEL_EXCEEDS_CAPACITY', 'Fuel for ' + k + ' exceeds capacity (' + v + ' kg > ' + ctx.capacity[k] + ' kg).'));
        } else {
          fuelByCore[CORE_BY_SIDE_TANK_KEY[k]] = v;
        }
      });
      if (errors.length) return fail();

      const engines = {};
      SIDE_CORE_IDS.forEach((coreId) => {
        engines[coreId] = copyEngines(ctx.packByCore[coreId].engines, coreId + ' builder engines', errors);
      });
      if (errors.length) return fail();
      const runtime = assembleRuntime(ctx, stamp, hostId, fuelByCore, engines);
      const check = inspectRuntime(runtime, I);
      if (check.errors.length) { check.errors.forEach((e) => errors.push(e)); return fail(); }
      return { ok: true, errors: [], runtime };
    } catch (err) {
      unexpected(errors);
      return fail();
    }
  }

  // ---------------------------------------------------------------- rebuilding
  // input = { runtime, expectedStamp, assembly, fleet, stacks, activeStack,
  //           activeStackId, simStackMembers, centerBody: { id, members, engines },
  //           deps: { identity, ...design dependencies } }
  // Permitted only while both side cores are attached.
  function rebuildAssemblyRuntimeV2(input) {
    const errors = [];
    const fail = () => ({
      ok: false, errors: errors.slice(), runtime: null,
      changed: false, revisionAdvanced: false, reconciliation: null,
    });
    try {
      if (!isObject(input)) {
        errors.push(E('E_INPUT_SHAPE', 'Input must be an object.'));
        return fail();
      }
      // Pre-gate reads: only the identity dependency and the existing runtime.
      const depsRaw = ownField(input, 'deps', 'input', errors, 'E_DEP_MISSING');
      const runtimeRaw = ownField(input, 'runtime', 'input', errors, 'E_INPUT_SHAPE');
      if (errors.length) return fail();
      const I = resolveIdentity(depsRaw, errors);
      if (!I) return fail();
      const inspected = inspectRuntime(runtimeRaw, I);
      if (!inspected.model) { inspected.errors.forEach((e) => errors.push(e)); return fail(); }
      const m = inspected.model;

      // Lifecycle gate: before any design, Fleet, stack, assembly, propulsion
      // or builder dependency is read or validated.
      SIDE_CORE_IDS.forEach((coreId) => {
        if (m.sides[coreId].lifecycle !== LIFECYCLE.ATTACHED) {
          errors.push(E('E_REBUILD_LIFECYCLE', 'Rebuild requires both side cores attached; ' + coreId + ' is ' + m.sides[coreId].lifecycle + '.'));
        }
      });
      if (errors.length) return fail();

      const eb = errors.length;
      const expectedRaw = ownField(input, 'expectedStamp', 'input', errors, 'E_STAMP_INVALID');
      if (errors.length > eb) return fail();
      if (!checkStampEqual(I, expectedRaw, m.stamp, errors).ok) return fail();
      const design = resolveDesignDeps(depsRaw, errors);
      if (!design) return fail();

      const f = {};
      DESIGN_INPUT_FIELDS.concat(['centerBody']).forEach((k) => {
        f[k] = ownField(input, k, 'input', errors, 'E_INPUT_SHAPE');
      });
      if (errors.length) return fail();

      if (f.activeStackId !== m.centralStackId) {
        errors.push(E('E_DESIGN_MISMATCH', 'activeStackId does not match the runtime centralStackId "' + m.centralStackId + '".'));
      }
      let centerBodyId;
      if (isObject(f.centerBody)) {
        const b = errors.length;
        centerBodyId = ownField(f.centerBody, 'id', 'centerBody', errors, 'E_INPUT_SHAPE');
        if (errors.length === b && centerBodyId !== m.center.values.bodyId) {
          errors.push(E('E_CENTER_BODY_MISMATCH', 'Observed centre body id is not the bound id "' + m.center.values.bodyId + '".'));
        }
      }
      if (errors.length) return fail();

      f.centerBodyId = centerBodyId;
      f.expectedAssemblyId = m.assemblyId;
      const ctx = prepareContext(I, design, f, errors);
      if (!ctx || errors.length) return fail();

      const c = m.center;
      if (ctx.stackIds[0] !== c.values.memberId) {
        errors.push(E('E_CENTER_MEMBER_MISMATCH', 'The centre member would change under a live body.'));
      }
      if (!sameOrdered(ctx.engineSlotIds, c.slotIds)) {
        errors.push(E('E_CENTER_ENGINE_MISMATCH', 'The centre engine slot list would change under a live body.'));
      }
      if (!sameOrdered(ctx.engineUids, c.uids)) {
        errors.push(E('E_CENTER_UID_MISMATCH', 'The centre engine uid list would change under a live body.'));
      }
      if (errors.length) return fail();

      const fuelByCore = {};
      const enginesByCore = {};
      const reconciliation = {};
      SIDE_CORE_IDS.forEach((coreId) => {
        const old = m.sides[coreId];
        const cap = ctx.capacity[TANK_KEY_BY_CORE[coreId]];
        if (old.values.fuelKg > cap) {
          errors.push(E('E_FUEL_EXCEEDS_CAPACITY', coreId + ': existing fuel ' + old.values.fuelKg + ' kg exceeds the newly resolved capacity ' + cap + ' kg; rebuild rejected (no clamping).'));
          return;
        }
        fuelByCore[coreId] = old.values.fuelKg;
        const sideErrors = [];
        const rec = reconcileInternal(I, old.engines, ctx.packByCore[coreId].engines, sideErrors);
        if (!rec) { sideErrors.forEach((e) => errors.push(coreId + ': ' + e)); return; }
        enginesByCore[coreId] = rec.engines;
        reconciliation[coreId] = Object.freeze({
          lifecycle: LIFECYCLE.ATTACHED,
          preservedUids: rec.preservedUids, newUids: rec.newUids, droppedUids: rec.droppedUids,
        });
      });
      if (errors.length) return fail();

      const candidate = assembleRuntime(ctx, m.stamp, m.originalHostBodyId, fuelByCore, enginesByCore);
      const candidateCheck = inspectRuntime(candidate, I);
      if (!candidateCheck.model) { candidateCheck.errors.forEach((e) => errors.push(e)); return fail(); }
      const unchanged = layoutDescriptorsEqual(descriptorFromModel(m), descriptorFromModel(candidateCheck.model));

      let finalRuntime = candidate;
      let advanced = false;
      if (!unchanged) {
        if (m.stamp.revision === MAX_STAMP_VALUE) {
          errors.push(E('E_REVISION_OVERFLOW', 'revision cannot advance beyond ' + MAX_STAMP_VALUE + '.'));
          return fail();
        }
        const nr = callResult(I, 'nextRevision', [m.stamp], errors);
        if (!nr) return fail();
        if (!nr.ok) {
          errors.push(E('E_STAMP_INVALID', 'nextRevision failed.' + messages(nr)));
          return fail();
        }
        const next = readStamp(I, nr.value, 'next stamp', errors);
        if (!next) return fail();
        // Re-assemble (not spread) so the fixed-property attributes are kept.
        finalRuntime = assembleRuntime(ctx, next, m.originalHostBodyId, fuelByCore, enginesByCore);
        advanced = true;
      }
      const finalCheck = inspectRuntime(finalRuntime, I);
      if (finalCheck.errors.length) { finalCheck.errors.forEach((e) => errors.push(e)); return fail(); }
      return {
        ok: true, errors: [], runtime: finalRuntime,
        changed: advanced, revisionAdvanced: advanced,
        reconciliation: Object.freeze(reconciliation),
      };
    } catch (err) {
      unexpected(errors);
      return fail();
    }
  }

  root.AssemblyRuntimeV2 = Object.freeze({
    PHASE,
    SCHEMA_VERSION,
    CORE_IDS,
    SIDE_CORE_IDS,
    TANK_KEY_BY_CORE,
    PRESERVED_ENGINE_STATE_FIELDS,
    LIFECYCLE,
    CENTER_PHASE,
    buildAssemblyRuntimeV2,
    rebuildAssemblyRuntimeV2,
    reconcileSideCoreEngines,
    validateRuntime,
    validateRuntimeBinding,
    validateCenterBinding,
    getCarrierBodyId,
    deriveLayoutDescriptor,
    layoutDescriptorsEqual,
  });
})(globalThis);
