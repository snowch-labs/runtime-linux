// SPDX-License-Identifier: MIT
// runtime.mjs with stub neighbours. The real loader has its own tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, copyFile, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const STUBS = {
  'loader.mjs': `
    export const calls = [];
    export let prepared = null;
    export function setPrepared(fn) { prepared = fn; }
    export const watchNetwork = (report) => ({report});
    export let broken = null, watch = null, ready;
    export function setReady(value) { ready = value; }
    export async function tryPrepared(root, fail, signal, spec, initialize) {
      calls.push(['tryPrepared', root, spec]);
      return prepared ? prepared(initialize) : null;
    }
    export async function bootProfile(name, root, fail, options) {
      calls.push(['bootProfile', name, root, Object.keys(options)]);
      broken = fail;
      watch = options.watch;
      return {ready, destroy: async () => calls.push(['destroy'])};
    }`,
  'session.mjs': `
    import {calls} from './loader.mjs';
    export async function initializeSession(vm, signal, helper, options) {
      calls.push(['initializeSession', helper, options]);
    }`,
  'guest.mjs': `
    import {calls} from './loader.mjs';
    export function connect(vm) {
      calls.push(['connect']);
      return {ready: vm.ready ?? Promise.resolve(), run: async (script) => {
        if (script.includes('/device/timeout')) {
          calls.push(['waitForDisk']);
          return globalThis.diskReply ?? {status: 0, out: '3600\\n3600\\n'};
        }
        if (!script.includes('bfd-plugins')) return {status: 0, out: 'ready'};
        calls.push(['hidePlugin']);
        return globalThis.pluginReply ?? {status: 0, out: 'liblto_plugin.so\\n'};
      }};
    }`,
  'ping.mjs': `
    import {calls} from './loader.mjs';
    export async function ping() { calls.push(['ping']); }`,
};

async function fixture(t, hosted) {
  const dir = await mkdtemp(join(tmpdir(), 'runtime-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  await copyFile(new URL('./runtime.mjs', import.meta.url), join(dir, 'runtime.mjs'));
  for (const [name, text] of Object.entries(STUBS)) await writeFile(join(dir, name), text);
  await writeFile(join(dir, 'profile-data.mjs'), 'export const inventory={},packs={boot:[],gcc:[]};' +
    (hosted === undefined ? '' : '\nexport const hosted=' + JSON.stringify(hosted) + ';\n'));
  globalThis.performance.mark ??= () => {};
  const loader = await import(pathToFileURL(join(dir, 'loader.mjs')));
  const runtime = await import(pathToFileURL(join(dir, 'runtime.mjs')));
  return {dir: pathToFileURL(dir + '/').href, loader, runtime};
}

const spec = {machine: 'm', bytes: 1, raw: 1, sha256: '0'.repeat(64), encoding: 'gzip',
  staged: true, parallel: true, ping: true};
const binding = dir => JSON.stringify([dir, spec]);

test('without a snapshot the runtime boots normally and never asks for one', async t => {
  const {dir, loader, runtime} = await fixture(t);
  assert.equal(runtime.root, dir);
  assert.equal(runtime.snapshot(), null);
  const started = await runtime.launch(new AbortController().signal, assert.fail);
  assert.equal(started.restored, false);
  assert.deepEqual(loader.calls, [['bootProfile', 'c-dev', dir, ['signal', 'watch']], ['connect'], ['hidePlugin'],
    ['waitForDisk']]);
});

test('a normal boot hides the LLVM linker plugin, or stops', async t => {
  const {loader, runtime} = await fixture(t);
  assert.match(runtime.HIDE_PLUGIN, /mount --bind \/run\/bfd-plugins \$d; ls -A \$d$/);
  globalThis.pluginReply = {status: 1, out: '', err: 'mount: permission denied'};
  t.after(() => { delete globalThis.pluginReply; });
  await assert.rejects(runtime.launch(new AbortController().signal, assert.fail), /Linker plugin setup failed/);
  assert.deepEqual(loader.calls.map(call => call[0]), ['bootProfile', 'connect', 'hidePlugin', 'destroy']);
});

test('a normal boot stops when the LLVM plugin is still listed', async t => {
  const {loader, runtime} = await fixture(t);
  // The script itself succeeded, but the folder still shows the LLVM plugin.
  for (const out of ['LLVMgold-14.so\nliblto_plugin.so\n', 'liblto_plugin.so\nLLVMgold-14.so\n', '']) {
    loader.calls.length = 0;
    globalThis.pluginReply = {status: 0, out};
    t.after(() => { delete globalThis.pluginReply; });
    await assert.rejects(runtime.launch(new AbortController().signal, assert.fail), /Linker plugin setup failed/);
    assert.deepEqual(loader.calls.map(call => call[0]), ['bootProfile', 'connect', 'hidePlugin', 'destroy']);
  }
});

test('a normal boot makes the guest wait for a slow disk, or stops', async t => {
  const {loader, runtime} = await fixture(t);
  assert.match(runtime.DISK_WAIT, /echo 3600 > "\$t"/);
  globalThis.diskReply = {status: 0, out: '3600\n30\n'};
  t.after(() => { delete globalThis.diskReply; });
  await assert.rejects(runtime.launch(new AbortController().signal, assert.fail), /Disk setup failed/);
  assert.deepEqual(loader.calls.map(call => call[0]), ['bootProfile', 'connect', 'hidePlugin', 'waitForDisk', 'destroy']);
});

test('a file that does not come during a normal boot ends the start with its reason', async t => {
  const {loader, runtime} = await fixture(t);
  loader.setReady(new Promise(() => {}));
  const reason = Object.assign(Error('did not deliver'), {network: true});
  const failed = [];
  const starting = runtime.launch(new AbortController().signal, e => failed.push(e));
  while (!loader.broken) await new Promise(resolve => setImmediate(resolve));
  loader.broken(reason);
  await assert.rejects(starting, e => e === reason);
  assert.deepEqual(failed, []);
  assert.equal(loader.calls.at(-1)[0], 'destroy');
  // After the start, the same goes to the caller.
  loader.setReady(undefined);
  await runtime.launch(new AbortController().signal, e => failed.push(e));
  loader.broken(reason);
  assert.deepEqual(failed, [reason]);
});

test('a normal boot that the page stops ends at once', async t => {
  const {loader, runtime} = await fixture(t);
  loader.setReady(new Promise(() => {}));
  const owner = new AbortController();
  const starting = runtime.launch(owner.signal, assert.fail);
  while (!loader.broken) await new Promise(resolve => setImmediate(resolve));
  owner.abort();
  await assert.rejects(starting, {name: 'AbortError'});
  assert.equal(loader.calls.at(-1)[0], 'destroy');
});
test('the page\'s network listener reaches the loader', async t => {
  const {loader, runtime} = await fixture(t);
  const network = () => {};
  await runtime.launch(new AbortController().signal, assert.fail, {network});
  assert.equal(loader.watch.report, network);
});

test('the sealed descriptor goes to the loader unchanged, and a refusal boots normally', async t => {
  const {dir, loader, runtime} = await fixture(t, binding('https://snowch-labs.github.io/x/'));
  assert.deepEqual(runtime.snapshot(), spec);
  const started = await runtime.launch(new AbortController().signal, assert.fail);
  assert.equal(started.restored, false);
  assert.deepEqual(loader.calls[0], ['tryPrepared', dir, spec]);
  assert.equal(loader.calls[1][0], 'bootProfile');
});

test('prepared: false skips the snapshot', async t => {
  const {loader, runtime} = await fixture(t, binding('https://snowch-labs.github.io/x/'));
  const started = await runtime.launch(new AbortController().signal, assert.fail, {prepared: false});
  assert.equal(started.restored, false);
  assert.ok(!loader.calls.some(call => call[0] === 'tryPrepared'));
});

test('a restore reseeds the staged guest and checks the agent before admission', async t => {
  const {loader, runtime} = await fixture(t, binding('https://snowch-labs.github.io/x/'));
  const sent = [];
  const machine = {serial0_send: text => sent.push(text)};
  loader.setPrepared(async initialize => {
    await initialize(machine, new AbortController().signal);
    return machine;
  });
  const started = await runtime.launch(new AbortController().signal, assert.fail);
  assert.equal(started.restored, true);
  assert.equal(started.vm, machine);
  assert.deepEqual(loader.calls.slice(1).map(call => call[0]),
    ['initializeSession', 'connect', 'ping']);
  assert.deepEqual(loader.calls[1].slice(1), [null, {staged: true}]);
  assert.deepEqual(sent, ['echo AGENT-READY > /dev/ttyS1\n']);
});

test('a binding without a staged helper or in the wrong form is refused', async t => {
  for (const hosted of [JSON.stringify(['https://a/', {...spec, staged: false}]),
    JSON.stringify(['https://a/']), JSON.stringify({}), JSON.stringify([1, spec])]) {
    const {loader, runtime} = await fixture(t, hosted);
    assert.throws(() => runtime.snapshot(), /Invalid snapshot binding/);
    await assert.rejects(runtime.launch(new AbortController().signal, assert.fail), /Invalid snapshot/);
    assert.deepEqual(loader.calls, []);
  }
});

test('the TinyCC command uses its own headers first, then glibc, and its helper library', async t => {
  const {runtime} = await fixture(t);
  assert.match(runtime.tinycc.command, /^\/tmp\/tiny\/tcc -B\/tmp\/tiny .*-nostdlib -nostdinc /);
  assert.match(runtime.tinycc.command,
    / -I\/tmp\/tiny\/include -I\/usr\/include\/x86_64-linux-gnu -I\/usr\/include /);
  assert.match(runtime.tinycc.command, /crt1\.o .*crti\.o$/);
  assert.equal(runtime.tinycc.libraries, ' -lc /tmp/tiny/libtcc1.a /usr/lib/x86_64-linux-gnu/crtn.o');
  assert.ok(Object.isFrozen(runtime.tinycc));
});
