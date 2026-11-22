// ============================================================================
// assemblyIdentity.js — Falcon Heavy Phase P1: shared identity primitives.
//
// This module is intentionally standalone and is NOT wired into any page,
// worker, physics path, renderer, or command path. It owns no mutable state and
// never generates an epoch. The owner must supply an epoch unique throughout
// the lifetime of the relevant state and trajectory namespace; W1 defines how
// that uniqueness is allocated.
//
// A stamp is { epoch, generation, revision }. All three are positive uint32
// values. Epoch identifies a worker/state namespace; generation identifies an
// assembly lifecycle within it; revision identifies a structural layout within
// that generation. Counters fail closed at their maximum and never wrap.
//
// Detached body IDs include epoch and generation:
//   fh:e<epoch>:g<generation>:<coreId>
// The epoch must genuinely be unique for the relevant namespace. P1 validates
// but does not allocate or adopt epochs. Do not use recordId in generated IDs.
//
// Engine UIDs reproduce Phase 1B.4 buildEngineUid exactly for valid inputs:
//   core|m<memberIndex>|encodeURIComponent(memberId)|s<slotIndex>|encodeURIComponent(slotId)
// The UID is a logical identity. Physical engine objects may or may not carry
// it; readObjectEngineUid treats a missing own UID as an ordinary F9 engine.
//
// W3 transport contract:
// - Hot packets are accepted only when their stamp exactly equals the current
//   expected stamp. A newer hot packet is rejected; it does not trigger resync.
// - A newer same-epoch descriptor requests resync. Nothing from it is installed
//   until resync succeeds. After success, W3 updates the main thread's expected
//   stamp to the accepted descriptor's validated stamp.
// - The descriptor must be published no later than any hot packet carrying the
//   new stamp, matching the ADR's same-transition publication rule.
// - A different epoch is rejected during normal operation. W1 must perform an
//   explicit worker bootstrap/restart transition and create a fresh initial
//   stamp with makeInitialStamp(newEpoch).
// ============================================================================
(function (root) {
  'use strict';

  const CORE_CENTER = 'center';
  const CORE_SIDE_LEFT = 'side-left';
  const CORE_SIDE_RIGHT = 'side-right';

  const CORE_IDS = Object.freeze([CORE_CENTER, CORE_SIDE_LEFT, CORE_SIDE_RIGHT]);
  const SIDE_CORE_IDS = Object.freeze([CORE_SIDE_LEFT, CORE_SIDE_RIGHT]);

  const MAX_STAMP_VALUE = 0xFFFFFFFF;
  const INITIAL_GENERATION = 1;
  const INITIAL_REVISION = 1;
  const GENERATED_BODY_ID_PREFIX = 'fh:';

  const STAMP_KIND = Object.freeze({
    HOT: 'hot',
    DESCRIPTOR: 'descriptor',
  });

  const STAMP_ACTION = Object.freeze({
    ACCEPT: 'accept',
    REJECT: 'reject',
    RESYNC: 'resync',
  });

  const STAMP_STATUS = Object.freeze({
    EQUAL: 'equal',
    INVALID: 'invalid',
    EPOCH_MISMATCH: 'epoch-mismatch',
    STALE_GENERATION: 'stale-generation',
    FUTURE_GENERATION: 'future-generation',
    STALE_REVISION: 'stale-revision',
    FUTURE_REVISION: 'future-revision',
    INVALID_KIND: 'invalid-kind',
  });

  // ---------------------------------------------------------------- helpers
  function makeResult(ok, errors, value) {
    return { ok: !!ok, errors: errors.slice(), value: value == null ? value : value };
  }

  function fail(errors) {
    return makeResult(false, errors, null);
  }

  function isPositiveUint32(value) {
    return typeof value === 'number' && Number.isInteger(value) &&
      value >= 1 && value <= MAX_STAMP_VALUE;
  }

  function isNonNegativeSafeInteger(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  }

  function isNonBlankString(value) {
    return typeof value === 'string' && value.trim().length > 0;
  }

  function isCoreId(value) {
    return typeof value === 'string' && CORE_IDS.indexOf(value) !== -1;
  }

  function isPlainObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    if (prototype === null) return true;
    return Object.getPrototypeOf(prototype) === null;
  }

  // Required fields are checked and read in the supplied order. Every own
  // accessor is invoked at most once; inherited and extra properties are never
  // read. Errors are aggregated rather than short-circuiting later fields.
  function captureOwnFields(input, fields, errors, label) {
    const values = Object.create(null);
    fields.forEach((field) => {
      let own = false;
      try {
        own = Object.prototype.hasOwnProperty.call(input, field);
      } catch (err) {
        errors.push(label + field + ' could not be checked as an own property.');
        return;
      }
      if (!own) {
        errors.push(label + field + ' must be an own property.');
        return;
      }
      try {
        values[field] = input[field];
      } catch (err) {
        errors.push(label + field + ' could not be read.');
      }
    });
    return values;
  }

  function readPlainFields(input, fields, errors, label) {
    let plain = false;
    try {
      plain = isPlainObject(input);
    } catch (err) {
      errors.push(label + ' must be a readable plain object.');
      return null;
    }
    if (!plain) {
      errors.push(label + ' must be a plain object.');
      return null;
    }
    return captureOwnFields(input, fields, errors, label ? label + '.' : '');
  }

  function validateStampFields(values, errors, prefix) {
    const p = prefix || '';
    ['epoch', 'generation', 'revision'].forEach((field) => {
      if (Object.prototype.hasOwnProperty.call(values, field) &&
          !isPositiveUint32(values[field])) {
        errors.push(p + field + ' must be an integer from 1 to ' + MAX_STAMP_VALUE + '.');
      }
    });
  }

  function frozenStamp(epoch, generation, revision) {
    return Object.freeze({ epoch, generation, revision });
  }

  function validateStampInternal(stamp) {
    const errors = [];
    const values = readPlainFields(stamp, ['epoch', 'generation', 'revision'], errors, 'stamp');
    if (values === null) return fail(errors);
    validateStampFields(values, errors, 'stamp.');
    if (errors.length) return fail(errors);
    return makeResult(true, [], frozenStamp(values.epoch, values.generation, values.revision));
  }

  function arraySnapshot(input, label, errors, allowEmpty) {
    let isArray = false;
    try {
      isArray = Array.isArray(input);
    } catch (err) {
      errors.push(label + ' must be an array.');
      return null;
    }
    if (!isArray) {
      errors.push(label + ' must be an array.');
      return null;
    }

    let length;
    try {
      length = input.length;
    } catch (err) {
      errors.push(label + ' length could not be read.');
      return null;
    }
    if (!Number.isSafeInteger(length) || length < 0 || (!allowEmpty && length === 0)) {
      errors.push(label + (allowEmpty ? ' has an invalid length.' : ' must not be empty.'));
      return null;
    }

    const values = [];
    for (let i = 0; i < length; i += 1) {
      try {
        values.push(input[i]);
      } catch (err) {
        errors.push(label + '[' + i + '] could not be read.');
        values.push(undefined);
      }
    }
    return values;
  }

  function validateExternalBodyIdValue(id, errors, label) {
    const name = label || 'bodyId';
    if (typeof id !== 'string') {
      errors.push(name + ' must be a string.');
      return false;
    }
    if (id.length === 0 || id.trim().length === 0) {
      errors.push(name + ' must not be empty or whitespace-only.');
      return false;
    }
    if (id.trim() !== id) {
      errors.push(name + ' must not have leading or trailing whitespace.');
      return false;
    }
    if (/[\u0000-\u001F\u007F]/.test(id)) {
      errors.push(name + ' must not contain control characters.');
      return false;
    }
    return true;
  }

  function deriveUidFromValues(values, errors, prefix) {
    const p = prefix || '';
    if (!isCoreId(values.coreId)) errors.push(p + 'coreId must be one of CORE_IDS.');
    if (!isNonNegativeSafeInteger(values.memberIndex)) errors.push(p + 'memberIndex must be a non-negative safe integer.');
    if (!isNonBlankString(values.memberId)) errors.push(p + 'memberId must be a non-empty string.');
    if (!isNonNegativeSafeInteger(values.slotIndex)) errors.push(p + 'slotIndex must be a non-negative safe integer.');
    if (!isNonBlankString(values.slotId)) errors.push(p + 'slotId must be a non-empty string.');

    let encodedMemberId;
    let encodedSlotId;
    if (isNonBlankString(values.memberId)) {
      try {
        encodedMemberId = encodeURIComponent(values.memberId);
      } catch (err) {
        errors.push(p + 'memberId could not be URI-encoded.');
      }
    }
    if (isNonBlankString(values.slotId)) {
      try {
        encodedSlotId = encodeURIComponent(values.slotId);
      } catch (err) {
        errors.push(p + 'slotId could not be URI-encoded.');
      }
    }

    if (errors.length) return null;
    return values.coreId + '|m' + String(values.memberIndex) + '|' + encodedMemberId +
      '|s' + String(values.slotIndex) + '|' + encodedSlotId;
  }

  // --------------------------------------------------------------- stamps
  function validateStamp(stamp) {
    try {
      return validateStampInternal(stamp);
    } catch (err) {
      return fail(['stamp could not be validated.']);
    }
  }

  function makeInitialStamp(epoch) {
    try {
      if (!isPositiveUint32(epoch)) return fail(['epoch must be an integer from 1 to ' + MAX_STAMP_VALUE + '.']);
      return makeResult(true, [], frozenStamp(epoch, INITIAL_GENERATION, INITIAL_REVISION));
    } catch (err) {
      return fail(['epoch could not be validated.']);
    }
  }

  function nextRevision(stamp) {
    try {
      const validated = validateStampInternal(stamp);
      if (!validated.ok) return fail(validated.errors);
      const current = validated.value;
      if (current.revision === MAX_STAMP_VALUE) {
        return fail(['revision cannot advance beyond ' + MAX_STAMP_VALUE + '.']);
      }
      return makeResult(true, [], frozenStamp(current.epoch, current.generation, current.revision + 1));
    } catch (err) {
      return fail(['stamp could not be advanced.']);
    }
  }

  function nextGeneration(stamp) {
    try {
      const validated = validateStampInternal(stamp);
      if (!validated.ok) return fail(validated.errors);
      const current = validated.value;
      if (current.generation === MAX_STAMP_VALUE) {
        return fail(['generation cannot advance beyond ' + MAX_STAMP_VALUE + '.']);
      }
      return makeResult(true, [], frozenStamp(current.epoch, current.generation + 1, INITIAL_REVISION));
    } catch (err) {
      return fail(['stamp generation could not be advanced.']);
    }
  }

  function compareStamp(expected, received) {
    try {
      const left = validateStampInternal(expected);
      const right = validateStampInternal(received);
      if (!left.ok || !right.ok) return STAMP_STATUS.INVALID;
      const a = left.value;
      const b = right.value;
      if (a.epoch !== b.epoch) return STAMP_STATUS.EPOCH_MISMATCH;
      if (b.generation < a.generation) return STAMP_STATUS.STALE_GENERATION;
      if (b.generation > a.generation) return STAMP_STATUS.FUTURE_GENERATION;
      if (b.revision < a.revision) return STAMP_STATUS.STALE_REVISION;
      if (b.revision > a.revision) return STAMP_STATUS.FUTURE_REVISION;
      return STAMP_STATUS.EQUAL;
    } catch (err) {
      return STAMP_STATUS.INVALID;
    }
  }

  function resolveStampAction(expected, received, kind) {
    try {
      if (kind !== STAMP_KIND.HOT && kind !== STAMP_KIND.DESCRIPTOR) {
        return Object.freeze({ action: STAMP_ACTION.REJECT, status: STAMP_STATUS.INVALID_KIND });
      }
      const status = compareStamp(expected, received);
      let action = STAMP_ACTION.REJECT;
      if (status === STAMP_STATUS.EQUAL) action = STAMP_ACTION.ACCEPT;
      else if (kind === STAMP_KIND.DESCRIPTOR &&
          (status === STAMP_STATUS.FUTURE_REVISION || status === STAMP_STATUS.FUTURE_GENERATION)) {
        action = STAMP_ACTION.RESYNC;
      }
      return Object.freeze({ action, status });
    } catch (err) {
      return Object.freeze({ action: STAMP_ACTION.REJECT, status: STAMP_STATUS.INVALID });
    }
  }

  // ------------------------------------------------------------- body IDs
  function buildDetachedBodyId(input) {
    try {
      const errors = [];
      const values = readPlainFields(input, ['epoch', 'generation', 'coreId'], errors, 'input');
      if (values === null) return fail(errors);
      if (!isPositiveUint32(values.epoch)) errors.push('epoch must be an integer from 1 to ' + MAX_STAMP_VALUE + '.');
      if (!isPositiveUint32(values.generation)) errors.push('generation must be an integer from 1 to ' + MAX_STAMP_VALUE + '.');
      if (!isCoreId(values.coreId)) errors.push('coreId must be one of CORE_IDS.');
      if (errors.length) return fail(errors);
      return makeResult(true, [], GENERATED_BODY_ID_PREFIX + 'e' + String(values.epoch) +
        ':g' + String(values.generation) + ':' + values.coreId);
    } catch (err) {
      return fail(['body ID input could not be processed.']);
    }
  }

  function parseGeneratedBodyId(id) {
    try {
      if (typeof id !== 'string') return fail(['id must be a string.']);
      const match = /^fh:e([1-9][0-9]*):g([1-9][0-9]*):(center|side-left|side-right)$/.exec(id);
      if (!match) return fail(['id does not match the generated body ID format.']);
      if (match[1].length > 10) return fail(['epoch exceeds the uint32 range.']);
      if (match[2].length > 10) return fail(['generation exceeds the uint32 range.']);
      const epoch = Number(match[1]);
      const generation = Number(match[2]);
      if (!isPositiveUint32(epoch)) return fail(['epoch exceeds the uint32 range.']);
      if (!isPositiveUint32(generation)) return fail(['generation exceeds the uint32 range.']);
      return makeResult(true, [], Object.freeze({ epoch, generation, coreId: match[3] }));
    } catch (err) {
      return fail(['id could not be parsed.']);
    }
  }

  function validateExternalBodyId(id) {
    try {
      const errors = [];
      if (!validateExternalBodyIdValue(id, errors, 'id')) return fail(errors);
      return makeResult(true, [], id);
    } catch (err) {
      return fail(['id could not be validated.']);
    }
  }

  function findDuplicateBodyIds(ids) {
    try {
      const errors = [];
      const values = arraySnapshot(ids, 'ids', errors, true);
      if (values === null) return fail(errors);
      const seen = new Set();
      const reported = new Set();
      const duplicates = [];
      values.forEach((id, i) => {
        if (!validateExternalBodyIdValue(id, errors, 'ids[' + i + ']')) return;
        if (seen.has(id)) {
          if (!reported.has(id)) {
            reported.add(id);
            duplicates.push(id);
          }
        } else {
          seen.add(id);
        }
      });
      if (errors.length) return fail(errors);
      if (duplicates.length) {
        return makeResult(false, ['duplicate body IDs were found.'], Object.freeze(duplicates));
      }
      return makeResult(true, [], Object.freeze([]));
    } catch (err) {
      return fail(['ids could not be checked for duplicates.']);
    }
  }

  function checkBodyIdAvailable(candidate, existingIds) {
    try {
      const errors = [];
      const candidateValid = validateExternalBodyIdValue(candidate, errors, 'candidate');
      const values = arraySnapshot(existingIds, 'existingIds', errors, true);
      if (values === null) return fail(errors);
      let collision = false;
      values.forEach((id, i) => {
        if (!validateExternalBodyIdValue(id, errors, 'existingIds[' + i + ']')) return;
        if (candidateValid && id === candidate) collision = true;
      });
      if (errors.length) return fail(errors);
      if (collision) return makeResult(false, ['candidate is already present in existingIds.'], candidate);
      return makeResult(true, [], candidate);
    } catch (err) {
      return fail(['body ID availability could not be checked.']);
    }
  }

  // ------------------------------------------------------------ engine UIDs
  function deriveLogicalEngineUid(input) {
    try {
      const errors = [];
      const values = readPlainFields(input,
        ['coreId', 'memberIndex', 'memberId', 'slotIndex', 'slotId'], errors, 'input');
      if (values === null) return fail(errors);
      const uid = deriveUidFromValues(values, errors, '');
      if (errors.length) return fail(errors);
      return makeResult(true, [], uid);
    } catch (err) {
      return fail(['engine UID input could not be processed.']);
    }
  }

  function deriveEngineUidList(coreId, descriptors) {
    try {
      const errors = [];
      const coreValid = isCoreId(coreId);
      if (!coreValid) errors.push('coreId must be one of CORE_IDS.');
      const descriptorsValues = arraySnapshot(descriptors, 'descriptors', errors, false);
      if (descriptorsValues === null) return fail(errors);
      const uids = [];
      const seen = new Set();
      descriptorsValues.forEach((descriptor, i) => {
        const prefix = 'descriptors[' + i + '].';
        const descriptorErrors = [];
        const values = readPlainFields(descriptor,
          ['memberIndex', 'memberId', 'slotIndex', 'slotId'], descriptorErrors,
          'descriptors[' + i + ']');
        if (values === null) {
          descriptorErrors.forEach((message) => errors.push(message));
          return;
        }
        const uidValues = {
          coreId,
          memberIndex: values.memberIndex,
          memberId: values.memberId,
          slotIndex: values.slotIndex,
          slotId: values.slotId,
        };
        const uid = deriveUidFromValues(uidValues, descriptorErrors, prefix);
        descriptorErrors.forEach((message) => errors.push(message));
        if (!coreValid || descriptorErrors.length || uid === null) return;
        if (seen.has(uid)) {
          errors.push('descriptors[' + i + '] produces a duplicate engine UID.');
          return;
        }
        seen.add(uid);
        uids.push(uid);
      });
      if (errors.length) return fail(errors);
      return makeResult(true, [], Object.freeze(uids));
    } catch (err) {
      return fail(['descriptors could not be converted to engine UIDs.']);
    }
  }

  function compareEngineUidLists(expected, actual) {
    try {
      const errors = [];
      const expectedValues = arraySnapshot(expected, 'expected', errors, false);
      const actualValues = arraySnapshot(actual, 'actual', errors, false);
      function validateList(values, label) {
        if (values === null) return;
        const seen = new Set();
        values.forEach((uid, i) => {
          if (!isNonBlankString(uid) || uid === '__proto__') {
            errors.push(label + '[' + i + '] must be a non-empty valid UID string.');
            return;
          }
          if (seen.has(uid)) errors.push(label + ' contains duplicate UID at index ' + i + '.');
          else seen.add(uid);
        });
      }
      validateList(expectedValues, 'expected');
      validateList(actualValues, 'actual');
      if (expectedValues !== null && actualValues !== null) {
        if (expectedValues.length !== actualValues.length) {
          errors.push('engine UID list lengths do not match.');
        } else {
          for (let i = 0; i < expectedValues.length; i += 1) {
            if (expectedValues[i] !== actualValues[i]) {
              errors.push('engine UID lists differ at index ' + i + '.');
              break;
            }
          }
        }
      }
      if (errors.length) return fail(errors);
      return makeResult(true, [], true);
    } catch (err) {
      return fail(['engine UID lists could not be compared.']);
    }
  }

  function readObjectEngineUid(engine) {
    try {
      if (engine === null || typeof engine !== 'object' || Array.isArray(engine)) {
        return fail(['engine must be a non-null, non-array object.']);
      }
      let hasUid = false;
      try {
        hasUid = Object.prototype.hasOwnProperty.call(engine, 'uid');
      } catch (err) {
        return fail(['engine uid ownership could not be checked.']);
      }
      if (!hasUid) return makeResult(true, [], null);
      let uid;
      try {
        uid = engine.uid;
      } catch (err) {
        return fail(['engine uid could not be read.']);
      }
      if (!isNonBlankString(uid) || uid === '__proto__') {
        return fail(['engine uid must be a non-empty valid string.']);
      }
      return makeResult(true, [], uid);
    } catch (err) {
      return fail(['engine uid could not be inspected.']);
    }
  }

  // --------------------------------------------------------------- carrier
  function deriveCarrierBodyId(centerCoreBodyId, sideAttachedFlags) {
    try {
      const errors = [];
      const centerValid = validateExternalBodyIdValue(centerCoreBodyId, errors, 'centerCoreBodyId');
      if (sideAttachedFlags === null || typeof sideAttachedFlags !== 'object' || Array.isArray(sideAttachedFlags)) {
        errors.push('sideAttachedFlags must be a non-null, non-array object.');
        return fail(errors);
      }

      let names;
      let symbols;
      try {
        names = Object.getOwnPropertyNames(sideAttachedFlags);
        symbols = Object.getOwnPropertySymbols(sideAttachedFlags);
      } catch (err) {
        errors.push('sideAttachedFlags own keys could not be inspected.');
        return fail(errors);
      }

      if (symbols.length !== 0 || names.length !== 2 ||
          names.indexOf(CORE_SIDE_LEFT) === -1 || names.indexOf(CORE_SIDE_RIGHT) === -1) {
        errors.push('sideAttachedFlags must have exactly the own keys side-left and side-right.');
        return fail(errors);
      }

      let left;
      let right;
      try {
        left = sideAttachedFlags[CORE_SIDE_LEFT];
      } catch (err) {
        errors.push('sideAttachedFlags.side-left could not be read.');
      }
      try {
        right = sideAttachedFlags[CORE_SIDE_RIGHT];
      } catch (err) {
        errors.push('sideAttachedFlags.side-right could not be read.');
      }
      if (typeof left !== 'boolean') errors.push('sideAttachedFlags.side-left must be a boolean.');
      if (typeof right !== 'boolean') errors.push('sideAttachedFlags.side-right must be a boolean.');
      if (!centerValid || errors.length) return fail(errors);
      return makeResult(true, [], left || right ? centerCoreBodyId : null);
    } catch (err) {
      return fail(['carrier identity could not be derived.']);
    }
  }

  // ---------------------------------------------------------------- exports
  root.AssemblyIdentity = Object.freeze({
    PHASE: 'P1',
    CORE_IDS,
    SIDE_CORE_IDS,
    MAX_STAMP_VALUE,
    INITIAL_GENERATION,
    INITIAL_REVISION,
    GENERATED_BODY_ID_PREFIX,
    STAMP_KIND,
    STAMP_ACTION,
    STAMP_STATUS,
    validateStamp,
    makeInitialStamp,
    nextRevision,
    nextGeneration,
    compareStamp,
    resolveStampAction,
    buildDetachedBodyId,
    parseGeneratedBodyId,
    validateExternalBodyId,
    findDuplicateBodyIds,
    checkBodyIdAvailable,
    deriveLogicalEngineUid,
    deriveEngineUidList,
    compareEngineUidLists,
    readObjectEngineUid,
    deriveCarrierBodyId,
  });
})(globalThis);
