#!/usr/bin/env node
'use strict';

// Falcon Heavy W1 integration patcher.
// Applies only to the independently verified repository baseline below.
// It writes backups first and refuses partial writes if any file/hash/anchor differs.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const CLI_ARGS = process.argv.slice(2);
const DRY_RUN = CLI_ARGS.includes('--dry-run');
const ROOT_ARG = CLI_ARGS.find((arg) => arg !== '--dry-run');
const ROOT = path.resolve(ROOT_ARG || process.cwd());
const REQUIRED_W1_MODULES = Object.freeze({
  'js/simJs/core/assemblyRuntimeEpochStoreV2.js': 'bb381f78ac2e4c3c191b098812ae6dbbe446978bcda62eb2d4ff1ec992d14732',
  'js/simJs/core/assemblyRuntimeWorkerBootstrapV2.js': '3deace3e32e01b35efb33eef6573ab9de46f33bbe4f8ee963a0a80f2fb3b0e88',
});
const BASELINE = Object.freeze({
  'simulation.html': '3508435ea65f0f6f9b23a2aa144fea285e4e5d06',
  'js/simJs/main.js': '19761c104342316408eea6b5a41c96679e64e85a',
  'js/simJs/threads/workerBridge.js': '8eaa058103e10a81106f4e50ea4712258f8c4e2e',
  'js/simJs/threads/physics.worker.js': 'c2a46d06e17d4a9215b70fa5112ca5403ead7da4',
  'js/simJs/threads/render.worker.js': 'a76eeab4d8e229d2d77e31e9a5b978133d3966b4',
  'js/simJs/threads/fastforward.worker.js': 'f85945cb5dba415df7796a639825a9db4025e677',
  'js/simJs/view/fastForward.js': '1071f21d6b5def8b2624eb6938a3428af073c2f4',
});

function sha1(buffer) {
  // GitHub's contents API reports Git blob SHA-1, not raw-file SHA-1.
  return crypto.createHash('sha1').update('blob ' + buffer.length + '\0').update(buffer).digest('hex');
}
function sha256(buffer) { return crypto.createHash('sha256').update(buffer).digest('hex'); }
function replaceOnce(source, before, after, label) {
  const first = source.indexOf(before);
  if (first < 0) throw new Error('Patch anchor not found: ' + label);
  if (source.indexOf(before, first + before.length) >= 0) throw new Error('Patch anchor is not unique: ' + label);
  return source.slice(0, first) + after + source.slice(first + before.length);
}
function assertIncludes(source, marker, label) {
  if (!source.includes(marker)) throw new Error('Required source marker not found: ' + label);
}
function patchSimulationHtml(s) {
  const anchor = '  <script src="js/simJs/core/stateBuffer.js"></script>\n  \n  <!-- 3. Worker bridge — after physics.js so `state` exists -->';
  const replacement = [
    '  <script src="js/simJs/core/stateBuffer.js"></script>',
    '  <!-- Falcon Heavy W1 main-thread validation/transport capabilities. -->',
    '  <script src="js/simJs/core/assemblyIdentity.js"></script>',
    '  <script src="js/simJs/core/assemblyRuntimeV2.js"></script>',
    '  <script src="js/simJs/core/assemblyRuntimeStateBufferV2.js"></script>',
    '  <script src="js/simJs/core/assemblyRuntimeTransportV2.js"></script>',
    '  <script src="js/simJs/core/assemblyRuntimeFastForwardGateV2.js"></script>',
    '  <script src="js/simJs/core/assemblyRuntimeEpochStoreV2.js"></script>',
    '  <script src="js/simJs/core/assemblyRuntimeWorkerBootstrapV2.js"></script>',
    '  \n  <!-- 3. Worker bridge — after physics.js so `state` exists -->'
  ].join('\n');
  return replaceOnce(s, anchor, replacement, 'simulation.html Heavy W1 script order');
}

function patchWorkerBridge(s) {
  s = replaceOnce(
    s,
    "  'rocketSim.payloadSplitDone.v1',\n];",
    "  'rocketSim.payloadSplitDone.v1',\n  'rocketSim.assemblies.v1',\n];",
    'workerBridge.js physics hydration assembly key'
  );
  s = replaceOnce(
    s,
    "  WorkerBridge.sendImmediate({ type: 'hydrate', keys });",
    "  const cacheToken = (typeof window !== 'undefined' && typeof window.__WORKER_BUILD_STAMP === 'string')\n    ? window.__WORKER_BUILD_STAMP : null;\n  WorkerBridge.sendImmediate({ type: 'hydrate', keys, cacheToken });",
    'workerBridge.js hydration cache token'
  );
  s = replaceOnce(
    s,
    "} else if (msg.type === 'fullStateError') {\n  console.error('[bridge] captureFullState failed:', msg.message);",
    "} else if (msg.type === 'heavyEpochLeaseAck') {\n  if (window.__heavyW1Coordinator && typeof window.__heavyW1Coordinator.onLeaseAcknowledgement === 'function') {\n    window.__heavyW1Coordinator.onLeaseAcknowledgement(msg.status);\n  }\n} else if (msg.type === 'fullStateError') {\n  console.error('[bridge] captureFullState failed:', msg.message);",
    'workerBridge.js epoch lease acknowledgement route'
  );
  s = replaceOnce(
    s,
    "} else if (msg.type === 'ready') {\n        if (msg.data) applyStateSnapshot(msg.data);",
    "} else if (msg.type === 'ready') {\n        if (window.__heavyW1Coordinator && typeof window.__heavyW1Coordinator.observePhysicsReady === 'function') {\n          window.__heavyW1Coordinator.observePhysicsReady(msg.heavyRoleStatus || { ok: false, errors: ['Physics worker omitted its W1 role status.'] });\n        }\n        if (msg.data) applyStateSnapshot(msg.data);",
    'workerBridge.js physics role-ready route'
  );
  return s;
}

function patchMainJs(s) {
  const coordinator = String.raw`
// Falcon Heavy W1 capability coordination. This is intentionally separate
// from legacy F9 boot: IndexedDB and every Heavy-only worker role are optional.
function initialiseHeavyW1Coordinator() {
  try {
    const w1 = globalThis.AssemblyRuntimeWorkerBootstrapV2;
    const epochApi = globalThis.AssemblyRuntimeEpochStoreV2;
    if (!w1 || !epochApi) {
      window.__heavyW1Status = { stage: 'unavailable', capabilityReady: false, errors: ['W1 main-thread modules are unavailable.'] };
      return null;
    }
    const mainStatus = w1.validateRoleEnvironment({ role: 'main', root: globalThis });
    const made = w1.createReadinessCoordinator({ epochStore: epochApi });
    if (!mainStatus.ok || !made.ok) {
      window.__heavyW1Status = { stage: 'unavailable', capabilityReady: false, errors: mainStatus.errors.concat(made.errors || []) };
      return null;
    }

    const coordinator = made.coordinator;
    coordinator.observeRoleStatus('main', mainStatus);
    let epochFinished = false;
    let deliverySent = false;

    function publishStatus() {
      window.__heavyW1Status = coordinator.getStatus();
    }
    function tryDeliverLease() {
      if (deliverySent || !epochFinished) { publishStatus(); return; }
      const claim = coordinator.claimLeaseForDelivery();
      if (claim.ok) {
        deliverySent = true;
        // WorkerBridge queues this safely until the ordinary F9 ready event.
        WorkerBridge.send({ type: 'installHeavyEpochLease', lease: claim.lease });
      }
      publishStatus();
    }

    const api = Object.freeze({
      observePhysicsReady(status) {
        coordinator.observeRoleStatus('physics', status);
        tryDeliverLease();
      },
      observeRenderReady(status) {
        coordinator.observeRoleStatus('render', status);
        tryDeliverLease();
      },
      onLeaseAcknowledgement(status) {
        coordinator.observeLeaseAcknowledgement(status);
        publishStatus();
      },
      getStatus() { return coordinator.getStatus(); },
    });
    window.__heavyW1Coordinator = api;
    publishStatus();

    // Allocation starts asynchronously and never gates physics/render/F9 boot.
    let storeResult;
    try { storeResult = epochApi.createStore({ indexedDB: globalThis.indexedDB }); }
    catch (error) { storeResult = { ok: false, errors: ['IndexedDB epoch-store initialisation threw.'] }; }
    if (!storeResult || !storeResult.ok || !storeResult.store) {
      epochFinished = true;
      coordinator.observeEpochAllocation(storeResult || { ok: false, errors: ['Epoch store was unavailable.'] });
      publishStatus();
      return api;
    }
    storeResult.store.allocateWorkerEpoch().then((result) => {
      epochFinished = true;
      coordinator.observeEpochAllocation(result);
      tryDeliverLease();
    }).catch(() => {
      epochFinished = true;
      coordinator.observeEpochAllocation({ ok: false, errors: ['Durable worker epoch allocation failed.'] });
      publishStatus();
    });
    return api;
  } catch (error) {
    window.__heavyW1Status = { stage: 'unavailable', capabilityReady: false, errors: ['W1 coordinator failed closed.'] };
    return null;
  }
}

`;
  s = replaceOnce(s, 'function bootstrap() {\n', coordinator + 'function bootstrap() {\n', 'main.js W1 coordinator helper insertion');
  s = replaceOnce(
    s,
    'function bootstrap() {\n  // Worker ko pehle spawn karo aur hydrate karo.',
    'function bootstrap() {\n  initialiseHeavyW1Coordinator();\n  // Worker ko pehle spawn karo aur hydrate karo.',
    'main.js W1 coordinator startup call'
  );
  s = replaceOnce(
    s,
    "    renderWorker.onmessage = (e) => {\n    const msg = e.data;\n    if (msg.type === 'dbg-bodies' || msg.type === 'dbg-bodies-error') {",
    "    renderWorker.onmessage = (e) => {\n    const msg = e.data;\n    if (msg.type === 'ready') {\n      if (window.__heavyW1Coordinator && typeof window.__heavyW1Coordinator.observeRenderReady === 'function') {\n        window.__heavyW1Coordinator.observeRenderReady(msg.heavyRoleStatus || { ok: false, errors: ['Render worker omitted its W1 role status.'] });\n      }\n    } else if (msg.type === 'dbg-bodies' || msg.type === 'dbg-bodies-error') {",
    'main.js render W1 readiness route'
  );
  s = replaceOnce(
    s,
    "    renderWorker.postMessage({ type: 'hydrate', keys: hydrateKeys });",
    "    const heavyCacheToken = (typeof window !== 'undefined' && typeof window.__WORKER_BUILD_STAMP === 'string')\n      ? window.__WORKER_BUILD_STAMP : null;\n    renderWorker.postMessage({ type: 'hydrate', keys: hydrateKeys, cacheToken: heavyCacheToken });",
    'main.js render hydration cache token'
  );
  return s;
}

function patchPhysicsWorker(s) {
  s = replaceOnce(
    s,
    'let bootstrapped = false;\nlet running = false;',
    "let bootstrapped = false;\nlet heavyW1RoleStatus = { ok: false, errors: ['Heavy W1 role has not been validated.'] };\nlet heavyEpochLease = null;\nlet running = false;",
    'physics.worker.js W1 state declarations'
  );
  const leaseHelper = String.raw`
// W1 accepts exactly one already-committed main-thread epoch lease. This
// stores a normalized immutable value for W2; it does not create an owner.
function _acceptHeavyW1EpochLease(rawLease) {
  try {
    if (!heavyW1RoleStatus.ok || !rawLease || typeof rawLease !== 'object' || Array.isArray(rawLease)) {
      return { ok: false, errors: ['Physics W1 role or epoch lease is unavailable.'] };
    }
    const keys = Reflect.ownKeys(rawLease);
    const expected = ['schemaVersion', 'previousHighWaterMark', 'epoch'];
    if (keys.length !== expected.length || keys.some((key) => typeof key !== 'string' || !expected.includes(key))) {
      return { ok: false, errors: ['Epoch lease shape is invalid.'] };
    }
    const values = Object.create(null);
    for (const key of expected) {
      const descriptor = Object.getOwnPropertyDescriptor(rawLease, key);
      if (!descriptor || !('value' in descriptor)) return { ok: false, errors: ['Epoch lease contains an accessor.'] };
      values[key] = descriptor.value;
    }
    if (values.schemaVersion !== 1 || !Number.isInteger(values.previousHighWaterMark) ||
        values.previousHighWaterMark < 0 || values.previousHighWaterMark >= 0xFFFFFFFF ||
        !Number.isInteger(values.epoch) || values.epoch !== values.previousHighWaterMark + 1 ||
        values.epoch > 0xFFFFFFFF) {
      return { ok: false, errors: ['Epoch lease sequence or version is invalid.'] };
    }
    if (heavyEpochLease) {
      const sameLease = heavyEpochLease.schemaVersion === values.schemaVersion &&
        heavyEpochLease.previousHighWaterMark === values.previousHighWaterMark &&
        heavyEpochLease.epoch === values.epoch;
      return sameLease
        ? { ok: true, errors: [] }
        : { ok: false, errors: ['A different epoch lease was already fixed for this worker lifetime.'] };
    }
    const identityName = ['Assembly', 'Identity'].join('');
    const identity = globalThis[identityName];
    if (!identity || typeof identity.makeInitialStamp !== 'function') {
      return { ok: false, errors: ['P1 epoch validator is unavailable.'] };
    }
    const stampResult = identity.makeInitialStamp(values.epoch);
    if (!stampResult || stampResult.ok !== true || !stampResult.value) {
      return { ok: false, errors: ['P1 rejected the allocated worker epoch.'] };
    }
    heavyEpochLease = Object.freeze({
      schemaVersion: values.schemaVersion,
      previousHighWaterMark: values.previousHighWaterMark,
      epoch: values.epoch,
      initialStamp: stampResult.value,
    });
    globalThis.__ASSEMBLY_RUNTIME_EPOCH_LEASE__ = heavyEpochLease;
    return { ok: true, errors: [] };
  } catch (error) {
    return { ok: false, errors: ['Epoch lease validation failed closed.'] };
  }
}

`;
  s = replaceOnce(s, '// ---- Message handler ----\n', leaseHelper + '// ---- Message handler ----\n', 'physics.worker.js W1 epoch-lease validator insertion');

  const heavyLoad = String.raw`
      // Optional Heavy W1 import/validation stage. A failure here must never
      // turn a healthy legacy F9 boot into the existing bootError path.
      try {
        const token = (typeof msg.cacheToken === 'string' && msg.cacheToken.length)
          ? '?v=' + encodeURIComponent(msg.cacheToken) : '';
        importScripts('../core/assemblyRuntimeWorkerBootstrapV2.js' + token);
        const bootstrapApi = globalThis.AssemblyRuntimeWorkerBootstrapV2;
        const loaded = bootstrapApi.loadRole({
          role: 'physics',
          root: globalThis,
          cacheToken: msg.cacheToken,
          loadScripts: (paths) => importScripts(...paths),
        });
        heavyW1RoleStatus = { ok: loaded.ok === true, errors: Array.isArray(loaded.errors) ? loaded.errors.slice() : ['W1 physics role returned malformed status.'] };
      } catch (heavyError) {
        heavyW1RoleStatus = { ok: false, errors: ['W1 physics-only imports or validation failed.'] };
        console.warn('[physics_worker] Heavy W1 unavailable; continuing legacy F9 boot.', heavyError);
      }

`;
  s = replaceOnce(s, '      );\n\n      bootstrapped = true;', '      );\n\n' + heavyLoad + '      bootstrapped = true;', 'physics.worker.js guarded Heavy import stage');
  s = replaceOnce(
    s,
    "      self.postMessage({ type: 'ready', data: snap }, [bootHotBuf.buffer]);",
    "      self.postMessage({ type: 'ready', data: snap, heavyRoleStatus: heavyW1RoleStatus }, [bootHotBuf.buffer]);",
    'physics.worker.js W1 role status in ready message'
  );
  s = replaceOnce(
    s,
    '  if (!bootstrapped) return; // ignore anything before hydration\n\n  // ---- PHASE 3: guidance worker connects here once, right after its own',
    "  if (!bootstrapped) return; // ignore anything before hydration\n\n  if (msg.type === 'installHeavyEpochLease') {\n    const status = _acceptHeavyW1EpochLease(msg.lease);\n    self.postMessage({ type: 'heavyEpochLeaseAck', status });\n    return;\n  }\n\n  // ---- PHASE 3: guidance worker connects here once, right after its own",
    'physics.worker.js epoch lease message handler'
  );
  return s;
}

function patchRenderWorker(s) {
  const heavyLoad = String.raw`
    // Optional Heavy render-receiver validation. Legacy rendering remains ready
    // even when any Heavy-only module is unavailable.
    let heavyRoleStatus = { ok: false, errors: ['Heavy render role has not been validated.'] };
    try {
      const token = (typeof msg.cacheToken === 'string' && msg.cacheToken.length)
        ? '?v=' + encodeURIComponent(msg.cacheToken) : '';
      importScripts('../core/assemblyRuntimeWorkerBootstrapV2.js' + token);
      const loaded = globalThis.AssemblyRuntimeWorkerBootstrapV2.loadRole({
        role: 'render',
        root: globalThis,
        cacheToken: msg.cacheToken,
        loadScripts: (paths) => importScripts(...paths),
      });
      heavyRoleStatus = { ok: loaded.ok === true, errors: Array.isArray(loaded.errors) ? loaded.errors.slice() : ['W1 render role returned malformed status.'] };
    } catch (heavyError) {
      heavyRoleStatus = { ok: false, errors: ['W1 render-only imports or validation failed.'] };
      console.warn('[render.worker] Heavy render capability unavailable; continuing legacy rendering.', heavyError);
    }

`;
  s = replaceOnce(s, ');\n    \n    initCanvas = function() {};', ');\n\n' + heavyLoad + '    initCanvas = function() {};', 'render.worker.js guarded Heavy import stage');
  s = replaceOnce(s, "    self.postMessage({ type: 'ready' });", "    self.postMessage({ type: 'ready', heavyRoleStatus });", 'render.worker.js role status in ready message');
  return s;
}

function patchFastForwardWorker(s) {
  const heavyLoad = String.raw`
    // Fast Forward is a separate legacy physics copy. W1 gives it W5 policy
    // only; it never receives P1/P2/P3/P4 or a Heavy runtime owner.
    try {
      const token = (typeof msg.cacheToken === 'string' && msg.cacheToken.length)
        ? '?v=' + encodeURIComponent(msg.cacheToken) : '';
      importScripts('../core/assemblyRuntimeWorkerBootstrapV2.js' + token);
      const loaded = globalThis.AssemblyRuntimeWorkerBootstrapV2.loadRole({
        role: 'fastForward',
        root: globalThis,
        cacheToken: msg.cacheToken,
        loadScripts: (paths) => importScripts(...paths),
      });
      globalThis.__HEAVY_FAST_FORWARD_W1_STATUS__ = {
        ok: loaded.ok === true,
        errors: Array.isArray(loaded.errors) ? loaded.errors.slice() : ['W1 Fast Forward role returned malformed status.'],
      };
    } catch (heavyError) {
      globalThis.__HEAVY_FAST_FORWARD_W1_STATUS__ = { ok: false, errors: ['W1 Fast Forward policy import/validation failed.'] };
      console.warn('[fastforward.worker] Heavy Fast Forward gate unavailable; legacy F9 path remains active.', heavyError);
    }

`;
  s = replaceOnce(s, "  '../guidance/guidance.js?v=20241117-29'\n);\n    // [FF-BOOT]", "  '../guidance/guidance.js?v=20241117-29'\n);\n\n" + heavyLoad + '    // [FF-BOOT]', 'fastforward.worker.js W5-only role bootstrap');
  return s;
}

function patchFastForwardController(s) {
  s = replaceOnce(
    s,
    "      type: 'run',\n      storageKeys: buildStorageKeys(),",
    "      type: 'run',\n      storageKeys: buildStorageKeys(),\n      cacheToken: _wBuildStampFF,",
    'fastForward.js cache token in FF run envelope'
  );
  return s;
}

function main() {
  if (!fs.existsSync(path.join(ROOT, 'simulation.html')) || !fs.existsSync(path.join(ROOT, 'js/simJs/main.js'))) {
    throw new Error('Target does not look like the Project-Falcon-9 repository root: ' + ROOT);
  }

  for (const [relative, expected] of Object.entries(REQUIRED_W1_MODULES)) {
    const absolute = path.join(ROOT, relative);
    if (!fs.existsSync(absolute)) throw new Error('Required W1 module is missing (extract the W1 package first): ' + relative);
    const actual = sha256(fs.readFileSync(absolute));
    if (actual !== expected) throw new Error('W1 module checksum mismatch for ' + relative + '. Expected ' + expected + ', got ' + actual + '. No files were changed.');
  }

  const originals = new Map();
  for (const [relative, expected] of Object.entries(BASELINE)) {
    const absolute = path.join(ROOT, relative);
    if (!fs.existsSync(absolute)) throw new Error('Required target file is missing: ' + relative);
    const bytes = fs.readFileSync(absolute);
    const actual = sha1(bytes);
    if (actual !== expected) {
      throw new Error('Baseline mismatch for ' + relative + '\nExpected SHA-1: ' + expected + '\nActual SHA-1:   ' + actual + '\nNo files were changed.');
    }
    originals.set(relative, bytes.toString('utf8'));
  }

  const patched = new Map();
  patched.set('simulation.html', patchSimulationHtml(originals.get('simulation.html')));
  patched.set('js/simJs/main.js', patchMainJs(originals.get('js/simJs/main.js')));
  patched.set('js/simJs/threads/workerBridge.js', patchWorkerBridge(originals.get('js/simJs/threads/workerBridge.js')));
  patched.set('js/simJs/threads/physics.worker.js', patchPhysicsWorker(originals.get('js/simJs/threads/physics.worker.js')));
  patched.set('js/simJs/threads/render.worker.js', patchRenderWorker(originals.get('js/simJs/threads/render.worker.js')));
  patched.set('js/simJs/threads/fastforward.worker.js', patchFastForwardWorker(originals.get('js/simJs/threads/fastforward.worker.js')));
  patched.set('js/simJs/view/fastForward.js', patchFastForwardController(originals.get('js/simJs/view/fastForward.js')));

  // Ensure no target changes until every file has passed all baseline and anchor checks.
  if (DRY_RUN) {
    console.log('[W1] Dry-run passed for ' + patched.size + ' source files. No files were changed.');
    return;
  }
  const backupRoot = path.resolve(ROOT, '..', 'W1-Integration-Backup-' + new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14));
  fs.mkdirSync(backupRoot, { recursive: true });
  for (const [relative, content] of originals) {
    const destination = path.join(backupRoot, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, content, 'utf8');
  }
  for (const [relative, content] of patched) {
    const absolute = path.join(ROOT, relative);
    const temp = absolute + '.w1-tmp';
    fs.writeFileSync(temp, content, 'utf8');
    fs.renameSync(temp, absolute);
  }
  console.log('[W1] Integrated seven files successfully.');
  console.log('[W1] Backup: ' + backupRoot);
  console.log('[W1] No Git commit or push was performed.');
}

module.exports = {
  patchSimulationHtml, patchWorkerBridge, patchMainJs, patchPhysicsWorker,
  patchRenderWorker, patchFastForwardWorker, patchFastForwardController,
};

if (require.main === module) {
  try { main(); }
  catch (error) { console.error('[W1] ABORTED:', error && error.message ? error.message : error); process.exitCode = 1; }
}
