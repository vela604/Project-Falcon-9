// ============================================================================
// assemblyStateBuffer.js - Falcon Heavy Phase 1B.5b: variable-shape assembly
// HOT-STATE CODEC (standalone; no live integration).
//
// NOT flight-ready. This module is not loaded by any page and is not wired to
// the physics worker, the transfer path, state.bodies, the renderer or any
// command path. It is a pure encode/validate/decode codec for the per-tick
// "hot" state of the three cores of an assembly runtime (Phase 1B.5a). The
// legacy fixed-layout Falcon 9 codec (stateBuffer.js) is a separate file and
// is neither used nor changed by this one.
//
// The only global effect of loading this file is defining the frozen
// globalThis.AssemblyStateBuffer. Every function is deterministic and has no
// side effect other than writing into the packet buffer (encode) or into the
// supplied engine/fuel objects (decode). No storage, DOM, worker API, clock,
// randomness, global configuration object, physics global or implicit
// "selected assembly" is touched. The one external function this codec needs,
// the Phase 1B.5a runtime validator, is INJECTED via deps.validateRuntime and
// is checked with `typeof === 'function'` on that object ONLY. It is never
// looked up on a global; a missing or failing validator fails closed.
//
// ---------------------------------------------------------------------------
// OWNERSHIP
//   centre core  The centre core is still the existing central body. The
//                runtime only holds a non-owning centerBinding (ordered
//                engineSlotIds + engineUids). Every call therefore receives the
//                real central engine array as `centerEngines`; its identity and
//                order are verified against centerBinding (count, ordered slot
//                ids, engine.id === slot id). The centre fuel quantity is
//                supplied by the caller as `centerFuelKg` (encode) and RETURNED
//                by decode; this codec never touches a body object.
//   side cores   runtime.cores['side-left'] / ['side-right'] own their engine
//                arrays and fuelKg. Both are read on encode and written in place
//                on decode. Engine objects and arrays are never replaced.
//
// HOT FIELDS (HOT_ENGINE_FIELDS, the same four the legacy hot buffer carries)
//   0 massFlowRate        kg/s
//   1 currentF            force
//   2 gimbalDeg           deg
//   3 gimbalRateActDegS   deg/s
//   Everything else (targetMassFlowRate, targetGimbalDeg, targetGimbalRateDegS,
//   targetGimbalAccelDegS2, ...) is cold structural/command state and is never
//   read, written or validated here.
//
// BUFFER FORMAT: one Float64Array, allocated once, at layout creation, to the
// exact length  HEADER_FLOATS + FLOATS_PER_ENGINE * totalEngineCount.
//
//   Header (HEADER_FLOATS = 13)
//     [ 0] magic            0x46483542 (1179137346, ASCII "FH5B")
//     [ 1] schemaVersion    codec SCHEMA_VERSION
//     [ 2] runtimeGeneration
//     [ 3] layoutRevision
//     [ 4] coreCount        always 3 (center, side-left, side-right)
//     [ 5] centerEngineCount
//     [ 6] leftEngineCount
//     [ 7] rightEngineCount
//     [ 8] centerFuelKg
//     [ 9] leftFuelKg
//     [10] rightFuelKg
//     [11] totalEngineCount (= [5] + [6] + [7])
//     [12] layoutHash       32-bit FNV-1a of layoutSignature, an integrity aid
//                           only; the full signature string in the packet
//                           metadata is the authoritative identity.
//   Payload (starts at index HEADER_FLOATS)
//     centre engines (array order), then left engines, then right engines.
//     Engine k of a core starts at  coreOffset + k * FLOATS_PER_ENGINE  with
//     coreOffset(center) = HEADER_FLOATS,
//     coreOffset(left)   = HEADER_FLOATS + 4 * centerCount,
//     coreOffset(right)  = HEADER_FLOATS + 4 * (centerCount + leftCount).
//     Each engine is 4 Float64 values in HOT_ENGINE_FIELDS order.
//
//   A freshly created buffer has a valid header and NaN in all fuel and payload
//   slots, so decoding a buffer that was never encoded fails closed.
//
// PACKET (frozen descriptor; the buffer contents are the mutable part)
//   { schemaVersion, runtimeGeneration, layoutRevision, layoutSignature,
//     engineCounts: { center, 'side-left', 'side-right' },
//     payloadOffsets: { center, 'side-left', 'side-right' },
//     floatLength, byteLength, buffer }
//
// STALE-PACKET PROTECTION: a packet is accepted only if generation, revision,
// layout signature, per-core counts, payload offsets, float length, byte
// length, buffer type/offset/length and every header value all match the
// CURRENT runtime layout. The signature is a canonical JSON array of the full
// ordered identity (see buildSignature), so two layouts with identical counts
// but different ordered UIDs have different signatures and cannot be mixed up.
//
// NUMERICAL SAFETY: nothing is clamped, rounded or truncated. Every value is
// validated BEFORE any write; any failure returns { ok: false, errors } and
// leaves the buffer (encode) or every engine/fuel target (decode) untouched.
// ============================================================================
(function (root) {
  'use strict';

  const PHASE = '1B.5b';
  const SCHEMA_VERSION = 1;
  const MAGIC = 0x46483542;

  const HOT_ENGINE_FIELDS = Object.freeze([
    'massFlowRate',
    'currentF',
    'gimbalDeg',
    'gimbalRateActDegS',
  ]);
  const FLOATS_PER_ENGINE = HOT_ENGINE_FIELDS.length;

  const H_MAGIC = 0;
  const H_SCHEMA = 1;
  const H_GENERATION = 2;
  const H_REVISION = 3;
  const H_CORE_COUNT = 4;
  const H_COUNT_CENTER = 5;
  const H_COUNT_LEFT = 6;
  const H_COUNT_RIGHT = 7;
  const H_FUEL_CENTER = 8;
  const H_FUEL_LEFT = 9;
  const H_FUEL_RIGHT = 10;
  const H_TOTAL_ENGINES = 11;
  const H_LAYOUT_HASH = 12;
  const HEADER_FLOATS = 13;

  const CORE_CENTER = 'center';
  const CORE_LEFT = 'side-left';
  const CORE_RIGHT = 'side-right';
  const CORE_ORDER = Object.freeze([CORE_CENTER, CORE_LEFT, CORE_RIGHT]);
  const SIDE_ORDER = Object.freeze([CORE_LEFT, CORE_RIGHT]);
  const H_COUNT_BY_CORE = Object.freeze({
    [CORE_CENTER]: H_COUNT_CENTER, [CORE_LEFT]: H_COUNT_LEFT, [CORE_RIGHT]: H_COUNT_RIGHT,
  });
  const H_FUEL_BY_CORE = Object.freeze({
    [CORE_CENTER]: H_FUEL_CENTER, [CORE_LEFT]: H_FUEL_LEFT, [CORE_RIGHT]: H_FUEL_RIGHT,
  });

  // Allocation guard only (not an engine-count limit): 2^24 floats = 128 MiB,
  // i.e. more than four million engines.
  const MAX_FLOAT_LENGTH = 16777216;
  const MAX_REPORTED_ERRORS = 64;

  // ------------------------------------------------------------------ helpers
  function isObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
  function isNonEmptyString(v) { return typeof v === 'string' && v.trim().length > 0; }
  function isFiniteNumber(v) { return typeof v === 'number' && Number.isFinite(v); }
  function isPositiveSafeInteger(v) { return typeof v === 'number' && Number.isSafeInteger(v) && v > 0; }
  function isCount(v) { return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0; }
  function describe(v) {
    if (typeof v === 'number') return String(v);
    if (typeof v === 'string') return JSON.stringify(v);
    if (Array.isArray(v)) return 'array';
    return v === null ? 'null' : typeof v;
  }
  function errMsg(err) { return err && err.message ? err.message : String(err); }

  // Collects errors; caps the list so a huge broken layout cannot flood output.
  function makeSink() {
    const list = [];
    let dropped = 0;
    return {
      add(message) { if (list.length < MAX_REPORTED_ERRORS) list.push(message); else dropped += 1; },
      get count() { return list.length + dropped; },
      result() {
        const out = list.slice();
        if (dropped > 0) out.push('... and ' + dropped + ' more error(s) suppressed.');
        return out;
      },
    };
  }

  // Cross-realm-safe Float64Array test (no `instanceof`, no global lookup).
  function isFloat64Array(v) {
    return v !== null && typeof v === 'object' && ArrayBuffer.isView(v) &&
      Object.prototype.toString.call(v) === '[object Float64Array]' &&
      v.BYTES_PER_ELEMENT === 8;
  }

  function fnv1a32(text) {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h >>> 0;
  }

  // Own, plain data property only: getters/setters are not trusted.
  function readOwnData(obj, key) {
    const d = Object.getOwnPropertyDescriptor(obj, key);
    if (!d) return { state: 'missing' };
    if (!('value' in d)) return { state: 'accessor' };
    return { state: 'ok', value: d.value };
  }

  // ------------------------------------------------------ layout resolution
  // Canonical identity: a fixed-order JSON array. Every element is a string,
  // number or array of strings, so JSON quoting makes the encoding unambiguous
  // (no delimiter concatenation, no collisions between e.g. ["a|b","c"] and
  // ["a","b|c"]).
  function buildSignature(runtime, cb, sides) {
    return JSON.stringify([
      'AssemblyStateBuffer', PHASE, SCHEMA_VERSION,
      runtime.schemaVersion,
      runtime.assemblyId, runtime.centralStackId, runtime.hostBodyId,
      runtime.runtimeGeneration, runtime.layoutRevision,
      [cb.coreInstanceId, cb.memberId, cb.memberIndex, cb.tankKey,
        cb.engineSlotIds.slice(), cb.engineUids.slice()],
      sides.map((s) => [
        s.coreInstanceId, s.slotId, s.recordId, s.memberId, s.memberIndex, s.tankKey,
        s.engines.map((e) => e.uid),
        s.engines.map((e) => e.id),
      ]),
    ]);
  }

  function stringList(label, list, sink) {
    if (!Array.isArray(list) || list.length === 0) {
      sink.add(label + ' must be a non-empty array.');
      return false;
    }
    return true;
  }

  // Resolves and verifies everything the codec needs. Returns a layout object
  // or null (errors reported to `sink`). Reads only; never mutates its inputs.
  function resolveLayout(runtime, centerEngines, deps, sink) {
    if (!isObject(deps)) { sink.add('deps must be an object of injected dependencies.'); return null; }
    if (typeof deps.validateRuntime !== 'function') {
      sink.add('Required injected dependency "validateRuntime" is missing or not a function (no global fallback is used).');
      return null;
    }
    if (!isObject(runtime)) { sink.add('runtime must be an assembly runtime object.'); return null; }

    let verdict;
    try {
      verdict = deps.validateRuntime(runtime);
    } catch (err) {
      sink.add('validateRuntime threw: ' + errMsg(err));
      return null;
    }
    if (!isObject(verdict) || typeof verdict.ok !== 'boolean') {
      sink.add('validateRuntime returned a malformed result (expected { ok, errors }).');
      return null;
    }
    if (verdict.ok !== true) {
      const reasons = Array.isArray(verdict.errors) ? verdict.errors : [];
      sink.add('Runtime validation failed.' + (reasons.length ? ' ' + reasons.map(String).join(' | ') : ''));
      return null;
    }

    // Defensive structural extraction (the validator is injected, so the codec
    // re-checks exactly what it relies on).
    const before = sink.count;
    ['assemblyId', 'centralStackId', 'hostBodyId'].forEach((k) => {
      if (!isNonEmptyString(runtime[k])) sink.add('runtime.' + k + ' must be a non-empty string.');
    });
    if (!isPositiveSafeInteger(runtime.runtimeGeneration)) {
      sink.add('runtime.runtimeGeneration must be a positive safe integer (got ' + describe(runtime.runtimeGeneration) + ').');
    }
    if (!isPositiveSafeInteger(runtime.layoutRevision)) {
      sink.add('runtime.layoutRevision must be a positive safe integer (got ' + describe(runtime.layoutRevision) + ').');
    }
    const cb = runtime.centerBinding;
    if (!isObject(cb)) { sink.add('runtime.centerBinding must be an object.'); return null; }
    const cores = runtime.cores;
    if (!isObject(cores)) { sink.add('runtime.cores must be an object.'); return null; }
    if (sink.count > before) return null;

    const slotOk = stringList('centerBinding.engineSlotIds', cb.engineSlotIds, sink);
    const uidOk = stringList('centerBinding.engineUids', cb.engineUids, sink);
    if (slotOk && uidOk && cb.engineSlotIds.length !== cb.engineUids.length) {
      sink.add('centerBinding.engineSlotIds and engineUids must have the same length.');
    }
    const sideCores = {};
    let totalEngines = 0;
    let lengthsOk = slotOk && uidOk;
    SIDE_ORDER.forEach((id) => {
      const core = cores[id];
      if (!isObject(core)) { sink.add('runtime.cores["' + id + '"] must be an object.'); lengthsOk = false; return; }
      if (!stringList(id + '.engines', core.engines, sink)) { lengthsOk = false; return; }
      sideCores[id] = core;
    });
    if (sink.count > before || !lengthsOk) return null;

    // Counts are known before any element is touched, so an absurd layout is
    // rejected without iterating it.
    const counts = {
      [CORE_CENTER]: cb.engineSlotIds.length,
      [CORE_LEFT]: sideCores[CORE_LEFT].engines.length,
      [CORE_RIGHT]: sideCores[CORE_RIGHT].engines.length,
    };
    CORE_ORDER.forEach((id) => { totalEngines += counts[id]; });
    const floatLength = HEADER_FLOATS + FLOATS_PER_ENGINE * totalEngines;
    if (!Number.isSafeInteger(totalEngines) || !Number.isSafeInteger(floatLength) ||
        floatLength > MAX_FLOAT_LENGTH) {
      sink.add('Layout needs ' + floatLength + ' floats for ' + totalEngines +
        ' engines, which exceeds the safe allocation limit of ' + MAX_FLOAT_LENGTH + ' floats.');
      return null;
    }

    // Centre binding strings + uid uniqueness across all three cores.
    const uidSeen = new Set();
    function claimUid(uid, where) {
      if (!isNonEmptyString(uid) || uid === '__proto__') { sink.add(where + ' has no valid uid.'); return; }
      if (uidSeen.has(uid)) sink.add('Duplicate engine uid: ' + uid);
      uidSeen.add(uid);
    }
    cb.engineSlotIds.forEach((s, i) => {
      if (!isNonEmptyString(s)) sink.add('centerBinding.engineSlotIds[' + i + '] must be a non-empty string.');
    });
    cb.engineUids.forEach((u, i) => claimUid(u, 'centerBinding.engineUids[' + i + ']'));
    ['coreInstanceId', 'memberId', 'tankKey'].forEach((k) => {
      if (!isNonEmptyString(cb[k])) sink.add('centerBinding.' + k + ' must be a non-empty string.');
    });
    if (!isCount(cb.memberIndex)) sink.add('centerBinding.memberIndex must be a non-negative safe integer.');

    // Side cores: identity strings, engine objects, uids, ids.
    const objectSeen = new Set();
    SIDE_ORDER.forEach((id) => {
      const core = sideCores[id];
      ['coreInstanceId', 'slotId', 'recordId', 'memberId', 'tankKey'].forEach((k) => {
        if (!isNonEmptyString(core[k])) sink.add(id + ': ' + k + ' must be a non-empty string.');
      });
      if (!isCount(core.memberIndex)) sink.add(id + ': memberIndex must be a non-negative safe integer.');
      core.engines.forEach((engine, i) => {
        const label = id + ' engine #' + i;
        if (!isObject(engine)) { sink.add(label + ' is not an object.'); return; }
        if (objectSeen.has(engine)) sink.add(label + ' object is shared with another engine slot.');
        objectSeen.add(engine);
        claimUid(engine.uid, label);
        if (!isNonEmptyString(engine.id)) sink.add(label + ' has no valid id (slot id).');
      });
    });
    if (sink.count > before) return null;

    // Centre engine array: exact count, exact ordered slot ids, distinct objects.
    if (!Array.isArray(centerEngines)) {
      sink.add('centerEngines must be the existing central engine array.');
      return null;
    }
    if (centerEngines.length !== counts[CORE_CENTER]) {
      sink.add('Central engine count mismatch: centerEngines has ' + centerEngines.length +
        ', centerBinding expects ' + counts[CORE_CENTER] + '.');
      return null;
    }
    centerEngines.forEach((engine, i) => {
      const label = 'center engine #' + i;
      if (!isObject(engine)) { sink.add(label + ' is not an object.'); return; }
      if (engine.id !== cb.engineSlotIds[i]) {
        sink.add('Central engine slot mismatch at index ' + i + ': centerEngines has ' +
          describe(engine.id) + ', centerBinding expects ' + describe(cb.engineSlotIds[i]) + '.');
      }
      if (objectSeen.has(engine)) sink.add(label + ' object is shared with another engine slot.');
      objectSeen.add(engine);
    });
    if (sink.count > before) return null;

    const sidesInOrder = SIDE_ORDER.map((id) => sideCores[id]);
    const signature = buildSignature(runtime, cb, sidesInOrder);
    const offsets = {
      [CORE_CENTER]: HEADER_FLOATS,
      [CORE_LEFT]: HEADER_FLOATS + FLOATS_PER_ENGINE * counts[CORE_CENTER],
      [CORE_RIGHT]: HEADER_FLOATS + FLOATS_PER_ENGINE * (counts[CORE_CENTER] + counts[CORE_LEFT]),
    };
    return {
      runtime,
      generation: runtime.runtimeGeneration,
      revision: runtime.layoutRevision,
      signature,
      hash: fnv1a32(signature),
      counts,
      offsets,
      total: totalEngines,
      floatLength,
      byteLength: floatLength * 8,
      sideCores,
      enginesByCore: {
        [CORE_CENTER]: centerEngines,
        [CORE_LEFT]: sideCores[CORE_LEFT].engines,
        [CORE_RIGHT]: sideCores[CORE_RIGHT].engines,
      },
    };
  }

  function resolveInput(input, sink, needFuel) {
    if (!isObject(input)) { sink.add('Options must be an object { runtime, centerEngines, deps' + (needFuel ? ', centerFuelKg' : '') + ' }.'); return null; }
    return resolveLayout(input.runtime, input.centerEngines, input.deps, sink);
  }

  // ------------------------------------------------------ packet validation
  function sameCounts(a, b) {
    return isObject(a) && Object.keys(a).sort().join(',') === CORE_ORDER.slice().sort().join(',') &&
      CORE_ORDER.every((id) => a[id] === b[id]);
  }

  // Identity/metadata/header checks only. Returns the buffer or null.
  function checkPacketIdentity(packet, layout, sink) {
    if (!isObject(packet)) { sink.add('packet must be an object.'); return null; }
    const before = sink.count;
    if (packet.schemaVersion !== SCHEMA_VERSION) {
      sink.add('Unsupported packet schemaVersion ' + describe(packet.schemaVersion) + ' (codec is ' + SCHEMA_VERSION + ').');
    }
    if (packet.runtimeGeneration !== layout.generation) {
      sink.add('Stale packet: runtimeGeneration ' + describe(packet.runtimeGeneration) + ' does not match the runtime (' + layout.generation + ').');
    }
    if (packet.layoutRevision !== layout.revision) {
      sink.add('Stale packet: layoutRevision ' + describe(packet.layoutRevision) + ' does not match the runtime (' + layout.revision + ').');
    }
    if (packet.layoutSignature !== layout.signature) {
      sink.add('Stale packet: layoutSignature does not match the current ordered runtime layout (engine identities or core identities changed).');
    }
    if (!sameCounts(packet.engineCounts, layout.counts)) {
      sink.add('Packet engineCounts do not match the runtime (expected center=' + layout.counts[CORE_CENTER] +
        ', side-left=' + layout.counts[CORE_LEFT] + ', side-right=' + layout.counts[CORE_RIGHT] + ').');
    }
    if (!sameCounts(packet.payloadOffsets, layout.offsets)) {
      sink.add('Packet payloadOffsets do not match the runtime layout.');
    }
    if (packet.floatLength !== layout.floatLength) {
      sink.add('Packet floatLength ' + describe(packet.floatLength) + ' does not match the required ' + layout.floatLength + '.');
    }
    if (packet.byteLength !== layout.byteLength) {
      sink.add('Packet byteLength ' + describe(packet.byteLength) + ' does not match the required ' + layout.byteLength + '.');
    }
    const buf = packet.buffer;
    if (!isFloat64Array(buf)) {
      sink.add('Packet buffer must be a Float64Array (got ' + Object.prototype.toString.call(buf) + ').');
      return null;
    }
    if (buf.length === 0 || buf.buffer.byteLength === 0) {
      sink.add('Packet buffer is empty or detached.');
      return null;
    }
    if (buf.length !== layout.floatLength) {
      sink.add('Packet buffer has ' + buf.length + ' floats; the current layout requires exactly ' + layout.floatLength + '.');
    }
    if (buf.byteLength !== layout.byteLength) {
      sink.add('Packet buffer has ' + buf.byteLength + ' bytes; the current layout requires exactly ' + layout.byteLength + '.');
    }
    if (buf.byteOffset !== 0 || buf.buffer.byteLength !== buf.byteLength) {
      sink.add('Packet buffer must be a whole-ArrayBuffer view (byteOffset 0, no extra bytes).');
    }
    if (sink.count > before) return null;

    const want = [
      [H_MAGIC, MAGIC, 'magic'], [H_SCHEMA, SCHEMA_VERSION, 'schemaVersion'],
      [H_GENERATION, layout.generation, 'runtimeGeneration'], [H_REVISION, layout.revision, 'layoutRevision'],
      [H_CORE_COUNT, CORE_ORDER.length, 'coreCount'],
      [H_COUNT_CENTER, layout.counts[CORE_CENTER], 'centerEngineCount'],
      [H_COUNT_LEFT, layout.counts[CORE_LEFT], 'leftEngineCount'],
      [H_COUNT_RIGHT, layout.counts[CORE_RIGHT], 'rightEngineCount'],
      [H_TOTAL_ENGINES, layout.total, 'totalEngineCount'],
      [H_LAYOUT_HASH, layout.hash, 'layoutHash'],
    ];
    want.forEach(([index, expected, name]) => {
      if (buf[index] !== expected) {
        sink.add('Header [' + index + '] ' + name + ' is ' + buf[index] + ', expected ' + expected + '.');
      }
    });
    return sink.count > before ? null : buf;
  }

  // ----------------------------------------------------- value validation
  // `v` holds the four hot values in HOT_ENGINE_FIELDS order. Two engine
  // attributes are MANDATORY and never defaulted: maxMassFlowRate (finite
  // number >= 0) and gimbal (an explicit boolean). A missing or malformed
  // value is an error, not an implicit "fixed engine" or "no limit".
  function checkEngineHot(engine, v, label, sink) {
    const maxMf = engine.maxMassFlowRate;
    const maxOk = isFiniteNumber(maxMf) && maxMf >= 0;
    if (!maxOk) {
      sink.add(label + ': maxMassFlowRate must be a finite number >= 0 (got ' + describe(maxMf) + ').');
    }
    const gimbalFlag = engine.gimbal;
    const gimbalOk = typeof gimbalFlag === 'boolean';
    if (!gimbalOk) {
      sink.add(label + ': gimbal must be an explicit boolean (got ' + describe(gimbalFlag) + ').');
    }
    let numeric = true;
    for (let i = 0; i < FLOATS_PER_ENGINE; i += 1) {
      if (!isFiniteNumber(v[i])) {
        sink.add(label + ': ' + HOT_ENGINE_FIELDS[i] + ' must be a finite number (got ' + describe(v[i]) + ').');
        numeric = false;
      }
    }
    if (!numeric) return;
    const mf = v[0]; const cf = v[1]; const gd = v[2]; const gr = v[3];
    if (mf < 0) sink.add(label + ': massFlowRate must be >= 0 (got ' + mf + ').');
    if (maxOk && mf > maxMf) {
      sink.add(label + ': massFlowRate ' + mf + ' exceeds maxMassFlowRate ' + maxMf + '.');
    }
    if (cf < 0) sink.add(label + ': currentF must be >= 0 (got ' + cf + ').');
    if (!gimbalOk) return;
    if (gimbalFlag === true) {
      const limit = engine.gimbalMaxDeg;
      if (!(isFiniteNumber(limit) && limit >= 0)) {
        sink.add(label + ': engine is gimballed but gimbalMaxDeg is not a finite number >= 0 (got ' + describe(limit) + '); gimbal state cannot be validated.');
      } else if (Math.abs(gd) > limit) {
        sink.add(label + ': gimbalDeg ' + gd + ' exceeds gimbalMaxDeg ' + limit + '.');
      }
    } else {
      if (gd !== 0) sink.add(label + ': fixed (non-gimballed) engine has non-neutral gimbalDeg (' + gd + ').');
      if (gr !== 0) sink.add(label + ': fixed (non-gimballed) engine has non-neutral gimbalRateActDegS (' + gr + ').');
    }
  }

  function checkCenterFuel(value, sink) {
    if (!isFiniteNumber(value)) {
      sink.add('centerFuelKg must be a finite number of kilograms (got ' + describe(value) + ').');
    } else if (value < 0) {
      sink.add('centerFuelKg must be >= 0 kg (got ' + value + ').');
    }
  }

  // Side fuel against the runtime-owned capacity. `kg` is whatever value is
  // being validated (the runtime's current fuelKg on encode, the packet's on
  // decode).
  function checkSideFuel(core, id, kg, sink) {
    if (!isFiniteNumber(kg)) {
      sink.add(id + ': fuelKg must be a finite number of kilograms (got ' + describe(kg) + ').');
      return;
    }
    if (kg < 0) sink.add(id + ': fuelKg must be >= 0 kg (got ' + kg + ').');
    if (!(isFiniteNumber(core.capacityKg) && core.capacityKg > 0)) {
      sink.add(id + ': capacityKg must be a finite number > 0 to validate fuel (got ' + describe(core.capacityKg) + ').');
    } else if (kg > core.capacityKg) {
      sink.add(id + ': fuelKg ' + kg + ' exceeds capacityKg ' + core.capacityKg + '.');
    }
  }

  // Reads the four hot fields of an engine as own data properties.
  function readEngineHot(engine, label, sink) {
    const v = [0, 0, 0, 0];
    for (let i = 0; i < FLOATS_PER_ENGINE; i += 1) {
      const r = readOwnData(engine, HOT_ENGINE_FIELDS[i]);
      if (r.state === 'missing') { sink.add(label + ': ' + HOT_ENGINE_FIELDS[i] + ' is missing.'); v[i] = NaN; }
      else if (r.state === 'accessor') { sink.add(label + ': ' + HOT_ENGINE_FIELDS[i] + ' must be a plain data property, not an accessor.'); v[i] = NaN; }
      else v[i] = r.value;
    }
    return v;
  }

  function engineLabel(id, i) { return id + ' engine #' + i; }

  // Decode-time check that a target can be written without throwing.
  function checkWritable(obj, key, label, sink) {
    const d = Object.getOwnPropertyDescriptor(obj, key);
    if (d) {
      if (!('value' in d)) sink.add(label + ': ' + key + ' is an accessor property; decode requires a plain writable data property.');
      else if (!d.writable) sink.add(label + ': ' + key + ' is not writable.');
    } else if (!Object.isExtensible(obj)) {
      sink.add(label + ': ' + key + ' cannot be added (object is not extensible).');
    }
  }

  // Validates every value carried by a packet buffer (identity must already
  // have passed). Reads buffer + engine attributes only.
  function checkPayload(buf, layout, sink) {
    checkCenterFuel(buf[H_FUEL_CENTER], sink);
    SIDE_ORDER.forEach((id) => checkSideFuel(layout.sideCores[id], id, buf[H_FUEL_BY_CORE[id]], sink));
    const v = [0, 0, 0, 0];
    CORE_ORDER.forEach((id) => {
      const engines = layout.enginesByCore[id];
      const base = layout.offsets[id];
      for (let i = 0; i < engines.length; i += 1) {
        const o = base + i * FLOATS_PER_ENGINE;
        v[0] = buf[o]; v[1] = buf[o + 1]; v[2] = buf[o + 2]; v[3] = buf[o + 3];
        checkEngineHot(engines[i], v, engineLabel(id, i), sink);
      }
    });
  }

  // ------------------------------------------------------------------ public
  function failure(sink, extra) {
    return Object.assign({ ok: false, errors: sink.result() }, extra || {});
  }

  /**
   * Allocates the reusable packet/buffer for the CURRENT layout of `runtime`.
   * Returns { ok, errors, packet }; packet is null on failure. The buffer has a
   * valid header and NaN in all fuel/payload slots until the first encode.
   */
  function createAssemblyHotStateBuffer(input) {
    const sink = makeSink();
    try {
      const layout = resolveInput(input, sink, false);
      if (!layout) return failure(sink, { packet: null });
      let buffer;
      try {
        buffer = new Float64Array(layout.floatLength);
      } catch (err) {
        sink.add('Buffer allocation of ' + layout.floatLength + ' floats failed: ' + errMsg(err));
        return failure(sink, { packet: null });
      }
      if (!isFloat64Array(buffer) || buffer.length !== layout.floatLength) {
        sink.add('Buffer allocation returned an unexpected object.');
        return failure(sink, { packet: null });
      }
      buffer.fill(NaN);
      buffer[H_MAGIC] = MAGIC;
      buffer[H_SCHEMA] = SCHEMA_VERSION;
      buffer[H_GENERATION] = layout.generation;
      buffer[H_REVISION] = layout.revision;
      buffer[H_CORE_COUNT] = CORE_ORDER.length;
      buffer[H_COUNT_CENTER] = layout.counts[CORE_CENTER];
      buffer[H_COUNT_LEFT] = layout.counts[CORE_LEFT];
      buffer[H_COUNT_RIGHT] = layout.counts[CORE_RIGHT];
      buffer[H_TOTAL_ENGINES] = layout.total;
      buffer[H_LAYOUT_HASH] = layout.hash;
      const packet = Object.freeze({
        schemaVersion: SCHEMA_VERSION,
        runtimeGeneration: layout.generation,
        layoutRevision: layout.revision,
        layoutSignature: layout.signature,
        engineCounts: Object.freeze({
          [CORE_CENTER]: layout.counts[CORE_CENTER],
          [CORE_LEFT]: layout.counts[CORE_LEFT],
          [CORE_RIGHT]: layout.counts[CORE_RIGHT],
        }),
        payloadOffsets: Object.freeze({
          [CORE_CENTER]: layout.offsets[CORE_CENTER],
          [CORE_LEFT]: layout.offsets[CORE_LEFT],
          [CORE_RIGHT]: layout.offsets[CORE_RIGHT],
        }),
        floatLength: layout.floatLength,
        byteLength: layout.byteLength,
        buffer,
      });
      return { ok: true, errors: [], packet };
    } catch (err) {
      sink.add('Buffer creation threw: ' + errMsg(err));
      return failure(sink, { packet: null });
    }
  }

  /**
   * Writes the hot state into the packet's EXISTING buffer. Everything is
   * validated first; on any error the buffer is left exactly as it was.
   * input = { runtime, centerEngines, centerFuelKg, deps }.
   */
  function encodeAssemblyHotState(packet, input) {
    const sink = makeSink();
    try {
      const layout = resolveInput(input, sink, true);
      if (!layout) return failure(sink);
      const buf = checkPacketIdentity(packet, layout, sink);
      checkCenterFuel(input.centerFuelKg, sink);
      SIDE_ORDER.forEach((id) => {
        const r = readOwnData(layout.sideCores[id], 'fuelKg');
        if (r.state !== 'ok') sink.add(id + ': fuelKg is ' + (r.state === 'missing' ? 'missing' : 'an accessor') + '.');
        else checkSideFuel(layout.sideCores[id], id, r.value, sink);
      });
      CORE_ORDER.forEach((id) => {
        const engines = layout.enginesByCore[id];
        for (let i = 0; i < engines.length; i += 1) {
          const label = engineLabel(id, i);
          checkEngineHot(engines[i], readEngineHot(engines[i], label, sink), label, sink);
        }
      });
      if (sink.count > 0 || buf === null) return failure(sink);

      // ---- all validation passed: write (cannot fail from here on) ----
      buf[H_FUEL_CENTER] = input.centerFuelKg;
      buf[H_FUEL_LEFT] = layout.sideCores[CORE_LEFT].fuelKg;
      buf[H_FUEL_RIGHT] = layout.sideCores[CORE_RIGHT].fuelKg;
      CORE_ORDER.forEach((id) => {
        const engines = layout.enginesByCore[id];
        const base = layout.offsets[id];
        for (let i = 0; i < engines.length; i += 1) {
          const e = engines[i];
          const o = base + i * FLOATS_PER_ENGINE;
          buf[o] = e.massFlowRate;
          buf[o + 1] = e.currentF;
          buf[o + 2] = e.gimbalDeg;
          buf[o + 3] = e.gimbalRateActDegS;
        }
      });
      return { ok: true, errors: [], packet, floatLength: layout.floatLength };
    } catch (err) {
      sink.add('Encode threw: ' + errMsg(err));
      return failure(sink);
    }
  }

  /**
   * Full non-mutating validation of a packet against the current layout:
   * identity, header, fuel and every engine value.
   * options = { runtime, centerEngines, deps }.
   */
  function validateAssemblyHotStatePacket(packet, options) {
    const sink = makeSink();
    try {
      const layout = resolveInput(options, sink, false);
      if (!layout) return failure(sink);
      const buf = checkPacketIdentity(packet, layout, sink);
      if (buf !== null) checkPayload(buf, layout, sink);
      return sink.count > 0 ? failure(sink) : { ok: true, errors: [] };
    } catch (err) {
      sink.add('Packet validation threw: ' + errMsg(err));
      return failure(sink);
    }
  }

  /**
   * Validates the whole packet, then writes the four hot fields in place on the
   * existing centre/left/right engine objects and updates the side cores'
   * fuelKg. Returns the decoded centre fuel for the caller to apply; no body
   * object is touched. On any failure nothing at all is modified.
   * options = { runtime, centerEngines, deps }.
   */
  function decodeAssemblyHotState(packet, options) {
    const sink = makeSink();
    try {
      const layout = resolveInput(options, sink, false);
      if (!layout) return failure(sink);
      const buf = checkPacketIdentity(packet, layout, sink);
      if (buf === null) return failure(sink);
      checkPayload(buf, layout, sink);
      SIDE_ORDER.forEach((id) => checkWritable(layout.sideCores[id], 'fuelKg', id, sink));
      CORE_ORDER.forEach((id) => {
        const engines = layout.enginesByCore[id];
        for (let i = 0; i < engines.length; i += 1) {
          for (let f = 0; f < FLOATS_PER_ENGINE; f += 1) {
            checkWritable(engines[i], HOT_ENGINE_FIELDS[f], engineLabel(id, i), sink);
          }
        }
      });
      if (sink.count > 0) return failure(sink);

      // ---- everything validated and writable: apply ----
      CORE_ORDER.forEach((id) => {
        const engines = layout.enginesByCore[id];
        const base = layout.offsets[id];
        for (let i = 0; i < engines.length; i += 1) {
          const e = engines[i];
          const o = base + i * FLOATS_PER_ENGINE;
          e.massFlowRate = buf[o];
          e.currentF = buf[o + 1];
          e.gimbalDeg = buf[o + 2];
          e.gimbalRateActDegS = buf[o + 3];
        }
      });
      layout.sideCores[CORE_LEFT].fuelKg = buf[H_FUEL_LEFT];
      layout.sideCores[CORE_RIGHT].fuelKg = buf[H_FUEL_RIGHT];
      return {
        ok: true,
        errors: [],
        centerFuelKg: buf[H_FUEL_CENTER],
        sideFuelKg: { [CORE_LEFT]: buf[H_FUEL_LEFT], [CORE_RIGHT]: buf[H_FUEL_RIGHT] },
        engineCounts: {
          [CORE_CENTER]: layout.counts[CORE_CENTER],
          [CORE_LEFT]: layout.counts[CORE_LEFT],
          [CORE_RIGHT]: layout.counts[CORE_RIGHT],
        },
      };
    } catch (err) {
      sink.add('Decode threw: ' + errMsg(err));
      return failure(sink);
    }
  }

  root.AssemblyStateBuffer = Object.freeze({
    PHASE,
    SCHEMA_VERSION,
    HOT_ENGINE_FIELDS,
    HEADER_FLOATS,
    FLOATS_PER_ENGINE,
    createAssemblyHotStateBuffer,
    encodeAssemblyHotState,
    validateAssemblyHotStatePacket,
    decodeAssemblyHotState,
  });
})(globalThis);
