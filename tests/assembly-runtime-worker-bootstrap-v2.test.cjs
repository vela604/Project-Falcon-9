'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const file = path.join(root, 'js/simJs/core/assemblyRuntimeWorkerBootstrapV2.js');
const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(file, 'utf8'), sandbox);
const W1 = sandbox.AssemblyRuntimeWorkerBootstrapV2;
function check(name, fn) { fn(); console.log('PASS ' + name); }
const moduleSpecs = Array.from(W1.REQUIRED_MODULE_APIS);
const names = moduleSpecs.map((spec) => spec.name);
const rootModules = {};
for (const spec of moduleSpecs) {
  const moduleValue = {};
  if (spec.phase !== null) moduleValue.PHASE = spec.phase;
  if (spec.schemaVersion !== null) moduleValue.SCHEMA_VERSION = spec.schemaVersion;
  for (const method of spec.methods) moduleValue[method] = function () {};
  rootModules[spec.name] = Object.freeze(moduleValue);
}
const callbacks = Object.fromEntries(['validateVehicleAssembly','buildEnginesForRecord','memberMaxFuel','getComponentType'].map((name) => [name, function () {}]));

check('W1.1 isolated module loads one frozen global with frozen API constants', () => {
  assert.equal(Object.isFrozen(W1), true);
  assert.equal(Object.isFrozen(W1.REQUIRED_ROOT_GLOBALS), true);
  assert.equal(Object.isFrozen(W1.REQUIRED_DESIGN_CALLBACKS), true);
  assert.equal(Object.isFrozen(W1.getImportPlan()), true);
});
check('W1.2 physics worker import order is explicit and Heavy-only modules load after hydration', () => {
  const plan = W1.getImportPlan();
  assert.equal(plan.loadOnlyAfterHydration, true);
  assert.equal(plan.loadVehicleAssemblyDefinitionsAfterFleet, true);
  assert.equal(plan.physicsWorkerBootstrap, '../core/assemblyRuntimeWorkerBootstrapV2.js');
  assert.equal(plan.mainThreadBootstrap, 'js/simJs/core/assemblyRuntimeWorkerBootstrapV2.js');
  assert.equal(plan.renderWorkerBootstrap, '../core/assemblyRuntimeWorkerBootstrapV2.js');
  assert.equal(plan.physicsWorker[0], '../../vehicleAssemblies.js');
  assert.ok(plan.physicsWorker.indexOf('../core/assemblyIdentity.js') < plan.physicsWorker.indexOf('../core/assemblyRuntimeV2.js'));
  assert.ok(plan.physicsWorker.indexOf('../core/assemblyRuntimeV2.js') < plan.physicsWorker.indexOf('../core/assemblyRuntimeStateBufferV2.js'));
});
check('W1.3 main thread loads only mirror/transport/UI-gate modules, not physics ownership', () => {
  const main = Array.from(W1.getImportPlan().mainThread);
  assert.deepEqual(main, [
    'js/simJs/core/assemblyIdentity.js',
    'js/simJs/core/assemblyRuntimeV2.js',
    'js/simJs/core/assemblyRuntimeStateBufferV2.js',
    'js/simJs/core/assemblyRuntimeTransportV2.js',
    'js/simJs/core/assemblyRuntimeFastForwardGateV2.js',
  ]);
  assert.equal(main.some((path) => /WorkerOwner|Transitions|BodyCapacity|assemblyPropulsion|vehicleAssembly/.test(path)), false);
});
check('W1.4 renderer receives only identity, attached-side codec and transport validation', () => {
  const plan = W1.getImportPlan();
  assert.deepEqual(Array.from(plan.renderWorker), ['../core/assemblyIdentity.js','../core/assemblyRuntimeV2.js','../core/assemblyRuntimeStateBufferV2.js','../core/assemblyRuntimeTransportV2.js']);
  assert.equal(plan.renderWorker.includes('../core/assemblyRuntimeWorkerOwnerV2.js'), false);
  assert.equal(plan.renderWorker.includes('../core/assemblyRuntimeTransitions.js'), false);
});
check('W1.5 guidance import plan remains empty and isolated from Heavy physics modules', () => {
  assert.deepEqual(Array.from(W1.getImportPlan().guidanceWorker), []);
});
check('W1.6 complete loaded module environment validates', () => {
  const result = W1.validateLoadedEnvironment({root:rootModules,designCallbacks:callbacks});
  assert.equal(result.ok, true, result.errors.join(' | '));
});
check('W1.7 each required root module is presence-checked', () => {
  for (const name of names) {
    const missing = {...rootModules}; delete missing[name];
    const result = W1.validateLoadedEnvironment({root:missing,designCallbacks:callbacks});
    assert.equal(result.ok,false,name+' missing was accepted');
    assert.ok(result.missingGlobals.includes(name));
  }
});
check('W1.8 design callbacks are all required and typed', () => {
  for (const name of Object.keys(callbacks)) {
    const missing = {...callbacks}; delete missing[name];
    const result = W1.validateLoadedEnvironment({root:rootModules,designCallbacks:missing});
    assert.equal(result.ok,false,name+' missing was accepted');
    assert.ok(result.missingCallbacks.includes(name));
    const wrong = {...callbacks,[name]:true};
    assert.equal(W1.validateLoadedEnvironment({root:rootModules,designCallbacks:wrong}).ok,false);
  }
});
check('W1.9 dependency builder returns real injected module references and callbacks', () => {
  const result = W1.buildDesignDependencies({root:rootModules,designCallbacks:callbacks});
  assert.equal(result.ok,true,result.errors.join(' | '));
  assert.equal(result.deps.identity,rootModules.AssemblyIdentity);
  assert.equal(result.deps.assemblyPropulsion,rootModules.AssemblyPropulsion);
  for (const name of Object.keys(callbacks)) assert.equal(result.deps[name],callbacks[name]);
});
check('W1.10 incompatible P1/P2 API versions fail closed', () => {
  const bad1 = {...rootModules,[moduleSpecs[0].name]:Object.freeze({PHASE:'P0'})};
  assert.equal(W1.validateLoadedEnvironment({root:bad1,designCallbacks:callbacks}).ok,false);
  const runtimeSpec = moduleSpecs.find((spec) => spec.phase === 'P2');
  const badRuntime = {...rootModules,[runtimeSpec.name]:Object.freeze({PHASE:'P2',SCHEMA_VERSION:1})};
  assert.equal(W1.validateLoadedEnvironment({root:badRuntime,designCallbacks:callbacks}).ok,false);
});
check('W1.11 accessors on worker bootstrap input are rejected without invocation', () => {
  let reads=0; const input={designCallbacks:callbacks};
  Object.defineProperty(input,'root',{enumerable:true,get(){reads++;return rootModules;}});
  assert.equal(W1.validateLoadedEnvironment(input).ok,false);
  assert.equal(reads,0);
});
check('W1.12 malformed input returns structured failure without throwing', () => {
  for (const value of [null,undefined,1,'x',[],{}, {root:null,designCallbacks:callbacks},{root:rootModules,designCallbacks:null}]) {
    assert.equal(W1.validateLoadedEnvironment(value).ok,false);
  }
  assert.equal(W1.buildDesignDependencies(null).ok,false);
});
check('W1.13 source performs no import, storage, worker, DOM, or epoch allocation', () => {
  const source=fs.readFileSync(file,'utf8');
  assert.doesNotMatch(source, /\b(importScripts|localStorage|postMessage|Worker|document|makeInitialStamp|Date\.now|Math\.random)\s*\(/);
  assert.equal((source.match(/root\.AssemblyRuntimeWorkerBootstrapV2\s*=(?!=)/g)||[]).length,1);
});
check('W1.14 every required module API is checked for own data-function exports', () => {
  for (const spec of moduleSpecs) {
    for (const method of spec.methods) {
      const badModule = {...rootModules[spec.name]};
      delete badModule[method];
      const badRoot = {...rootModules,[spec.name]:Object.freeze(badModule)};
      const result = W1.validateLoadedEnvironment({root:badRoot,designCallbacks:callbacks});
      assert.equal(result.ok,false,spec.name+'.'+method+' missing was accepted');
      assert.ok(result.errors.some((error) => error.includes('[E_W1_MODULE_API]')));
    }
  }
});
check('W1.15 module API accessor properties are rejected without executing getters', () => {
  const spec = moduleSpecs[2];
  const method = spec.methods[0];
  const badModule = {...rootModules[spec.name]};
  delete badModule[method];
  let reads=0;
  Object.defineProperty(badModule,method,{enumerable:true,get(){reads++;return function(){};}});
  const badRoot = {...rootModules,[spec.name]:Object.freeze(badModule)};
  const result = W1.validateLoadedEnvironment({root:badRoot,designCallbacks:callbacks});
  assert.equal(result.ok,false);
  assert.equal(reads,0);
});
check('W1.16 actual worker-global callback bindings resolve without executing accessors', () => {
  const workerScope = {...rootModules,...callbacks};
  const resolved = W1.resolveDesignCallbacks(workerScope);
  assert.equal(resolved.ok,true,resolved.errors.join(' | '));
  for (const name of Object.keys(callbacks)) assert.equal(resolved.callbacks[name],callbacks[name]);
  const deps = W1.buildDesignDependencies({root:workerScope});
  assert.equal(deps.ok,true,deps.errors.join(' | '));
  for (const name of Object.keys(callbacks)) assert.equal(deps.deps[name],callbacks[name]);
});
check('W1.17 callback resolver rejects getter-backed bindings without invoking getters', () => {
  const workerScope = {...rootModules,...callbacks};
  let reads=0;
  Object.defineProperty(workerScope,'validateVehicleAssembly',{enumerable:true,get(){reads++;return function(){};}});
  const result = W1.resolveDesignCallbacks(workerScope);
  assert.equal(result.ok,false);
  assert.ok(result.missingCallbacks.includes('validateVehicleAssembly'));
  assert.equal(reads,0);
});
check('W1.18 renderer codec dependencies are injected P1/P2 validators, not an owner', () => {
  const codec = W1.buildCodecDependencies({root:rootModules});
  assert.equal(codec.ok,true,codec.errors.join(' | '));
  assert.equal(codec.deps.identity,rootModules[moduleSpecs[0].name]);
  assert.equal(codec.deps.runtimeV2,rootModules[moduleSpecs[2].name]);
  const bad = {...rootModules};
  bad[moduleSpecs[2].name] = Object.freeze({PHASE:'P2',SCHEMA_VERSION:2});
  assert.equal(W1.buildCodecDependencies({root:bad}).ok,false);
});
console.log('\n18 W1 worker-bootstrap check groups passed');
