import assert from 'node:assert/strict';
import {createBalancedPlaybackResolver} from '../../dist/backend/playback-resolver-balanced.js';
import {ResolverUnavailableError} from '../../dist/backend/playback-resolver-remote.js';
import {resolverBackupConfig,resolverConfig,resolverFallbackReason} from '../../dist/backend/playback-resolver.js';

const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,what){for(let i=0;i<100;i++){if(await fn())return;await sleep(10);}throw Error(`timed out waiting for ${what}`);}
function mock(label){
  const state={calls:0,checks:0,authChecks:0,healthy:true,authenticated:true,fail:false,empty:false,toggles:0};
  return {label,state,
    async resolve(){state.calls++; if(state.handler)return state.handler();if(state.fail)throw new ResolverUnavailableError('offline');return state.empty?null:{ok:true,node:label};},
    async probe(){state.checks++;return {reachable:state.healthy,detail:'health'};},
    async authProbe(){state.authChecks++;return {authenticated:state.authenticated,detail:'auth'};},
    async sourceStatus(){return [];},
    async setSourceEnabled(){state.toggles++;return true;},
  };
}
const a=mock('a'),b=mock('b'),c=mock('c');
const pool=createBalancedPlaybackResolver(a,b,{additionalClients:[c],healthIntervalMs:30,budgetMs:200,log:()=>{}});
const request={type:'movie',tmdbId:'1'};
try {
  // Same-title sequential requests stick to the same primary node for cache/coalescing.
  const got=[];for(let i=0;i<9;i++)got.push((await pool.resolve(request)).node);
  assert.equal(new Set(got).size,1);
  // Distinct titles distribute across all three nodes.
  const distinct=new Set();for(let i=1;i<=30;i++)distinct.add((await pool.resolve({type:'movie',tmdbId:String(i)})).node);
  assert.equal(distinct.size,3);
  // Two consecutive playback failures mark 'a' unavailable; one transient failure does not.
  a.state.fail=true;a.state.healthy=false;
  const reqForA={type:'movie',tmdbId:'2'};
  while((await pool.resolve(reqForA)).node==='a'){}
  // Trigger 2nd failure if needed, then verify 'a' is paused.
  for(let i=0;i<3;i++)await pool.resolve(reqForA).catch(()=>{});
  const after=a.state.calls;
  const remaining=[];for(let i=0;i<6;i++)remaining.push((await pool.resolve(reqForA)).node);
  assert(!remaining.includes('a'));
  assert.equal(a.state.calls,after,'no playback to down node');
  assert.equal(await pool.setSourceEnabled('source-1',true),false);
  assert.equal(a.state.toggles,0,'no source writes to down node');
  await until(()=>a.state.checks>=2,'background checks without traffic');
  assert.equal(a.state.calls,after);
  a.state.healthy=true;a.state.fail=false;
  await until(async()=> (await pool.probe()).nodes[0].available,'recovery');
  // A recovered node can serve its hashed titles again.
  assert.equal((await pool.resolve({type:'movie',tmdbId:'1'})).node,got[0]);
  const one={...request,lateAffinityKey:'session-1'},two={...request,lateAffinityKey:'session-2'};
  const owner=(await pool.resolve(one)).node;
  await pool.resolve(two);
  assert.equal((await pool.resolve({...one,late:true})).node,owner);
  await pool.resolve({...one,sourceId:'fixture-late-source'});
  assert.equal((await pool.resolve({...one,late:true})).node,owner);
  // Health may answer even when playback fails: the node must stay paused
  // until two later health checks, not get called repeatedly by retries.
  for(const n of [a,b,c]) {n.state.fail=true;n.state.healthy=false;}
  await assert.rejects(pool.resolve(request),{name:'ResolverUnavailableError'});
  await assert.rejects(pool.resolve(request),{name:'ResolverUnavailableError'});
  const counts=[a,b,c].map(n=>n.state.calls);
  await assert.rejects(pool.resolve(request),{name:'ResolverUnavailableError'});
  assert.deepEqual([a,b,c].map(n=>n.state.calls),counts,'all-down cannot send playback');
  b.state.healthy=true;b.state.fail=false;
  await until(async()=> (await pool.probe()).nodes[1].available,'one node recovered');
  assert.equal((await pool.resolve(request)).node,'b');
  assert.deepEqual([a,c].map(n=>n.state.calls),[counts[0],counts[2]]);
} finally {pool.close();}

// Four nodes retain equal routing, skip each failed node, and recover solely
// through periodic checks even after the whole pool went down.
const four=[mock('one'),mock('two'),mock('three'),mock('four')];
const pool4=createBalancedPlaybackResolver(four[0],four[1],{additionalClients:four.slice(2),healthIntervalMs:30,log:()=>{}});
try {
  const first=[];for(let i=0;i<8;i++)first.push((await pool4.resolve(request)).node);
  assert.equal(new Set(first).size,1);
  const quadDistinct=new Set();for(let i=1;i<=40;i++)quadDistinct.add((await pool4.resolve({type:'movie',tmdbId:String(i)})).node);
  assert.equal(quadDistinct.size,4);
  const fourthSession={...request,lateAffinityKey:'fourth-session'};
  const owner4=(await pool4.resolve(fourthSession)).node;
  assert.equal((await pool4.resolve({...fourthSession,late:true})).node,owner4);
  assert.equal((await pool4.resolve({...fourthSession,sourceId:'source-1'})).node,owner4);
  four[3].state.fail=true;four[3].state.healthy=false;
  for(let i=0;i<4;i++)await pool4.resolve(request);
  const stopped=four[3].state.calls;
  const survivors=[];for(let i=0;i<6;i++)survivors.push((await pool4.resolve(request)).node);
  assert.equal(four[3].state.calls,stopped);
  assert(survivors.every(n=>n!=='four'));
  four[2].state.fail=true;four[2].state.healthy=false;
  for(let i=0;i<3;i++)await pool4.resolve(request);
  const two=[];for(let i=0;i<6;i++)two.push((await pool4.resolve(request)).node);
  assert(two.every(n=>n==='one'||n==='two'));
  four[1].state.fail=true;four[1].state.healthy=false;
  for(let i=0;i<2;i++)assert.equal((await pool4.resolve(request)).node,'one');
  four[0].state.fail=true;four[0].state.healthy=false;
  await assert.rejects(pool4.resolve(request),{name:'ResolverUnavailableError'});
  await assert.rejects(pool4.resolve(request),{name:'ResolverUnavailableError'});
  const counts=four.map(n=>n.state.calls);
  await assert.rejects(pool4.resolve(request),{name:'ResolverUnavailableError'});
  assert.deepEqual(four.map(n=>n.state.calls),counts,'all-down requests must not hit any resolver');
  four[3].state.healthy=true;four[3].state.fail=false;
  await until(async()=> (await pool4.probe()).nodes[3].available,'fourth resolver recovery');
  assert.equal((await pool4.resolve(request)).node,'four');
  assert.deepEqual(four.slice(0,3).map(n=>n.state.calls),counts.slice(0,3));
} finally {pool4.close();}

// Source-specific enrichment belongs to the same owner as the initial
// discovery, so it can reuse that resolver's in-flight work and cache.
const r1=mock('r1'),r2=mock('r2'),r3=mock('r3');
const recoveryPool=createBalancedPlaybackResolver(r1,r2,{additionalClients:[r3],healthIntervalMs:10000,log:()=>{}});
try {
  const title={...request,lateAffinityKey:'recovery-viewer'};
  const ownerR=(await recoveryPool.resolve(title)).node;
  assert.equal((await recoveryPool.resolve({...title,sourceId:'fixture-late-source'})).node,ownerR,'source-specific recovery must use the discovery owner');
  assert.equal((await recoveryPool.resolve({...title,late:true})).node,ownerR);
  const ownerMock=[r1,r2,r3].find(r=>r.label===ownerR);
  const otherCalls=[r1,r2,r3].filter(r=>r!==ownerMock).reduce((s,r)=>s+r.state.calls,0);
  assert.equal(otherCalls,0,'recovery must not start fresh discovery on another node');
  ownerMock.state.fail=true;
  const fallbackNode=(await recoveryPool.resolve({...title,sourceId:'fixture-late-source'})).node;
  assert.notEqual(fallbackNode,ownerR,'recovery may fail over to a healthy peer');
  await recoveryPool.resolve({...title,sourceId:'fixture-late-source'});
  const failedCalls=ownerMock.state.calls;
  await recoveryPool.resolve({...title,late:true});
  assert.equal(ownerMock.state.calls,failedCalls,'neither recovery nor late requests may hit an unavailable owner');
  assert.equal((await recoveryPool.resolve({...title,late:true})).node,fallbackNode,'successful source recovery repins the healthy owner');
} finally {recoveryPool.close();}

// An initial explicit-source playback also establishes late-wave affinity.
const explicitA=mock('explicit-a'),explicitB=mock('explicit-b');
const explicitPool=createBalancedPlaybackResolver(explicitA,explicitB,{healthIntervalMs:10000,log:()=>{}});
try {
  const only={...request,lateAffinityKey:'explicit-source',sourceId:'fixture-late-source'};
  assert.equal((await explicitPool.resolve(only)).node,'explicit-a');
  await explicitPool.resolve({...request,lateAffinityKey:'another-viewer'});
  assert.equal((await explicitPool.resolve({...only,late:true})).node,'explicit-a');
} finally {explicitPool.close();}

// Even an empty initial answer owns ongoing discoveries and must pin late reads.
const emptyA=mock('empty-a'),emptyB=mock('empty-b');emptyA.state.empty=true;
const emptyPool=createBalancedPlaybackResolver(emptyA,emptyB,{healthIntervalMs:10000,log:()=>{}});
try {
  const title={...request,lateAffinityKey:'empty-initial'};
  assert.equal(await emptyPool.resolve(title),null);
  await emptyPool.resolve({...request,lateAffinityKey:'different-viewer'});
  emptyA.state.empty=false;
  assert.equal((await emptyPool.resolve({...title,late:true})).node,'empty-a');
} finally {emptyPool.close();}

// A health endpoint can be healthy while playback fails: no immediate repeat,
// and recovery checks cannot guarantee that the next playback will work.
const h=mock('h'),j=mock('j');h.state.fail=true;
const pingOnly=createBalancedPlaybackResolver(h,j,{healthIntervalMs:40,log:()=>{}});
try {
  assert.equal((await pingOnly.resolve(request)).node,'j');
  assert.equal((await pingOnly.resolve(request)).node,'j');
  const calls=h.state.calls;
  for(let k=0;k<4;k++)assert.equal((await pingOnly.resolve(request)).node,'j');
  assert.equal(h.state.calls,calls);
  await until(async()=> (await pingOnly.probe()).nodes[0].available,'healthy probes after playback failure');
  for(let k=0;k<3;k++) assert.equal((await pingOnly.resolve(request)).node,'j'); // h is tried twice and fails
  assert.equal(h.state.calls,calls+2);
} finally {pingOnly.close();}

// Idle nodes are removed by probes, without waiting for a viewer to hit them.
const idle=mock('idle'),live=mock('live');idle.state.healthy=false;
const watched=createBalancedPlaybackResolver(idle,live,{healthIntervalMs:25,log:()=>{}});
try {
  await until(async()=> !(await watched.probe()).nodes[0].available,'idle health failure');
  assert.equal((await watched.resolve(request)).node,'live');assert.equal(idle.state.calls,0);
} finally {watched.close();}

// A very slow failed first attempt is not duplicated speculatively and a peer
// is not poisoned by the tiny remaining timeout window.
const slow=mock('slow'),peer=mock('peer');
slow.state.handler=async()=>{await sleep(150);throw new ResolverUnavailableError('timeout',true);};
const bounded=createBalancedPlaybackResolver(slow,peer,{budgetMs:200,healthIntervalMs:10000,log:()=>{}});
try {
  const pending=bounded.resolve(request);await sleep(30);assert.equal(peer.state.calls,0,'no speculative hedge');
  await assert.rejects(pending);assert.equal(peer.state.calls,0,'no starved retry');
  assert.equal((await bounded.probe()).nodes[1].available,true);
  await bounded.resolve(request).catch(()=>{});
  assert.equal((await bounded.resolve(request)).node,'peer');
} finally {bounded.close();}

// A valid empty result is not a failure and must not fan out.
const empty=mock('empty'),unused=mock('unused');empty.state.empty=true;
const noFanout=createBalancedPlaybackResolver(empty,unused,{healthIntervalMs:10000,log:()=>{}});
try {assert.equal(await noFanout.resolve(request),null);assert.equal(unused.state.calls,0);}
finally {noFanout.close();}

// A check started before a playback failure cannot clear that later failure.
const p=mock('p'),q=mock('q');let releaseProbe, probeStarted;
const started=new Promise(r=>probeStarted=r);
p.probe=async()=>{probeStarted();return new Promise(r=>releaseProbe=r);};
const staleCheck=createBalancedPlaybackResolver(p,q,{healthIntervalMs:20,log:()=>{}});
try {
  await Promise.race([started,sleep(100).then(()=>{throw Error('probe did not start');})]);p.state.fail=true;
  assert.equal((await staleCheck.resolve(request)).node,'q');
  assert.equal((await staleCheck.resolve(request)).node,'q');
  releaseProbe({reachable:true,detail:'old response'});await sleep(5);
  assert.equal(p.state.calls,2);
  for(let k=0;k<3;k++)assert.equal((await staleCheck.resolve(request)).node,'q');
  assert.equal(p.state.calls,2,'stale probe must not restore failed node');
} finally {staleCheck.close();}

// A viewer burst for the same title is coalesced across the resolver pool,
// and each viewer still gets an affinity entry for its later recovery waves.
const u=mock('u'),v=mock('v'),w=mock('w');let release;
const gate=new Promise(r=>release=r);
for(const item of [u,v,w]) item.state.handler=async()=>{await gate;return {ok:true,node:item.label};};
const concurrent=createBalancedPlaybackResolver(u,v,{additionalClients:[w],healthIntervalMs:10000,log:()=>{}});
try {
  const pending=Array.from({length: 90},(_,i)=>concurrent.resolve({...request,lateAffinityKey:`burst-${i}`}));
  assert.equal([u,v,w].reduce((s,n)=>s+n.state.calls,0),1,
    '90 concurrent viewers for one title must produce one remote resolver request');
  release();
  const results=await Promise.all(pending);
  assert.equal(results.length,90);
  const owner=results[0].node;
  assert(results.every(result=>result.node===owner));
  assert.equal((await concurrent.resolve({...request,lateAffinityKey:'burst-89',late:true})).node,owner,
    'all joined viewers retain the winning resolver affinity');

  // Distinct titles still distribute instead of being serialized on one node.
  const distinct=await Promise.all(Array.from({length: 90},(_,i)=>
    concurrent.resolve({type:'movie',tmdbId:String(10_000+i)})));
  assert.deepEqual(new Set(distinct.map(result=>result.node)),new Set(['u','v','w']));
} finally {concurrent.close();}

// An older in-flight failure must not undo a newer successful result from its
// pinned owner. Different source enrichments are intentionally distinct work.
const x=mock('x'),y=mock('y');let rejectOld;
const race=createBalancedPlaybackResolver(x,y,{healthIntervalMs:10000,log:()=>{}});
try {
  const affinityRequest={...request,lateAffinityKey:'race-session'};
  assert.equal((await race.resolve(affinityRequest)).node,'x');
  x.state.handler=()=>new Promise((_,reject)=>rejectOld=reject);
  const old=race.resolve({...affinityRequest,sourceId:'source-1',late:true});
  await sleep(0);
  x.state.handler=async()=>({ok:true,node:'x'});
  assert.equal((await race.resolve({...affinityRequest,sourceId:'source-2',late:true})).node,'x');
  rejectOld(new ResolverUnavailableError('old failure'));
  assert.equal((await old).node,'y');
  assert.equal((await race.probe()).nodes[0].available,true);
} finally {race.close();}

// A stale success must not revive a node which newer source-specific requests
// have already marked down; in-flight work for the first source remains separate.
const m=mock('m'),n=mock('n');let resolveOld;
const stale=createBalancedPlaybackResolver(m,n,{healthIntervalMs:10000,log:()=>{}});
try {
  const affinityRequest={...request,lateAffinityKey:'stale-session'};
  assert.equal((await stale.resolve(affinityRequest)).node,'m');
  m.state.handler=()=>new Promise(resolve=>resolveOld=resolve);
  const old=stale.resolve({...affinityRequest,sourceId:'source-1',late:true});
  await sleep(0);
  m.state.handler=async()=>{throw new ResolverUnavailableError('new failure');};
  assert.equal((await stale.resolve({...affinityRequest,sourceId:'source-2',late:true})).node,'n');
  assert.equal((await stale.resolve({...affinityRequest,sourceId:'source-3',late:true})).node,'n');
  resolveOld({ok:true,node:'m'});await old;
  assert.equal((await stale.probe()).nodes[0].available,false);
} finally {stale.close();}

assert.ok(resolverBackupConfig({ELFURA_RESOLVER_FOURTH_URL:'https://four.example',ELFURA_RESOLVER_ALLOW_PUBLIC:'1'},'fourth'));
assert.equal(resolverBackupConfig({ELFURA_RESOLVER_FOURTH_URL:'https://four.example'},'fourth'),null);
assert.equal(resolverBackupConfig({ELFURA_RESOLVER_FOURTH_URL:'https://user:pass@four.example',ELFURA_RESOLVER_ALLOW_PUBLIC:'1'},'fourth'),null);
assert.ok(resolverBackupConfig({ELFURA_RESOLVER_THIRD_URL:'https://three.example',ELFURA_RESOLVER_ALLOW_PUBLIC:'1'},'third'));
assert.equal(resolverBackupConfig({ELFURA_RESOLVER_THIRD_URL:'https://three.example'},'third'),null);
assert.equal(resolverBackupConfig({ELFURA_RESOLVER_THIRD_URL:'https://user:pass@three.example',ELFURA_RESOLVER_ALLOW_PUBLIC:'1'},'third'),null);
resolverConfig({ELFURA_RESOLVER_URL:'wrong'});const reason=resolverFallbackReason();
resolverBackupConfig({ELFURA_RESOLVER_THIRD_URL:'https://three.example',ELFURA_RESOLVER_ALLOW_PUBLIC:'1'},'third');
assert.equal(resolverFallbackReason(),reason);
console.log('resolver pool: equal distribution, down-only checks, recovery, all-down, affinity and concurrency OK');
