// ============================================================================
// assemblyRuntimeEpochStoreV2.js — durable worker-epoch allocator (W1).
//
// This module owns only the persistent, monotonic P1 epoch high-water mark.
// It does not create an AssemblyRuntime, allocate a P1 generation, inspect
// vehicle/assembly data, touch physics state, or communicate with workers.
//
// A lease is committed before it is returned. An epoch remains consumed even
// if the worker subsequently fails to boot. There is deliberately no fallback
// to localStorage, Date.now(), Math.random(), or a process-local counter.
// ============================================================================
(function (root) {
  'use strict';

  const PHASE = 'W1';
  const SCHEMA_VERSION = 1;
  const MAX_EPOCH = 0xFFFFFFFF;
  const DEFAULT_DATABASE_NAME = 'rocketSim.assemblyRuntimeEpoch.v2';
  const DATABASE_VERSION = 1;
  const OBJECT_STORE_NAME = 'meta';
  const HIGH_WATER_KEY = 'lastIssuedEpoch';
  const CREATE_KEYS = Object.freeze(['indexedDB', 'databaseName']);
  const LEASE_KEYS = Object.freeze(['schemaVersion', 'previousHighWaterMark', 'epoch']);

  function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function isPlainObject(value) {
    if (!isObject(value)) return false;
    const proto = Object.getPrototypeOf(value);
    if (proto === null) return true;
    if (Object.getPrototypeOf(proto) !== null) return false;
    const ctor = Object.getOwnPropertyDescriptor(proto, 'constructor');
    return !!ctor && 'value' in ctor && typeof ctor.value === 'function' && ctor.value.name === 'Object';
  }

  function record(value, label, allowedKeys, requiredKeys) {
    try {
      if (!isPlainObject(value)) return { ok: false, error: label + ' must be a plain object.' };
      const keys = Reflect.ownKeys(value);
      if (keys.some((key) => typeof key !== 'string')) {
        return { ok: false, error: label + ' must not contain symbol keys.' };
      }
      const values = Object.create(null);
      for (const key of keys) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
          return { ok: false, error: label + '.' + key + ' must be an own data property.' };
        }
        if (allowedKeys && !allowedKeys.includes(key)) {
          return { ok: false, error: label + ' has unexpected key "' + key + '".' };
        }
        values[key] = descriptor.value;
      }
      if (requiredKeys) {
        for (const key of requiredKeys) {
          if (!Object.prototype.hasOwnProperty.call(values, key)) {
            return { ok: false, error: label + ' is missing "' + key + '".' };
          }
        }
      }
      return { ok: true, values };
    } catch (error) {
      return { ok: false, error: label + ' could not be safely inspected.' };
    }
  }

  function fail(code, message, extra) {
    return Object.assign({ ok: false, errors: ['[' + code + '] ' + message] }, extra || {});
  }

  function success(extra) {
    return Object.assign({ ok: true, errors: [] }, extra || {});
  }

  function validateEpochLease(lease) {
    const parsed = record(lease, 'epoch lease', LEASE_KEYS, LEASE_KEYS);
    if (!parsed.ok) return fail('E_LEASE_SHAPE', parsed.error, { lease: null });
    const value = parsed.values;
    if (value.schemaVersion !== SCHEMA_VERSION) {
      return fail('E_LEASE_VERSION', 'epoch lease schemaVersion must equal ' + SCHEMA_VERSION + '.', { lease: null });
    }
    if (!Number.isInteger(value.previousHighWaterMark) ||
        value.previousHighWaterMark < 0 || value.previousHighWaterMark >= MAX_EPOCH) {
      return fail('E_LEASE_HIGH_WATER', 'previousHighWaterMark must be an integer in [0, 0xFFFFFFFE].', { lease: null });
    }
    if (!Number.isInteger(value.epoch) || value.epoch < 1 || value.epoch > MAX_EPOCH) {
      return fail('E_LEASE_EPOCH', 'epoch must be a positive uint32.', { lease: null });
    }
    if (value.epoch !== value.previousHighWaterMark + 1) {
      return fail('E_LEASE_SEQUENCE', 'epoch must equal previousHighWaterMark + 1.', { lease: null });
    }
    const normalized = Object.freeze({
      schemaVersion: SCHEMA_VERSION,
      previousHighWaterMark: value.previousHighWaterMark,
      epoch: value.epoch,
    });
    return success({ lease: normalized });
  }

  function createStore(input) {
    try {
      const parsed = record(input, 'store input', CREATE_KEYS, []);
    if (!parsed.ok) return fail('E_STORE_INPUT', parsed.error, { store: null });

    const values = parsed.values;
    const indexedDB = Object.prototype.hasOwnProperty.call(values, 'indexedDB')
      ? values.indexedDB
      : root.indexedDB;
    const databaseName = Object.prototype.hasOwnProperty.call(values, 'databaseName')
      ? values.databaseName
      : DEFAULT_DATABASE_NAME;

    if (!indexedDB || typeof indexedDB.open !== 'function') {
      return fail('E_INDEXEDDB_UNAVAILABLE', 'IndexedDB is unavailable; no fallback epoch will be generated.', { store: null });
    }
    if (typeof databaseName !== 'string' || databaseName.length === 0 || databaseName.length > 128) {
      return fail('E_DATABASE_NAME', 'databaseName must be a non-empty string of at most 128 characters.', { store: null });
    }

    function openDatabase() {
      return new Promise((resolve, reject) => {
        let request;
        let settled = false;
        try {
          request = indexedDB.open(databaseName, DATABASE_VERSION);
        } catch (error) {
          reject({ code: 'E_DATABASE_OPEN', message: 'IndexedDB open threw.' });
          return;
        }

        request.onupgradeneeded = () => {
          try {
            const db = request.result;
            if (!db.objectStoreNames.contains(OBJECT_STORE_NAME)) {
              db.createObjectStore(OBJECT_STORE_NAME);
            }
          } catch (error) {
            try { request.transaction && request.transaction.abort(); } catch (_) {}
          }
        };

        request.onblocked = () => {
          if (settled) return;
          settled = true;
          reject({ code: 'E_DATABASE_BLOCKED', message: 'IndexedDB upgrade/open is blocked by another connection.' });
        };

        request.onerror = () => {
          if (settled) return;
          settled = true;
          reject({ code: 'E_DATABASE_OPEN', message: 'IndexedDB could not open the epoch database.' });
        };

        request.onsuccess = () => {
          const db = request.result;
          if (settled) {
            try { db.close(); } catch (_) {}
            return;
          }
          settled = true;
          try {
            if (!db || !db.objectStoreNames || !db.objectStoreNames.contains(OBJECT_STORE_NAME)) {
              try { db && db.close(); } catch (_) {}
              reject({ code: 'E_DATABASE_SCHEMA', message: 'Epoch database is missing its metadata object store.' });
              return;
            }
            db.onversionchange = () => {
              try { db.close(); } catch (_) {}
            };
            resolve(db);
          } catch (error) {
            try { db && db.close(); } catch (_) {}
            reject({ code: 'E_DATABASE_SCHEMA', message: 'Epoch database schema could not be inspected safely.' });
          }
        };
      });
    }

    async function allocateWorkerEpoch() {
      let db = null;
      try {
        db = await openDatabase();
      } catch (error) {
        return fail(error && error.code || 'E_DATABASE_OPEN', error && error.message || 'IndexedDB open failed.', { lease: null });
      }

      return new Promise((resolve) => {
        let settled = false;
        let transaction;
        let lease = null;
        let failure = null;

        function finish(result) {
          if (settled) return;
          settled = true;
          try { db.close(); } catch (_) {}
          resolve(result);
        }

        try {
          transaction = db.transaction(OBJECT_STORE_NAME, 'readwrite');
        } catch (error) {
          finish(fail('E_TRANSACTION_CREATE', 'Could not create the epoch readwrite transaction.', { lease: null }));
          return;
        }

        transaction.oncomplete = () => {
          if (failure) {
            finish(fail(failure.code, failure.message, { lease: null }));
            return;
          }
          if (!lease) {
            finish(fail('E_TRANSACTION_EMPTY', 'Epoch transaction completed without producing a lease.', { lease: null }));
            return;
          }
          finish(success({ lease }));
        };
        transaction.onerror = () => {
          if (!failure) failure = { code: 'E_TRANSACTION_ERROR', message: 'Epoch readwrite transaction failed.' };
        };
        transaction.onabort = () => {
          finish(fail(failure && failure.code || 'E_TRANSACTION_ABORT', failure && failure.message || 'Epoch readwrite transaction was aborted.', { lease: null }));
        };

        let readRequest;
        try {
          const objectStore = transaction.objectStore(OBJECT_STORE_NAME);
          readRequest = objectStore.get(HIGH_WATER_KEY);
          readRequest.onerror = () => {
            failure = { code: 'E_HIGH_WATER_READ', message: 'Could not read the persisted epoch high-water mark.' };
            try { transaction.abort(); } catch (_) {}
          };
          readRequest.onsuccess = () => {
            if (settled || failure) return;
            const previous = readRequest.result === undefined ? 0 : readRequest.result;
            if (!Number.isInteger(previous) || previous < 0 || previous > MAX_EPOCH) {
              failure = { code: 'E_HIGH_WATER_CORRUPT', message: 'Persisted epoch high-water mark is not a valid uint32.' };
              try { transaction.abort(); } catch (_) {}
              return;
            }
            if (previous === MAX_EPOCH) {
              failure = { code: 'E_EPOCH_EXHAUSTED', message: 'The uint32 epoch space is exhausted; epochs will not wrap or be reused.' };
              try { transaction.abort(); } catch (_) {}
              return;
            }
            const next = previous + 1;
            lease = Object.freeze({
              schemaVersion: SCHEMA_VERSION,
              previousHighWaterMark: previous,
              epoch: next,
            });
            try {
              const writeRequest = objectStore.put(next, HIGH_WATER_KEY);
              writeRequest.onerror = () => {
                if (!failure) failure = { code: 'E_HIGH_WATER_WRITE', message: 'Could not persist the allocated epoch.' };
                try { transaction.abort(); } catch (_) {}
              };
            } catch (error) {
              failure = { code: 'E_HIGH_WATER_WRITE', message: 'Could not persist the allocated epoch.' };
              try { transaction.abort(); } catch (_) {}
            }
          };
        } catch (error) {
          failure = { code: 'E_TRANSACTION_OPERATION', message: 'Epoch read/write operation could not be started.' };
          try { transaction.abort(); } catch (_) {}
        }
      });
    }

    const store = Object.freeze({
      PHASE,
      SCHEMA_VERSION,
      allocateWorkerEpoch,
      validateEpochLease,
    });
      return success({ store });
    } catch (error) {
      return fail('E_STORE_INTERNAL', 'epoch store could not be initialised safely.', { store: null });
    }
  }

  root.AssemblyRuntimeEpochStoreV2 = Object.freeze({
    PHASE,
    SCHEMA_VERSION,
    MAX_EPOCH,
    DEFAULT_DATABASE_NAME,
    createStore,
    validateEpochLease,
  });
})(globalThis);
