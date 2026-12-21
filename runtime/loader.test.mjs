// SPDX-License-Identifier: MIT
// Ported from shared's platform/experiments/rc5-profile/loader.test.mjs at
// e1382c1aeb0f15947f680edb66516131026f79d4, under shared's MIT licence.
// Changed from that file: a fixture with packs, and the tests from "a restore
// with no progress" on.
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
  assert.equal(fetch.mock.callCount(),1);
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
  assert.equal(fetch.mock.callCount(),3);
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
  const {machineKey,tryPrepared,STALL_MS,LIMIT_MS}=await fixture(t,'{}',true);
  globalThis.location=new URL('http://127.0.0.1:3011/');
  document.baseURI=location.href;
  t.after(()=>{delete globalThis.location;});
  t.mock.timers.enable({apis:['setTimeout']});
  return {machineKey,tryPrepared,STALL_MS,LIMIT_MS};
}

test('a restore with no progress for the stall time gives up',async t=>{
  const {machineKey,tryPrepared,STALL_MS}=await restoring(t);
  let signal;
  t.mock.method(globalThis,'fetch',async(_,options)=>{
    signal=options.signal;
    return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)));
  });
  const spec={machine:machineKey(),sha256:'0'.repeat(64),bytes:2,raw:2,encoding:'raw'};
  const pending=tryPrepared('./',assert.fail,new AbortController().signal,spec,assert.fail);
  await flush();
  t.mock.timers.tick(STALL_MS-1);
  await flush();
  assert.equal(signal.aborted,false);
  t.mock.timers.tick(1);
  assert.equal(await pending,null);
  assert.equal(signal.aborted,true);
});

test('a slow but steady restore is not cut off',async t=>{
  const {machineKey,tryPrepared,STALL_MS}=await restoring(t);
  const chunks=5, gap=STALL_MS-1000;
  let signal, sent=0, abortedWhileSending=false;
  t.mock.method(globalThis,'fetch',async(_,options)=>{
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
  // The digest does not match the stream, so the attempt ends after it
  // reads every byte: what counts is that it was not cut off before.
  const spec={machine:machineKey(),sha256:sha(Buffer.from('other')),bytes:chunks,raw:chunks,encoding:'raw'};
  const pending=tryPrepared('./',assert.fail,new AbortController().signal,spec,assert.fail);
  for(let i=0;i<chunks;i++){
    await flush();
    t.mock.timers.tick(gap);
  }
  assert.equal(await pending,null);
  assert.equal(sent,chunks);
  assert.equal(abortedWhileSending,false);
  assert.ok(chunks*gap>STALL_MS,'the whole read takes longer than the stall time');
});

test('steady progress past the overall limit gives up',async t=>{
  const {machineKey,tryPrepared,STALL_MS,LIMIT_MS}=await restoring(t);
  const gap=STALL_MS-1000, chunks=Math.ceil(LIMIT_MS/gap)+5;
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

test('a restored machine is not stopped by its later disk reads',async t=>{
  const files={'libv86.mjs':'export class V86 {}','v86.wasm':'w','seabios.bin':'s','vgabios.bin':'v'};
  const block='disk';
  const assets=Object.fromEntries(Object.entries(files).map(([n,b])=>['/'+n,{bytes:b.length,sha256:sha(b)}]));
  const manifest=JSON.stringify({version:'0.1.0-rc.4',chunk:block.length,
    base:{size:block.length,parts:[sha(block)]},'c-dev':{size:block.length,parts:[sha(block)]},
    files:Object.fromEntries(Object.entries(files).map(([n,b])=>[n,sha(b)]))});
  const {machineKey,tryPrepared,STALL_MS}=await fixture(t,manifest,true,assets);
  globalThis.location=new URL('http://127.0.0.1:3011/');
  document.baseURI=location.href;
  t.after(()=>{delete globalThis.location;});
  // Node cannot import a blob: module, so the emulator is a stand-in that
  // is loaded at once and keeps its options.
  globalThis.emulator=null;
  t.after(()=>{delete globalThis.emulator;});
  t.mock.method(URL,'createObjectURL',()=>'data:text/javascript,'+encodeURIComponent(
    'export class V86 { constructor(o) { this.options=o; globalThis.emulator=this; }'+
    ' add_listener(name,fn) { if(name==="emulator-loaded") queueMicrotask(fn); } async destroy() {} }'));
  t.mock.method(URL,'revokeObjectURL',()=>{});
  const state='state';
  const reads=[];
  t.mock.method(globalThis,'fetch',async url=>{
    reads.push(url.pathname);
    if(url.pathname==='/c-dev.json')return new Response(manifest);
    if(url.pathname==='/prepared.bin')return new Response(state);
    if(url.pathname==='/base/0.bin')return new Response(block);
    return new Response(files[url.pathname.slice(1)]);
  });
  t.mock.timers.enable({apis:['setTimeout']});
  const spec={machine:machineKey(),sha256:sha(state),bytes:state.length,raw:state.length,encoding:'raw'};
  const vm=await tryPrepared('./',assert.fail,new AbortController().signal,spec,async()=>{});
  assert.ok(vm,'the restore succeeded');
  assert.equal(vm.sessionSignal.aborted,false);
  // The learner's program reads the disk after the restore; that read
  // reports progress, which must not start a new stall timer.
  const read=await new Promise(resolve=>emulator.options.hda.get(0,block.length,resolve));
  assert.equal(Buffer.from(read).toString(),block);
  assert.ok(reads.includes('/base/0.bin'));
  t.mock.timers.tick(STALL_MS*2);
  await flush();
  assert.equal(vm.sessionSignal.aborted,false);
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
    return new Response(files[url.pathname.slice(1)]??'');
  });
  await assert.rejects(boot('c-dev','./',assert.fail),/Failed to fetch/);
});
