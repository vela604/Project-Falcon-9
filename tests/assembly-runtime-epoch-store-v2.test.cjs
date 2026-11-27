'use strict';

const fs = require('fs');
const vm = require('vm');
const path = require('path');

const sourcePath = path.resolve(__dirname, '..', 'js/simJs/core/assemblyRuntimeEpochStoreV2.js');
const source = fs.readFileSync(sourcePath, 'utf8');
const sandbox = { console, Object, Array, Number, Promise, Set, Map, Reflect, Math };
sandbox.globalThis = sandbox;
vm.runInNewContext(source, sandbox, { filename: sourcePath });
const API = sandbox.AssemblyRuntimeEpochStoreV2;

let passed = 0;
let failed = 0;
const failures = [];

function check(label, fn) {
  try {
    const result = fn();
    if (result && typeof result.then === 'function') {
      return result.then(() => {
        passed++;
        console.log('PASS ' + label);
      }).catch((error) => {
        failed++;
        failures.push({ label, error: error && error.stack || String(error) });
        console.error('FAIL ' + label + ': ' + (error && error.message || error));
      });
    }
    passed++;
    console.log('PASS ' + label);
  } catch (error) {
    failed++;
    failures.push({ label, error: error && error.stack || String(error) });
    console.error('FAIL ' + label + ': ' + (error && error.message || error));
  }
}

function assert(value, message) {
  if (!value) throw new Error(message || 'assertion failed');
}

function equal(actual, expected, message) {
  if (!Object.is(actual, expected)) {
    throw new Error((message ? message + ': ' : '') + 'expected ' + String(expected) + ', got ' + String(actual));
  }
}

function expectFailure(result, code) {
  assert(result && result.ok === false, 'expected a failure result');
  assert(result.errors.some((entry) => entry.includes('[' + code + ']')), 'expected error code ' + code + ', got ' + result.errors.join(' | '));
}

class FakeRequest {
  constructor() {
    this.result = undefined;
    this.error = null;
    this.onsuccess = null;
    this.onerror = null;
  }
}

class FakeTransaction {
  constructor(databaseRecord) {
    this.databaseRecord = databaseRecord;
    this.operations = [];
    this.aborted = false;
    this.completed = false;
    this.oncomplete = null;
    this.onerror = null;
    this.onabort = null;
    this._release = null;
    this.pendingWrites = [];
    const previous = databaseRecord.transactionTail;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    this._release = release;
    databaseRecord.transactionTail = previous.then(() => gate);
    queueMicrotask(async () => {
      await previous;
      this._run();
    });
  }

  objectStore(name) {
    const map = this.databaseRecord.stores.get(name);
    if (!map) throw new Error('object store missing: ' + name);
    return {
      get: (key) => {
        const request = new FakeRequest();
        this.operations.push(() => {
          if (this.databaseRecord.failNextReadRequest) {
            this.databaseRecord.failNextReadRequest = false;
            request.error = new Error('simulated read request failure');
            if (typeof request.onerror === 'function') request.onerror({ target: request });
            return;
          }
          request.result = map.has(key) ? map.get(key) : undefined;
          if (typeof request.onsuccess === 'function') request.onsuccess({ target: request });
        });
        return request;
      },
      put: (value, key) => {
        if (this.databaseRecord.failNextWriteSync) {
          this.databaseRecord.failNextWriteSync = false;
          throw new Error('simulated synchronous put failure');
        }
        const request = new FakeRequest();
        this.operations.push(() => {
          if (this.databaseRecord.failNextWriteRequest) {
            this.databaseRecord.failNextWriteRequest = false;
            request.error = new Error('simulated write request failure');
            if (typeof request.onerror === 'function') request.onerror({ target: request });
            this.aborted = true;
            throw request.error;
          }
          this.pendingWrites.push({ map, key, value });
          request.result = key;
          if (typeof request.onsuccess === 'function') request.onsuccess({ target: request });
        });
        return request;
      },
    };
  }

  abort() {
    if (this.completed || this.aborted) return;
    this.aborted = true;
  }

  _run() {
    try {
      if (this.databaseRecord.abortNextTransaction) {
        this.databaseRecord.abortNextTransaction = false;
        this.aborted = true;
      }
      let index = 0;
      while (!this.aborted && index < this.operations.length) {
        this.operations[index++]();
      }
      this.completed = true;
      if (this.aborted) {
        if (typeof this.onabort === 'function') this.onabort({ target: this });
      } else {
        this.pendingWrites.forEach((write) => write.map.set(write.key, write.value));
        if (typeof this.oncomplete === 'function') this.oncomplete({ target: this });
      }
    } catch (error) {
      this.aborted = true;
      this.completed = true;
      if (typeof this.onerror === 'function') this.onerror({ target: this, error });
      if (typeof this.onabort === 'function') this.onabort({ target: this, error });
    } finally {
      this._release();
    }
  }
}

class FakeDatabase {
  constructor(record) {
    this.record = record;
    this.objectStoreNames = {
      contains: (name) => record.stores.has(name),
    };
    this.onversionchange = null;
  }

  createObjectStore(name) {
    if (this.record.stores.has(name)) throw new Error('store already exists');
    this.record.stores.set(name, new Map());
    return {};
  }

  transaction(name, mode) {
    if (this.record.failNextTransactionCreate) {
      this.record.failNextTransactionCreate = false;
      throw new Error('simulated transaction creation failure');
    }
    if (mode !== 'readwrite') throw new Error('unexpected transaction mode');
    return new FakeTransaction(this.record);
  }

  close() {}
}

class FakeIndexedDB {
  constructor() {
    this.databases = new Map();
    this.failOpen = false;
    this.blockOpen = false;
  }

  open(name, version) {
    const request = {
      result: null,
      transaction: { abort() {} },
      onupgradeneeded: null,
      onblocked: null,
      onerror: null,
      onsuccess: null,
    };
    queueMicrotask(() => {
      if (this.blockOpen) {
        if (typeof request.onblocked === 'function') request.onblocked({ target: request });
        return;
      }
      if (this.failOpen) {
        request.error = new Error('open failed');
        if (typeof request.onerror === 'function') request.onerror({ target: request });
        return;
      }
      let record = this.databases.get(name);
      const isNew = !record;
      if (!record) {
        record = {
          version, stores: new Map(), transactionTail: Promise.resolve(), abortNextTransaction: false,
          failNextReadRequest: false, failNextWriteSync: false, failNextWriteRequest: false,
          failNextTransactionCreate: false,
        };
        this.databases.set(name, record);
      }
      request.result = new FakeDatabase(record);
      if (isNew && typeof request.onupgradeneeded === 'function') {
        request.onupgradeneeded({ target: request });
      }
      if (typeof request.onsuccess === 'function') request.onsuccess({ target: request });
    });
    return request;
  }

  setHighWater(databaseName, value) {
    let record = this.databases.get(databaseName);
    if (!record) {
      record = {
        version: 1, stores: new Map([['meta', new Map()]]), transactionTail: Promise.resolve(), abortNextTransaction: false,
        failNextReadRequest: false, failNextWriteSync: false, failNextWriteRequest: false,
        failNextTransactionCreate: false,
      };
      this.databases.set(databaseName, record);
    }
    if (!record.stores.has('meta')) record.stores.set('meta', new Map());
    record.stores.get('meta').set('lastIssuedEpoch', value);
  }

  getHighWater(databaseName) {
    const record = this.databases.get(databaseName);
    return record && record.stores.get('meta') && record.stores.get('meta').get('lastIssuedEpoch');
  }

  abortNext(databaseName) {
    const record = this.databases.get(databaseName);
    if (record) record.abortNextTransaction = true;
  }

  failNext(databaseName, field) {
    const record = this.databases.get(databaseName);
    if (!record) throw new Error('database record not initialized: ' + databaseName);
    record[field] = true;
  }
}

function makeStore(indexedDB, databaseName) {
  return API.createStore({ indexedDB, databaseName: databaseName || 'test-epoch-store' });
}

async function run() {
  await check('W1-EPOCH.01 API is frozen and identifies W1', () => {
    assert(Object.isFrozen(API), 'API must be frozen');
    equal(API.PHASE, 'W1');
    equal(API.SCHEMA_VERSION, 1);
    equal(API.MAX_EPOCH, 0xFFFFFFFF);
  });

  await check('W1-EPOCH.02 first allocation begins at epoch 1', async () => {
    const idb = new FakeIndexedDB();
    const created = makeStore(idb);
    assert(created.ok && Object.isFrozen(created.store), 'store creation failed');
    const result = await created.store.allocateWorkerEpoch();
    assert(result.ok, result.errors.join(' | '));
    equal(result.lease.previousHighWaterMark, 0);
    equal(result.lease.epoch, 1);
    equal(idb.getHighWater('test-epoch-store'), 1);
  });

  await check('W1-EPOCH.03 sequential allocations are strictly monotonic', async () => {
    const idb = new FakeIndexedDB();
    const store = makeStore(idb).store;
    const a = await store.allocateWorkerEpoch();
    const b = await store.allocateWorkerEpoch();
    const c = await store.allocateWorkerEpoch();
    assert(a.ok && b.ok && c.ok, 'an allocation failed');
    equal(a.lease.epoch, 1);
    equal(b.lease.epoch, 2);
    equal(c.lease.epoch, 3);
    equal(c.lease.previousHighWaterMark, 2);
  });

  await check('W1-EPOCH.04 concurrent allocations never duplicate an epoch', async () => {
    const idb = new FakeIndexedDB();
    const a = makeStore(idb).store;
    const b = makeStore(idb).store;
    const results = await Promise.all([
      a.allocateWorkerEpoch(), b.allocateWorkerEpoch(), a.allocateWorkerEpoch(),
      b.allocateWorkerEpoch(), a.allocateWorkerEpoch(), b.allocateWorkerEpoch(),
    ]);
    assert(results.every((item) => item.ok), 'one concurrent allocation failed: ' + results.filter((x) => !x.ok).map((x) => x.errors.join(' ')).join('; '));
    const epochs = results.map((item) => item.lease.epoch).sort((x, y) => x - y);
    equal(new Set(epochs).size, epochs.length, 'duplicate epoch allocated');
    equal(epochs.join(','), '1,2,3,4,5,6');
    equal(idb.getHighWater('test-epoch-store'), 6);
  });

  await check('W1-EPOCH.05 persisted high-water mark survives store/database reopen', async () => {
    const idb = new FakeIndexedDB();
    const first = await makeStore(idb).store.allocateWorkerEpoch();
    assert(first.ok, 'first allocation failed');
    const second = await makeStore(idb).store.allocateWorkerEpoch();
    assert(second.ok, 'second allocation failed');
    equal(second.lease.epoch, 2);
    equal(second.lease.previousHighWaterMark, 1);
  });

  await check('W1-EPOCH.06 a committed epoch remains consumed after simulated worker crash', async () => {
    const idb = new FakeIndexedDB();
    const lease = await makeStore(idb).store.allocateWorkerEpoch();
    assert(lease.ok, 'allocation failed');
    // Simulate the consumer disappearing without acknowledging worker startup.
    const next = await makeStore(idb).store.allocateWorkerEpoch();
    assert(next.ok, 'next allocation failed');
    equal(lease.lease.epoch, 1);
    equal(next.lease.epoch, 2);
  });

  await check('W1-EPOCH.07 transaction is committed before allocation resolves', async () => {
    const idb = new FakeIndexedDB();
    const result = await makeStore(idb).store.allocateWorkerEpoch();
    assert(result.ok, 'allocation failed');
    equal(idb.getHighWater('test-epoch-store'), result.lease.epoch);
  });

  await check('W1-EPOCH.08 IndexedDB absence fails without a fallback', () => {
    const result = API.createStore({ indexedDB: null });
    expectFailure(result, 'E_INDEXEDDB_UNAVAILABLE');
    equal(result.store, null);
  });

  await check('W1-EPOCH.09 database open failure is explicit', async () => {
    const idb = new FakeIndexedDB();
    idb.failOpen = true;
    const result = await makeStore(idb).store.allocateWorkerEpoch();
    expectFailure(result, 'E_DATABASE_OPEN');
    equal(result.lease, null);
  });

  await check('W1-EPOCH.10 blocked database open fails closed', async () => {
    const idb = new FakeIndexedDB();
    idb.blockOpen = true;
    const result = await makeStore(idb).store.allocateWorkerEpoch();
    expectFailure(result, 'E_DATABASE_BLOCKED');
  });

  await check('W1-EPOCH.11 transaction abort does not return an epoch lease', async () => {
    const idb = new FakeIndexedDB();
    const dbName = 'test-aborted-store';
    const first = await makeStore(idb, dbName).store.allocateWorkerEpoch();
    assert(first.ok, 'priming allocation failed');
    idb.abortNext(dbName);
    const aborted = await makeStore(idb, dbName).store.allocateWorkerEpoch();
    expectFailure(aborted, 'E_TRANSACTION_ABORT');
    equal(aborted.lease, null);
    equal(idb.getHighWater(dbName), 1);
  });

  await check('W1-EPOCH.12 corrupt persisted high-water mark is not reset', async () => {
    const idb = new FakeIndexedDB();
    idb.setHighWater('test-epoch-store', '17');
    const result = await makeStore(idb).store.allocateWorkerEpoch();
    expectFailure(result, 'E_HIGH_WATER_CORRUPT');
    equal(idb.getHighWater('test-epoch-store'), '17');
  });

  await check('W1-EPOCH.13 uint32 exhaustion fails without wrapping', async () => {
    const idb = new FakeIndexedDB();
    idb.setHighWater('test-epoch-store', 0xFFFFFFFF);
    const result = await makeStore(idb).store.allocateWorkerEpoch();
    expectFailure(result, 'E_EPOCH_EXHAUSTED');
    equal(result.lease, null);
    equal(idb.getHighWater('test-epoch-store'), 0xFFFFFFFF);
  });

  await check('W1-EPOCH.14 valid leases are normalized and frozen', () => {
    const result = API.validateEpochLease({ schemaVersion: 1, previousHighWaterMark: 8, epoch: 9 });
    assert(result.ok, result.errors.join(' | '));
    assert(Object.isFrozen(result.lease), 'normalized lease must be frozen');
    equal(result.lease.epoch, 9);
  });

  await check('W1-EPOCH.15 malformed and reused lease sequences reject', () => {
    expectFailure(API.validateEpochLease({ schemaVersion: 1, previousHighWaterMark: 8, epoch: 10 }), 'E_LEASE_SEQUENCE');
    expectFailure(API.validateEpochLease({ schemaVersion: 1, previousHighWaterMark: -1, epoch: 0 }), 'E_LEASE_HIGH_WATER');
    expectFailure(API.validateEpochLease({ schemaVersion: 2, previousHighWaterMark: 0, epoch: 1 }), 'E_LEASE_VERSION');
  });

  await check('W1-EPOCH.16 lease validation rejects accessors without invoking them', () => {
    let reads = 0;
    const lease = { schemaVersion: 1, previousHighWaterMark: 0, get epoch() { reads++; return 1; } };
    expectFailure(API.validateEpochLease(lease), 'E_LEASE_SHAPE');
    equal(reads, 0, 'accessor was invoked');
  });

  await check('W1-EPOCH.17 store input rejects unexpected keys and symbols', () => {
    const idb = new FakeIndexedDB();
    expectFailure(API.createStore({ indexedDB: idb, extra: true }), 'E_STORE_INPUT');
    const input = { indexedDB: idb };
    input[Symbol('hidden')] = true;
    expectFailure(API.createStore(input), 'E_STORE_INPUT');
  });

  await check('W1-EPOCH.18 database name validation is bounded', () => {
    expectFailure(API.createStore({ indexedDB: new FakeIndexedDB(), databaseName: '' }), 'E_DATABASE_NAME');
    expectFailure(API.createStore({ indexedDB: new FakeIndexedDB(), databaseName: 'x'.repeat(129) }), 'E_DATABASE_NAME');
  });

  await check('W1-EPOCH.19 hostile proxy input fails closed without escaping the API', () => {
    const hostile = new Proxy({}, { ownKeys() { throw new Error('hostile ownKeys'); } });
    expectFailure(API.createStore(hostile), 'E_STORE_INPUT');
    expectFailure(API.validateEpochLease(hostile), 'E_LEASE_SHAPE');
  });

  await check('W1-EPOCH.20 IndexedDB transaction creation failure returns no lease', async () => {
    const idb = new FakeIndexedDB();
    const name = 'test-transaction-create';
    idb.setHighWater(name, 4);
    idb.failNext(name, 'failNextTransactionCreate');
    const result = await makeStore(idb, name).store.allocateWorkerEpoch();
    expectFailure(result, 'E_TRANSACTION_CREATE');
    equal(result.lease, null);
    equal(idb.getHighWater(name), 4);
  });

  await check('W1-EPOCH.21 read request error aborts and preserves high-water', async () => {
    const idb = new FakeIndexedDB();
    const name = 'test-read-error';
    idb.setHighWater(name, 4);
    idb.failNext(name, 'failNextReadRequest');
    const result = await makeStore(idb, name).store.allocateWorkerEpoch();
    expectFailure(result, 'E_HIGH_WATER_READ');
    equal(result.lease, null);
    equal(idb.getHighWater(name), 4);
  });

  await check('W1-EPOCH.22 synchronous write failure aborts without publishing a lease', async () => {
    const idb = new FakeIndexedDB();
    const name = 'test-sync-write-error';
    idb.setHighWater(name, 4);
    idb.failNext(name, 'failNextWriteSync');
    const result = await makeStore(idb, name).store.allocateWorkerEpoch();
    expectFailure(result, 'E_HIGH_WATER_WRITE');
    equal(result.lease, null);
    equal(idb.getHighWater(name), 4);
  });

  await check('W1-EPOCH.23 asynchronous write request failure rolls back the transaction', async () => {
    const idb = new FakeIndexedDB();
    const name = 'test-async-write-error';
    idb.setHighWater(name, 4);
    idb.failNext(name, 'failNextWriteRequest');
    const result = await makeStore(idb, name).store.allocateWorkerEpoch();
    expectFailure(result, 'E_HIGH_WATER_WRITE');
    equal(result.lease, null);
    equal(idb.getHighWater(name), 4);
  });

  await check('W1-EPOCH.24 default browser IndexedDB and database name are used', async () => {
    const idb = new FakeIndexedDB();
    sandbox.indexedDB = idb;
    const created = API.createStore({});
    assert(created.ok, created.errors.join(' | '));
    const result = await created.store.allocateWorkerEpoch();
    assert(result.ok, result.errors.join(' | '));
    equal(result.lease.epoch, 1);
    equal(idb.getHighWater(API.DEFAULT_DATABASE_NAME), 1);
  });

  await check('W1-EPOCH.25 synchronous IndexedDB open exception fails closed', async () => {
    const idb = { open() { throw new Error('open exception'); } };
    const result = await API.createStore({ indexedDB: idb }).store.allocateWorkerEpoch();
    expectFailure(result, 'E_DATABASE_OPEN');
    equal(result.lease, null);
  });

  await check('W1-EPOCH.26 database missing the metadata store is rejected', async () => {
    const idb = new FakeIndexedDB();
    idb.databases.set('test-missing-store', {
      version: 1, stores: new Map(), transactionTail: Promise.resolve(), abortNextTransaction: false,
      failNextReadRequest: false, failNextWriteSync: false, failNextWriteRequest: false,
      failNextTransactionCreate: false,
    });
    const result = await makeStore(idb, 'test-missing-store').store.allocateWorkerEpoch();
    expectFailure(result, 'E_DATABASE_SCHEMA');
    equal(result.lease, null);
  });

  console.log('\nW1 epoch-store tests: ' + passed + ' passed, ' + failed + ' failed.');
  if (failed) {
    failures.forEach((entry) => console.error('\n' + entry.label + '\n' + entry.error));
    process.exitCode = 1;
  }
}

run().catch((error) => {
  console.error(error && error.stack || error);
  process.exitCode = 1;
});
