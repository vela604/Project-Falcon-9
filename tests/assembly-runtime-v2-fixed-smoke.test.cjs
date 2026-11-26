const fs = require('fs');
const vm = require('vm');
const source = fs.readFileSync(require('path').join(__dirname, '../js/simJs/core/assemblyRuntimeV2.js'), 'utf8');
const sandbox = { console };
sandbox.globalThis = sandbox;
vm.runInNewContext(source, sandbox, { filename: '../js/simJs/core/assemblyRuntimeV2.js' });
const API = sandbox.AssemblyRuntimeV2;
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const ok = (value) => ({ ok: true, errors: [], value });

function expectedUidList(coreId, descriptors) {
  return descriptors.map(d => `${coreId}|${d.memberId}|${d.slotIndex}|${d.slotId}`);
}
const I = {
  validateStamp(s) { return ok(s && Number.isInteger(s.epoch) && Number.isInteger(s.generation) && Number.isInteger(s.revision) ? s : null); },
  nextRevision(s) { return ok({ ...s, revision: s.revision + 1 }); },
  nextGeneration(s) { return ok({ epoch: s.epoch, generation: s.generation + 1, revision: 1 }); },
  compareStamp(a, b) { return a.epoch === b.epoch && a.generation === b.generation && a.revision === b.revision ? 'equal' : 'stale-revision'; },
  buildDetachedBodyId({ epoch, generation, coreId }) { return ok(`fh:e${epoch}:g${generation}:${coreId}`); },
  parseGeneratedBodyId(id) {
    const m = /^fh:e(\d+):g(\d+):(center|side-left|side-right)$/.exec(id);
    return ok(m ? { epoch: Number(m[1]), generation: Number(m[2]), coreId: m[3] } : null);
  },
  validateExternalBodyId(id) { return typeof id === 'string' && id.trim() ? ok(id) : { ok:false, errors:['invalid'], value:null }; },
  findDuplicateBodyIds(ids) { const seen = new Set(); const dup = []; for (const id of ids) { if (seen.has(id) && !dup.includes(id)) dup.push(id); seen.add(id); } return dup.length ? {ok:false, errors:[], value:dup} : ok([]); },
  checkBodyIdAvailable(candidate, ids) { return ids.includes(candidate) ? {ok:false, errors:['collision'], value:candidate} : ok(candidate); },
  deriveEngineUidList(coreId, desc) { return ok(expectedUidList(coreId, desc)); },
  compareEngineUidLists(a, b) { return a.length === b.length && a.every((x,i) => x === b[i]) ? ok(true) : {ok:false, errors:['mismatch'], value:false}; },
  readObjectEngineUid(engine) {
    if (!hasOwn(engine, 'uid')) return ok(null);
    const uid = engine.uid;
    return typeof uid === 'string' && uid.length ? ok(uid) : {ok:false, errors:['invalid uid'], value:null};
  },
  deriveCarrierBodyId(center, flags) { return ok(flags['side-left'] || flags['side-right'] ? center : null); },
};

let builderCalls = 0;
let lastModelInputs = null;
const slots = [
  { core:'center', member:'member-1', tank:'center:0', id:'center-engine-0' },
  { core:'side-left', member:'left-member', tank:'side-left:0', id:'left-engine-0' },
  { core:'side-right', member:'right-member', tank:'side-right:0', id:'right-engine-0' },
];
function pack(x) {
  const uid = expectedUidList(x.core, [{memberIndex:0,memberId:x.member,slotIndex:0,slotId:x.id}])[0];
  return {
    coreInstanceId:x.core, memberId:x.member, memberIndex:0, tankKey:x.tank,
    recordId:x.member,
    engines:[{ id:x.id, uid, coreInstanceId:x.core, tankKey:x.tank, memberId:x.member,
      memberIndex:0, gimbal:false, gimbalMaxDeg:0, maxMassFlowRate:100,
      massFlowRate:0, targetMassFlowRate:0, gimbalDeg:0,
      gimbalRateActDegS:0, targetGimbalDeg:0,
      targetGimbalRateDegS:NaN, targetGimbalAccelDegS2:NaN, currentF:0 }],
  };
}
const design = {
  validateVehicleAssembly() { return ok(true); },
  buildEnginesForRecord() { return ok([]); },
  memberMaxFuel() { return ok(1000); },
  getComponentType() { return 'engine'; },
  assemblyPropulsion: {
    buildEngineUid(coreId, memberIndex, memberId, slotIndex, slotId) { return expectedUidList(coreId, [{memberIndex, memberId, slotIndex, slotId}])[0]; },
    buildAssemblyPropulsionModel(args) {
      builderCalls += 1;
      lastModelInputs = args;
      return { ok:true, errors:[], packs: slots.map(pack), capacityByTankKey: {
        'center:0':1000, 'side-left:0':1000, 'side-right:0':1000,
      }};
    },
  },
};
const deps = { ...design, identity:I };
const assembly = { id:'assembly-1', centralStackId:'stack-1', sideCores:[{slotId:'left',recordId:'left-member'},{slotId:'right',recordId:'right-member'}] };
const fleet = [{ id:'member-1', nested:{ material:'aluminium' } }, { id:'left-member', nested:{ material:'aluminium' } }, { id:'right-member', nested:{ material:'aluminium' } }];
const stacks = [{ id:'stack-1', members:['member-1'] }];
const activeStack = stacks[0];
fleet[0].associatedStack = activeStack;
const hostBody = { id:'host-1', members:[{id:'member-1'}], engines:[{id:'center-engine-0'}] };
const input = {
  assembly, fleet, stacks, activeStack, activeStackId:'stack-1',
  simStackMembers:[{id:'member-1'}], hostBody,
  stamp:{epoch:1,generation:1,revision:1},
  sideFuelKg:{'side-left:0':50,'side-right:0':50}, deps,
};

function assert(condition, message) { if (!condition) throw new Error(message); }

// A valid build must pass cloned roots and nested records to propulsion while
// preserving shared identity between activeStack's original array slot and its clone.
const built = API.buildAssemblyRuntimeV2(input);
assert(built.ok, 'baseline build failed: ' + built.errors.join(' | '));
assert(lastModelInputs.assembly !== assembly, 'builder received original assembly');
assert(lastModelInputs.fleet !== fleet, 'builder received original fleet');
assert(lastModelInputs.stacks !== stacks, 'builder received original stacks');
assert(lastModelInputs.stacks[0] !== activeStack, 'stack record was not cloned');
assert(lastModelInputs.stacks[0].members !== activeStack.members, 'nested stack members were not cloned');
assert(lastModelInputs.fleet[0].associatedStack === lastModelInputs.stacks[0], 'shared design-record alias was not preserved across roots');

// Accessors anywhere in the nested design graph must be rejected before the
// propulsion builder is called and without executing the getter.
let nestedGetterReads = 0;
const hostileFleet = [{ id:'member-1', nested:{} }];
Object.defineProperty(hostileFleet[0].nested, 'tripwire', { enumerable:true, get(){ nestedGetterReads += 1; throw new Error('getter executed'); } });
builderCalls = 0;
const hostileBuild = API.buildAssemblyRuntimeV2({ ...input, fleet:hostileFleet });
assert(!hostileBuild.ok, 'nested accessor input unexpectedly accepted');
assert(nestedGetterReads === 0, 'nested design getter executed');
assert(builderCalls === 0, 'propulsion builder called after snapshot rejection');

// Unknown physical payload names are rejected by the closed detached allow-list
// even though they are deliberately absent from the static source literals.
const detachedLeft = {
  coreInstanceId:'side-left', slotId:'left', lifecycle:'detached',
  recordId:built.runtime.cores['side-left'].recordId,
  memberId:built.runtime.cores['side-left'].memberId, memberIndex:0,
  tankKey:'side-left:0', bodyId:'fh:e1:g1:side-left', memberFuel:12,
};
const badDetached = {
  schemaVersion:2, stamp:built.runtime.stamp, assemblyId:built.runtime.assemblyId,
  centralStackId:built.runtime.centralStackId, originalHostBodyId:built.runtime.originalHostBodyId,
  centerBinding:built.runtime.centerBinding,
  cores:{ 'side-left':detachedLeft, 'side-right':built.runtime.cores['side-right'] },
};
const detachedValidation = API.validateRuntime(badDetached, {identity:I});
assert(!detachedValidation.ok, 'detached record with unlisted payload key unexpectedly accepted');
assert(detachedValidation.errors.some(e => e.includes('E_UNEXPECTED_KEY')), 'unlisted detached key did not use closed-key rejection');
const knownPayloadRuntime = { ...badDetached, cores:{ ...badDetached.cores,
  'side-left':{ ...detachedLeft, memberFuel:undefined, fuelKg:0 } } };
delete knownPayloadRuntime.cores['side-left'].memberFuel;
const knownPayloadValidation = API.validateRuntime(knownPayloadRuntime, {identity:I});
assert(!knownPayloadValidation.ok, 'known detached payload key unexpectedly accepted');
assert(knownPayloadValidation.errors.some(e => e.includes('E_DETACHED_PAYLOAD')), 'known detached payload key lost E_DETACHED_PAYLOAD classification');

// Accessor UID is rejected for old/new reconciliation without invoking it.
let oldUidReads = 0;
const oldEngine = { massFlowRate:1, targetMassFlowRate:1, gimbalDeg:0,
  gimbalRateActDegS:0, targetGimbalDeg:0, targetGimbalRateDegS:NaN,
  targetGimbalAccelDegS2:NaN, currentF:1 };
Object.defineProperty(oldEngine, 'uid', { enumerable:true, get(){ oldUidReads += 1; return 'side-left|left-member|0|left-engine-0'; } });
const newEngine = { uid:'side-left|left-member|0|left-engine-0', gimbal:false, gimbalMaxDeg:0, maxMassFlowRate:100 };
const rec = API.reconcileSideCoreEngines({ oldEngines:[oldEngine], newEngines:[newEngine], deps:{identity:I} });
assert(!rec.ok, 'accessor UID unexpectedly accepted in reconciliation');
assert(oldUidReads === 0, 'old UID getter executed');
assert(rec.errors.some(e => e.includes('uid must be an own data property')), 'accessor UID rejection error missing');
let newUidReads = 0;
const ordinaryOldEngine = { uid:'old-uid' };
const accessorNewEngine = {};
Object.defineProperty(accessorNewEngine, 'uid', { enumerable:true, get(){ newUidReads += 1; return 'new-uid'; } });
const recNew = API.reconcileSideCoreEngines({ oldEngines:[ordinaryOldEngine], newEngines:[accessorNewEngine], deps:{identity:I} });
assert(!recNew.ok, 'new-engine accessor UID unexpectedly accepted');
assert(newUidReads === 0, 'new-engine UID getter executed');

// The centre observation may have no own UID, but an accessor UID must reject.
const cleanCenter = API.validateCenterBinding({ runtime:built.runtime,
  expectedStamp:{epoch:1,generation:1,revision:1},
  centerBody:{id:'host-1',members:[{id:'member-1'}],engines:[{id:'center-engine-0'}]},
  deps:{identity:I} });
assert(cleanCenter.ok, 'centre observation with absent UID should remain valid: ' + cleanCenter.errors.join(' | '));
let centerUidReads = 0;
const centerEngine = { id:'center-engine-0' };
Object.defineProperty(centerEngine, 'uid', { enumerable:true, get(){ centerUidReads += 1; return 'wrong'; } });
const badCenter = API.validateCenterBinding({ runtime:built.runtime,
  expectedStamp:{epoch:1,generation:1,revision:1},
  centerBody:{id:'host-1',members:[{id:'member-1'}],engines:[centerEngine]},
  deps:{identity:I} });
assert(!badCenter.ok, 'centre observation accessor UID unexpectedly accepted');
assert(centerUidReads === 0, 'centre UID getter executed');


// Runtime validator path must also reject accessor UIDs without executing them.
let sideUidReads = 0;
const sideRuntime = built.runtime;
Object.defineProperty(sideRuntime.cores['side-left'].engines[0], 'uid', { configurable:true, enumerable:true, get(){ sideUidReads += 1; return 'anything'; } });
const sideValidation = API.validateRuntime(sideRuntime, { identity:I });
assert(!sideValidation.ok, 'runtime with accessor UID unexpectedly accepted');
assert(sideUidReads === 0, 'runtime UID getter executed');

console.log('PASS baseline build with cloned design graph');
console.log('PASS unknown detached payload key rejected by closed allow-list');
console.log('PASS recognized detached payload key retains E_DETACHED_PAYLOAD');
console.log('PASS nested design accessor rejected before builder call; getter untouched');
console.log('PASS old and new reconciliation accessor UIDs rejected; getters untouched');
console.log('PASS graph snapshot preserves shared cross-root object identity');
console.log('PASS runtime-side accessor UID rejected; getter untouched');
console.log('PASS absent centre UID remains accepted');
console.log('PASS centre accessor UID rejected; getter untouched');
