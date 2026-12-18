import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ResourceTable} from '../../renderer/src/index.mjs';
const budget={maxBytes:100,maxResources:12};
const tick=()=>new Promise(r=>setImmediate(r));
const err=(f,c)=>assert.throws(f,e=>e.code===c);
const sum=m=>[...m.values()].reduce((a,b)=>a+b,0);
function audit(t,live,label='') {
 const s=t.stats(),l=t.ledger(), m=new Map(l.map(e=>[e.id,e]));
 assert.equal(m.size,l.length,label+' unique ids');
 assert.equal(s.heldBytes,l.reduce((a,e)=>a+e.bytes,0),label+' ledger sum');
 for(const [id,n] of live) assert.equal(m.get(id)?.bytes,n,label+' actual device object '+id);
 assert.ok(s.heldBytes>=sum(live),label+' device charge');
 assert.ok(s.heldBytes<=s.maxBytes,label+' budget');
}
test('E01 delayed allocation is not absent proof before the allocation settles',async()=>{
 const live=new Map(); let complete;const t=new ResourceTable(budget,{alloc(id,k,n){return new Promise(resolve=>{complete=()=>{live.set(id,n);resolve(true)}})},owns:id=>live.has(id),free:id=>{live.delete(id);}});
 err(()=>t.alloc('buf',20),'E_OWNERSHIP_UNKNOWN');assert.equal(t.stats().heldBytes,20);
 t.retryOrphans();const before=t.stats().heldBytes;complete();await tick();
 console.log('E01 before settle charged',before,'after settle actual',sum(live),'ledger',t.stats().heldBytes,'late',t.stats().lateSettlements);
 audit(t,live);assert.equal(before,20);
});
test('E02 thenable observer cannot re-enter table and lose quarantined resources',()=>{
 const live=new Map();let first=true;let t;let reentry='blocked';
 t=new ResourceTable(budget,{alloc(id,k,n){live.set(id,n);return true},free(id){if(first){first=false;return {then(resolve){try{t.retryOrphans(); t.releaseAll({deviceGone:true});reentry='accepted'}catch(e){reentry=e.code} }} }live.delete(id);}});
 const h=t.alloc('buf',20);err(()=>t.free(h),'E_RELEASE_FAILED');console.log('E02 observer reentry',reentry,'live',sum(live),'ledger',t.stats().heldBytes,'liveCount',t.stats().liveCount);
 audit(t,live);assert.notEqual(reentry,'accepted');
});
test('E03 repeated settlement from prior release must not settle a subsequent release attempt',()=>{
 const live=new Map();let callbacks=[];let calls=0;
 const t=new ResourceTable(budget,{alloc(id,k,n){live.set(id,n);return true},free(id){calls++;return {then(resolve){callbacks.push(resolve)}}},owns:id=>live.has(id)});
 const h=t.alloc('buf',20);err(()=>t.free(h),'E_RELEASE_FAILED');callbacks[0]();t.retryOrphans();assert.equal(calls,2);assert.equal(t.stats().releasePendingCount,1);
 callbacks[0]();const after=t.stats();t.retryOrphans();console.log('E03 prior callback pending',after.releasePendingCount,'unknown',after.unknownCount,'free calls',calls);assert.equal(calls,2);assert.equal(after.releasePendingCount,1);
});
test('E04 permanent unknown without owns remains charged, blocks budget and never blind-frees',()=>{
 let frees=0;const live=new Map();const t=new ResourceTable({maxBytes:20,maxResources:1},{alloc(id,k,n){live.set(id,n);throw Error('partial')},free(){frees++}});
 err(()=>t.alloc('buf',20),'E_OWNERSHIP_UNKNOWN');for(let i=0;i<50;i++){t.retryOrphans();audit(t,live)};err(()=>t.alloc('buf',1),'E_BUDGET_EXCEEDED');assert.equal(frees,0);assert.equal(t.stats().unknownCount,1);
});
test('E05 late release after confirmed generation loss cannot affect new resource',async()=>{
 const live=new Map();let settle;let first=true;const t=new ResourceTable(budget,{alloc(id,k,n){live.set(id,n);return true},free(id){if(first){first=false;return new Promise(r=>{settle=r})}live.delete(id);},owns:id=>live.has(id)});
 const old=t.alloc('buf',20);err(()=>t.free(old),'E_RELEASE_FAILED');live.clear();t.releaseAll({deviceGone:true});t.bumpGeneration();const fresh=t.alloc('buf',30);settle();await tick();audit(t,live);assert.equal(t.stats().heldBytes,30);assert.equal(t.stats().lateSettlements,1);err(()=>t.check(old),'E_GENERATION_MISMATCH');t.free(fresh);audit(t,live);
});
test('E06 delayed release rejects then owns held then successful retry',async()=>{
 const live=new Map();let reject;let first=true;let calls=0;const t=new ResourceTable(budget,{alloc(id,k,n){live.set(id,n);return true},free(id){calls++;if(first){first=false;return new Promise((r,j)=>{reject=j})}live.delete(id);},owns:id=>live.has(id)});
 const h=t.alloc('buf',20);err(()=>t.free(h),'E_RELEASE_FAILED');for(let i=0;i<5;i++)t.retryOrphans();assert.equal(calls,1);reject(Error('not freed'));await tick();audit(t,live);t.retryOrphans();audit(t,live);assert.equal(calls,2);assert.equal(sum(live),0);
});
test('E07 independent 3,000-step soak, xorshift seed, synchronous partial failures plus delayed frees',async()=>{
 const live=new Map();let mode='ok',fmode='ok',pending=[],seed=0x9e3779b9;const next=()=>{seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;return seed>>>0};
 let peak=0;const t=new ResourceTable({maxBytes:200,maxResources:16},{alloc(id,k,n){if(mode==='refuse')return false;if(mode==='before')throw Error('before');live.set(id,n);peak=Math.max(peak,sum(live));if(mode==='after')throw Error('after');return true},free(id){if(fmode==='pending'){return new Promise(r=>pending.push(()=>{live.delete(id);r()}))}if(fmode==='refuse')return false;live.delete(id)},owns:id=>live.has(id)});
 let hs=[];const counts={alloc:0,free:0,retry:0,settle:0,loss:0};for(let i=0;i<3000;i++){const q=next()%100;if(q<40){mode=['ok','ok','refuse','before','after'][next()%5];try{hs.push(t.alloc('buf',1+next()%25))}catch(e){assert.ok(['E_ALLOC_FAILED','E_OWNERSHIP_UNKNOWN','E_BUDGET_EXCEEDED'].includes(e.code))}counts.alloc++;}else if(q<70&&hs.length){const h=hs.splice(next()%hs.length,1)[0];fmode=['ok','refuse','pending'][next()%3];try{t.free(h)}catch(e){assert.equal(e.code,'E_RELEASE_FAILED')}counts.free++;}else if(q<85){fmode='ok';t.retryOrphans();counts.retry++;}else if(q<98){for(const f of pending.splice(0))f();await tick();counts.settle++;}else{for(const f of pending.splice(0))f();await tick();live.clear();t.releaseAll({deviceGone:true});t.bumpGeneration();hs=[];counts.loss++;}audit(t,live,'step '+i);assert.ok(peak<=200)}for(const f of pending.splice(0))f();await tick();fmode='ok';t.releaseAll();t.retryOrphans();audit(t,live);assert.equal(t.stats().heldBytes,0);console.log('E07',JSON.stringify({counts,peak,final:t.stats()}));
});
test('E08 observer re-entry can double-retire an ordinary handle without forged loss',()=>{
 const live=new Map();let first=true;let t,h,reentry;let frees=0;
 t=new ResourceTable(budget,{alloc(id,k,n){live.set(id,n);return true},free(id){frees++;if(first){first=false;return {then(){try{t.free(h);reentry='accepted'}catch(e){reentry=e.code}}}}live.delete(id)}});
 h=t.alloc('buf',20);err(()=>t.free(h),'E_RELEASE_FAILED');console.log('E08 reentry',reentry,'frees',frees,'liveCount',t.stats().liveCount,'heldBytes',t.stats().heldBytes,'actual',sum(live));assert.equal(frees,1);assert.notEqual(reentry,'accepted');audit(t,live);
});
