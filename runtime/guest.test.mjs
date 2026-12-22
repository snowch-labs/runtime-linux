// SPDX-License-Identifier: MIT
// guest.mjs with an agent and a serial line of this machine: a run is a real
// script in a session of its own, started in the background as the guest's
// agent starts it, and an interrupt is a real signal. Needs Linux.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {connect, forget, signalSession, GRACE_MS, KILL_MS, KILLS} from './guest.mjs';

const here = process.platform === 'linux';
const b64 = data => Buffer.from(data).toString('base64');

// A machine whose agent runs scripts here. The guest's folder is moved to a
// folder of the test. hold: a promise the agent waits for before each reply
// to a part of the script. deaf: the serial line does nothing.
function machine(t, {hold, deaf} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guest-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const move = text => text.replaceAll('/run/lab/agent/', dir + '/');
  const parts = new Map(), typed = [], started = [];
  let heard;
  const say = line => { for (const byte of Buffer.from(line + '\n')) heard(byte); };
  const vm = {
    add_listener: (name, fn) => { heard = fn; queueMicrotask(() => say('AGENT-READY')); },
    serial0_send(text) {
      typed.push(text);
      assert.ok(text.length < 1000 && text.endsWith('\n') && !text.trim().includes('\n'), 'one short line');
      if (!deaf) spawn('bash', ['-c', move(text)], {stdio: 'ignore'});
    },
    async serial_send_bytes(line, bytes) {
      const [kind, id, data = ''] = Buffer.from(bytes).toString().trim().split(' ');
      if (kind !== 'X') {
        parts.set(kind + id, (parts.get(kind + id) ?? '') + Buffer.from(data, 'base64').toString());
        fs.writeFileSync(path.join(dir, id + '.' + kind), parts.get(kind + id));
        await hold;
        return say('A ' + id);
      }
      started.push(id);
      const at = name => path.join(dir, id + '.' + name);
      fs.writeFileSync(at('script'), move(parts.get('S' + id)));
      fs.writeFileSync(at('stdin'), parts.get('I' + id) ?? '');
      const shell = spawn('sh', ['-c', `setsid sh -c "$(cat ${at('script')})" < ${at('stdin')} > ${at('out')} 2> ${at('err')} & wait $!`]);
      shell.on('exit', status => {
        const [out, err] = ['out', 'err'].map(name => b64(fs.readFileSync(at(name))));
        for (const name of fs.readdirSync(dir)) if (name.startsWith(id + '.')) fs.rmSync(path.join(dir, name));
        say(`R ${id} ${status} 0 ${out} ${err} .`);
      });
    },
    destroy: async () => {},
  };
  return {vm, typed, started, dir};
}
const soon = ms => new Promise(resolve => setTimeout(resolve, ms));
// A process that ended may still have an entry, state Z, until it is collected.
const alive = pid => {
  try { return !/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; }
};
const skip = !here && 'needs Linux';
// This one starts processes one after another on the machine that runs it. So
// it runs in CI only. verify.cjs does the same inside the emulator.
const busy = skip || (!process.env.CI && 'starts many processes: runs in CI only');

test('a run gives its output and status, and its input may hold any character', {skip}, async t => {
  const guest = connect(machine(t).vm);
  await guest.ready;
  assert.deepEqual(await guest.run('cat; echo no >&2; exit 3', "it's é\n"),
    {status: 3, expired: false, out: "it's é\n", err: 'no\n'});
  assert.deepEqual(await guest.run("printf '%s' \"it's\"; exit 4", '', {signals: true}),
    {status: 4, expired: false, out: "it's", err: ''});
  assert.equal((await guest.run('ulimit -f; echo $PYTHONDONTWRITEBYTECODE', '', {signals: true})).out, '96\n1\n');
});

test('an interrupt ends a program that ends on Ctrl+C, and keeps its output', {skip}, async t => {
  const {vm, typed} = machine(t);
  const guest = connect(vm);
  await guest.ready;
  for (const script of ['echo begun; sleep 30; echo after',
    // As a course runs a program: timeout gives it a process group of its own.
    'echo begun; timeout -k 5 20 bash -c "sleep 30; echo after"',
    'echo begun; while :; do :; done']) {
    typed.length = 0;
    const run = guest.run(script, '', {signals: true});
    await soon(300);
    const at = Date.now();
    assert.deepEqual(await guest.interrupt(), {interrupted: true, ended: true});
    const r = await run;
    assert.ok(Date.now() - at < GRACE_MS, script);
    assert.deepEqual([r.out, r.interrupted, r.expired], ['begun\n', true, false]);
    assert.equal(r.status, 130, script);
    assert.equal(typed.length, 1);
  }
  assert.deepEqual(await guest.interrupt(), {interrupted: false, ended: true});
  assert.deepEqual(await guest.run('echo next'), {status: 0, expired: false, out: 'next\n', err: ''});
});

test('a script that ignores Ctrl+C, or runs without signals, is killed with all it started', {skip}, async t => {
  const {vm, dir} = machine(t);
  const guest = connect(vm);
  await guest.ready;
  for (const signals of [false, true]) {
    // timeout answers SIGINT itself, so without signals nothing may run after it.
    const inner = `timeout 30 sh -c 'trap "" INT; echo $$ > ${dir}/child; echo on; sleep 29; sleep 29'; echo after`;
    const run = guest.run(signals ? `trap "" INT; ${inner}` : inner, '', {signals});
    await soon(400);
    const child = Number(fs.readFileSync(path.join(dir, 'child'), 'utf8'));
    assert.ok(alive(child));
    const at = Date.now();
    assert.deepEqual(await guest.interrupt(), {interrupted: true, ended: true});
    assert.equal(Date.now() - at >= GRACE_MS, signals, 'one with signals gets time to end by itself');
    const r = await run;
    assert.deepEqual([r.status, r.out, r.interrupted], [137, 'on\n', true]);
    await soon(100);
    assert.ok(!alive(child));
  }
});

test('a script that starts processes without end is killed', {skip: busy}, async t => {
  const {vm, dir} = machine(t);
  const guest = connect(vm);
  await guest.ready;
  // Each process starts the next one and ends, so its id is gone when a
  // signal to that id arrives. A limit of its own ends it if the test fails.
  const next = path.join(dir, 'next');
  fs.writeFileSync(next, `trap "" INT\n[ $(date +%s) -lt ${Math.floor(Date.now() / 1000) + 20} ] || exit\necho >> ${dir}/count\n` +
    `sh ${next} &\n`);
  const run = guest.run(`timeout 30 sh -c 'trap "" INT; sh ${next}; while :; do sleep 1; done'`, '', {signals: true});
  const count = () => fs.statSync(path.join(dir, 'count'), {throwIfNoEntry: false})?.size ?? 0;
  while (count() < 6) await soon(50);
  assert.deepEqual(await guest.interrupt(), {interrupted: true, ended: true});
  // 130 when the shell around the program saw it die just before its own end:
  // it had kept the Ctrl+C for then.
  assert.ok([130, 137].includes((await run).status));
  await soon(200);
  const before = count();
  await soon(500);
  assert.equal(count(), before, 'nothing goes on');
});

test('an interrupt always answers, also when Linux cannot end the script', {skip}, async t => {
  const guest = connect(machine(t, {deaf: true}).vm);
  await guest.ready;
  const run = guest.run('sleep 12; echo late', '', {signals: true});
  await soon(300);
  const at = Date.now();
  assert.deepEqual(await guest.interrupt(), {interrupted: true, ended: false});
  assert.ok(Date.now() - at < GRACE_MS + KILLS * KILL_MS + 1000);
  assert.equal((await run).out, 'late\n', 'the run is still heard when it ends');
});

test('with force: false a program that handles Ctrl+C goes on', {skip}, async t => {
  const guest = connect(machine(t).vm);
  await guest.ready;
  const run = guest.run(`trap 'echo caught; n=$((n+1)); [ $n = 2 ] && exit 5' INT; while :; do sleep 0.1; done`, '', {signals: true});
  await soon(300);
  assert.deepEqual(await guest.interrupt({force: false}), {interrupted: true, ended: false});
  assert.deepEqual(await guest.interrupt({force: false}), {interrupted: true, ended: true});
  const r = await run;
  assert.deepEqual([r.status, r.out], [5, 'caught\ncaught\n']);
});

test('an interrupt before the script starts means it does not start', {skip}, async t => {
  let go;
  const {vm, started, typed, dir} = machine(t, {hold: new Promise(resolve => { go = resolve; })});
  const guest = connect(vm);
  await guest.ready;
  const run = guest.run('echo never');
  await soon(20);
  const asked = guest.interrupt();
  go();
  assert.deepEqual(await asked, {interrupted: true, ended: true});
  assert.deepEqual(await run, {status: 130, expired: false, out: '', err: '', interrupted: true});
  assert.deepEqual([started, typed], [[], [forget('lesson1')]]);
  await soon(200);
  assert.deepEqual(fs.readdirSync(dir), [], 'the parts that were sent are gone');
});

test('a signal goes to the run\'s own session only', () => {
  const line = signalSession('lesson7', 'INT');
  assert.match(line, /^ \(f=\/run\/lab\/agent\/lesson7\.pid;/);
  assert.match(line, /\[ "\$4" = "\$s" \] && kill -INT /);
});
