// ============================================================================
// assemblyRuntimeWorkerBootstrapV2.js — role-aware Falcon Heavy W1 manifest.
//
// PURE BOOTSTRAP CONTRACT. This file does not call importScripts, read storage,
// allocate epochs, construct a runtime, post messages, or start Heavy flight.
// Each realm loads its own ordered module plan after its legacy hydration step.
// Guidance remains isolated. Fast Forward receives only the W5 policy gate.
// ==========================================================================
(function (root) {
  'use strict';

  const PHASE = 'W1';
  const SCHEMA_VERSION = 3;
  const ROLES = Object.freeze(['physics', 'main', 'render', 'fastForward', 'guidance']);
  const IDENTITY_GLOBAL_NAME = ['Assembly', 'Identity'].join('');
  const RUNTIME_GLOBAL_NAME = ['Assembly', 'Runtime', 'V2'].join('');
  const BUILD_RUNTIME_METHOD = ['build', 'Assembly', 'Runtime', 'V2'].join('');
  const REBUILD_RUNTIME_METHOD = ['rebuild', 'Assembly', 'Runtime', 'V2'].join('');

  function freezeSpec(name, phase, schemaVersion, methods) {
    return Object.freeze({ name, phase, schemaVersion, methods: Object.freeze(methods.slice()) });
  }

  const P1 = freezeSpec(IDENTITY_GLOBAL_NAME, 'P1', null, [
    'validateStamp', 'makeInitialStamp', 'nextRevision', 'nextGeneration', 'compareStamp',
    'resolveStampAction', 'buildDetachedBodyId', 'parseGeneratedBodyId', 'validateExternalBodyId',
    'findDuplicateBodyIds', 'checkBodyIdAvailable', 'deriveEngineUidList',
    'compareEngineUidLists', 'readObjectEngineUid', 'deriveCarrierBodyId',
  ]);
  const PROPULSION = freezeSpec('AssemblyPropulsion', '1B.4', null, [
    'buildEngineUid', 'buildAssemblyPropulsionModel',
  ]);
  const P2 = freezeSpec(RUNTIME_GLOBAL_NAME, 'P2', 2, [
    BUILD_RUNTIME_METHOD, REBUILD_RUNTIME_METHOD, 'reconcileSideCoreEngines', 'validateRuntime',
    'validateRuntimeBinding', 'validateCenterBinding', 'getCarrierBodyId',
    'deriveLayoutDescriptor', 'layoutDescriptorsEqual',
  ]);
  const P3 = freezeSpec('AssemblyRuntimeStateBufferV2', 'P3', 2, [
    'createAssemblyHotStateBufferV2', 'encodeAssemblyHotStateV2',
    'validateAssemblyHotStatePacketV2', 'decodeAssemblyHotStateV2',
  ]);
  const P4 = freezeSpec('AssemblyRuntimeTransitions', 'P4', 1, ['detachSideCore', 'remapCenterBinding']);
  const W3 = freezeSpec('AssemblyRuntimeTransportV2', 'W3', 1, [
    'prepareDescriptorResync', 'commitDescriptorResync', 'validateHotPacketForTransport',
    'commitHotPacket', 'shouldResyncRender',
  ]);
  const W4 = freezeSpec('AssemblyRuntimeBodyCapacityV2', 'W4', 1, ['preflightBodyBatch', 'validateHotStateEncoding']);
  const W5 = freezeSpec('AssemblyRuntimeFastForwardGateV2', 'W5', 1, ['evaluateFastForward', 'evaluateUiAvailability']);
  const W2 = freezeSpec('AssemblyRuntimeWorkerOwnerV2', 'W2', 1, ['createOwner']);
  const EPOCH_STORE = freezeSpec('AssemblyRuntimeEpochStoreV2', 'W1', 1, ['createStore', 'validateEpochLease']);
  const GEOMETRY = freezeSpec('VehicleAssemblyGeometry', null, null, [
    'resolveVehicleAssemblyGeometry', 'translateMassComponents', 'assemblyPointToWorld',
  ]);
  const MASS_PROPS = freezeSpec('VehicleAssemblyMassProps', null, null, ['resolveVehicleAssemblyMassProps']);

  // The authoritative physics worker has the complete physical/design/runtime
  // dependency set. W3 is intentionally not loaded here: it is the receiver-
  // side acceptance and mirror transport policy for main/render realms.
  const PHYSICS_MODULE_APIS = Object.freeze([P1, PROPULSION, P2, P3, P4, W4, W5, W2, GEOMETRY, MASS_PROPS]);
  const MAIN_THREAD_MODULE_APIS = Object.freeze([P1, P2, P3, W3, W5, EPOCH_STORE]);
  const RENDER_WORKER_MODULE_APIS = Object.freeze([P1, P2, P3, W3]);
  const FAST_FORWARD_WORKER_MODULE_APIS = Object.freeze([W5]);
  const GUIDANCE_WORKER_MODULE_APIS = Object.freeze([]);
  const ALL_MODULE_APIS = Object.freeze([
    P1, PROPULSION, P2, P3, P4, W3, W4, W5, W2, EPOCH_STORE, GEOMETRY, MASS_PROPS,
  ]);
  const ROLE_FORBIDDEN_GLOBALS = Object.freeze({
    physics: Object.freeze([]),
    main: Object.freeze([P4.name, W2.name, W4.name, PROPULSION.name, GEOMETRY.name, MASS_PROPS.name]),
    render: Object.freeze([P4.name, W2.name, W4.name, W5.name, EPOCH_STORE.name, PROPULSION.name, GEOMETRY.name, MASS_PROPS.name]),
    fastForward: Object.freeze([P1.name, PROPULSION.name, P2.name, P3.name, P4.name, W3.name, W4.name, W2.name, EPOCH_STORE.name, GEOMETRY.name, MASS_PROPS.name]),
    guidance: Object.freeze(ALL_MODULE_APIS.map((spec) => spec.name)),
  });

  const REQUIRED_DESIGN_CALLBACKS = Object.freeze([
    'validateVehicleAssembly', 'buildEnginesForRecord', 'memberMaxFuel', 'getComponentType',
  ]);
  const REQUIRED_ROOT_GLOBALS = Object.freeze(PHYSICS_MODULE_APIS.map((spec) => spec.name));
  // Backward-compatible name: the old undifferentiated contract described the
  // physical worker. New callers should use role-specific module arrays.
  const REQUIRED_MODULE_APIS = PHYSICS_MODULE_APIS;

  const PHYSICS_WORKER_IMPORTS = Object.freeze([
    // vehicleAssemblies.js depends on fleet.js already loaded by the legacy
    // physics-worker bootstrap; import it here only after hydration.
    '../../vehicleAssemblies.js',
    '../../vehicleAssemblyGeometry.js',
    '../core/vehicleAssemblyMassProps.js',
    '../core/assemblyIdentity.js',
    '../core/assemblyPropulsion.js',
    '../core/assemblyRuntimeV2.js',
    '../core/assemblyRuntimeStateBufferV2.js',
    '../core/assemblyRuntimeTransitions.js',
    '../core/assemblyRuntimeBodyCapacityV2.js',
    '../core/assemblyRuntimeFastForwardGateV2.js',
    '../core/assemblyRuntimeWorkerOwnerV2.js',
  ]);
  const MAIN_THREAD_IMPORTS = Object.freeze([
    'js/simJs/core/assemblyIdentity.js',
    'js/simJs/core/assemblyRuntimeV2.js',
    'js/simJs/core/assemblyRuntimeStateBufferV2.js',
    'js/simJs/core/assemblyRuntimeTransportV2.js',
    'js/simJs/core/assemblyRuntimeFastForwardGateV2.js',
    'js/simJs/core/assemblyRuntimeEpochStoreV2.js',
  ]);
  const RENDER_WORKER_IMPORTS = Object.freeze([
    '../core/assemblyIdentity.js',
    '../core/assemblyRuntimeV2.js',
    '../core/assemblyRuntimeStateBufferV2.js',
    '../core/assemblyRuntimeTransportV2.js',
  ]);
  const FAST_FORWARD_WORKER_IMPORTS = Object.freeze(['../core/assemblyRuntimeFastForwardGateV2.js']);
  const GUIDANCE_WORKER_IMPORTS = Object.freeze([]);

  function getImportPlan(cacheToken) {
    let token = null;
    if (cacheToken !== undefined && cacheToken !== null) {
      if (typeof cacheToken !== 'string' || cacheToken.length === 0 || cacheToken.length > 128 ||
          !/^[A-Za-z0-9._-]+$/.test(cacheToken)) return null;
      token = encodeURIComponent(cacheToken);
    }
    const withToken = (paths) => Object.freeze(paths.map((path) => token ? path + '?v=' + token : path));
    const physicsBootstrap = '../core/assemblyRuntimeWorkerBootstrapV2.js';
    const renderBootstrap = '../core/assemblyRuntimeWorkerBootstrapV2.js';
    const ffBootstrap = '../core/assemblyRuntimeWorkerBootstrapV2.js';
    return Object.freeze({
      physicsWorkerBootstrap: token ? physicsBootstrap + '?v=' + token : physicsBootstrap,
      mainThreadBootstrap: 'js/simJs/core/assemblyRuntimeWorkerBootstrapV2.js',
      renderWorkerBootstrap: token ? renderBootstrap + '?v=' + token : renderBootstrap,
      fastForwardWorkerBootstrap: token ? ffBootstrap + '?v=' + token : ffBootstrap,
      physicsWorker: withToken(PHYSICS_WORKER_IMPORTS),
      mainThread: MAIN_THREAD_IMPORTS,
      renderWorker: withToken(RENDER_WORKER_IMPORTS),
      fastForwardWorker: withToken(FAST_FORWARD_WORKER_IMPORTS),
      guidanceWorker: GUIDANCE_WORKER_IMPORTS,
      cacheToken: cacheToken === undefined || cacheToken === null ? null : cacheToken,
      loadVehicleAssemblyDefinitionsAfterFleet: true,
      loadOnlyAfterHydration: true,
      allocateEpochAsynchronouslyAfterLegacyBoot: true,
      epochAllocationMustNotGateF9: true,
      physicsRoleImportAfterLegacyHydration: true,
    });
  }

  function getModuleSpecsForRole(role) {
    switch (role) {
      case 'physics': return PHYSICS_MODULE_APIS;
      case 'main': return MAIN_THREAD_MODULE_APIS;
      case 'render': return RENDER_WORKER_MODULE_APIS;
      case 'fastForward': return FAST_FORWARD_WORKER_MODULE_APIS;
      case 'guidance': return GUIDANCE_WORKER_MODULE_APIS;
      default: return null;
    }
  }

  function validateModuleSet(scope, specs) {
    const errors = [];
    const missingGlobals = [];
    specs.forEach((spec) => {
      let globalDescriptor;
      try { globalDescriptor = Object.getOwnPropertyDescriptor(scope, spec.name); }
      catch (error) {
        missingGlobals.push(spec.name);
        errors.push('[E_W1_MODULE_INSPECT] Could not inspect ' + spec.name + '.');
        return;
      }
      if (!globalDescriptor || !('value' in globalDescriptor) || !globalDescriptor.value ||
          (typeof globalDescriptor.value !== 'object' && typeof globalDescriptor.value !== 'function')) {
        missingGlobals.push(spec.name);
        return;
      }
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
    if (missingGlobals.length) errors.unshift('[E_W1_MODULES_MISSING] Required ' + specs.length + ' module role globals are missing: ' + missingGlobals.join(', ') + '.');
    return { errors, missingGlobals };
  }

  function validateCallbacks(callbacks) {
    if (!callbacks || typeof callbacks !== 'object' || Array.isArray(callbacks)) {
      return { ok: false, errors: ['[E_W1_CALLBACKS] designCallbacks must be an object.'], missingCallbacks: REQUIRED_DESIGN_CALLBACKS.slice() };
    }
    const missingCallbacks = [];
    REQUIRED_DESIGN_CALLBACKS.forEach((name) => {
      const d = Object.getOwnPropertyDescriptor(callbacks, name);
      if (!d || !('value' in d) || typeof d.value !== 'function') missingCallbacks.push(name);
    });
    return {
      ok: missingCallbacks.length === 0,
      errors: missingCallbacks.length ? ['[E_W1_CALLBACKS_MISSING] Required design callbacks are missing: ' + missingCallbacks.join(', ') + '.'] : [],
      missingCallbacks,
    };
  }

  function validateRoleEnvironment(input) {
    try {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return { ok: false, errors: ['[E_W1_INPUT] role and root must be own data properties.'], missingGlobals: [], missingCallbacks: [] };
      }
      const roleDescriptor = Object.getOwnPropertyDescriptor(input, 'role');
      const rootDescriptor = Object.getOwnPropertyDescriptor(input, 'root');
      const callbacksDescriptor = Object.getOwnPropertyDescriptor(input, 'designCallbacks');
      if (!roleDescriptor || !('value' in roleDescriptor) || !rootDescriptor || !('value' in rootDescriptor) ||
          (callbacksDescriptor && !('value' in callbacksDescriptor))) {
        return { ok: false, errors: ['[E_W1_INPUT] role, root and optional designCallbacks must be own data properties.'], missingGlobals: [], missingCallbacks: [] };
      }
      const role = roleDescriptor.value;
      const scope = rootDescriptor.value;
      const specs = getModuleSpecsForRole(role);
      if (!specs) return { ok: false, errors: ['[E_W1_ROLE] Unknown worker role.'], missingGlobals: [], missingCallbacks: [] };
      if (!scope || (typeof scope !== 'object' && typeof scope !== 'function')) {
        return { ok: false, errors: ['[E_W1_ROOT] root must be an object.'], missingGlobals: [], missingCallbacks: [] };
      }
      const moduleCheck = validateModuleSet(scope, specs);
      const errors = moduleCheck.errors.slice();
      const forbiddenGlobals = ROLE_FORBIDDEN_GLOBALS[role];
      forbiddenGlobals.forEach((name) => {
        const descriptor = Object.getOwnPropertyDescriptor(scope, name);
        if (descriptor) errors.push('[E_W1_ROLE_FORBIDDEN_MODULE] ' + role + ' role must not load ' + name + '.');
      });
      let missingCallbacks = [];
      if (role === 'physics') {
        let callbacks;
        if (callbacksDescriptor) {
          callbacks = callbacksDescriptor.value;
        } else {
          const resolved = resolveDesignCallbacks(scope);
          callbacks = resolved.callbacks;
          if (!resolved.ok) {
            errors.push(...resolved.errors);
            missingCallbacks = resolved.missingCallbacks;
          }
        }
        if (callbacksDescriptor || callbacks) {
          const callbackCheck = validateCallbacks(callbacks);
          errors.push(...callbackCheck.errors);
          missingCallbacks = callbackCheck.missingCallbacks;
        }
      }
      return { ok: errors.length === 0, errors, missingGlobals: moduleCheck.missingGlobals, missingCallbacks };
    } catch (error) {
      return { ok: false, errors: ['[E_W1_INTERNAL] Role environment validation failed closed.'], missingGlobals: [], missingCallbacks: [] };
    }
  }

  // Invoke a realm-specific, injected synchronous script loader, then validate
  // the resulting module set. The manifest does not depend on WorkerGlobalScope
  // or call importScripts itself; the caller supplies that side effect only
  // after the realm's legacy hydration boundary has been crossed.
  function loadRole(input) {
    try {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return { ok: false, stage: 'input', errors: ['[E_W1_LOAD_INPUT] loadRole input must be an object.'], loadedPaths: [], missingGlobals: [], missingCallbacks: [] };
      }
      const allowed = ['role', 'root', 'cacheToken', 'loadScripts', 'designCallbacks'];
      const values = Object.create(null);
      for (const key of Reflect.ownKeys(input)) {
        if (typeof key !== 'string' || !allowed.includes(key)) {
          return { ok: false, stage: 'input', errors: ['[E_W1_LOAD_INPUT] loadRole input has an unexpected key.'], loadedPaths: [], missingGlobals: [], missingCallbacks: [] };
        }
        const descriptor = Object.getOwnPropertyDescriptor(input, key);
        if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
          return { ok: false, stage: 'input', errors: ['[E_W1_LOAD_INPUT] loadRole input must contain own data properties only.'], loadedPaths: [], missingGlobals: [], missingCallbacks: [] };
        }
        values[key] = descriptor.value;
      }
      if (!Object.prototype.hasOwnProperty.call(values, 'role') || !Object.prototype.hasOwnProperty.call(values, 'root')) {
        return { ok: false, stage: 'input', errors: ['[E_W1_LOAD_INPUT] role and root are required.'], loadedPaths: [], missingGlobals: [], missingCallbacks: [] };
      }
      const role = values.role;
      const rootScope = values.root;
      if (!rootScope || (typeof rootScope !== 'object' && typeof rootScope !== 'function')) {
        return { ok: false, stage: 'input', errors: ['[E_W1_ROOT] role root must be an object.'], loadedPaths: [], missingGlobals: [], missingCallbacks: [] };
      }
      const plan = getImportPlan(values.cacheToken);
      if (!plan) return { ok: false, stage: 'plan', errors: ['[E_W1_LOAD_PLAN] Cache token or import plan is invalid.'], loadedPaths: [], missingGlobals: [], missingCallbacks: [] };
      const planKeyByRole = {
        physics: 'physicsWorker',
        render: 'renderWorker',
        fastForward: 'fastForwardWorker',
        main: null,
        guidance: 'guidanceWorker',
      };
      if (!Object.prototype.hasOwnProperty.call(planKeyByRole, role)) {
        return { ok: false, stage: 'role', errors: ['[E_W1_ROLE] Unknown worker role.'], loadedPaths: [], missingGlobals: [], missingCallbacks: [] };
      }
      const planKey = planKeyByRole[role];
      const importPaths = planKey === null ? Object.freeze([]) : plan[planKey];
      if (importPaths.length) {
        if (typeof values.loadScripts !== 'function') {
          return { ok: false, stage: 'loader', errors: ['[E_W1_LOAD_FUNCTION] A synchronous loadScripts function is required for this role.'], loadedPaths: [], missingGlobals: [], missingCallbacks: [] };
        }
        const loadResult = values.loadScripts(importPaths);
        if (loadResult !== undefined) {
          // Consume accidental async-loader rejection so a caller cannot
          // create an unhandled rejection while this synchronous API fails.
          try {
            if (loadResult && typeof loadResult.then === 'function') Promise.resolve(loadResult).catch(() => {});
          } catch (_) {}
          return { ok: false, stage: 'loader', errors: ['[E_W1_LOAD_ASYNC] loadScripts must complete synchronously.'], loadedPaths: [], missingGlobals: [], missingCallbacks: [] };
        }
      }
      const validationInput = { role, root: rootScope };
      if (Object.prototype.hasOwnProperty.call(values, 'designCallbacks')) validationInput.designCallbacks = values.designCallbacks;
      const validation = validateRoleEnvironment(validationInput);
      return {
        ok: validation.ok,
        stage: validation.ok ? 'complete' : 'validation',
        errors: validation.errors.slice(),
        missingGlobals: validation.missingGlobals.slice(),
        missingCallbacks: validation.missingCallbacks.slice(),
        loadedPaths: Object.freeze(importPaths.slice()),
      };
    } catch (error) {
      return { ok: false, stage: 'load', errors: ['[E_W1_LOAD_FAILED] Role imports or validation failed safely.'], loadedPaths: [], missingGlobals: [], missingCallbacks: [] };
    }
  }

  // Compatibility wrapper for the previous physics-only validator.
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
      return validateRoleEnvironment({ role: 'physics', root: rootDescriptor.value, designCallbacks: callbacksDescriptor.value });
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
      const identityMethods = P1.methods;
      const runtimePhase = runtimeV2 && typeof runtimeV2 === 'object' ? Object.getOwnPropertyDescriptor(runtimeV2, 'PHASE') : null;
      const runtimeSchema = runtimeV2 && typeof runtimeV2 === 'object' ? Object.getOwnPropertyDescriptor(runtimeV2, 'SCHEMA_VERSION') : null;
      const modulesValid = Object.isFrozen(identity) && Object.isFrozen(runtimeV2) &&
        identityMethods.every((name) => { const d = Object.getOwnPropertyDescriptor(identity, name); return !!d && 'value' in d && typeof d.value === 'function'; }) &&
        P2.methods.every((name) => { const d = Object.getOwnPropertyDescriptor(runtimeV2, name); return !!d && 'value' in d && typeof d.value === 'function'; }) &&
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
      if (callbacksDescriptor && !('value' in callbacksDescriptor)) {
        return { ok: false, errors: ['[E_W1_INPUT] designCallbacks must be an own data property.'], deps: null };
      }
      const scope = initial.value;
      let callbacks;
      if (callbacksDescriptor) callbacks = callbacksDescriptor.value;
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


  // Main-thread W1 capability barrier. This owns no simulation state: it only
  // coordinates three role attestations, the committed epoch lease, and the
  // one-time lease handoff to the physics worker. F9 never waits on it.
  function createReadinessCoordinator(input) {
    try {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return { ok: false, errors: ['[E_W1_COORDINATOR_INPUT] input must be an object.'], coordinator: null };
      }
      const inputKeys = Reflect.ownKeys(input);
      if (inputKeys.length !== 1 || inputKeys[0] !== 'epochStore') {
        return { ok: false, errors: ['[E_W1_COORDINATOR_INPUT] input must contain only epochStore.'], coordinator: null };
      }
      const storeDescriptor = Object.getOwnPropertyDescriptor(input, 'epochStore');
      if (!storeDescriptor || !('value' in storeDescriptor)) {
        return { ok: false, errors: ['[E_W1_COORDINATOR_INPUT] epochStore must be an own data property.'], coordinator: null };
      }
      const epochStore = storeDescriptor.value;
      const validateDescriptor = epochStore && typeof epochStore === 'object'
        ? Object.getOwnPropertyDescriptor(epochStore, 'validateEpochLease') : null;
      if (!epochStore || !Object.isFrozen(epochStore) || !validateDescriptor || !('value' in validateDescriptor) ||
          typeof validateDescriptor.value !== 'function') {
        return { ok: false, errors: ['[E_W1_COORDINATOR_DEPENDENCY] a frozen epoch-store API with validateEpochLease is required.'], coordinator: null };
      }
      const validateLease = validateDescriptor.value;
      const roles = { main: null, physics: null, render: null };
      let epochState = 'pending';
      let lease = null;
      let deliveryClaimed = false;
      let acknowledgement = null;
      let terminalFailure = null;

      function makeFailure(code, message) {
        return Object.freeze({ code, message });
      }
      function setFailure(code, message) {
        if (!terminalFailure) terminalFailure = makeFailure(code, message);
      }
      function readStatus(status) {
        try {
        if (!status || typeof status !== 'object' || Array.isArray(status)) return null;
        const okDescriptor = Object.getOwnPropertyDescriptor(status, 'ok');
        const errorsDescriptor = Object.getOwnPropertyDescriptor(status, 'errors');
        if (!okDescriptor || !('value' in okDescriptor) || typeof okDescriptor.value !== 'boolean') return null;
        let errors = [];
        if (errorsDescriptor) {
          if (!('value' in errorsDescriptor) || !Array.isArray(errorsDescriptor.value)) return null;
          const source = errorsDescriptor.value;
          if (source.length > 64) return null;
          errors = [];
          for (let i = 0; i < source.length; i += 1) {
            const item = Object.getOwnPropertyDescriptor(source, String(i));
            if (!item || !('value' in item) || typeof item.value !== 'string') return null;
            errors.push(item.value.slice(0, 512));
          }
        }
        return Object.freeze({ ok: okDescriptor.value && errors.length === 0, errors: Object.freeze(errors) });
        } catch (_) { return null; }
      }
      function observeRoleStatus(role, status) {
        if (!Object.prototype.hasOwnProperty.call(roles, role)) {
          setFailure('E_W1_COORDINATOR_ROLE', 'Unknown role attestation was received.');
          return { ok: false, errors: ['[E_W1_COORDINATOR_ROLE] unknown role.'] };
        }
        const normalized = readStatus(status);
        if (!normalized) {
          setFailure('E_W1_COORDINATOR_STATUS', role + ' role status is malformed.');
          return { ok: false, errors: ['[E_W1_COORDINATOR_STATUS] role status is malformed.'] };
        }
        if (roles[role]) {
          const prior = roles[role];
          if (prior.ok === normalized.ok && prior.errors.join('\n') === normalized.errors.join('\n')) {
            return { ok: true, idempotent: true, errors: [] };
          }
          setFailure('E_W1_COORDINATOR_ROLE_CONFLICT', role + ' role status changed after first attestation.');
          return { ok: false, errors: ['[E_W1_COORDINATOR_ROLE_CONFLICT] role status changed.'] };
        }
        roles[role] = normalized;
        if (!normalized.ok) {
          setFailure('E_W1_ROLE_UNAVAILABLE', role + ' role did not validate.');
          return { ok: false, errors: normalized.errors.length ? normalized.errors.slice() : ['[E_W1_ROLE_UNAVAILABLE] role validation failed.'] };
        }
        return { ok: true, idempotent: false, errors: [] };
      }
      function observeEpochAllocation(result) {
        try {
        if (epochState !== 'pending') {
          if (epochState === 'ready' && result && typeof result === 'object') {
            const okDescriptor = Object.getOwnPropertyDescriptor(result, 'ok');
            const leaseDescriptor = Object.getOwnPropertyDescriptor(result, 'lease');
            if (okDescriptor && 'value' in okDescriptor && okDescriptor.value === true &&
                leaseDescriptor && 'value' in leaseDescriptor) {
              const checked = validateLease(leaseDescriptor.value);
              if (checked && checked.ok && checked.lease.epoch === lease.epoch) {
                return { ok: true, idempotent: true, errors: [] };
              }
            }
          }
          setFailure('E_W1_EPOCH_DUPLICATE', 'Conflicting or repeated epoch allocation result.');
          return { ok: false, errors: ['[E_W1_EPOCH_DUPLICATE] epoch allocation result conflicts with the first result.'] };
        }
        const parsed = readStatus(result);
        if (!parsed) {
          epochState = 'failed';
          setFailure('E_W1_EPOCH_RESULT', 'Epoch allocation result is malformed.');
          return { ok: false, errors: ['[E_W1_EPOCH_RESULT] malformed epoch allocation result.'] };
        }
        if (!parsed.ok) {
          epochState = 'failed';
          setFailure('E_W1_EPOCH_UNAVAILABLE', 'A durable epoch lease could not be allocated.');
          return { ok: false, errors: parsed.errors.length ? parsed.errors.slice() : ['[E_W1_EPOCH_UNAVAILABLE] epoch allocation failed.'] };
        }
        const leaseDescriptor = Object.getOwnPropertyDescriptor(result, 'lease');
        if (!leaseDescriptor || !('value' in leaseDescriptor)) {
          epochState = 'failed';
          setFailure('E_W1_EPOCH_LEASE', 'Epoch allocation omitted its lease.');
          return { ok: false, errors: ['[E_W1_EPOCH_LEASE] epoch lease is missing.'] };
        }
        const checked = validateLease(leaseDescriptor.value);
        if (!checked || checked.ok !== true || !checked.lease) {
          epochState = 'failed';
          setFailure('E_W1_EPOCH_LEASE', 'Epoch allocation returned an invalid lease.');
          return { ok: false, errors: ['[E_W1_EPOCH_LEASE] epoch lease failed validation.'] };
        }
        lease = checked.lease;
        epochState = 'ready';
        return { ok: true, idempotent: false, errors: [] };
        } catch (_) {
          epochState = 'failed';
          setFailure('E_W1_EPOCH_RESULT', 'Epoch allocation result could not be safely inspected.');
          return { ok: false, errors: ['[E_W1_EPOCH_RESULT] epoch allocation result inspection failed.'] };
        }
      }
      function claimLeaseForDelivery() {
        if (terminalFailure) return { ok: false, stage: 'disabled', errors: [terminalFailure.message], lease: null };
        if (acknowledgement) return { ok: false, stage: 'acknowledged', errors: [], lease: null };
        if (deliveryClaimed) return { ok: false, stage: 'already-claimed', errors: [], lease: null };
        const pendingRoles = Object.keys(roles).filter((role) => !roles[role]);
        if (pendingRoles.length || epochState === 'pending') {
          return { ok: false, stage: 'pending', pendingRoles, epochPending: epochState === 'pending', errors: [], lease: null };
        }
        if (epochState !== 'ready' || !lease) {
          return { ok: false, stage: 'disabled', errors: ['[E_W1_EPOCH_UNAVAILABLE] no valid epoch lease is available.'], lease: null };
        }
        deliveryClaimed = true;
        return { ok: true, stage: 'deliver', errors: [], lease };
      }
      function observeLeaseAcknowledgement(result) {
        const parsed = readStatus(result);
        if (!deliveryClaimed || !parsed) {
          setFailure('E_W1_LEASE_ACK', 'Physics-worker epoch acknowledgement was missing, malformed, or out of order.');
          return { ok: false, errors: ['[E_W1_LEASE_ACK] invalid or out-of-order worker acknowledgement.'] };
        }
        if (acknowledgement) {
          if (acknowledgement.ok === parsed.ok && acknowledgement.errors.join('\n') === parsed.errors.join('\n')) {
            return { ok: true, idempotent: true, errors: [] };
          }
          setFailure('E_W1_LEASE_ACK_CONFLICT', 'Physics-worker epoch acknowledgement changed.');
          return { ok: false, errors: ['[E_W1_LEASE_ACK_CONFLICT] acknowledgement changed.'] };
        }
        acknowledgement = parsed;
        if (!parsed.ok) setFailure('E_W1_LEASE_REJECTED', 'Physics worker rejected the epoch lease.');
        return { ok: parsed.ok, idempotent: false, errors: parsed.errors.slice() };
      }
      function getStatus() {
        const roleStatus = Object.freeze({
          main: roles.main ? roles.main.ok : null,
          physics: roles.physics ? roles.physics.ok : null,
          render: roles.render ? roles.render.ok : null,
        });
        const capabilityReady = !terminalFailure && !!(acknowledgement && acknowledgement.ok);
        const stage = terminalFailure ? 'disabled'
          : capabilityReady ? 'capabilities-ready'
          : acknowledgement ? 'rejected'
          : deliveryClaimed ? 'awaiting-worker-ack'
          : 'waiting';
        return Object.freeze({
          capabilityReady,
          stage,
          roles: roleStatus,
          epoch: epochState,
          leaseDelivery: deliveryClaimed ? 'claimed' : 'pending',
          errors: Object.freeze(terminalFailure ? [terminalFailure.message] : []),
        });
      }
      const coordinator = Object.freeze({
        observeRoleStatus,
        observeEpochAllocation,
        claimLeaseForDelivery,
        observeLeaseAcknowledgement,
        getStatus,
      });
      return { ok: true, errors: [], coordinator };
    } catch (error) {
      return { ok: false, errors: ['[E_W1_COORDINATOR_INTERNAL] readiness coordinator could not be created.'], coordinator: null };
    }
  }

  root.AssemblyRuntimeWorkerBootstrapV2 = Object.freeze({
    PHASE,
    SCHEMA_VERSION,
    ROLES,
    REQUIRED_ROOT_GLOBALS,
    REQUIRED_DESIGN_CALLBACKS,
    REQUIRED_MODULE_APIS,
    MAIN_THREAD_MODULE_APIS,
    RENDER_WORKER_MODULE_APIS,
    FAST_FORWARD_WORKER_MODULE_APIS,
    GUIDANCE_WORKER_MODULE_APIS,
    ROLE_FORBIDDEN_GLOBALS,
    getImportPlan,
    getModuleSpecsForRole,
    loadRole,
    validateRoleEnvironment,
    validateLoadedEnvironment,
    resolveDesignCallbacks,
    buildCodecDependencies,
    buildDesignDependencies,
    createReadinessCoordinator,
  });
})(globalThis);
