// ============================================================================
// assemblyRuntime.js — Falcon Heavy Phase 1B.5a: independent core RUNTIME DATA
// MODEL (standalone; no live integration).
//
// NOT flight-ready. This module is not loaded by any page, is not connected to
// the physics worker, to state.bodies, to _makeState()/resetState(), to the
// renderer or to any command path, and it never applies a force. It only
// builds and validates a plain data object that a LATER phase may attach as
// state.assemblyRuntime. Falcon Heavy remains NOT flyable.
//
// The only global effect of loading this file is defining the frozen
// globalThis.AssemblyRuntime. Every function is pure and deterministic: no
// storage, DOM, worker API, clock, randomness, CONFIG or implicit "selected
// stack/assembly" lookup. Every dependency is INJECTED through input.deps and
// is checked with `typeof === 'function'` on that object ONLY - this file never
// reads a function from a global, and it hands the four Phase 1B.4 functions to
// AssemblyPropulsion explicitly so that module's own global fallback is never
// reached.
//
// ---------------------------------------------------------------------------
// OWNERSHIP BOUNDARIES (the important part)
//
//   centre core   The centre core stays the existing axial simulation body.
//                 Its engines, members and fuel (body.engines, body.members,
//                 body.memberFuel[], body.fuelMass) remain owned by that body.
//                 The runtime keeps ONLY a non-owning identity binding
//                 (centerBinding): the ordered slot ids and ordered Phase 1B.4
//                 uids that correspond, by validated order, to the existing
//                 centre engines. The centre engine objects are read (id only),
//                 never replaced, cloned into, mutated or decorated.
//
//   side cores    "side-left" and "side-right" each own an INDEPENDENT engine
//                 array and an independent fuelKg. Both may reference the same
//                 Fleet design record; the Fleet record is only a design
//                 source, and every physical engine object / uid is separate.
//
//   fuel          Side fuel is kilograms, explicitly supplied, validated
//                 0 <= fuelKg <= capacityKg. It is never a fraction, never
//                 defaulted, and never added to the centre memberFuel[]/fuelMass.
//
// IDENTITY
//   - The centre stack is identified by its persisted stack id AND membership,
//     not by member ids alone (two stacks may share members but differ in
//     stack-level properties). See buildAssemblyRuntime().
//   - Physical engines are identified by `uid` (Phase 1B.4 buildEngineUid),
//     never by engine.id: the same component-library slot id ("C", "E45", ...)
//     exists in all three cores.
//   - runtimeGeneration is supplied by the owner (positive safe integer). This
//     module never creates one. layoutRevision starts at 1 and is advanced only
//     by a structural rebuild.
//
// KNOWN LIMITATIONS (documented, not hidden)
//   - Ve / Fmax / Fmin are NOT carried across a rebuild: they are design values
//     seeded by the builder and re-derived every tick from ambient pressure by
//     the (future) physics integration. Only the eight actuator/engine state
//     fields in PRESERVED_ENGINE_STATE_FIELDS are preserved.
//   - Gimbal compatibility on rebuild: a preserved uid whose NEW engine is
//     gimballed needs a finite gimbalMaxDeg >= 0 (angles checked against it); a
//     NEW fixed engine accepts only neutral gimbal state (zero angles/rate, NaN
//     command sentinels). Incompatible state rejects the rebuild.
//   - Per-engine state not defined by buildEnginesForRecord() today (any field
//     a future builder adds) is NOT preserved; add it to the list deliberately.
//   - Nothing here validates that the host body is actually inside state.bodies;
//     the owner supplies the host identity explicitly.
// ============================================================================
(function (root) {
  'use strict';

  const SCHEMA_VERSION = 1;
  const INITIAL_LAYOUT_REVISION = 1;

  const CORE_CENTER = 'center';
  const CORE_SIDE_LEFT = 'side-left';
  const CORE_SIDE_RIGHT = 'side-right';
  const SIDE_CORE_IDS = Object.freeze([CORE_SIDE_LEFT, CORE_SIDE_RIGHT]);
  const CORE_IDS = Object.freeze([CORE_CENTER, CORE_SIDE_LEFT, CORE_SIDE_RIGHT]);
  const SLOT_BY_SIDE_CORE = Object.freeze({ [CORE_SIDE_LEFT]: 'left', [CORE_SIDE_RIGHT]: 'right' });
  const TANK_KEY_BY_CORE = Object.freeze({
    [CORE_CENTER]: 'center:0',
    [CORE_SIDE_LEFT]: 'side-left:0',
    [CORE_SIDE_RIGHT]: 'side-right:0',
  });
  const SIDE_TANK_KEYS = Object.freeze(SIDE_CORE_IDS.map((id) => TANK_KEY_BY_CORE[id]));
  const CORE_BY_SIDE_TANK_KEY = Object.freeze({
    'side-left:0': CORE_SIDE_LEFT,
    'side-right:0': CORE_SIDE_RIGHT,
  });

  // Dynamic engine/actuator state carried across a rebuild for an UNCHANGED uid.
  // Source: the dynamic block of buildEnginesForRecord() in vehicle.js (the same
  // set rebuildEnginesForBody() in physics.js carries, plus the two guidance
  // rate/accel commands that the builder also seeds as NaN).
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
  // The two fields whose "no command" sentinel is NaN (see vehicle.js).
  const NAN_ALLOWED_FIELDS = Object.freeze(['targetGimbalRateDegS', 'targetGimbalAccelDegS2']);

  const REQUIRED_FUNCTION_DEPS = Object.freeze([
    'validateVehicleAssembly', 'buildEnginesForRecord', 'memberMaxFuel', 'getComponentType',
  ]);

  // ------------------------------------------------------------------ helpers
  function isObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
  function isNonEmptyString(v) { return typeof v === 'string' && v.trim().length > 0; }
  function isFiniteNumber(v) { return typeof v === 'number' && Number.isFinite(v); }
  function isPositiveSafeInteger(v) { return typeof v === 'number' && Number.isSafeInteger(v) && v > 0; }
  function hasOwn(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
  function describe(v) {
    if (typeof v === 'number') return String(v);
    if (typeof v === 'string') return JSON.stringify(v);
    if (Array.isArray(v)) return 'array';
    return v === null ? 'null' : typeof v;
  }
  function errMsg(err) { return err && err.message ? err.message : String(err); }
  function buildFailure(errors) { return { ok: false, errors: errors.slice(), runtime: null }; }

  // ------------------------------------------------------ dependency checking
  // Explicit only: nothing is looked up on `root`.
  function resolveDeps(deps, errors) {
    if (!isObject(deps)) { errors.push('deps must be an object of injected dependencies.'); return null; }
    const out = {};
    REQUIRED_FUNCTION_DEPS.forEach((name) => {
      if (typeof deps[name] === 'function') out[name] = deps[name];
      else errors.push('Required injected dependency "' + name + '" is missing or not a function.');
    });
    const propulsion = deps.assemblyPropulsion;
    if (!isObject(propulsion)) {
      errors.push('Required injected dependency "assemblyPropulsion" is missing.');
    } else {
      ['buildAssemblyPropulsionModel', 'buildEngineUid'].forEach((name) => {
        if (typeof propulsion[name] !== 'function') {
          errors.push('Injected assemblyPropulsion.' + name + ' is missing or not a function.');
        }
      });
    }
    if (errors.length) return null;
    return { functions: out, propulsion };
  }

  // ------------------------------------------------------------ id list checks
  function idsOf(label, list, errors) {
    if (!Array.isArray(list)) { errors.push(label + ' must be an array.'); return null; }
    const ids = [];
    let ok = true;
    list.forEach((item, i) => {
      const id = item && item.id;
      if (!isNonEmptyString(id)) { errors.push(label + '[' + i + '] has no valid id.'); ok = false; return; }
      ids.push(id);
    });
    return ok ? ids : null;
  }
  function sameOrderedIds(a, b) {
    return a.length === b.length && a.every((id, i) => id === b[i]);
  }

  // ----------------------------------------------------- engine-list checking
  // uid-keyed validation shared by reconciliation. A Map (not a plain object)
  // keeps "__proto__"-like uids from aliasing anything.
  function indexEnginesByUid(label, engines, errors) {
    if (!Array.isArray(engines)) { errors.push(label + ' must be an array.'); return null; }
    if (engines.length === 0) { errors.push(label + ' must not be empty.'); return null; }
    const byUid = new Map();
    let ok = true;
    engines.forEach((engine, i) => {
      if (!isObject(engine)) { errors.push(label + '[' + i + '] is not an object.'); ok = false; return; }
      const uid = engine.uid;
      if (!isNonEmptyString(uid) || uid === '__proto__') {
        errors.push(label + '[' + i + '] has no valid uid.'); ok = false; return;
      }
      if (byUid.has(uid)) { errors.push(label + ' has duplicate engine uid: ' + uid); ok = false; return; }
      byUid.set(uid, engine);
    });
    return ok ? byUid : null;
  }

  // Checks one preserved value against the NEW engine's envelope. Fail closed:
  // a value that cannot be valid for the new design is never clamped.
  function checkPreservedState(uid, oldEngine, newEngine, errors) {
    const before = errors.length;
    PRESERVED_ENGINE_STATE_FIELDS.forEach((field) => {
      const v = oldEngine[field];
      if (NAN_ALLOWED_FIELDS.indexOf(field) >= 0) {
        if (!(typeof v === 'number' && (Number.isNaN(v) || Number.isFinite(v)))) {
          errors.push('Engine ' + uid + ': ' + field + ' must be NaN or a finite number (got ' + describe(v) + ').');
        }
      } else if (!isFiniteNumber(v)) {
        errors.push('Engine ' + uid + ': ' + field + ' must be a finite number (got ' + describe(v) + ').');
      }
    });
    if (errors.length > before) return;
    ['massFlowRate', 'targetMassFlowRate'].forEach((field) => {
      const v = oldEngine[field];
      if (v < 0) errors.push('Engine ' + uid + ': ' + field + ' must be >= 0 (got ' + v + ').');
      if (isFiniteNumber(newEngine.maxMassFlowRate) && v > newEngine.maxMassFlowRate) {
        errors.push('Engine ' + uid + ': preserved ' + field + ' exceeds the new maxMassFlowRate (' + v + ' > ' + newEngine.maxMassFlowRate + ').');
      }
    });
    // Gimbal compatibility is decided by the NEW engine (vehicle.js sets
    // engine.gimbal from slot.gimbalCapable). A structural layout change can keep
    // a uid while turning a gimballed slot into a fixed one, so the old state must
    // be valid for the new hardware. Nothing is clamped or reset: it rejects.
    if (newEngine.gimbal) {
      const limit = newEngine.gimbalMaxDeg;
      if (!(isFiniteNumber(limit) && limit >= 0)) {
        errors.push('Engine ' + uid + ': new engine is gimballed but gimbalMaxDeg is not a finite number >= 0 (got ' +
          describe(limit) + '); preserved gimbal state cannot be validated.');
      } else {
        ['gimbalDeg', 'targetGimbalDeg'].forEach((field) => {
          if (Math.abs(oldEngine[field]) > limit) {
            errors.push('Engine ' + uid + ': preserved ' + field + ' exceeds the new gimbalMaxDeg (' + oldEngine[field] + ' vs limit ' + limit + ').');
          }
        });
      }
    } else {
      // Fixed (non-gimballed) engine: only fully neutral gimbal state is valid.
      // Zero angles/rate and the NaN "no command" sentinels are neutral; any
      // finite guidance rate/accel command is an ACTIVE command.
      ['gimbalDeg', 'targetGimbalDeg', 'gimbalRateActDegS'].forEach((field) => {
        if (oldEngine[field] !== 0) {
          errors.push('Engine ' + uid + ': new engine is not gimballed but preserved ' + field + ' is non-neutral (' + oldEngine[field] + ').');
        }
      });
      NAN_ALLOWED_FIELDS.forEach((field) => {
        if (!Number.isNaN(oldEngine[field])) {
          errors.push('Engine ' + uid + ': new engine is not gimballed but ' + field + ' holds an active gimbal command (' + oldEngine[field] + ').');
        }
      });
    }
  }

  // ------------------------------------------------------------ reconciliation
  // Pure. Returns a NEW engine array: each element is a fresh shallow copy of
  // the corresponding NEW (builder) engine. For a uid present in both arrays the
  // eight PRESERVED_ENGINE_STATE_FIELDS are copied from the OLD engine. A uid
  // that exists only in the new array keeps the builder defaults. Matching is by
  // uid ONLY - never by engine.id - so state can never cross cores or slots.
  // Neither input array (nor any engine in them) is modified.
  function reconcileSideCoreEngines(input) {
    const errors = [];
    const empty = { ok: false, errors, engines: [], preservedUids: [], newUids: [], droppedUids: [] };
    if (!isObject(input)) { errors.push('Input must be an object { oldEngines, newEngines }.'); return empty; }
    const oldIndex = indexEnginesByUid('oldEngines', input.oldEngines, errors);
    const newIndex = indexEnginesByUid('newEngines', input.newEngines, errors);
    if (!oldIndex || !newIndex) return empty;

    const preservedUids = [];
    const newUids = [];
    const engines = [];
    input.newEngines.forEach((newEngine) => {
      const uid = newEngine.uid;
      const next = { ...newEngine };
      const oldEngine = oldIndex.get(uid);
      if (oldEngine) {
        checkPreservedState(uid, oldEngine, newEngine, errors);
        PRESERVED_ENGINE_STATE_FIELDS.forEach((field) => { next[field] = oldEngine[field]; });
        preservedUids.push(uid);
      } else {
        newUids.push(uid);
      }
      engines.push(next);
    });
    const droppedUids = input.oldEngines.map((e) => e.uid).filter((uid) => !newIndex.has(uid));
    if (errors.length) return empty;
    return { ok: true, errors: [], engines, preservedUids, newUids, droppedUids };
  }

  // -------------------------------------------------------- UID integrity
  // PRIVATE EQUIVALENT of AssemblyPropulsion.buildEngineUid() (Phase 1B.4):
  //   core | m<memberIndex> | encodeURIComponent(memberId) | s<slotIndex> | encodeURIComponent(slotId)
  // validateRuntime() has no injected dependencies by design (it is a pure
  // structural check), so it re-derives the expected uid with this copy. The
  // formats cannot silently diverge: buildAssemblyRuntime()/rebuildAssemblyRuntime()
  // run validateRuntime() on the engines produced by the INJECTED builder, so a
  // divergent injected builder fails closed, and the test suite cross-checks both.
  // Returns null (never throws) when an identifier cannot be encoded:
  // encodeURIComponent() throws URIError on malformed UTF-16 such as a lone
  // surrogate. Identifiers are NEVER normalised or replaced; the caller reports
  // the malformed identity as a validation error instead.
  function expectedEngineUid(coreInstanceId, memberIndex, memberId, slotIndex, slotId) {
    try {
      return [
        String(coreInstanceId),
        'm' + String(memberIndex),
        encodeURIComponent(String(memberId)),
        's' + String(slotIndex),
        encodeURIComponent(String(slotId)),
      ].join('|');
    } catch (err) {
      return null;
    }
  }

  // -------------------------------------------------------- runtime validation
  function validateIdentityFields(runtime, errors) {
    if (runtime.schemaVersion !== SCHEMA_VERSION) {
      errors.push('Unsupported runtime schemaVersion: ' + describe(runtime.schemaVersion) + '.');
    }
    ['assemblyId', 'centralStackId', 'hostBodyId'].forEach((k) => {
      if (!isNonEmptyString(runtime[k])) errors.push('Runtime ' + k + ' must be a non-empty string.');
    });
    if (!isPositiveSafeInteger(runtime.runtimeGeneration)) {
      errors.push('Runtime runtimeGeneration must be a positive safe integer (got ' + describe(runtime.runtimeGeneration) + ').');
    }
    if (!isPositiveSafeInteger(runtime.layoutRevision)) {
      errors.push('Runtime layoutRevision must be a positive safe integer (got ' + describe(runtime.layoutRevision) + ').');
    }
  }

  // Structural validation of a runtime object (identity, binding, cores, fuel,
  // engine uniqueness). Pure; reads only.
  function validateRuntime(runtime) {
    const errors = [];
    if (!isObject(runtime)) return { ok: false, errors: ['Runtime must be an object.'] };
    validateIdentityFields(runtime, errors);

    const uidOwner = new Set();
    const seenObjects = new Set();

    const cb = runtime.centerBinding;
    if (!isObject(cb)) {
      errors.push('Runtime centerBinding must be an object.');
    } else {
      if (cb.coreInstanceId !== CORE_CENTER) errors.push('centerBinding.coreInstanceId must be "center".');
      if (!isNonEmptyString(cb.memberId)) errors.push('centerBinding.memberId must be a non-empty string.');
      if (cb.memberIndex !== 0) errors.push('centerBinding.memberIndex must be 0.');
      if (cb.tankKey !== TANK_KEY_BY_CORE[CORE_CENTER]) errors.push('centerBinding.tankKey must be "center:0".');
      if (!Array.isArray(cb.engineSlotIds) || cb.engineSlotIds.length === 0 ||
          !cb.engineSlotIds.every(isNonEmptyString)) {
        errors.push('centerBinding.engineSlotIds must be a non-empty array of non-empty strings.');
      }
      if (!Array.isArray(cb.engineUids) || cb.engineUids.length === 0 || !cb.engineUids.every(isNonEmptyString)) {
        errors.push('centerBinding.engineUids must be a non-empty array of non-empty strings.');
      } else {
        cb.engineUids.forEach((uid) => {
          if (uidOwner.has(uid)) errors.push('Duplicate engine uid: ' + uid);
          uidOwner.add(uid);
        });
        if (Array.isArray(cb.engineSlotIds) && cb.engineSlotIds.length !== cb.engineUids.length) {
          errors.push('centerBinding.engineSlotIds and engineUids must have the same length.');
        } else if (Array.isArray(cb.engineSlotIds) && cb.engineSlotIds.every(isNonEmptyString) &&
                   isNonEmptyString(cb.memberId)) {
          // Every centre uid must be the deterministic uid of its ordered slot.
          cb.engineUids.forEach((uid, i) => {
            const want = expectedEngineUid(CORE_CENTER, 0, cb.memberId, i, cb.engineSlotIds[i]);
            if (want === null) {
              errors.push('centerBinding.engineUids[' + i + ']: memberId or engineSlotIds[' + i + '] is a malformed string (cannot be encoded into a uid).');
            } else if (uid !== want) {
              errors.push('centerBinding.engineUids[' + i + '] ' + describe(uid) + ' does not match its identity (expected ' + describe(want) + ').');
            }
          });
        }
      }
      if (hasOwn(cb, 'engines')) errors.push('centerBinding must not own an engines array (non-owning binding).');
    }

    const cores = runtime.cores;
    if (!isObject(cores)) {
      errors.push('Runtime cores must be an object.');
    } else {
      const keys = Object.keys(cores).sort().join(',');
      if (keys !== SIDE_CORE_IDS.slice().sort().join(',')) {
        errors.push('Runtime cores must contain exactly "side-left" and "side-right" (got ' + keys + ').');
      }
      SIDE_CORE_IDS.forEach((coreId) => {
        const core = cores[coreId];
        const label = coreId;
        if (!isObject(core)) { errors.push(label + ': core must be an object.'); return; }
        if (core.coreInstanceId !== coreId) errors.push(label + ': coreInstanceId mismatch.');
        if (core.slotId !== SLOT_BY_SIDE_CORE[coreId]) errors.push(label + ': slotId must be "' + SLOT_BY_SIDE_CORE[coreId] + '".');
        if (!isNonEmptyString(core.recordId)) errors.push(label + ': recordId must be a non-empty string.');
        if (!isNonEmptyString(core.memberId)) errors.push(label + ': memberId must be a non-empty string.');
        if (core.memberIndex !== 0) errors.push(label + ': memberIndex must be 0.');
        if (core.tankKey !== TANK_KEY_BY_CORE[coreId]) errors.push(label + ': tankKey must be "' + TANK_KEY_BY_CORE[coreId] + '".');
        if (!(isFiniteNumber(core.capacityKg) && core.capacityKg > 0)) {
          errors.push(label + ': capacityKg must be a finite number > 0.');
        }
        if (!(isFiniteNumber(core.fuelKg) && core.fuelKg >= 0)) {
          errors.push(label + ': fuelKg must be a finite number >= 0.');
        } else if (isFiniteNumber(core.capacityKg) && core.fuelKg > core.capacityKg) {
          errors.push(label + ': fuelKg exceeds capacityKg.');
        }
        if (!Array.isArray(core.engines) || core.engines.length === 0) {
          errors.push(label + ': engines must be a non-empty array.');
          return;
        }
        core.engines.forEach((engine, i) => {
          const eLabel = label + ' engine #' + i;
          if (!isObject(engine)) { errors.push(eLabel + ' is not an object.'); return; }
          if (seenObjects.has(engine)) errors.push(eLabel + ' object is shared with another engine slot.');
          seenObjects.add(engine);
          if (!isNonEmptyString(engine.uid) || engine.uid === '__proto__') { errors.push(eLabel + ' has no valid uid.'); return; }
          if (uidOwner.has(engine.uid)) errors.push('Duplicate engine uid: ' + engine.uid);
          uidOwner.add(engine.uid);
          if (!isNonEmptyString(engine.id)) {
            errors.push(eLabel + ' has no valid id (slot id).');
          } else if (isNonEmptyString(core.memberId)) {
            // uid must be the deterministic uid of (core, member index, member id, array index, engine.id).
            const want = expectedEngineUid(coreId, core.memberIndex, core.memberId, i, engine.id);
            if (want === null) {
              errors.push(eLabel + ': core memberId or engine.id is a malformed string (cannot be encoded into a uid).');
            } else if (engine.uid !== want) {
              errors.push(eLabel + ': uid ' + describe(engine.uid) + ' does not match its identity (expected ' + describe(want) + ').');
            }
          }
          if (engine.coreInstanceId !== coreId) errors.push(eLabel + ': coreInstanceId does not match its core.');
          if (engine.tankKey !== TANK_KEY_BY_CORE[coreId]) errors.push(eLabel + ': tankKey does not match its core.');
          if (engine.memberId !== core.memberId) errors.push(eLabel + ': memberId does not match its core.');
          if (engine.memberIndex !== 0) errors.push(eLabel + ': memberIndex must be 0.');
        });
      });
    }
    return { ok: errors.length === 0, errors };
  }

  // Fail-closed ownership check for a would-be user of the runtime. `binding`
  // is { hostBodyId, runtimeGeneration, activeStackId }, all supplied by the
  // caller. A stale generation, a different host body or a different active
  // stack identity all reject.
  function validateRuntimeBinding(runtime, binding) {
    const errors = [];
    const shape = validateRuntime(runtime);
    shape.errors.forEach((e) => errors.push(e));
    if (!isObject(binding)) {
      errors.push('binding must be an object { hostBodyId, runtimeGeneration, activeStackId }.');
      return { ok: false, errors };
    }
    if (!isNonEmptyString(binding.hostBodyId)) errors.push('binding.hostBodyId must be a non-empty string.');
    if (!isPositiveSafeInteger(binding.runtimeGeneration)) {
      errors.push('binding.runtimeGeneration must be a positive safe integer (got ' + describe(binding.runtimeGeneration) + ').');
    }
    if (!isNonEmptyString(binding.activeStackId)) errors.push('binding.activeStackId must be a non-empty string.');
    if (errors.length) return { ok: false, errors };
    if (binding.hostBodyId !== runtime.hostBodyId) {
      errors.push('Host body mismatch: runtime is bound to "' + runtime.hostBodyId + '", not "' + binding.hostBodyId + '".');
    }
    if (binding.runtimeGeneration !== runtime.runtimeGeneration) {
      errors.push('Stale runtime generation: runtime is generation ' + runtime.runtimeGeneration + ', caller supplied ' + binding.runtimeGeneration + '.');
    }
    if (binding.activeStackId !== runtime.centralStackId) {
      errors.push('Active stack mismatch: runtime central stack is "' + runtime.centralStackId + '", not "' + binding.activeStackId + '".');
    }
    return { ok: errors.length === 0, errors };
  }

  // ------------------------------------------------- shared context validation
  // Validates everything except runtimeGeneration/fuel and runs the Phase 1B.4
  // model once. Returns the verified pieces or null (errors filled in).
  function prepareContext(input, errors) {
    if (!isObject(input)) { errors.push('Input must be an object.'); return null; }
    const deps = resolveDeps(input.deps, errors);
    const { assembly, fleet, stacks, activeStack, activeStackId, simStackMembers, hostBody } = input;

    if (!isObject(assembly)) errors.push('assembly must be an object.');
    else if (!isNonEmptyString(assembly.id)) errors.push('assembly.id must be a non-empty string.');
    if (!Array.isArray(fleet)) errors.push('fleet must be an explicit array.');
    if (!Array.isArray(stacks)) errors.push('stacks must be an explicit array.');
    if (!isNonEmptyString(activeStackId)) errors.push('activeStackId must be a non-empty string.');
    if (!isObject(activeStack)) errors.push('activeStack must be the exact active stack object.');
    if (!isObject(hostBody)) errors.push('hostBody must be an object { id, members, engines }.');
    else {
      if (!isNonEmptyString(hostBody.id)) errors.push('hostBody.id must be a non-empty string.');
      if (!Array.isArray(hostBody.engines)) errors.push('hostBody.engines must be the existing central engine array.');
    }
    if (errors.length) return null;

    // --- central stack identity: id AND exact record AND ordered membership ---
    if (assembly.centralStackId !== activeStackId) {
      errors.push('assembly.centralStackId "' + assembly.centralStackId + '" does not equal the active stack id "' + activeStackId + '".');
    }
    if (activeStack.id !== activeStackId) {
      errors.push('activeStack.id "' + activeStack.id + '" does not equal activeStackId "' + activeStackId + '".');
    }
    const sameId = stacks.filter((s) => s && s.id === activeStackId);
    if (sameId.length !== 1) {
      errors.push('Expected exactly one stack record with id "' + activeStackId + '" in stacks (found ' + sameId.length + ').');
    } else if (sameId[0] !== activeStack) {
      errors.push('activeStack is not the exact stack record found in stacks for id "' + activeStackId + '".');
    }
    if (errors.length) return null;

    if (!Array.isArray(activeStack.members) || activeStack.members.length === 0 ||
        !activeStack.members.every(isNonEmptyString)) {
      errors.push('activeStack.members must be a non-empty array of member ids.');
      return null;
    }
    const stackIds = activeStack.members.slice();
    const simIds = idsOf('simStackMembers', simStackMembers, errors);
    const hostIds = idsOf('hostBody.members', hostBody.members, errors);
    if (!simIds || !hostIds) return null;
    if (!sameOrderedIds(simIds, stackIds)) {
      errors.push('simStackMembers ids [' + simIds.join(', ') + '] do not match the active stack members [' + stackIds.join(', ') + '] in order.');
    }
    if (!sameOrderedIds(hostIds, stackIds)) {
      errors.push('hostBody.members ids [' + hostIds.join(', ') + '] do not match the active stack members [' + stackIds.join(', ') + '] in order.');
    }
    const bottom = fleet.find((r) => r && r.id === stackIds[0]) || null;
    if (!bottom) errors.push('Central bottom member "' + stackIds[0] + '" was not found in the supplied fleet.');
    if (errors.length) return null;

    // --- Phase 1B.4 model: validation, packs and capacities in ONE pass --------
    let model;
    try {
      model = deps.propulsion.buildAssemblyPropulsionModel({
        assembly, fleet, stacks,
        deps: {
          validateVehicleAssembly: deps.functions.validateVehicleAssembly,
          buildEnginesForRecord: deps.functions.buildEnginesForRecord,
          memberMaxFuel: deps.functions.memberMaxFuel,
          getComponentType: deps.functions.getComponentType,
        },
      });
    } catch (err) {
      errors.push('Propulsion model threw: ' + errMsg(err));
      return null;
    }
    if (!isObject(model) || model.ok !== true || !Array.isArray(model.packs) || !Array.isArray(model.tanks)) {
      const reasons = model && Array.isArray(model.errors) ? model.errors : [];
      errors.push('Propulsion model failed.' + (reasons.length ? ' ' + reasons.join(' | ') : ''));
      return null;
    }
    const packByCore = {};
    model.packs.forEach((p) => { if (p && typeof p.coreInstanceId === 'string') packByCore[p.coreInstanceId] = p; });
    if (model.packs.length !== 3 || CORE_IDS.some((id) => !packByCore[id] || !Array.isArray(packByCore[id].engines))) {
      errors.push('Propulsion model did not return exactly the packs center, side-left, side-right.');
      return null;
    }
    const capacity = isObject(model.capacityByTankKey) ? model.capacityByTankKey : {};
    CORE_IDS.forEach((id) => {
      const c = capacity[TANK_KEY_BY_CORE[id]];
      if (!(isFiniteNumber(c) && c > 0)) errors.push('Missing or invalid capacity for tank ' + TANK_KEY_BY_CORE[id] + '.');
    });
    if (errors.length) return null;

    // --- centre binding: verify against the REAL central engines, read-only ----
    const centerPack = packByCore[CORE_CENTER];
    if (centerPack.memberId !== stackIds[0] || centerPack.memberIndex !== 0 ||
        centerPack.tankKey !== TANK_KEY_BY_CORE[CORE_CENTER]) {
      errors.push('Centre pack identity does not match the active stack bottom member.');
      return null;
    }
    const hostEngines = hostBody.engines;
    if (hostEngines.length !== centerPack.engines.length) {
      errors.push('Central engine count mismatch: host body has ' + hostEngines.length + ', expected ' + centerPack.engines.length + '.');
      return null;
    }
    const engineSlotIds = [];
    const engineUids = [];
    centerPack.engines.forEach((expected, i) => {
      const actual = hostEngines[i];
      if (!isObject(actual) || actual.id !== expected.id) {
        errors.push('Central engine slot mismatch at index ' + i + ': host has ' + describe(isObject(actual) ? actual.id : actual) + ', expected "' + expected.id + '".');
        return;
      }
      engineSlotIds.push(expected.id);
      engineUids.push(expected.uid);
    });
    if (errors.length) return null;

    return { model, packByCore, capacity, hostBody, assembly, stackIds, engineSlotIds, engineUids };
  }

  function assembleRuntime(ctx, identity, fuelKgByCore, sideEnginesByCore) {
    const cores = {};
    SIDE_CORE_IDS.forEach((coreId) => {
      const pack = ctx.packByCore[coreId];
      cores[coreId] = {
        coreInstanceId: coreId,
        slotId: SLOT_BY_SIDE_CORE[coreId],
        recordId: pack.recordId,
        memberId: pack.memberId,
        memberIndex: 0,
        tankKey: TANK_KEY_BY_CORE[coreId],
        capacityKg: ctx.capacity[TANK_KEY_BY_CORE[coreId]],
        fuelKg: fuelKgByCore[coreId],
        engines: sideEnginesByCore[coreId],
      };
    });
    return {
      schemaVersion: SCHEMA_VERSION,
      assemblyId: ctx.assembly.id,
      centralStackId: ctx.assembly.centralStackId,
      hostBodyId: ctx.hostBody.id,
      runtimeGeneration: identity.runtimeGeneration,
      layoutRevision: identity.layoutRevision,
      centerBinding: {
        coreInstanceId: CORE_CENTER,
        memberId: ctx.stackIds[0],
        memberIndex: 0,
        tankKey: TANK_KEY_BY_CORE[CORE_CENTER],
        engineSlotIds: ctx.engineSlotIds.slice(),
        engineUids: ctx.engineUids.slice(),
      },
      cores,
    };
  }

  // ----------------------------------------------------------------- building
  // input = {
  //   assembly, fleet, stacks,              // explicit data
  //   activeStack, activeStackId,           // exact active stack object + its id
  //   simStackMembers,                      // SIM_STACK_MEMBERS-equivalent records
  //   hostBody: { id, members, engines },   // existing central body identity/arrays
  //   runtimeGeneration,                    // positive safe integer, caller-owned
  //   sideFuelKg: { 'side-left:0': kg, 'side-right:0': kg },
  //   deps: { validateVehicleAssembly, buildEnginesForRecord, memberMaxFuel,
  //           getComponentType, assemblyPropulsion },
  // }
  // Returns { ok:true, errors:[], runtime } or { ok:false, errors, runtime:null }.
  function buildAssemblyRuntime(input) {
    const errors = [];
    try {
      if (isObject(input) && !isPositiveSafeInteger(input.runtimeGeneration)) {
        errors.push('runtimeGeneration must be a positive safe integer (got ' + describe(input.runtimeGeneration) + ').');
      }
      // Fuel shape is checked before the heavy work; capacity is checked after.
      let fuelInput = null;
      if (isObject(input)) {
        fuelInput = input.sideFuelKg;
        if (!isObject(fuelInput)) {
          errors.push('sideFuelKg must be an object with exactly "side-left:0" and "side-right:0" (kilograms).');
          fuelInput = null;
        } else {
          Object.keys(fuelInput).forEach((k) => {
            if (!hasOwn(CORE_BY_SIDE_TANK_KEY, k)) errors.push('sideFuelKg contains an unexpected key: ' + JSON.stringify(k) + '.');
          });
          SIDE_TANK_KEYS.forEach((k) => {
            if (!hasOwn(fuelInput, k)) errors.push('sideFuelKg is missing an explicit value for "' + k + '".');
          });
        }
      }
      if (errors.length) return buildFailure(errors);
      const ctx = prepareContext(input, errors);
      if (!ctx || errors.length) return buildFailure(errors);

      const fuelKgByCore = {};
      SIDE_TANK_KEYS.forEach((k) => {
        const v = fuelInput[k];
        const cap = ctx.capacity[k];
        if (!isFiniteNumber(v)) errors.push('Fuel for ' + k + ' must be a finite number of kilograms (got ' + describe(v) + ').');
        else if (v < 0) errors.push('Fuel for ' + k + ' must be >= 0 kg (got ' + v + ').');
        else if (v > cap) errors.push('Fuel for ' + k + ' exceeds capacity (' + v + ' kg > ' + cap + ' kg).');
        else fuelKgByCore[CORE_BY_SIDE_TANK_KEY[k]] = v;
      });
      if (errors.length) return buildFailure(errors);

      const sideEngines = {};
      SIDE_CORE_IDS.forEach((coreId) => { sideEngines[coreId] = ctx.packByCore[coreId].engines; });
      const runtime = assembleRuntime(
        ctx,
        { runtimeGeneration: input.runtimeGeneration, layoutRevision: INITIAL_LAYOUT_REVISION },
        fuelKgByCore,
        sideEngines
      );
      const check = validateRuntime(runtime);
      if (!check.ok) return buildFailure(check.errors);
      return { ok: true, errors: [], runtime };
    } catch (err) {
      return buildFailure(errors.concat('Runtime build threw: ' + errMsg(err)));
    }
  }

  // ---------------------------------------------------------------- rebuilding
  // Structural rebuild: re-runs the full Phase 1B.4 model + central checks
  // against the supplied (possibly changed) design data, then reconciles the
  // side engines against the EXISTING runtime by uid and carries each side
  // core's current fuelKg over. The existing runtime is only read.
  //
  // input = same as buildAssemblyRuntime(), except `runtime` (the existing
  // runtime) replaces `sideFuelKg`. `runtimeGeneration` must equal the existing
  // runtime's generation (stale callers fail closed) and is NOT advanced: only
  // the owner may replace/reactivate a whole runtime. layoutRevision advances.
  // Returns { ok, errors, runtime, reconciliation } (runtime null on failure).
  function rebuildAssemblyRuntime(input) {
    const errors = [];
    const fail = () => ({ ok: false, errors: errors.slice(), runtime: null, reconciliation: null });
    try {
      if (!isObject(input)) { errors.push('Input must be an object.'); return fail(); }
      const existing = input.runtime;
      const binding = validateRuntimeBinding(existing, {
        hostBodyId: isObject(input.hostBody) ? input.hostBody.id : undefined,
        runtimeGeneration: input.runtimeGeneration,
        activeStackId: input.activeStackId,
      });
      if (!binding.ok) { binding.errors.forEach((e) => errors.push(e)); return fail(); }
      if (!isObject(input.assembly) || input.assembly.id !== existing.assemblyId) {
        errors.push('assembly.id does not match the runtime assemblyId "' + existing.assemblyId + '".');
        return fail();
      }
      if (!Number.isSafeInteger(existing.layoutRevision + 1)) {
        errors.push('layoutRevision cannot be advanced safely.');
        return fail();
      }

      const ctx = prepareContext(input, errors);
      if (!ctx || errors.length) return fail();

      const fuelKgByCore = {};
      const sideEngines = {};
      const reconciliation = {};
      SIDE_CORE_IDS.forEach((coreId) => {
        const old = existing.cores[coreId];
        const tankKey = TANK_KEY_BY_CORE[coreId];
        const cap = ctx.capacity[tankKey];
        // Existing fuel must still fit. Never clamp, never redistribute.
        if (old.fuelKg > cap) {
          errors.push(coreId + ': existing fuel ' + old.fuelKg + ' kg exceeds the newly resolved capacity ' + cap + ' kg; rebuild rejected (no clamping).');
        } else {
          fuelKgByCore[coreId] = old.fuelKg;
        }
        const rec = reconcileSideCoreEngines({ oldEngines: old.engines, newEngines: ctx.packByCore[coreId].engines });
        if (!rec.ok) {
          rec.errors.forEach((e) => errors.push(coreId + ': ' + e));
          return;
        }
        sideEngines[coreId] = rec.engines;
        reconciliation[coreId] = {
          preservedUids: rec.preservedUids, newUids: rec.newUids, droppedUids: rec.droppedUids,
        };
      });
      if (errors.length) return fail();

      const runtime = assembleRuntime(
        ctx,
        { runtimeGeneration: existing.runtimeGeneration, layoutRevision: existing.layoutRevision + 1 },
        fuelKgByCore,
        sideEngines
      );
      const check = validateRuntime(runtime);
      if (!check.ok) { check.errors.forEach((e) => errors.push(e)); return fail(); }
      return { ok: true, errors: [], runtime, reconciliation };
    } catch (err) {
      errors.push('Runtime rebuild threw: ' + errMsg(err));
      return fail();
    }
  }

  root.AssemblyRuntime = Object.freeze({
    PHASE: '1B.5a',
    SCHEMA_VERSION,
    INITIAL_LAYOUT_REVISION,
    CORE_IDS,
    SIDE_CORE_IDS,
    TANK_KEY_BY_CORE,
    PRESERVED_ENGINE_STATE_FIELDS,
    buildAssemblyRuntime,
    rebuildAssemblyRuntime,
    reconcileSideCoreEngines,
    validateRuntime,
    validateRuntimeBinding,
  });
})(globalThis);
