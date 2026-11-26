// ============================================================================
// assemblyRuntimeStateBufferV2.js — Falcon Heavy P3 attached-side hot-state codec.
//
// Standalone, pure codec. NOT wired to workers, rendering, physics, persistence,
// commands, or Fast Forward. It is deliberately separate from the frozen 1B.5b
// codec: the centre body is body-owned and is never encoded here; detached side
// cores are body-owned and are never encoded here. Only attached side cores
// (runtime-owned engine/fuel payload) participate in this packet.
//
// The runtime and its layout are validated through an injected P2 API. No P1,
// P2, application, worker, DOM, storage, clock, or physics global is consulted.
//
// Packet layout v2 (Float64Array, exact-size):
//   Header (13 floats):
//     0 magic, 1 codec schema, 2 epoch, 3 generation, 4 revision,
//     5 attached-side bit mask (left=1, right=2), 6 attached-side count,
//     7 left engine count, 8 right engine count, 9 total engine count,
//     10 left fuel kg, 11 right fuel kg, 12 FNV-1a layout hash.
//   Payload: left attached-side engines in runtime order, then right attached-
//   side engines in runtime order. Each engine is four Float64 values in
//   HOT_ENGINE_FIELDS order. Detached side counts are zero, offsets are null,
//   and their fuel header cells are NaN. No centre or detached body data exists.
//
// The full canonical P2 layout descriptor string is authoritative identity;
// the 32-bit hash is only an additional corruption check. Sequence/tick numbers
// belong to the later worker-transport phase, not this pure codec.
// ============================================================================
(function (root) {
  'use strict';

  const PHASE = 'P3';
  const SCHEMA_VERSION = 2;
  const MAGIC = 0x46483243; // ASCII "FH2C" (Falcon Heavy codec v2)
  const HEADER_FLOATS = 13;
  const FLOATS_PER_ENGINE = 4;
  const MAX_FLOAT_LENGTH = 16777216; // 128 MiB allocation guard, not a mission body/engine limit.
  const MAX_REPORTED_ERRORS = 64;

  const SIDE_CORE_IDS = Object.freeze(['side-left', 'side-right']);
  const HOT_ENGINE_FIELDS = Object.freeze([
    'massFlowRate', 'currentF', 'gimbalDeg', 'gimbalRateActDegS',
  ]);
  const HEADER = Object.freeze({
    MAGIC: 0, SCHEMA: 1, EPOCH: 2, GENERATION: 3, REVISION: 4,
    SIDE_MASK: 5, SIDE_COUNT: 6, LEFT_COUNT: 7, RIGHT_COUNT: 8,
    TOTAL_COUNT: 9, LEFT_FUEL: 10, RIGHT_FUEL: 11, LAYOUT_HASH: 12,
  });
  const SIDE_BIT = Object.freeze({ 'side-left': 1, 'side-right': 2 });
  const SIDE_COUNT_HEADER = Object.freeze({ 'side-left': HEADER.LEFT_COUNT, 'side-right': HEADER.RIGHT_COUNT });
  const SIDE_FUEL_HEADER = Object.freeze({ 'side-left': HEADER.LEFT_FUEL, 'side-right': HEADER.RIGHT_FUEL });

  function isObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
  function isFiniteNumber(value) { return typeof value === 'number' && Number.isFinite(value); }
  function isPositiveUint32(value) {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 0xFFFFFFFF;
  }
  function describe(value) {
    if (typeof value === 'number') return String(value);
    if (typeof value === 'string') return JSON.stringify(value);
    if (Array.isArray(value)) return 'array';
    if (value === null) return 'null';
    return typeof value;
  }
  function makeSink() {
    const list = [];
    let dropped = 0;
    return {
      add(code, message) {
        const entry = '[' + code + '] ' + message;
        if (list.length < MAX_REPORTED_ERRORS) list.push(entry);
        else dropped += 1;
      },
      get count() { return list.length + dropped; },
      result() {
        const out = list.slice();
        if (dropped) out.push('[E_ERRORS_TRUNCATED] ' + dropped + ' additional error(s) suppressed.');
        return out;
      },
    };
  }
  function fail(sink, extra) { return Object.assign({ ok: false, errors: sink.result() }, extra || {}); }
  function success(extra) { return Object.assign({ ok: true, errors: [] }, extra || {}); }
  function unexpected(sink, label) {
    sink.add('E_INTERNAL', (label || 'Codec operation') + ' failed while inspecting an input.');
  }

  // Cross-realm plain-object check. Access to a Proxy may throw; callers catch.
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
    return { state: 'ok', value: descriptor.value, descriptor };
  }
  function snapshotRecord(value, label, sink, requiredKeys) {
    if (!isPlainObject(value)) {
      sink.add('E_INPUT_SHAPE', label + ' must be a plain object.');
      return null;
    }
    const keys = Reflect.ownKeys(value);
    if (keys.some((key) => typeof key !== 'string')) {
      sink.add('E_INPUT_SHAPE', label + ' must not contain symbol keys.');
      return null;
    }
    const values = Object.create(null);
    keys.forEach((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !('value' in descriptor)) {
        sink.add('E_INPUT_ACCESSOR', label + '.' + key + ' must be an own data property.');
      } else {
        values[key] = descriptor.value;
      }
    });
    if (requiredKeys) {
      requiredKeys.forEach((key) => {
        if (!Object.prototype.hasOwnProperty.call(values, key)) {
          sink.add('E_INPUT_SHAPE', label + ' is missing own key "' + key + '".');
        }
      });
      keys.forEach((key) => {
        if (!requiredKeys.includes(key)) sink.add('E_INPUT_SHAPE', label + ' has unexpected key "' + key + '".');
      });
    }
    return sink.count ? null : { values, keys };
  }
  function snapshotArray(value, label, sink) {
    if (!Array.isArray(value)) {
      sink.add('E_INPUT_SHAPE', label + ' must be an array.');
      return null;
    }
    const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
    if (!lengthDescriptor || !('value' in lengthDescriptor) || !Number.isSafeInteger(lengthDescriptor.value) || lengthDescriptor.value < 0) {
      sink.add('E_INPUT_SHAPE', label + ' has an invalid length.');
      return null;
    }
    const length = lengthDescriptor.value;
    const keys = Reflect.ownKeys(value);
    if (keys.length !== length + 1 || !keys.includes('length')) {
      sink.add('E_INPUT_SHAPE', label + ' must be a dense array with no extra properties.');
      return null;
    }
    const output = [];
    for (let index = 0; index < length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || !('value' in descriptor)) {
        sink.add('E_INPUT_SHAPE', label + '[' + index + '] must be an own data element.');
      } else {
        output.push(descriptor.value);
      }
    }
    return sink.count ? null : output;
  }
  function readRequired(object, key, label, sink) {
    const result = ownData(object, key);
    if (result.state !== 'ok') {
      sink.add(result.state === 'missing' ? 'E_INPUT_SHAPE' : 'E_INPUT_ACCESSOR',
        label + '.' + key + ' is ' + result.state + '.');
      return undefined;
    }
    return result.value;
  }

  function fnv1a32(text) {
    let hash = 0x811C9DC5;
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash >>> 0;
  }
  function canonical(value, depth) {
    if (depth > 32) throw new Error('Descriptor nesting exceeds the supported depth.');
    if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') {
      if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Descriptor contains a non-finite number.');
      return value;
    }
    if (Array.isArray(value)) return value.map((entry) => canonical(entry, depth + 1));
    if (!isPlainObject(value)) throw new Error('Descriptor contains a non-plain object.');
    const keys = Reflect.ownKeys(value);
    if (keys.some((key) => typeof key !== 'string')) throw new Error('Descriptor contains symbol keys.');
    keys.sort();
    const out = {};
    keys.forEach((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !('value' in descriptor)) throw new Error('Descriptor contains an accessor.');
      Object.defineProperty(out, key, {
        value: canonical(descriptor.value, depth + 1), enumerable: true, writable: true, configurable: true,
      });
    });
    return out;
  }

  function callP2(api, method, args, sink) {
    let result;
    try { result = api[method].apply(api, args); }
    catch (error) {
      sink.add('E_RUNTIME_V2_THREW', 'P2 ' + method + ' threw (' + (error && error.message ? error.message : 'unknown error') + ').');
      return null;
    }
    if (!isObject(result) || typeof result.ok !== 'boolean' || !Array.isArray(result.errors)) {
      sink.add('E_RUNTIME_V2_RESULT', 'P2 ' + method + ' returned a malformed result envelope.');
      return null;
    }
    if (!result.ok) {
      const reasons = result.errors.slice(0, 8).map((entry) => String(entry));
      sink.add('E_RUNTIME_V2_REJECTED', 'P2 ' + method + ' rejected the runtime.' + (reasons.length ? ' ' + reasons.join(' | ') : ''));
      return null;
    }
    return result;
  }

  function resolveLayout(input, sink) {
    const inputRecord = snapshotRecord(input, 'input', sink, ['runtime', 'deps']);
    if (!inputRecord) return null;
    const runtime = inputRecord.values.runtime;
    const deps = inputRecord.values.deps;
    const depsRecord = snapshotRecord(deps, 'deps', sink, ['runtimeV2', 'identity']);
    if (!depsRecord) return null;
    const api = depsRecord.values.runtimeV2;
    const identity = depsRecord.values.identity;
    if (!isPlainObject(api)) {
      sink.add('E_DEP_MISSING', 'deps.runtimeV2 must be the frozen P2 API object.');
      return null;
    }
    if (typeof api.deriveLayoutDescriptor !== 'function') {
      sink.add('E_DEP_MISSING', 'deps.runtimeV2 must provide deriveLayoutDescriptor.');
      return null;
    }
    if (!isPlainObject(identity)) {
      sink.add('E_DEP_MISSING', 'deps.identity must be the P1 identity API object.');
      return null;
    }
    // P2 deriveLayoutDescriptor performs the full runtime validation itself.
    // Call it once per operation (not validateRuntime + derive twice), which
    // matters when the codec is eventually exercised on every worker tick.
    const descriptorResult = callP2(api, 'deriveLayoutDescriptor', [runtime, { identity }], sink);
    if (!descriptorResult) return null;
    const descriptorRecord = snapshotRecord(descriptorResult.value, 'P2 layout descriptor', sink, [
      'schemaVersion', 'assemblyId', 'centralStackId', 'originalHostBodyId', 'center', 'carrierBodyId', 'sides',
    ]);
    if (!descriptorRecord || descriptorRecord.values.schemaVersion !== 2) {
      if (!sink.count) sink.add('E_LAYOUT_DESCRIPTOR', 'P2 layout descriptor must have schemaVersion 2 and the exact descriptor fields.');
      return null;
    }
    const descriptorCanonical = canonical(descriptorResult.value, 0);
    const signature = JSON.stringify(descriptorCanonical);
    if (typeof signature !== 'string' || signature.length === 0) {
      sink.add('E_LAYOUT_DESCRIPTOR', 'P2 layout descriptor could not be serialized.');
      return null;
    }

    const runtimeRecord = snapshotRecord(runtime, 'runtime', sink, [
      'schemaVersion', 'stamp', 'assemblyId', 'centralStackId', 'originalHostBodyId', 'centerBinding', 'cores',
    ]);
    if (!runtimeRecord) return null;
    if (runtimeRecord.values.schemaVersion !== 2) {
      sink.add('E_SCHEMA_VERSION', 'P2 runtime schemaVersion must be 2.');
      return null;
    }
    const stampRecord = snapshotRecord(runtimeRecord.values.stamp, 'runtime.stamp', sink, ['epoch', 'generation', 'revision']);
    if (!stampRecord) return null;
    const stamp = stampRecord.values;
    if (!isPositiveUint32(stamp.epoch) || !isPositiveUint32(stamp.generation) || !isPositiveUint32(stamp.revision)) {
      sink.add('E_STAMP_INVALID', 'runtime.stamp must contain positive uint32 epoch, generation and revision values.');
      return null;
    }
    const coresRecord = snapshotRecord(runtimeRecord.values.cores, 'runtime.cores', sink, SIDE_CORE_IDS);
    if (!coresRecord) return null;

    const sides = Object.create(null);
    const counts = Object.create(null);
    const offsets = Object.create(null);
    let sideMask = 0;
    let attachedSideCount = 0;
    let totalEngineCount = 0;
    let floatLength = HEADER_FLOATS;
    SIDE_CORE_IDS.forEach((sideId) => {
      const sideRaw = coresRecord.values[sideId];
      const sideRecord = snapshotRecord(sideRaw, 'runtime.cores.' + sideId, sink, null);
      if (!sideRecord) return;
      const lifecycle = readRequired(sideRaw, 'lifecycle', 'runtime.cores.' + sideId, sink);
      if (lifecycle === 'detached') {
        counts[sideId] = 0;
        offsets[sideId] = null;
        sides[sideId] = { lifecycle, core: sideRaw, engines: [], fuel: NaN, capacity: null };
        return;
      }
      if (lifecycle !== 'attached') {
        sink.add('E_LIFECYCLE_INVALID', sideId + ' lifecycle must be attached or detached.');
        return;
      }
      const sideValues = sideRecord.values;
      const engines = snapshotArray(sideValues.engines, 'runtime.cores.' + sideId + '.engines', sink);
      const fuel = sideValues.fuelKg;
      const capacity = sideValues.capacityKg;
      if (!isFiniteNumber(fuel) || fuel < 0) {
        sink.add('E_FUEL_INVALID', sideId + ' fuelKg must be finite and >= 0 kg.');
      }
      if (!isFiniteNumber(capacity) || capacity <= 0 || (isFiniteNumber(fuel) && fuel > capacity)) {
        sink.add('E_CAPACITY_INVALID', sideId + ' capacityKg must be finite > 0 and at least the current fuelKg.');
      }
      if (!engines || engines.length === 0) {
        sink.add('E_ENGINE_LIST', sideId + ' must have a non-empty engine array while attached.');
      }
      if (!engines) return;
      const seenObjects = new Set();
      engines.forEach((engine, index) => {
        const label = sideId + '.engines[' + index + ']';
        const er = snapshotRecord(engine, label, sink, null);
        if (!er) return;
        if (seenObjects.has(engine)) sink.add('E_ENGINE_SHARED', label + ' is duplicated within its side array.');
        seenObjects.add(engine);
        if (typeof er.values.uid !== 'string' || !er.values.uid || er.values.uid === '__proto__') {
          sink.add('E_ENGINE_UID', label + '.uid must be a valid own UID string.');
        }
        if (typeof er.values.id !== 'string' || !er.values.id) {
          sink.add('E_ENGINE_ID', label + '.id must be a non-empty own slot ID.');
        }
        HOT_ENGINE_FIELDS.forEach((field) => {
          if (!Object.prototype.hasOwnProperty.call(er.values, field)) {
            sink.add('E_ENGINE_HOT_MISSING', label + '.' + field + ' is required as an own data property.');
          }
        });
      });
      sideMask |= SIDE_BIT[sideId];
      attachedSideCount += 1;
      counts[sideId] = engines.length;
      offsets[sideId] = floatLength;
      totalEngineCount += engines.length;
      floatLength += engines.length * FLOATS_PER_ENGINE;
      sides[sideId] = { lifecycle, core: sideRaw, engines, fuel, capacity };
    });
    if (sink.count) return null;
    if (!Number.isSafeInteger(totalEngineCount) || !Number.isSafeInteger(floatLength) || floatLength > MAX_FLOAT_LENGTH) {
      sink.add('E_LAYOUT_TOO_LARGE', 'The attached-side layout exceeds the codec allocation safety bound.');
      return null;
    }
    const engineCounts = Object.freeze({
      'side-left': counts['side-left'], 'side-right': counts['side-right'],
    });
    const payloadOffsets = Object.freeze({
      'side-left': offsets['side-left'], 'side-right': offsets['side-right'],
    });
    const attachedSideIds = Object.freeze(SIDE_CORE_IDS.filter((id) => counts[id] > 0));
    return {
      runtime, api, identity, stamp: Object.freeze({ epoch: stamp.epoch, generation: stamp.generation, revision: stamp.revision }),
      descriptor: descriptorResult.value, signature, hash: fnv1a32(signature), sideMask, attachedSideCount,
      counts, offsets, engineCounts, payloadOffsets, attachedSideIds,
      totalEngineCount, floatLength, byteLength: floatLength * 8, sides,
    };
  }

  function isFloat64Array(value) {
    return value !== null && typeof value === 'object' && ArrayBuffer.isView(value) &&
      Object.prototype.toString.call(value) === '[object Float64Array]' && value.BYTES_PER_ELEMENT === 8;
  }
  function checkPacket(packet, layout, sink, requirePayload) {
    const record = snapshotRecord(packet, 'packet', sink, [
      'schemaVersion', 'stamp', 'layoutSignature', 'sideMask', 'attachedSideIds', 'engineCounts',
      'payloadOffsets', 'floatLength', 'byteLength', 'buffer',
    ]);
    if (!record) return null;
    const p = record.values;
    if (p.schemaVersion !== SCHEMA_VERSION) sink.add('E_PACKET_SCHEMA', 'packet schemaVersion must be ' + SCHEMA_VERSION + '.');
    const stamp = snapshotRecord(p.stamp, 'packet.stamp', sink, ['epoch', 'generation', 'revision']);
    if (stamp && ['epoch', 'generation', 'revision'].some((key) => stamp.values[key] !== layout.stamp[key])) {
      sink.add('E_STAMP_STALE', 'packet stamp does not match the current P2 runtime stamp.');
    }
    if (p.layoutSignature !== layout.signature) sink.add('E_LAYOUT_STALE', 'packet layout signature does not match the current P2 layout descriptor.');
    if (p.sideMask !== layout.sideMask) sink.add('E_SIDE_MASK', 'packet attached-side mask does not match the runtime lifecycle.');
    const ids = snapshotArray(p.attachedSideIds, 'packet.attachedSideIds', sink);
    if (ids && (ids.length !== layout.attachedSideIds.length || ids.some((id, i) => id !== layout.attachedSideIds[i]))) {
      sink.add('E_SIDE_ORDER', 'packet attachedSideIds does not match the canonical left-to-right attached-side order.');
    }
    const counts = snapshotRecord(p.engineCounts, 'packet.engineCounts', sink, SIDE_CORE_IDS);
    if (counts && SIDE_CORE_IDS.some((id) => counts.values[id] !== layout.counts[id])) {
      sink.add('E_ENGINE_COUNTS', 'packet engineCounts do not match the current attached-side engine counts.');
    }
    const offsets = snapshotRecord(p.payloadOffsets, 'packet.payloadOffsets', sink, SIDE_CORE_IDS);
    if (offsets && SIDE_CORE_IDS.some((id) => offsets.values[id] !== layout.offsets[id])) {
      sink.add('E_PAYLOAD_OFFSETS', 'packet payloadOffsets do not match the current attached-side layout.');
    }
    if (p.floatLength !== layout.floatLength) sink.add('E_BUFFER_LENGTH', 'packet floatLength does not match the current layout.');
    if (p.byteLength !== layout.byteLength) sink.add('E_BUFFER_LENGTH', 'packet byteLength does not match the current layout.');
    const buffer = p.buffer;
    if (!isFloat64Array(buffer)) {
      sink.add('E_BUFFER_TYPE', 'packet.buffer must be a Float64Array.');
      return null;
    }
    if (buffer.length !== layout.floatLength || buffer.byteLength !== layout.byteLength ||
        buffer.byteOffset !== 0 || buffer.buffer.byteLength !== buffer.byteLength || buffer.byteLength === 0) {
      sink.add('E_BUFFER_SHAPE', 'packet.buffer must be an exact, whole-buffer Float64Array of the current required length.');
      return null;
    }
    if (sink.count) return null;
    const headerExpected = [
      [HEADER.MAGIC, MAGIC], [HEADER.SCHEMA, SCHEMA_VERSION], [HEADER.EPOCH, layout.stamp.epoch],
      [HEADER.GENERATION, layout.stamp.generation], [HEADER.REVISION, layout.stamp.revision],
      [HEADER.SIDE_MASK, layout.sideMask], [HEADER.SIDE_COUNT, layout.attachedSideCount],
      [HEADER.LEFT_COUNT, layout.counts['side-left']], [HEADER.RIGHT_COUNT, layout.counts['side-right']],
      [HEADER.TOTAL_COUNT, layout.totalEngineCount], [HEADER.LAYOUT_HASH, layout.hash],
    ];
    headerExpected.forEach(([index, expected]) => {
      if (buffer[index] !== expected) sink.add('E_HEADER_MISMATCH', 'buffer header[' + index + '] does not match the current layout.');
    });
    if (requirePayload) {
      SIDE_CORE_IDS.forEach((sideId) => {
        const value = buffer[SIDE_FUEL_HEADER[sideId]];
        const side = layout.sides[sideId];
        if (side.lifecycle === 'detached') {
          if (!Number.isNaN(value)) sink.add('E_FUEL_ABSENT', sideId + ' fuel slot must remain NaN while detached.');
        } else {
          validateFuel(side, value, sideId, sink);
        }
      });
    }
    return sink.count ? null : buffer;
  }

  function validateFuel(side, value, label, sink) {
    if (!isFiniteNumber(value) || value < 0) {
      sink.add('E_FUEL_INVALID', label + ' packet fuel must be finite and >= 0 kg.');
    } else if (!isFiniteNumber(side.capacity) || side.capacity <= 0 || value > side.capacity) {
      sink.add('E_FUEL_CAPACITY', label + ' packet fuel exceeds its current runtime capacity.');
    }
  }
  function engineHardware(engine, label, sink) {
    const gimbal = ownData(engine, 'gimbal');
    const maxRate = ownData(engine, 'maxMassFlowRate');
    const limit = ownData(engine, 'gimbalMaxDeg');
    if (gimbal.state === 'accessor' || maxRate.state === 'accessor' || limit.state === 'accessor') {
      sink.add('E_ENGINE_HARDWARE', label + ' hardware fields must be own data properties.');
    }
    if (gimbal.state === 'ok' && typeof gimbal.value !== 'boolean') {
      sink.add('E_ENGINE_HARDWARE', label + '.gimbal must be boolean when present.');
    }
    const isGimballed = gimbal.state === 'ok' && gimbal.value === true;
    let maxMassFlowRate = null;
    if (maxRate.state === 'ok') {
      if (!isFiniteNumber(maxRate.value) || maxRate.value < 0) sink.add('E_ENGINE_HARDWARE', label + '.maxMassFlowRate must be finite and >= 0 when present.');
      else maxMassFlowRate = maxRate.value;
    }
    let gimbalMaxDeg = null;
    if (isGimballed) {
      if (limit.state !== 'ok' || !isFiniteNumber(limit.value) || limit.value < 0) {
        sink.add('E_ENGINE_HARDWARE', label + ' is gimballed without a finite non-negative gimbalMaxDeg.');
      } else gimbalMaxDeg = limit.value;
    }
    return { isGimballed, maxMassFlowRate, gimbalMaxDeg };
  }
  function readHot(engine, label, sink) {
    const values = [];
    HOT_ENGINE_FIELDS.forEach((field) => {
      const read = ownData(engine, field);
      if (read.state !== 'ok') {
        sink.add(read.state === 'missing' ? 'E_ENGINE_HOT_MISSING' : 'E_ENGINE_HOT_ACCESSOR', label + '.' + field + ' is ' + read.state + '.');
        values.push(NaN);
      } else {
        values.push(read.value);
      }
    });
    return values;
  }
  function validateHot(values, hardware, label, sink) {
    values.forEach((value, index) => {
      if (!isFiniteNumber(value)) sink.add('E_ENGINE_HOT_INVALID', label + '.' + HOT_ENGINE_FIELDS[index] + ' must be finite.');
    });
    if (values.some((value) => !isFiniteNumber(value))) return;
    const [massFlowRate, currentF, gimbalDeg, gimbalRateActDegS] = values;
    if (massFlowRate < 0) sink.add('E_ENGINE_HOT_RANGE', label + '.massFlowRate must be >= 0.');
    if (hardware.maxMassFlowRate !== null && massFlowRate > hardware.maxMassFlowRate) {
      sink.add('E_ENGINE_HOT_RANGE', label + '.massFlowRate exceeds maxMassFlowRate.');
    }
    if (currentF < 0) sink.add('E_ENGINE_HOT_RANGE', label + '.currentF must be >= 0.');
    if (!hardware.isGimballed && (gimbalDeg !== 0 || gimbalRateActDegS !== 0)) {
      sink.add('E_ENGINE_HOT_RANGE', label + ' fixed engine must have neutral gimbal state.');
    }
    if (hardware.isGimballed && Math.abs(gimbalDeg) > hardware.gimbalMaxDeg) {
      sink.add('E_ENGINE_HOT_RANGE', label + '.gimbalDeg exceeds gimbalMaxDeg.');
    }
  }
  function preflightWritable(object, key, label, sink) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (!descriptor) sink.add('E_DECODE_TARGET', label + '.' + key + ' is missing.');
    else if (!('value' in descriptor) || descriptor.writable !== true) {
      sink.add('E_DECODE_TARGET', label + '.' + key + ' must be an own writable data property.');
    }
  }
  function gatherRuntimeHot(layout, sink) {
    const gathered = Object.create(null);
    SIDE_CORE_IDS.forEach((sideId) => {
      const side = layout.sides[sideId];
      if (side.lifecycle === 'detached') return;
      validateFuel(side, side.fuel, sideId, sink);
      gathered[sideId] = [];
      side.engines.forEach((engine, index) => {
        const label = sideId + '.engines[' + index + ']';
        const hardware = engineHardware(engine, label, sink);
        const values = readHot(engine, label, sink);
        validateHot(values, hardware, label, sink);
        gathered[sideId].push(values);
      });
    });
    return gathered;
  }
  function gatherPacketHot(buffer, layout, sink) {
    const gathered = Object.create(null);
    SIDE_CORE_IDS.forEach((sideId) => {
      const side = layout.sides[sideId];
      if (side.lifecycle === 'detached') return;
      gathered[sideId] = [];
      const base = layout.offsets[sideId];
      side.engines.forEach((engine, index) => {
        const values = [];
        const offset = base + index * FLOATS_PER_ENGINE;
        for (let fieldIndex = 0; fieldIndex < FLOATS_PER_ENGINE; fieldIndex += 1) {
          values.push(buffer[offset + fieldIndex]);
        }
        const hardware = engineHardware(engine, sideId + '.engines[' + index + ']', sink);
        validateHot(values, hardware, sideId + '.engines[' + index + ']', sink);
        gathered[sideId].push(values);
      });
    });
    return gathered;
  }
  function writeHeader(buffer, layout) {
    buffer[HEADER.MAGIC] = MAGIC;
    buffer[HEADER.SCHEMA] = SCHEMA_VERSION;
    buffer[HEADER.EPOCH] = layout.stamp.epoch;
    buffer[HEADER.GENERATION] = layout.stamp.generation;
    buffer[HEADER.REVISION] = layout.stamp.revision;
    buffer[HEADER.SIDE_MASK] = layout.sideMask;
    buffer[HEADER.SIDE_COUNT] = layout.attachedSideCount;
    buffer[HEADER.LEFT_COUNT] = layout.counts['side-left'];
    buffer[HEADER.RIGHT_COUNT] = layout.counts['side-right'];
    buffer[HEADER.TOTAL_COUNT] = layout.totalEngineCount;
    buffer[HEADER.LAYOUT_HASH] = layout.hash;
  }

  function createAssemblyHotStateBufferV2(input) {
    const sink = makeSink();
    try {
      const layout = resolveLayout(input, sink);
      if (!layout) return fail(sink, { packet: null });
      let buffer;
      try { buffer = new Float64Array(layout.floatLength); }
      catch (error) {
        sink.add('E_BUFFER_ALLOC', 'Float64Array allocation failed (' + (error && error.message ? error.message : 'unknown error') + ').');
        return fail(sink, { packet: null });
      }
      buffer.fill(NaN);
      writeHeader(buffer, layout);
      const packet = Object.freeze({
        schemaVersion: SCHEMA_VERSION,
        stamp: Object.freeze({ epoch: layout.stamp.epoch, generation: layout.stamp.generation, revision: layout.stamp.revision }),
        layoutSignature: layout.signature,
        sideMask: layout.sideMask,
        attachedSideIds: Object.freeze(layout.attachedSideIds.slice()),
        engineCounts: Object.freeze({ 'side-left': layout.counts['side-left'], 'side-right': layout.counts['side-right'] }),
        payloadOffsets: Object.freeze({ 'side-left': layout.offsets['side-left'], 'side-right': layout.offsets['side-right'] }),
        floatLength: layout.floatLength,
        byteLength: layout.byteLength,
        buffer,
      });
      return success({ packet });
    } catch (error) {
      unexpected(sink, 'Packet creation');
      return fail(sink, { packet: null });
    }
  }

  function encodeAssemblyHotStateV2(packet, input) {
    const sink = makeSink();
    try {
      const layout = resolveLayout(input, sink);
      if (!layout) return fail(sink, { packet: null });
      const buffer = checkPacket(packet, layout, sink, false);
      const values = gatherRuntimeHot(layout, sink);
      if (sink.count || !buffer) return fail(sink, { packet: null });

      // No operation above this line mutates the packet. All values and the
      // complete packet identity have passed validation before the first write.
      SIDE_CORE_IDS.forEach((sideId) => {
        const side = layout.sides[sideId];
        buffer[SIDE_FUEL_HEADER[sideId]] = side.lifecycle === 'attached' ? side.fuel : NaN;
        if (side.lifecycle === 'detached') return;
        const base = layout.offsets[sideId];
        values[sideId].forEach((engineValues, engineIndex) => {
          const offset = base + engineIndex * FLOATS_PER_ENGINE;
          for (let fieldIndex = 0; fieldIndex < FLOATS_PER_ENGINE; fieldIndex += 1) {
            buffer[offset + fieldIndex] = engineValues[fieldIndex];
          }
        });
      });
      return success({ packet, floatLength: layout.floatLength });
    } catch (error) {
      unexpected(sink, 'Encode');
      return fail(sink, { packet: null });
    }
  }

  function validateAssemblyHotStatePacketV2(packet, input) {
    const sink = makeSink();
    try {
      const layout = resolveLayout(input, sink);
      if (!layout) return fail(sink);
      const buffer = checkPacket(packet, layout, sink, true);
      if (!buffer) return fail(sink);
      gatherPacketHot(buffer, layout, sink);
      return sink.count ? fail(sink) : success();
    } catch (error) {
      unexpected(sink, 'Packet validation');
      return fail(sink);
    }
  }

  function decodeAssemblyHotStateV2(packet, input) {
    const sink = makeSink();
    try {
      const layout = resolveLayout(input, sink);
      if (!layout) return fail(sink, { decoded: null });
      const buffer = checkPacket(packet, layout, sink, true);
      if (!buffer) return fail(sink, { decoded: null });
      gatherPacketHot(buffer, layout, sink);
      const planned = Object.create(null);
      SIDE_CORE_IDS.forEach((sideId) => {
        const side = layout.sides[sideId];
        if (side.lifecycle === 'detached') return;
        preflightWritable(side.core, 'fuelKg', 'runtime.cores.' + sideId, sink);
        planned[sideId] = [];
        side.engines.forEach((engine, index) => {
          const values = [];
          for (let fieldIndex = 0; fieldIndex < FLOATS_PER_ENGINE; fieldIndex += 1) {
            const field = HOT_ENGINE_FIELDS[fieldIndex];
            preflightWritable(engine, field, sideId + '.engines[' + index + ']', sink);
            values.push(buffer[layout.offsets[sideId] + index * FLOATS_PER_ENGINE + fieldIndex]);
          }
          planned[sideId].push(values);
        });
      });
      if (sink.count) return fail(sink, { decoded: null });

      // Commit only after packet, runtime, every numeric value and every target
      // property have passed preflight. Engine objects/arrays are never replaced.
      SIDE_CORE_IDS.forEach((sideId) => {
        const side = layout.sides[sideId];
        if (side.lifecycle === 'detached') return;
        side.core.fuelKg = buffer[SIDE_FUEL_HEADER[sideId]];
        side.engines.forEach((engine, index) => {
          HOT_ENGINE_FIELDS.forEach((field, fieldIndex) => {
            engine[field] = planned[sideId][index][fieldIndex];
          });
        });
      });
      const sideFuelKg = {};
      SIDE_CORE_IDS.forEach((sideId) => {
        if (layout.sides[sideId].lifecycle === 'attached') sideFuelKg[sideId] = buffer[SIDE_FUEL_HEADER[sideId]];
      });
      return success({ decoded: {
        attachedSideIds: layout.attachedSideIds.slice(),
        engineCounts: { 'side-left': layout.counts['side-left'], 'side-right': layout.counts['side-right'] },
        sideFuelKg,
      } });
    } catch (error) {
      unexpected(sink, 'Decode');
      return fail(sink, { decoded: null });
    }
  }

  root.AssemblyRuntimeStateBufferV2 = Object.freeze({
    PHASE,
    SCHEMA_VERSION,
    MAGIC,
    SIDE_CORE_IDS,
    HOT_ENGINE_FIELDS,
    HEADER_FLOATS,
    FLOATS_PER_ENGINE,
    createAssemblyHotStateBufferV2,
    encodeAssemblyHotStateV2,
    validateAssemblyHotStatePacketV2,
    decodeAssemblyHotStateV2,
  });
})(globalThis);
