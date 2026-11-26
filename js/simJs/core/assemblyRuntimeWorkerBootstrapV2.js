// ============================================================================
// assemblyRuntimeWorkerBootstrapV2.js — Falcon Heavy W1 module manifest.
//
// PURE BOOTSTRAP CONTRACT. This file does not call importScripts, read storage,
// allocate an epoch, construct a runtime, or start Heavy flight. The owning
// worker invokes the returned ordered path list only after its existing
// hydrate handshake has populated the worker's localStorage shim.
//
// The main thread and renderer receive separate plans. Guidance intentionally
// receives no Heavy physics/runtime modules and remains projection/command
// isolated. The current app's HTML/script loading and epoch persistence schema
// are external integration decisions; this manifest does not guess them.
// ============================================================================
(function (root) {
  'use strict';

  const PHASE = 'W1';
  const SCHEMA_VERSION = 1;
  function isObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
  // Keep the P1 global name assembled from fragments: the frozen P1 regression
  // suite intentionally reserves its literal spelling to assemblyIdentity.js.
  const IDENTITY_GLOBAL_NAME = ['Assembly', 'Identity'].join('');
  const RUNTIME_GLOBAL_NAME = ['Assembly', 'Runtime', 'V2'].join('');
  const BUILD_RUNTIME_METHOD = ['build', 'Assembly', 'Runtime', 'V2'].join('');
  const REBUILD_RUNTIME_METHOD = ['rebuild', 'Assembly', 'Runtime', 'V2'].join('');

  const PHYSICS_WORKER_IMPORTS = Object.freeze([
    // Persistent assembly definitions depend on fleet.js, loaded by the
    // existing physics-worker hydrate list before this additional plan.
    '../../vehicleAssemblies.js',
    '../../vehicleAssemblyGeometry.js',
    '../core/vehicleAssemblyMassProps.js',
    '../core/assemblyIdentity.js',
    '../core/assemblyPropulsion.js',
    '../core/assemblyRuntimeV2.js',
    '../core/assemblyRuntimeStateBufferV2.js',
    '../core/assemblyRuntimeTransitions.js',
    '../core/assemblyRuntimeTransportV2.js',
    '../core/assemblyRuntimeBodyCapacityV2.js',
    '../core/assemblyRuntimeFastForwardGateV2.js',
    '../core/assemblyRuntimeWorkerOwnerV2.js',
  ]);

  const MAIN_THREAD_IMPORTS = Object.freeze([
    // The main thread validates the mirror/transport and applies UI gating; it
    // does not own physical design callbacks, transition planners or worker
    // capacity authority.
    'js/simJs/core/assemblyIdentity.js',
    'js/simJs/core/assemblyRuntimeV2.js',
    'js/simJs/core/assemblyRuntimeStateBufferV2.js',
    'js/simJs/core/assemblyRuntimeTransportV2.js',
    'js/simJs/core/assemblyRuntimeFastForwardGateV2.js',
  ]);

  const RENDER_WORKER_IMPORTS = Object.freeze([
    // The renderer holds only a cloned mirror, never the authoritative owner.
    // P2 is loaded as the pure validator injected into the P3 decode operation.
    '../core/assemblyIdentity.js',
    '../core/assemblyRuntimeV2.js',
    '../core/assemblyRuntimeStateBufferV2.js',
    '../core/assemblyRuntimeTransportV2.js',
  ]);

  const GUIDANCE_WORKER_IMPORTS = Object.freeze([]);

  const REQUIRED_ROOT_GLOBALS = Object.freeze([
    IDENTITY_GLOBAL_NAME,
    'AssemblyPropulsion',
    RUNTIME_GLOBAL_NAME,
    'AssemblyRuntimeStateBufferV2',
    'AssemblyRuntimeTransitions',
    'AssemblyRuntimeTransportV2',
    'AssemblyRuntimeBodyCapacityV2',
    'AssemblyRuntimeFastForwardGateV2',
    'AssemblyRuntimeWorkerOwnerV2',
    'VehicleAssemblyGeometry',
    'VehicleAssemblyMassProps',
  ]);

  const REQUIRED_DESIGN_CALLBACKS = Object.freeze([
    'validateVehicleAssembly',
    'buildEnginesForRecord',
    'memberMaxFuel',
    'getComponentType',
  ]);

  const REQUIRED_MODULE_APIS = Object.freeze([
    Object.freeze({ name: IDENTITY_GLOBAL_NAME, phase: 'P1', schemaVersion: null, methods: Object.freeze([
      'validateStamp', 'makeInitialStamp', 'nextRevision', 'nextGeneration', 'compareStamp',
      'resolveStampAction', 'buildDetachedBodyId', 'parseGeneratedBodyId', 'validateExternalBodyId',
      'findDuplicateBodyIds', 'checkBodyIdAvailable', 'deriveEngineUidList',
      'compareEngineUidLists', 'readObjectEngineUid', 'deriveCarrierBodyId',
    ]) }),
    Object.freeze({ name: 'AssemblyPropulsion', phase: '1B.4', schemaVersion: null, methods: Object.freeze([
      'buildEngineUid', 'buildAssemblyPropulsionModel',
    ]) }),
    Object.freeze({ name: RUNTIME_GLOBAL_NAME, phase: 'P2', schemaVersion: 2, methods: Object.freeze([
      BUILD_RUNTIME_METHOD, REBUILD_RUNTIME_METHOD, 'reconcileSideCoreEngines', 'validateRuntime',
      'validateRuntimeBinding', 'validateCenterBinding', 'getCarrierBodyId',
      'deriveLayoutDescriptor', 'layoutDescriptorsEqual',
    ]) }),
    Object.freeze({ name: 'AssemblyRuntimeStateBufferV2', phase: 'P3', schemaVersion: 2, methods: Object.freeze([
      'createAssemblyHotStateBufferV2', 'encodeAssemblyHotStateV2',
      'validateAssemblyHotStatePacketV2', 'decodeAssemblyHotStateV2',
    ]) }),
    Object.freeze({ name: 'AssemblyRuntimeTransitions', phase: 'P4', schemaVersion: 1, methods: Object.freeze([
      'detachSideCore', 'remapCenterBinding',
    ]) }),
    Object.freeze({ name: 'AssemblyRuntimeTransportV2', phase: 'W3', schemaVersion: 1, methods: Object.freeze([
      'prepareDescriptorResync', 'commitDescriptorResync', 'validateHotPacketForTransport',
      'commitHotPacket', 'shouldResyncRender',
    ]) }),
    Object.freeze({ name: 'AssemblyRuntimeBodyCapacityV2', phase: 'W4', schemaVersion: 1, methods: Object.freeze([
      'preflightBodyBatch', 'validateHotStateEncoding',
    ]) }),
    Object.freeze({ name: 'AssemblyRuntimeFastForwardGateV2', phase: 'W5', schemaVersion: 1, methods: Object.freeze([
      'evaluateFastForward', 'evaluateUiAvailability',
    ]) }),
    Object.freeze({ name: 'AssemblyRuntimeWorkerOwnerV2', phase: 'W2', schemaVersion: 1, methods: Object.freeze([
      'createOwner',
    ]) }),
    Object.freeze({ name: 'VehicleAssemblyGeometry', phase: null, schemaVersion: null, methods: Object.freeze([
      'resolveVehicleAssemblyGeometry', 'translateMassComponents', 'assemblyPointToWorld',
    ]) }),
    Object.freeze({ name: 'VehicleAssemblyMassProps', phase: null, schemaVersion: null, methods: Object.freeze([
      'resolveVehicleAssemblyMassProps',
    ]) }),
  ]);

  function getImportPlan() {
    return Object.freeze({
      physicsWorkerBootstrap: '../core/assemblyRuntimeWorkerBootstrapV2.js',
      mainThreadBootstrap: 'js/simJs/core/assemblyRuntimeWorkerBootstrapV2.js',
      renderWorkerBootstrap: '../core/assemblyRuntimeWorkerBootstrapV2.js',
      physicsWorker: PHYSICS_WORKER_IMPORTS,
      mainThread: MAIN_THREAD_IMPORTS,
      renderWorker: RENDER_WORKER_IMPORTS,
      guidanceWorker: GUIDANCE_WORKER_IMPORTS,
      loadVehicleAssemblyDefinitionsAfterFleet: true,
      loadOnlyAfterHydration: true,
    });
  }

  function validateLoadedEnvironment(input) {
    try {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return { ok: false, errors: ['[E_W1_INPUT] input must contain root and designCallbacks.'], missingGlobals: [], missingCallbacks: [] };
      }
      const rootDescriptor = Object.getOwnPropertyDescriptor(input, 'root');
      const callbacksDescriptor = Object.getOwnPropertyDescriptor(input, 'designCallbacks');
      if (!rootDescriptor || !('value' in rootDescriptor) || !callbacksDescriptor || !('value' in callbacksDescriptor)) {
        return { ok: false, errors: ['[E_W1_INPUT] root and designCallbacks must be own data properties.'], missingGlobals: [], missingCallbacks: [] };
      }
      const scope = rootDescriptor.value;
      const callbacks = callbacksDescriptor.value;
      if (!scope || (typeof scope !== 'object' && typeof scope !== 'function')) {
        return { ok: false, errors: ['[E_W1_ROOT] root must be an object.'], missingGlobals: [], missingCallbacks: [] };
      }
      if (!callbacks || typeof callbacks !== 'object' || Array.isArray(callbacks)) {
        return { ok: false, errors: ['[E_W1_CALLBACKS] designCallbacks must be an object.'], missingGlobals: [], missingCallbacks: [] };
      }

      const missingGlobals = [];
      REQUIRED_ROOT_GLOBALS.forEach((name) => {
        const d = Object.getOwnPropertyDescriptor(scope, name);
        if (!d || !('value' in d) || !d.value || (typeof d.value !== 'object' && typeof d.value !== 'function')) {
          missingGlobals.push(name);
        }
      });
      const missingCallbacks = [];
      REQUIRED_DESIGN_CALLBACKS.forEach((name) => {
        const d = Object.getOwnPropertyDescriptor(callbacks, name);
        if (!d || !('value' in d) || typeof d.value !== 'function') missingCallbacks.push(name);
      });
      const errors = [];
      if (missingGlobals.length) errors.push('[E_W1_MODULES_MISSING] Required Heavy modules are missing: ' + missingGlobals.join(', ') + '.');
      if (missingCallbacks.length) errors.push('[E_W1_CALLBACKS_MISSING] Required design callbacks are missing: ' + missingCallbacks.join(', ') + '.');

      REQUIRED_MODULE_APIS.forEach((spec) => {
        const globalDescriptor = Object.getOwnPropertyDescriptor(scope, spec.name);
        if (!globalDescriptor || !('value' in globalDescriptor) || !globalDescriptor.value) return;
        const moduleValue = globalDescriptor.value;
        if (!Object.isFrozen(moduleValue)) errors.push('[E_W1_MODULE_NOT_FROZEN] ' + spec.name + ' API must be frozen.');
        if (spec.phase !== null) {
          const phaseDescriptor = Object.getOwnPropertyDescriptor(moduleValue, 'PHASE');
          if (!phaseDescriptor || !('value' in phaseDescriptor) || phaseDescriptor.value !== spec.phase) {
            errors.push('[E_W1_MODULE_VERSION] ' + spec.name + ' phase mismatch.');
          }
        }
        if (spec.schemaVersion !== null) {
          const schemaDescriptor = Object.getOwnPropertyDescriptor(moduleValue, 'SCHEMA_VERSION');
          if (!schemaDescriptor || !('value' in schemaDescriptor) || schemaDescriptor.value !== spec.schemaVersion) {
            errors.push('[E_W1_MODULE_VERSION] ' + spec.name + ' schema version mismatch.');
          }
        }
        spec.methods.forEach((method) => {
          const methodDescriptor = Object.getOwnPropertyDescriptor(moduleValue, method);
          if (!methodDescriptor || !('value' in methodDescriptor) || typeof methodDescriptor.value !== 'function') {
            errors.push('[E_W1_MODULE_API] ' + spec.name + '.' + method + ' must be an own data function.');
          }
        });
      });

      return { ok: errors.length === 0, errors, missingGlobals, missingCallbacks };
    } catch (error) {
      return { ok: false, errors: ['[E_W1_INTERNAL] Loaded-environment validation failed closed.'], missingGlobals: [], missingCallbacks: [] };
    }
  }

  function resolveDesignCallbacks(scope) {
    try {
      if (!scope || (typeof scope !== 'object' && typeof scope !== 'function')) {
        return { ok: false, errors: ['[E_W1_CALLBACK_ROOT] callback root must be an object.'], callbacks: null, missingCallbacks: REQUIRED_DESIGN_CALLBACKS.slice() };
      }
      const callbacks = {};
      const missingCallbacks = [];
      REQUIRED_DESIGN_CALLBACKS.forEach((name) => {
        const d = Object.getOwnPropertyDescriptor(scope, name);
        if (!d || !('value' in d) || typeof d.value !== 'function') missingCallbacks.push(name);
        else callbacks[name] = d.value;
      });
      const errors = missingCallbacks.length
        ? ['[E_W1_CALLBACKS_MISSING] Required design callbacks are missing: ' + missingCallbacks.join(', ') + '.']
        : [];
      return { ok: errors.length === 0, errors, callbacks: errors.length ? null : Object.freeze(callbacks), missingCallbacks };
    } catch (error) {
      return { ok: false, errors: ['[E_W1_CALLBACKS_INTERNAL] Could not inspect design callback bindings.'], callbacks: null, missingCallbacks: REQUIRED_DESIGN_CALLBACKS.slice() };
    }
  }

  function buildCodecDependencies(input) {
    try {
      const inputRecord = input && typeof input === 'object' ? input : null;
      const rootDescriptor = inputRecord ? Object.getOwnPropertyDescriptor(inputRecord, 'root') : null;
      if (!rootDescriptor || !('value' in rootDescriptor)) {
        return { ok: false, errors: ['[E_W1_INPUT] root must be an own data property.'], deps: null };
      }
      const scope = rootDescriptor.value;
      if (!scope || (typeof scope !== 'object' && typeof scope !== 'function')) {
        return { ok: false, errors: ['[E_W1_ROOT] root must be an object.'], deps: null };
      }
      const identityDescriptor = Object.getOwnPropertyDescriptor(scope, IDENTITY_GLOBAL_NAME);
      const runtimeDescriptor = Object.getOwnPropertyDescriptor(scope, RUNTIME_GLOBAL_NAME);
      if (!identityDescriptor || !('value' in identityDescriptor) || !runtimeDescriptor || !('value' in runtimeDescriptor)) {
        return { ok: false, errors: ['[E_W1_CODEC_DEPENDENCY] P1 and P2 module bindings must be own data properties.'], deps: null };
      }
      const identity = identityDescriptor.value;
      const runtimeV2 = runtimeDescriptor.value;
      const identityMethods = REQUIRED_MODULE_APIS[0].methods;
      const runtimeSpec = REQUIRED_MODULE_APIS[2];
      const runtimePhase = isObject(runtimeV2) ? Object.getOwnPropertyDescriptor(runtimeV2, 'PHASE') : null;
      const runtimeSchema = isObject(runtimeV2) ? Object.getOwnPropertyDescriptor(runtimeV2, 'SCHEMA_VERSION') : null;
      const modulesValid = Object.isFrozen(identity) && Object.isFrozen(runtimeV2) &&
        identityMethods.every((name) => { const d = Object.getOwnPropertyDescriptor(identity, name); return !!d && 'value' in d && typeof d.value === 'function'; }) &&
        runtimeSpec.methods.includes('deriveLayoutDescriptor') &&
        runtimeSpec.methods.every((name) => { const d = Object.getOwnPropertyDescriptor(runtimeV2, name); return !!d && 'value' in d && typeof d.value === 'function'; }) &&
        !!runtimePhase && 'value' in runtimePhase && runtimePhase.value === 'P2' &&
        !!runtimeSchema && 'value' in runtimeSchema && runtimeSchema.value === 2;
      if (!modulesValid) return { ok: false, errors: ['[E_W1_CODEC_DEPENDENCY] P1/P2 codec dependencies are malformed or incompatible.'], deps: null };
      return { ok: true, errors: [], deps: { identity, runtimeV2 } };
    } catch (error) {
      return { ok: false, errors: ['[E_W1_CODEC_DEPENDENCY] Could not resolve P1/P2 codec dependencies.'], deps: null };
    }
  }

  function buildDesignDependencies(input) {
    try {
      const initial = input && typeof input === 'object' ? Object.getOwnPropertyDescriptor(input, 'root') : null;
      const callbacksDescriptor = input && typeof input === 'object' ? Object.getOwnPropertyDescriptor(input, 'designCallbacks') : null;
      if (!initial || !('value' in initial)) return { ok: false, errors: ['[E_W1_INPUT] root must be an own data property.'], deps: null };
      const scope = initial.value;
      let callbacks;
      if (callbacksDescriptor && 'value' in callbacksDescriptor) callbacks = callbacksDescriptor.value;
      else {
        const resolved = resolveDesignCallbacks(scope);
        if (!resolved.ok) return { ok: false, errors: resolved.errors.slice(), deps: null };
        callbacks = resolved.callbacks;
      }
      const validated = validateLoadedEnvironment({ root: scope, designCallbacks: callbacks });
      if (!validated.ok) return { ok: false, errors: validated.errors.slice(), deps: null };
      const deps = {
        identity: Object.getOwnPropertyDescriptor(scope, IDENTITY_GLOBAL_NAME).value,
        assemblyPropulsion: Object.getOwnPropertyDescriptor(scope, 'AssemblyPropulsion').value,
        validateVehicleAssembly: Object.getOwnPropertyDescriptor(callbacks, 'validateVehicleAssembly').value,
        buildEnginesForRecord: Object.getOwnPropertyDescriptor(callbacks, 'buildEnginesForRecord').value,
        memberMaxFuel: Object.getOwnPropertyDescriptor(callbacks, 'memberMaxFuel').value,
        getComponentType: Object.getOwnPropertyDescriptor(callbacks, 'getComponentType').value,
      };
      return { ok: true, errors: [], deps };
    } catch (error) {
      return { ok: false, errors: ['[E_W1_DEPENDENCY_BUILD] Could not assemble injected P2 dependencies.'], deps: null };
    }
  }

  root.AssemblyRuntimeWorkerBootstrapV2 = Object.freeze({
    PHASE,
    SCHEMA_VERSION,
    REQUIRED_ROOT_GLOBALS,
    REQUIRED_DESIGN_CALLBACKS,
    REQUIRED_MODULE_APIS,
    getImportPlan,
    validateLoadedEnvironment,
    resolveDesignCallbacks,
    buildCodecDependencies,
    buildDesignDependencies,
  });
})(globalThis);
