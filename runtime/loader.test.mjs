// SPDX-License-Identifier: MIT
// Ported from shared's platform/experiments/rc5-profile/loader.test.mjs at
// e1382c1aeb0f15947f680edb66516131026f79d4, under shared's MIT licence.
// Changed from that file: a fixture with packs, and the tests from "a snapshot
// that never comes" on.
import {gzipSync} from 'node:zlib';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,copyFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';

async function fixture(t, bytes, all=false, assets={}, packs={boot:[],gcc:[]}) {
  const dir=await mkdtemp(join(tmpdir(),'rc5-profile-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await copyFile(new URL('./loader.mjs',import.meta.url),join(dir,'loader.mjs'));
  const meta={bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
  await writeFile(join(dir,'profile-data.mjs'),
    'export const inventory='+JSON.stringify({'/c-dev.json':meta,'/loader.mjs':meta,...assets})+
    ', packs='+JSON.stringify(packs)+';');
  const api=await import(pathToFileURL(join(dir,'loader.mjs')));
  const {bootProfile,profileVersion}=api;
  assert.equal(profileVersion,1);
  globalThis.document={baseURI:'https://example.invalid/'};
  t.after(()=>{delete globalThis.document;});
  return all ? api : bootProfile;
}

test('profile v1 fails closed before starting a guest',async t=>{
  const boot=await fixture(t,'{}');
  const fail=()=>assert.fail('No active session');
  await assert.rejects(boot('unknown','./',fail),/Invalid boot/);
  await assert.rejects(boot('c-dev','./',fail,{compilerEvents:'yes'}),/capability/);
  await assert.rejects(boot('c-dev','./',fail,{signal:AbortSignal.abort()}),{name:'AbortError'});
  const fetch=t.mock.method(globalThis,'fetch',async()=>new Response('[]'));
  await assert.rejects(boot('c-dev','./',fail),/SHA-256/);
  for(const [body,reason] of [['x',/Truncated/],['abc',/Oversized/],['{}',/Unexpected runtime profile/]]){
    fetch.mock.mockImplementation(async()=>new Response(body));
    await assert.rejects(boot('c-dev','./',fail),reason);
  }
});

test('owner cancellation aborts an in-flight manifest read',async t=>{
  const boot=await fixture(t,'{}');
  const owner=new AbortController();
  t.mock.method(globalThis,'fetch',async(_,options)=>new Promise((resolve,reject)=>{
    options.signal.addEventListener('abort',()=>reject(options.signal.reason));
  }));
  const pending=boot('c-dev','./',()=>assert.fail(),{signal:owner.signal});
  owner.abort();
  await assert.rejects(pending,{name:'AbortError'});
});

test('state expansion is bounded and exact',async t=>{
  const {inflateState}=await fixture(t,'{}',true);
  const body=gzipSync('hello');
  assert.equal(new TextDecoder().decode(await inflateState(body,5)),'hello');
  await assert.rejects(inflateState(body,4),/overflow/);
  await assert.rejects(inflateState(body,6),/Truncated/);
  for(const size of [0,-1,3.5,64*1024*1024+1])
    await assert.rejects(inflateState(body,size),/size/);
});

test('only matched private state is fetched and owner abort never turns into a retry',async t=>{
  const {machineKey,tryPrepared}=await fixture(t,'{}',true);
  const owner=new AbortController();
  globalThis.location=new URL('http://127.0.0.1:3011/');
  t.after(()=>{delete globalThis.location;});
  const spec={machine:machineKey(),sha256:'0'.repeat(64),bytes:2,raw:2};
  const run=changes=>tryPrepared('./',()=>assert.fail(),owner.signal,{...spec,...changes},()=>assert.fail());
  const fetch=t.mock.method(globalThis,'fetch',async()=>new Response('{}'));
  assert.equal(await run(),null);
  document.baseURI=location.href;
  for(const change of [{machine:'old'},{bytes:33*1024*1024},{bytes:-1},{sha256:'x'}])
    assert.equal(await run(change),null);
  assert.equal(fetch.mock.callCount(),0);
  assert.equal(await run(),null);
  assert.equal(fetch.mock.callCount(),2,'a wrong file is asked for once more');
  fetch.mock.mockImplementation(()=>new Promise(()=>{}));
  const pending=run();
  owner.abort();
  await assert.rejects(pending,{name:'AbortError'});
});

test('initramfs identity separates restored overlays before fetching any state',async t=>{
  const {machineKey,tryPrepared,bootProfile}=await fixture(t,'{}',true);
  const image={path:'first.cpio',sha256:'a'.repeat(64),bytes:1024};
  const other={...image,sha256:'b'.repeat(64)};
  assert.notEqual(machineKey(image),machineKey());
  assert.notEqual(machineKey(image),machineKey(other));
  globalThis.location=new URL('http://127.0.0.1:3011/');
  document.baseURI=location.href;
  t.after(()=>{delete globalThis.location;});
  const fetch=t.mock.method(globalThis,'fetch',()=>assert.fail());
  const spec={machine:machineKey(image),bytes:32,raw:64,sha256:'c'.repeat(64)};
  const owner=new AbortController();
  assert.equal(await tryPrepared('./',assert.fail,owner.signal,spec,assert.fail,other),null);
  for (const bad of [{path:'../x.cpio'},{path:'a.cpio?x'},{sha256:'bad'},{bytes:0},{bytes:1.5},{bytes:16777217}])
    await assert.rejects(bootProfile('c-dev','./',assert.fail,{initramfs:{...image,...bad}}),/initramfs/);
  assert.equal(fetch.mock.callCount(),0);
});

test('raw state requires a matching length, digest and the local machine',async t=>{
  const {machineKey,tryPrepared}=await fixture(t,'{}',true);
  globalThis.location=new URL('http://127.0.0.1:3011/');
  document.baseURI=location.href;
  t.after(()=>{delete globalThis.location;});
  const owner=new AbortController();
  const spec={machine:machineKey(),encoding:'raw',sha256:'0'.repeat(64),bytes:2,raw:2};
  const attempt=patch=>tryPrepared('./',assert.fail,owner.signal,{...spec,...patch},assert.fail);
  const fetch=t.mock.method(globalThis,'fetch',async()=>new Response('{}'));
  for(const patch of [{encoding:'other'},{raw:3},{bytes:0,raw:0},{machine:'unknown'},
                       {raw:33554433,bytes:33554433}])
    assert.equal(await attempt(patch),null);
  assert.equal(fetch.mock.callCount(),0);
  for(const body of ['{','{}','{}!']){
    fetch.mock.mockImplementation(async()=>new Response(body));
    assert.equal(await attempt({}),null);
  }
  assert.equal(fetch.mock.callCount(),6);
  assert.equal(fetch.mock.calls[0].arguments[0].pathname,'/prepared.bin');
});

test('parallel restore cancels pending machine files when state integrity fails',async t=>{
  const names=['libv86.mjs','v86.wasm','seabios.bin','vgabios.bin'];
  const assets=Object.fromEntries(names.map(n=>['/'+n,{bytes:2}]));
  const manifest=JSON.stringify({version:'0.1.0-rc.4','c-dev':{},files:{}});
  const {machineKey,tryPrepared}=await fixture(t,manifest,true,assets);
  globalThis.location=new URL('http://127.0.0.1:3011/');
  document.baseURI=location.href;
  t.after(()=>{delete globalThis.location;});
  const reads=new Map();
  t.mock.method(globalThis,'fetch',async(url,{signal})=>{
    if(url.pathname==='/c-dev.json')return new Response(manifest);
    if(url.pathname==='/prepared.gz')return new Response('{}');
    reads.set(url.pathname,signal);
    return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)));
  });
  const spec={parallel:true,machine:machineKey(),bytes:2,raw:2,sha256:'0'.repeat(64)};
  let admitted=false;
  const result=await tryPrepared('./',assert.fail,new AbortController().signal,spec,()=>{admitted=true;});
  assert.equal(result,null);
  assert.equal(admitted,false);
  assert.deepEqual([...reads.keys()],Object.keys(assets));
  for(const signal of reads.values())assert.ok(signal.aborted);
});

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const flush=()=>new Promise(resolve=>setImmediate(resolve));

async function restoring(t) {
  const api=await fixture(t,'{}',true);
  globalThis.location=new URL('http://127.0.0.1:3011/');
  document.baseURI=location.href;
  t.after(()=>{delete globalThis.location;});
  t.mock.timers.enable({apis:['setTimeout','Date']});
  return api;
}

// Let time pass in small steps. Digests and the import of the stand-in for the
// emulator take real time, so a step waits until none is under way.
const real=globalThis.setTimeout, digest=crypto.subtle.digest.bind(crypto.subtle);
let work=0;
crypto.subtle.digest=async(...args)=>{
  work++;
  try { return await digest(...args); } finally { work--; }
};
async function pass(t,ms,step=250) {
  for(let at=0;at<ms;at+=step){
    t.mock.timers.tick(step);
    do {
      await new Promise(resolve=>real(resolve,1));
      await flush();
    } while(work);
  }
}

test('a snapshot that never comes is tried again, then the restore gives up',async t=>{
  const {machineKey,tryPrepared,watchNetwork,TRY_MS,QUIET_MS}=await restoring(t);
  const signals=[], said=[];
  t.mock.method(globalThis,'fetch',async(_,options)=>{
    signals.push(options.signal);
    return new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>reject(options.signal.reason)));
  });
  const spec={machine:machineKey(),sha256:'0'.repeat(64),bytes:2,raw:2,encoding:'raw'};
  let result;
  const pending=tryPrepared('./',assert.fail,new AbortController().signal,spec,assert.fail,undefined,
    watchNetwork(e=>said.push(e))).then(r=>{result=r;});
  await flush();
  await pass(t,TRY_MS-250);
  assert.deepEqual([signals.length,signals[0].aborted],[1,false]);
  assert.deepEqual(said,[{state:'waiting',path:'prepared.bin'}],'the page hears of it before the try ends');
  await pass(t,1000);
  assert.deepEqual([signals.length,signals[0].aborted],[2,true],'a second try, and the first is let go');
  await pass(t,QUIET_MS-TRY_MS-1000);
  assert.equal(result,undefined);
  await pass(t,5000);
  await pending;
  assert.equal(result,null);
  assert.equal(signals.length,4);
  assert.ok(signals.every(s=>s.aborted));
  assert.equal(said.length,1);
});

test('a restore step that hangs gives up after the stall time',async t=>{
  const {machine,launch,STALL_MS}=await emulated(t);
  let result, started=false;
  launch({initialize:()=>{started=true;return new Promise(()=>{});}}).then(r=>{result=r;});
  await pass(t,1000);
  assert.ok(started&&machine());
  assert.equal(result,undefined);
  await pass(t,STALL_MS);
  assert.equal(result,null);
});

test('a slow but steady restore is not cut off',async t=>{
  const {machineKey,tryPrepared,TRY_MS,QUIET_MS}=await restoring(t);
  const chunks=6, gap=TRY_MS-1000;
  let signal, sent=0, abortedWhileSending=false;
  const fetch=t.mock.method(globalThis,'fetch',async(_,options)=>{
    if(sent===chunks)return new Response('x');
    signal=options.signal;
    return new Response(new ReadableStream({
      pull(controller) {
        return new Promise(resolve=>setTimeout(()=>{
          abortedWhileSending||=signal.aborted;
          controller.enqueue(new Uint8Array([++sent]));
          if(sent===chunks)controller.close();
          resolve();
        },gap));
      },
    }));
  });
  // The digest does not match the stream, so the attempt ends soon after it
  // reads every byte: what counts is that it was not cut off before.
  const spec={machine:machineKey(),sha256:sha(Buffer.from('other')),bytes:chunks,raw:chunks,encoding:'raw'};
  const pending=tryPrepared('./',assert.fail,new AbortController().signal,spec,assert.fail);
  for(let i=0;i<chunks;i++){
    await flush();
    t.mock.timers.tick(gap);
  }
  await flush();
  assert.equal(sent,chunks);
  assert.equal(abortedWhileSending,false);
  assert.ok(chunks*gap>QUIET_MS,'the whole read takes longer than any limit without a byte');
  assert.equal(fetch.mock.callCount(),1,'and was never started again');
  await pass(t,2000);
  assert.equal(await pending,null);
});

test('steady progress past the overall limit gives up',async t=>{
  const {machineKey,tryPrepared,TRY_MS,LIMIT_MS}=await restoring(t);
  const gap=TRY_MS-1000, chunks=Math.ceil(LIMIT_MS/gap)+5;
  let signal, sent=0;
  t.mock.method(globalThis,'fetch',async(_,options)=>{
    signal=options.signal;
    return new Response(new ReadableStream({
      pull(controller) {
        return new Promise(resolve=>setTimeout(()=>{
          if(!signal.aborted)controller.enqueue(new Uint8Array([++sent]));
          if(sent===chunks)controller.close();
          resolve();
        },gap));
      },
    }));
  });
  const spec={machine:machineKey(),sha256:'0'.repeat(64),bytes:chunks,raw:chunks,encoding:'raw'};
  const pending=tryPrepared('./',assert.fail,new AbortController().signal,spec,assert.fail);
  let elapsed=0;
  while(!signal?.aborted&&elapsed<chunks*gap){
    await flush();
    t.mock.timers.tick(gap);
    elapsed+=gap;
    await flush();
  }
  assert.equal(await pending,null);
  assert.ok(signal.aborted);
  assert.ok(elapsed>=LIMIT_MS&&elapsed-gap<LIMIT_MS,'gave up at '+elapsed+' ms');
  assert.ok(sent<chunks);
});

// A runtime folder of small files and a stand-in for the emulator, on a
// clock that the test moves. answer(name, options, nth) may replace a file's
// answer. machine() is the emulator, with the options it was given.
async function emulated(t) {
  const files={'libv86.mjs':'export class V86 {}','v86.wasm':'w','seabios.bin':'s','vgabios.bin':'v',
    'linux.bin':'l','boot.cpio':'b'};
  const block='disk', state='state';
  const assets=Object.fromEntries(Object.entries(files).map(([n,b])=>['/'+n,{bytes:b.length,sha256:sha(b)}]));
  const disk={size:block.length*5,parts:Array(5).fill(sha(block))};
  const manifest=JSON.stringify({version:'0.1.0-rc.4',chunk:block.length,base:disk,'c-dev':disk,
    files:Object.fromEntries(Object.entries(files).map(([n,b])=>[n,sha(b)]))});
  const api=await fixture(t,manifest,true,assets);
  globalThis.location=new URL('http://127.0.0.1:3011/');
  document.baseURI=location.href;
  t.after(()=>{delete globalThis.location;});
  // Node cannot import a blob: module, so the emulator is a stand-in that
  // is loaded at once and keeps its options.
  globalThis.emulator=null;
  t.after(()=>{delete globalThis.emulator;});
  globalThis.built=()=>{work--;};
  t.after(()=>{delete globalThis.built;work=0;});
  t.mock.method(URL,'createObjectURL',()=>(work++,'data:text/javascript,')+encodeURIComponent(
    'export class V86 { constructor(o) { built(); this.options=o; globalThis.emulator=this; }'+
    ' add_listener(name,fn) { if(name==="emulator-loaded") queueMicrotask(fn); } async destroy() {} }'));
  t.mock.method(URL,'revokeObjectURL',()=>{});
  const asked=[], net={answer:()=>{}}, said=[], errors=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const name=url.pathname.slice(1);
    asked.push(name);
    const other=await net.answer(name,options,asked.filter(n=>n===name).length);
    if(other)return other;
    if(name==='c-dev.json')return new Response(manifest);
    if(name==='prepared.bin')return new Response(state);
    if(/^(base|c-dev)\/[0-4]\.bin$/.test(name))return new Response(block);
    return new Response(files[name]);
  });
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const spec={machine:api.machineKey(),sha256:sha(state),bytes:state.length,raw:state.length,encoding:'raw'};
  const watch=api.watchNetwork(e=>said.push(e));
  const owner=new AbortController();
  return {...api,asked,net,said,errors,owner,block,machine:()=>globalThis.emulator,
    launch:({initialize=async()=>{}}={})=>
      api.tryPrepared('./',e=>errors.push(e),owner.signal,spec,initialize,undefined,watch),
    boot:()=>api.bootProfile('c-dev','./',e=>errors.push(e),{signal:owner.signal,watch}),
    read:(part=0,name='hda')=>new Promise(resolve=>globalThis.emulator.options[name].get(part*4,4,resolve))};
}
const silent=(_,{signal})=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)));
// Half of the body, then nothing, or a broken connection.
const half=end=>new Response(new ReadableStream({start(c){
  c.enqueue(new TextEncoder().encode('di'));
  if(end)c.error(TypeError(end));
}}));

test('a restored machine is not stopped by its later disk reads',async t=>{
  const {launch,read,block,asked,STALL_MS}=await emulated(t);
  const vm=await launch();
  assert.ok(vm,'the restore succeeded');
  assert.equal(vm.sessionSignal.aborted,false);
  // The learner's program reads the disk after the restore; that read
  // reports progress, which must not start a new stall timer.
  assert.equal(Buffer.from(await read()).toString(),block);
  assert.ok(asked.includes('base/0.bin'));
  t.mock.timers.tick(STALL_MS*2);
  await flush();
  assert.equal(vm.sessionSignal.aborted,false);
});

test('a disk file that fails, stops half way or never comes is tried again while Linux runs',async t=>{
  const {launch,read,block,net,asked,said,errors}=await emulated(t);
  const vm=await launch();
  const faults=[()=>{throw TypeError('Failed to fetch');},()=>new Response('',{status:503}),
    ()=>half('connection lost'),()=>half(),silent];
  for(const [n,fault] of faults.entries()){
    const name='base/'+n+'.bin';
    net.answer=(file,options,nth)=>file===name&&nth===1?fault(file,options):undefined;
    said.length=0;
    let got;
    read(n).then(b=>{got=b;});
    await pass(t,20000);
    assert.equal(Buffer.from(got??'nothing').toString(),block,name);
    assert.equal(asked.filter(f=>f===name).length,2);
    assert.deepEqual(said.map(e=>e.state),['waiting','ok'],name);
  }
  assert.equal(vm.sessionSignal.aborted,false);
  assert.deepEqual(errors,[]);
});

test('a disk file that never comes stops Linux in about a minute, with the reason',async t=>{
  const {launch,read,net,asked,said,errors,QUIET_MS}=await emulated(t);
  const vm=await launch();
  await pass(t,600000,10000);
  net.answer=(name,options)=>name==='base/0.bin'?silent(name,options):undefined;
  read();
  await pass(t,QUIET_MS);
  assert.deepEqual(errors,[],'after a long quiet time it still gets every try');
  await pass(t,5000);
  assert.equal(errors.length,1);
  assert.deepEqual([errors[0].network,errors[0].path],[true,'base/0.bin']);
  assert.match(errors[0].message,/did not deliver base\/0\.bin \(no data for 15 seconds\)/);
  assert.equal(asked.filter(n=>n==='base/0.bin').length,4);
  assert.deepEqual(said,[{state:'waiting',path:'base/0.bin'}]);
  assert.equal(vm.sessionSignal.aborted,true);
});

test('a server that only answers with errors is given up sooner, a definite answer at once',async t=>{
  const {launch,read,net,asked,errors}=await emulated(t);
  await launch();
  net.answer=name=>name==='base/0.bin'?new Response('',{status:503}):undefined;
  read();
  await pass(t,20000);
  assert.equal(asked.filter(n=>n==='base/0.bin').length,6);
  assert.match(errors[0].message,/status 503/);
  assert.equal(errors[0].network,true);
});

test('a missing file is not asked for again',async t=>{
  const {launch,read,net,asked,errors}=await emulated(t);
  await launch();
  net.answer=name=>name==='base/0.bin'?new Response('',{status:404}):undefined;
  read();
  await pass(t,1000);
  assert.equal(asked.filter(n=>n==='base/0.bin').length,1);
  assert.match(errors[0].message,/response 404/);
  // The page must be able to tell it from the program's own errors.
  assert.deepEqual([errors[0].network,errors[0].path],[true,'base/0.bin']);
});

test('a slow disk file is not cut off, and one that starts again is not either while it gets further',async t=>{
  const {launch,read,net,block,errors,asked,TRY_MS}=await emulated(t);
  await launch();
  const letters=n=>new Response(new ReadableStream({async start(c){
    for(const letter of block.slice(0,n)){
      await new Promise(resolve=>setTimeout(resolve,TRY_MS-1000));
      c.enqueue(new TextEncoder().encode(letter));
    }
    if(n===block.length)c.close();else c.error(TypeError('lost'));
  }}));
  net.answer=name=>name==='base/0.bin'?letters(4):name==='base/1.bin'?letters(asked.filter(n=>n===name).length):undefined;
  for(const part of [0,1]){
    let got;
    read(part).then(b=>{got=b;});
    await pass(t,TRY_MS*11);
    assert.equal(Buffer.from(got??'').toString(),block);
  }
  assert.equal(asked.filter(n=>n==='base/0.bin').length,1);
  assert.deepEqual(errors,[]);
});

test('when nothing comes at all, a start ends in 80 seconds, not a minute for each file',async t=>{
  const {launch,boot,net,said,QUIET_MS,TRY_MS}=await emulated(t);
  net.answer=silent;
  const at=Date.now();
  let error;
  launch().then(async r=>{assert.equal(r,null);await boot();}).catch(e=>{error=e;});
  await pass(t,QUIET_MS);
  assert.equal(error,undefined);
  await pass(t,20000);
  assert.equal(error?.network,true,String(error));
  assert.ok(Date.now()-at<=QUIET_MS+TRY_MS+5000);
  assert.equal(said[0].state,'waiting');
  // The next start gets a new watch, so it is not cut short.
});

test('a start does not wait twice for a file that both ways of starting need',async t=>{
  const {launch,net,asked,QUIET_MS}=await emulated(t);
  net.answer=(name,options)=>name==='v86.wasm'?silent(name,options):undefined;
  let error, result;
  launch().then(r=>{result=r;},e=>{error=e;});
  await pass(t,QUIET_MS+5000);
  assert.deepEqual([error?.network,error?.path,result],[true,'v86.wasm',undefined]);
  assert.equal(asked.filter(n=>n==='v86.wasm').length,4);
});

test('a snapshot that alone does not come still gives a normal boot',async t=>{
  const {launch,boot,net,machine,asked,said}=await emulated(t);
  net.answer=name=>name==='prepared.bin'?new Response('',{status:503}):undefined;
  let vm;
  launch().then(async r=>{assert.equal(r,null);vm=await boot();});
  await pass(t,20000);
  assert.ok(vm&&machine()===vm);
  assert.ok(asked.includes('linux.bin'));
  // The page is not left with a notice that files are late.
  assert.deepEqual(said.map(e=>e.state),['waiting','ok']);
});

test('a stop ends a try and a wait at once',async t=>{
  const {launch,read,net,owner,asked,errors}=await emulated(t);
  await launch();
  net.answer=name=>name==='base/0.bin'?new Response('',{status:503}):undefined;
  read();
  await pass(t,250);
  const n=asked.length;
  owner.abort();
  await pass(t,30000);
  assert.equal(asked.length,n);
  assert.deepEqual(errors,[]);
});

test('a pack that cannot be fetched at all is done without; a needed file is not',async t=>{
  const files={'libv86.mjs':'export class V86 {}','v86.wasm':'w','seabios.bin':'s','vgabios.bin':'v',
    'linux.bin':'l','boot.cpio':'b'};
  const assets=Object.fromEntries(Object.entries(files).map(([n,b])=>['/'+n,{bytes:b.length,sha256:sha(b)}]));
  const manifest=JSON.stringify({version:'0.1.0-rc.4','c-dev':{size:1,parts:[]},base:{size:1,parts:[]},chunk:1,
    files:Object.fromEntries(Object.entries(files).map(([n,b])=>[n,sha(b)]))});
  const pack={path:'packs/boot-0.gz',bytes:4,sha256:'0'.repeat(64),raw:1,keys:[]};
  const boot=await fixture(t,manifest,false,assets,{boot:[pack],gcc:[]});
  const asked=[];
  const fetch=t.mock.method(globalThis,'fetch',async url=>{
    const name=url.pathname.slice(1);
    asked.push(name);
    if(name==='c-dev.json')return new Response(manifest);
    if(name===pack.path)throw TypeError('Failed to fetch');
    return new Response(files[name]);
  });
  // Without the pack the boot goes on to start the emulator, which this test
  // environment cannot import. Any error but the pack's own shows it went on.
  const error=await boot('c-dev','./',assert.fail).then(()=>null,e=>e);
  assert.ok(asked.includes(pack.path));
  assert.ok(error&&!/Failed to fetch/.test(String(error)),String(error));
  fetch.mock.mockImplementation(async url=>{
    if(url.pathname==='/c-dev.json')return new Response(manifest);
    if(url.pathname==='/linux.bin')throw TypeError('Failed to fetch');
    if(url.pathname==='/'+pack.path)return new Response('',{status:404});
    return new Response(files[url.pathname.slice(1)]);
  });
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const failed=assert.rejects(boot('c-dev','./',assert.fail),e=>e.network===true&&/Failed to fetch/.test(e.message));
  await pass(t,20000);
  await failed;
});

// What a Wi-Fi network's sign-in page looks like to the loader.
const page=()=>new Response('<!doctype html><title>Sign in</title>');

test('a wrong file with status 200 is asked for once more, past a kept copy',async t=>{
  const {launch,read,net,block,errors,asked,said}=await emulated(t);
  const how=[];
  const wrong={'prepared.bin':page,'c-dev.json':()=>new Response('{}'),'base/0.bin':()=>new Response('risk')};
  net.answer=(name,options,n)=>{
    how.push([name,n,options.cache]);
    return n===1?wrong[name]?.():undefined;
  };
  let vm, bytes;
  launch().then(r=>{vm=r;});
  await pass(t,5000);
  assert.ok(vm,'the fast start still works');
  read().then(b=>{bytes=b;});
  await pass(t,2000);
  assert.equal(new TextDecoder().decode(bytes),block);
  assert.deepEqual(errors,[]);
  for(const name of Object.keys(wrong))
    assert.deepEqual(how.filter(([n])=>n===name),[[name,1,'no-store'],[name,2,'reload']]);
  assert.equal(said.at(-1).state,'ok');
});

test('a file that is wrong again is the network\'s fault, not the program\'s',async t=>{
  const {launch,read,net,errors,asked}=await emulated(t);
  await launch();
  net.answer=name=>name==='base/0.bin'?page():undefined;
  read();
  await pass(t,2000);
  assert.deepEqual(errors.map(e=>[e.network,e.path]),[[true,'base/0.bin']]);
  assert.equal(asked.filter(n=>n==='base/0.bin').length,2);
});

test('a busy server does not end a fast start',async t=>{
  const {launch,net,asked}=await emulated(t);
  net.answer=(name,options,n)=>name==='prepared.bin'&&n<6?new Response('',{status:429}):undefined;
  let result;
  launch().then(r=>{result=r;});
  await pass(t,50000);
  assert.equal(asked.filter(n=>n==='prepared.bin').length,6);
  assert.ok(result);
});
