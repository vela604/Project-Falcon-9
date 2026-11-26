'use strict';

// P2 integration smoke: the real P1 identity module and real 1B.4
// AssemblyPropulsion module are loaded from the repository. Only the four
// underlying design/runtime callbacks are deterministic fixtures.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const repoRoot = path.resolve(__dirname, '..');
const modulePaths = {
  identity: path.join(repoRoot, 'js/simJs/core/assemblyIdentity.js'),
  propulsion: path.join(repoRoot, 'js/simJs/core/assemblyPropulsion.js'),
  runtime: path.join(repoRoot, 'js/simJs/core/assemblyRuntimeV2.js'),
};
for (const [name, file] of Object.entries(modulePaths)) {
  assert.ok(fs.existsSync(file), `Missing ${name} module: ${file}`);
}

const sandbox = { console };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
for (const [name, file] of Object.entries(modulePaths)) {
  vm.runInContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
}

const Identity = sandbox.AssemblyIdentity;
const Propulsion = sandbox.AssemblyPropulsion;
const Runtime = sandbox.AssemblyRuntimeV2;
assert.ok(Identity && Propulsion && Runtime, 'All three globals must load');
assert.equal(typeof Identity.checkBodyIdAvailable, 'function');

const engineLayouts = {
  center: ['C|core-slot'],
  leftV1: ['L|slot % one'],
  leftV2: ['L|slot two'],
  right: ['R slot'],
};

function getComponentType(engineTypeId) {
  const slots = engineLayouts[engineTypeId];
  return slots ? { frame: { slots: slots.map(id => ({ id })) } } : null;
}

function buildEnginesForRecord(record) {
  const layout = getComponentType(record.engineTypeId);
  if (!layout) return [];
  return layout.frame.slots.map(slot => ({
    id: slot.id,
    Ve: 3000,
    veVacuum: 3200,
    maxMassFlowRate: 100,
    Fmax: 400000,
    minMassFlowRate: 0,
    Fmin: 0,
    massFlowRate: 0,
    targetMassFlowRate: 0,
    gimbal: false,
    gimbalMaxDeg: 0,
    gimbalDeg: 0,
    gimbalRateActDegS: 0,
    targetGimbalDeg: 0,
    targetGimbalRateDegS: NaN,
    targetGimbalAccelDegS2: NaN,
    currentF: 0,
  }));
}

function validateVehicleAssembly(assembly, sources) {
  const centralStack = sources.stacks.find(stack => stack && stack.id === assembly.centralStackId);
  if (!centralStack) return { valid: false, errors: ['central stack missing'] };
  const sideCores = ['left', 'right'].map(slotId => {
    const side = (assembly.sideCores || []).find(entry => entry && entry.slotId === slotId);
    const record = side && sources.fleet.find(item => item && item.id === side.recordId);
    return { slotId, record: record || null };
  });
  if (sideCores.some(entry => !entry.record)) {
    return { valid: false, errors: ['side record missing'] };
  }
  return { valid: true, errors: [], centralStack, sideCores };
}

function memberMaxFuel(record) {
  // AssemblyPropulsion passes an ephemeral record/cache copy. This write must
  // never reach the caller's Fleet record.
  if (record._bdmCache) {
    record._bdmCache.key = 'computed-on-copy';
    record._bdmCache.value = 123;
  }
  return 5000;
}

const deps = {
  identity: Identity,
  assemblyPropulsion: Propulsion,
  validateVehicleAssembly,
  buildEnginesForRecord,
  memberMaxFuel,
  getComponentType,
};

const centerId = 'center:member-1';
const leftId = 'side|left % member';
const rightId = 'right member';
const activeStackId = 'stack-main';

function makeDesign(leftEngineType = 'leftV1') {
  const fleet = [
    { id: centerId, engineTypeId: 'center', _bdmCache: { key: 'original-center', value: 1 } },
    { id: leftId, engineTypeId: leftEngineType, _bdmCache: { key: 'original-left', value: 2 } },
    { id: rightId, engineTypeId: 'right', _bdmCache: { key: 'original-right', value: 3 } },
  ];
  const stacks = [{ id: activeStackId, members: [centerId] }];
  const assembly = {
    id: 'assembly-heavy-test',
    centralStackId: activeStackId,
    type: 'triple-core',
    schemaVersion: 1,
    sideCores: [
      { slotId: 'left', recordId: leftId },
      { slotId: 'right', recordId: rightId },
    ],
  };
  return { assembly, fleet, stacks, activeStack: stacks[0] };
}

function makeHost() {
  return {
    id: 'host-body-test',
    members: [{ id: centerId }],
    // Centre engines are owned by the real centre body; a missing UID is
    // intentionally accepted by the P2 centre-binding contract.
    engines: [{ id: engineLayouts.center[0] }],
  };
}

function makeBuildInput(design = makeDesign()) {
  return {
    ...design,
    activeStackId,
    simStackMembers: [{ id: centerId }],
    hostBody: makeHost(),
    stamp: { epoch: 17, generation: 1, revision: 1 },
    sideFuelKg: { 'side-left:0': 1200, 'side-right:0': 1300 },
    deps,
  };
}

function run(name, fn) {
  fn();
  console.log(`PASS ${name}`);
}

let built;
const buildInput = makeBuildInput();
const originalCache = buildInput.fleet.map(record => ({ ...record._bdmCache }));

run('real P1 + real AssemblyPropulsion build succeeds', () => {
  built = Runtime.buildAssemblyRuntimeV2(buildInput);
  assert.equal(built.ok, true, built.errors.join(' | '));
  assert.equal(built.runtime.schemaVersion, 2);
  assert.equal(built.runtime.stamp.epoch, 17);
});

run('real builder UIDs match P1 formula for encoded identifiers', () => {
  for (const coreId of Runtime.CORE_IDS) {
    const side = built.runtime.cores[coreId];
    if (!side) continue;
    const result = Identity.deriveEngineUidList(coreId, side.engines.map((engine, slotIndex) => ({
      memberIndex: engine.memberIndex,
      memberId: engine.memberId,
      slotIndex,
      slotId: engine.id,
    })));
    assert.equal(result.ok, true, result.errors.join(' | '));
    assert.deepEqual(Array.from(result.value), Array.from(side.engines, engine => engine.uid));
  }
  assert.deepEqual(
    Array.from(Identity.deriveEngineUidList('side-left', [{
      memberIndex: 0, memberId: leftId, slotIndex: 0, slotId: engineLayouts.leftV1[0],
    }]).value),
    [built.runtime.cores['side-left'].engines[0].uid]
  );
});

run('AssemblyPropulsion capacity cache writes do not mutate original Fleet records', () => {
  buildInput.fleet.forEach((record, i) => {
    assert.deepEqual(record._bdmCache, originalCache[i]);
  });
});

run('runtime validates against the real P1 identity API', () => {
  const result = Runtime.validateRuntime(built.runtime, { identity: Identity });
  assert.equal(result.ok, true, result.errors.join(' | '));
  const carrier = Runtime.getCarrierBodyId(built.runtime, { identity: Identity });
  assert.equal(carrier.ok, true, carrier.errors.join(' | '));
  assert.equal(carrier.value, 'host-body-test');
});

run('unchanged rebuild preserves stamp and hot engine state', () => {
  built.runtime.cores['side-left'].engines[0].massFlowRate = 12.5;
  const design = makeDesign();
  const result = Runtime.rebuildAssemblyRuntimeV2({
    runtime: built.runtime,
    expectedStamp: built.runtime.stamp,
    ...design,
    activeStackId,
    simStackMembers: [{ id: centerId }],
    centerBody: makeHost(),
    deps,
  });
  assert.equal(result.ok, true, result.errors.join(' | '));
  assert.equal(result.changed, false);
  assert.equal(result.revisionAdvanced, false);
  assert.deepEqual(result.runtime.stamp, built.runtime.stamp);
  assert.equal(result.runtime.cores['side-left'].engines[0].massFlowRate, 12.5);
  assert.equal(built.runtime.cores['side-left'].engines[0].massFlowRate, 12.5);
});

run('structural engine-slot change advances revision exactly once', () => {
  const design = makeDesign('leftV2');
  const result = Runtime.rebuildAssemblyRuntimeV2({
    runtime: built.runtime,
    expectedStamp: built.runtime.stamp,
    ...design,
    activeStackId,
    simStackMembers: [{ id: centerId }],
    centerBody: makeHost(),
    deps,
  });
  assert.equal(result.ok, true, result.errors.join(' | '));
  assert.equal(result.changed, true);
  assert.equal(result.revisionAdvanced, true);
  assert.equal(result.runtime.stamp.revision, built.runtime.stamp.revision + 1);
  assert.equal(result.runtime.cores['side-left'].engines[0].id, engineLayouts.leftV2[0]);
  assert.equal(result.runtime.cores['side-left'].engines[0].massFlowRate, 0);
});

console.log('\n6 real-module integration checks passed');
