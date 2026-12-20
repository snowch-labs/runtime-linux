// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {compilerChannel,resultHints} from './compiler-channel.mjs';

function fixture(options={}) {
  const owner=new AbortController(), sent=[], states=[], listeners=new Set();
  const vm={
    compilerEvents:true,
    add_listener(name,fn){assert.equal(name,'serial2-output-byte');listeners.add(fn);},
    remove_listener(name,fn){listeners.delete(fn);},
    serial_send_bytes(port,bytes){assert.equal(port,2);sent.push(String.fromCharCode(...bytes));},
    ...options,
  };
  return {owner,vm,sent,states,listeners,channel:opts=>compilerChannel(vm,owner.signal,
    {observe:state=>states.push(state),delay:0,...opts})};
}

test('ordinary guests, missing UART and resource limits fall back without writing',async()=>{
  for(const options of [{compilerEvents:false},{serial_send_bytes:null},{add_listener(){throw Error();}},{}]){
    const f=fixture(options);
    f.channel({canPrepare:()=>false}).ready();
    await sleep(5);
    assert.deepEqual(f.sent,[]);
    assert.equal(f.listeners.size,0);
  }
});

test('lost completion has a bounded lifetime and late bytes cannot restart preparation',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=fixture(), c=f.channel({timeout:5});
  const [late]=f.listeners;
  c.ready();c.ready();
  t.mock.timers.tick(0);
  t.mock.timers.tick(5);
  late(68);c.cancel();f.owner.abort();
  assert.deepEqual(f.states,['timeout']);
  assert.deepEqual(f.sent,['W','C']);
  assert.equal(f.listeners.size,0);
});

test('abort interrupts once and closes a pending result sleep', async()=>{
  const f=fixture(), c=f.channel();
  c.ready();
  await sleep(5);
  const h=resultHints(f.vm,f.owner.signal);
  h.ring();
  let signal;
  const waiting=h.wait((_,s)=>{signal=s;},100);
  f.owner.abort();c.cancel();h.close();
  await waiting;
  assert.ok(signal.aborted);
  assert.deepEqual(f.sent,['W','!','C']);
  assert.equal(f.listeners.size,0);
});

test('early hints skip a sleep, dropped hints poll, repeated hints are bounded',async()=>{
  const f=fixture(),h=resultHints(f.vm,f.owner.signal);
  const [receive]=f.listeners;
  let polls=0;
  for(let i=0;i<12;i++){
    receive(82);
    await h.wait(()=>polls++,1);
  }
  assert.equal(polls,4);
  h.close();receive(82);
  await h.wait(()=>polls++,1);
  assert.equal(polls,5);
});

test('failed notification never throws into the file exchange',async()=>{
  const f=fixture({serial_send_bytes(){throw Error('UART missing');}});
  const h=resultHints(f.vm,f.owner.signal);
  h.ring();
  await h.wait(()=>{},1);
  const c=f.channel();
  c.ready();
  await sleep(5);
  assert.deepEqual(f.states,['unavailable']);
  assert.equal(f.listeners.size,0);
});
