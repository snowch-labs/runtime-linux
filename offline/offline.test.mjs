// SPDX-License-Identifier: MIT
// frame.mjs and sw.js with a fake cache, fetch and worker. No browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {createHash} from 'node:crypto';
import * as frame from './frame.mjs';

const BASE = 'https://example.test/runtime-linux/v0.2.0-rc.1/';
const VERSION = 'v0.2.0-rc.1';
const sha = (b) => createHash('sha256').update(b).digest('hex');
const MODULES = Object.fromEntries(frame.START_MODULES.map((name) => [name, 'module ' + name]));
const FILES = {...MODULES, 'loader.mjs': 'loader', 'prepared.gz': 'state'.repeat(100), 'index.html': '<p>notices',
  'licences/MIT': 'mit', 'SHA256SUMS': 'sums', 'frame.html': '<p>frame', 'frame.mjs': 'frame module'};
const COUNT = Object.keys(FILES).length;
// The notice and licence rows, which the worker keeps before any other file.
const NOTICES = ['index.html', 'licences/MIT', 'SHA256SUMS'];
const kindOf = (path) => path.startsWith('licences/') ? 'licence' : NOTICES.includes(path) ? 'notice' : 'runtime';
const manifestOf = (files) => ({runtime: 'runtime-linux', version: VERSION,
  files: Object.entries(files).map(([path, text]) => ({path, size: Buffer.byteLength(text), sha256: sha(text),
    kind: kindOf(path)}))});
const TOTAL = Object.values(FILES).reduce((n, t) => n + Buffer.byteLength(t), 0);
const bytes = (value) => new TextEncoder().encode(JSON.stringify(value));

class FakeCache {
  constructor(room = Infinity) { this.map = new Map(); this.room = room; }
  async put(url, response) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!this.map.has(url) && this.map.size >= this.room) throw new DOMException('full', 'QuotaExceededError');
    this.map.set(url, bytes);
  }
  async match(url) { const b = this.map.get(url); return b ? new Response(b.slice()) : undefined; }
  async keys() { return [...this.map.keys()].map((url) => ({url})); }
}

class FakeCaches {
  constructor() { this.all = new Map(); }
  async open(name) { if (!this.all.has(name)) this.all.set(name, new FakeCache()); return this.all.get(name); }
  async keys() { return [...this.all.keys()]; }
  async delete(name) { return this.all.delete(name); }
}

// A site that serves FILES under BASE, the manifest and status.json, and
// records every request. answers: path -> list of statuses to give first.
function site({files = FILES, status = {versions: {[VERSION]: {state: 'hosted'}}}, answers = {}, sets} = {}) {
  const log = [];
  const manifest = bytes({...manifestOf(files), ...(sets ? {sets} : {})});
  const fetcher = async (url, init = {}) => {
    log.push({url, header: init.headers?.[frame.SAVE_HEADER], cache: init.cache});
    const path = url.startsWith(BASE) ? url.slice(BASE.length) : url;
    const queued = answers[path];
    if (queued?.length) {
      const code = queued.shift();
      if (code === 'throw') throw TypeError('network');
      return new Response('busy', {status: code, headers: code === 429 ? {'retry-after': '1'} : {}});
    }
    if (url === new URL('../status.json', BASE).href)
      return status === null ? new Response('', {status: 404}) : new Response(JSON.stringify(status));
    if (path === frame.MANIFEST) return new Response(manifest, {headers: {'content-type': 'application/json'}});
    if (path in files) return new Response(files[path]);
    return new Response('', {status: 404});
  };
  return {fetcher, log, manifest};
}

function env(over = {}) {
  const s = over.site ?? site();
  const caches = new FakeCaches();
  let launched = 0, fail = null, closed = 0;
  const events = [], missing = [];
  // As guest.mjs: close() ends a waiting run with "Stopped".
  let stopRun = null;
  const ran = [], interrupts = [];
  const guest = {interrupt: async (options) => { interrupts.push(options); stopRun?.end(); return {interrupted: true, ended: true}; },
    run: async (script, input, options) => ran.push([script, input, options]) && over.guestRun ? over.guestRun(script, input, options) :
      script === 'loop' ? new Promise((yes, no) => { stopRun = Object.assign(no, {end: () => yes({status: 130, interrupted: true})}); }) :
      script === 'hang' ? new Promise((_, no) => { stopRun = no; }) :
    ({status: 0, expired: false, out: 'ran ' + script, err: ''}),
  close: async () => { closed++; stopRun?.(Error('Stopped')); }};
  const vm = {v86: {cpu: {memory_size: [256 * 1024 * 1024], wasm_memory: {buffer: {byteLength: 300 * 1024 * 1024}}}}};
  const t = {s, caches, events, missing, ran, interrupts, online: true, get launched() { return launched; }, get closed() { return closed; },
    fail: (e) => fail(e)};
  t.env = {
    base: BASE, version: VERSION, runtime: 'runtime-linux', caches, fetcher: s.fetcher,
    activated: () => over.activated ?? true, storage: {persist: async () => false,
      estimate: async () => ({usage: 1, quota: 2}), persisted: async () => false},
    emit: (e) => events.push(e), missing: () => missing.slice(), online: () => t.online,
    importConsole: async (need) => { t.needs = need; return {createConsole: over.createConsole, source: 'console source'}; },
    importRuntime: async () => ({launch: async (signal, onFail, options) => {
      launched++;
      t.launchOptions = options;
      t.launchSignal = signal;
      fail = onFail;
      await over.launching?.(signal);
      if (over.fallback) onFail(Error('restore failed'));
      if (over.launchError) {
        missing.push(...(over.launchMissing ?? []));
        throw over.launchError;
      }
      return {vm, guest, restored: !over.fallback};
    }}),
  };
  return t;
}

const noSleep = async () => {};

test('the manifest is checked before anything is saved', () => {
  const good = manifestOf(FILES);
  assert.equal(frame.readManifest(bytes(good), VERSION).files.length, COUNT);
  for (const bad of [{...good, version: 'v0.1.0'}, {...good, files: []},
    {...good, files: [{path: '../x', size: 1, sha256: '0'.repeat(64), kind: 'runtime'}]},
    {...good, files: [{path: '/x', size: 1, sha256: '0'.repeat(64), kind: 'runtime'}]},
    {...good, files: [{path: frame.MANIFEST, size: 1, sha256: '0'.repeat(64), kind: 'runtime'}]},
    {...good, files: [good.files[0], good.files[0]]},
    {...good, files: [{path: 'x', size: '1', sha256: '0'.repeat(64), kind: 'runtime'}]},
    {...good, files: [{path: 'x', size: 1, sha256: '0'.repeat(64)}]},
    {...good, files: [{path: 'x', size: 1, sha256: '0'.repeat(64), kind: 'source'}]}])
    assert.throws(() => frame.readManifest(bytes(bad), VERSION), /Unexpected offline manifest/);
});

test('save checks decoded bytes, keeps the manifest and reuses what verifies', async () => {
  const {caches, env: e, s} = env();
  const commands = frame.commands(e);
  assert.deepEqual(await commands.hello(), {runtime: 'runtime-linux', version: VERSION, base: BASE, saved: 'none',
    kept: {files: 0, bytes: 0}, keep: true, tinycc: frame.tinycc, sets: {}, storage: 'ok',
    features: ['console', 'interrupt', 'network', 'add']});
  const first = await commands.save({});
  assert.equal(first.complete, true);
  assert.equal(first.fetched, COUNT);
  const cache = caches.all.get(frame.cacheName(BASE));
  assert.ok(cache.map.has(BASE + frame.MANIFEST));
  assert.equal(cache.map.has(new URL('../status.json', BASE).href), false, 'status.json is never stored');
  assert.ok(s.log.filter((r) => r.url.startsWith(BASE)).every((r) => r.header === '1' && r.cache === 'no-store'));
  assert.equal((await commands.hello()).saved, 'complete');
  assert.deepEqual((await commands.hello()).kept, {files: COUNT, bytes: TOTAL});
  assert.equal((await commands.verify()).complete, true);
  // Damage one file and remove another: a repair fetches only those two.
  cache.map.set(BASE + 'loader.mjs', new TextEncoder().encode('LOADER'));
  cache.map.delete(BASE + 'licences/MIT');
  const checked = await commands.verify();
  assert.deepEqual([checked.damaged, checked.missing], [['loader.mjs'], ['licences/MIT']]);
  assert.equal((await commands.hello()).saved, 'partial');
  const repair = await commands.save({});
  assert.deepEqual([repair.reused, repair.fetched, repair.replaced, repair.complete], [COUNT - 2, 2, 1, true]);
});

test('a file that does not match its digest is not stored', async () => {
  const s = site();
  const manifest = manifestOf({...FILES, 'loader.mjs': 'other'});
  const cache = new FakeCache();
  const result = await frame.save({base: BASE, manifestBytes: bytes(manifest), manifest, cache, fetcher: s.fetcher,
    sleep: noSleep});
  assert.equal(result.complete, false);
  assert.match(result.errors[0], /Checksum mismatch loader.mjs/);
  assert.equal(cache.map.has(BASE + 'loader.mjs'), false);
});

test('a save keeps every notice first, then the manifest, and nothing more if a notice fails', async () => {
  // The order of the puts: every notice and licence row, the manifest, then the rest.
  const order = [];
  const cache = new FakeCache();
  const put = cache.put.bind(cache);
  cache.put = async (url, response) => { order.push(url.slice(BASE.length)); return put(url, response); };
  const manifest = manifestOf(FILES);
  const result = await frame.save({base: BASE, manifestBytes: bytes(manifest), manifest, cache,
    fetcher: site().fetcher, sleep: noSleep});
  assert.equal(result.complete, true);
  assert.deepEqual(order.slice(0, NOTICES.length).sort(), [...NOTICES].sort());
  assert.equal(order[NOTICES.length], frame.MANIFEST);
  assert.equal(order.length, COUNT + 1);
  // A licence file that cannot be saved: no binary and no manifest are saved.
  const broken = new FakeCache();
  const failing = await frame.save({base: BASE, manifestBytes: bytes(manifest), manifest, cache: broken,
    fetcher: site({answers: {'licences/MIT': [404]}}).fetcher, sleep: noSleep});
  assert.equal(failing.complete, false);
  assert.match(failing.errors[0], /licences\/MIT 404/);
  assert.deepEqual([...broken.map.keys()].map((u) => u.slice(BASE.length)).sort(),
    NOTICES.filter((n) => n !== 'licences/MIT').sort());
});

test('503 and network errors are retried, 429 backs off', async () => {
  const s = site({answers: {'prepared.gz': [503, 'throw', 503], 'index.html': [429]}});
  const waits = [];
  const manifest = manifestOf(FILES);
  const result = await frame.save({base: BASE, manifestBytes: bytes(manifest), manifest, cache: new FakeCache(),
    fetcher: s.fetcher, sleep: async (ms) => { waits.push(ms); }});
  assert.equal(result.complete, true);
  assert.equal(result.retries, 4);
  assert.ok(waits.includes(5000), 'a 429 waits at least 5 s');
  const failing = site({answers: {'prepared.gz': [503, 503, 503, 503, 503, 503]}});
  const again = await frame.save({base: BASE, manifestBytes: bytes(manifest), manifest, cache: new FakeCache(),
    fetcher: failing.fetcher, sleep: noSleep});
  assert.equal(again.complete, false);
  const gone = site({answers: {'prepared.gz': [404]}});
  const missing = await frame.save({base: BASE, manifestBytes: bytes(manifest), manifest, cache: new FakeCache(),
    fetcher: gone.fetcher, sleep: noSleep});
  assert.match(missing.errors[0], /prepared.gz 404/);
});

test('saving needs the learner and a hosted version', async () => {
  await assert.rejects(frame.commands(env({activated: false}).env).save({}), {code: 'needs-user-action'});
  await assert.rejects(frame.commands(env({activated: false}).env).remove(), {code: 'needs-user-action'});
  assert.equal((await frame.commands(env({activated: false}).env).save({}, null, true)).complete, true);
  for (const status of [null, {versions: {}}, {versions: {[VERSION]: {state: 'retired', superseded: true}}},
    {versions: {[VERSION]: {state: 'suspended', recorded: true}}},
    {versions: {[VERSION]: {state: 'hosted', withdrawn: true, notice: 'x'}}}]) {
    const {env: e, s} = env({site: site({status})});
    await assert.rejects(frame.commands(e).save({}), {code: 'not-hosted'});
    assert.equal(s.log.some((r) => r.url.startsWith(BASE)), false, 'nothing of the version is fetched');
  }
});

test('status decides whether a saved copy starts', async () => {
  assert.deepEqual(frame.judge(null), {start: true, state: 'unknown'});
  assert.deepEqual(frame.judge({state: 'hosted'}), {start: true, state: 'hosted'});
  assert.deepEqual(frame.judge({state: 'retired', superseded: true, reason: 'Newer.'}),
    {start: true, state: 'retired', update: true});
  assert.deepEqual(frame.judge({state: 'suspended', withdrawn: true, notice: 'Rights.'}),
    {start: false, state: 'suspended', withdrawn: true, notice: 'Rights.', update: true});
  assert.deepEqual(frame.judge({state: 'suspended', reason: 'Source check failed.', correction: 'Fixed link.',
    source: 'https://example.org/s'}), {start: true, state: 'suspended', warn: true, notice: 'Source check failed.',
    update: true, correction: 'Fixed link.', source: 'https://example.org/s'});
  // A withdrawn version's saved copy does not start; offline it does.
  const t = env();
  const commands = frame.commands(t.env);
  await commands.save({});
  const withdrawn = {versions: {[VERSION]: {state: 'suspended', withdrawn: true, notice: 'Withdrawn for a rights reason.'}}};
  const blocked = frame.commands({...t.env, fetcher: site({status: withdrawn}).fetcher});
  await assert.rejects(blocked.start(), {code: 'withdrawn', message: 'Withdrawn for a rights reason.'});
  assert.equal(t.launched, 0);
  const offline = frame.commands({...t.env, fetcher: async () => { throw TypeError('offline'); }});
  const started = await offline.start();
  assert.deepEqual([started.restored, started.saved, started.status.state], [true, 'complete', 'unknown']);
  assert.equal(started.checked.modules, frame.START_MODULES.length);
  assert.equal((await offline.run({script: 'true'})).out, 'ran true');
  assert.deepEqual(await offline.stop(), {stopped: true});
  await assert.rejects(offline.run({script: 'true'}), {code: 'not-started'});
});

test('a saved copy with a changed start module does not start', async () => {
  const t = env();
  await frame.commands(t.env).save({});
  const cache = t.caches.all.get(frame.cacheName(BASE));
  cache.map.set(BASE + 'loader.mjs', new TextEncoder().encode('changed by another page'));
  await assert.rejects(frame.commands(t.env).start(), {code: 'damaged', detail: {damaged: ['loader.mjs']}});
  assert.equal(t.launched, 0);
  // A missing module is fetched from the network, as any missing file.
  cache.map.delete(BASE + 'loader.mjs');
  assert.equal((await frame.commands(t.env).start()).saved, 'partial');
  assert.equal(t.launched, 1);
});

test('a start without a saved copy does not read status.json', async () => {
  const t = env();
  const started = await frame.commands(t.env).start();
  assert.deepEqual([started.saved, started.status], ['none', null]);
  assert.equal(t.s.log.length, 0);
});

test('the port answers with the result, a code or progress', async () => {
  const sent = [];
  const port = {postMessage: (m) => sent.push(m)};
  frame.serve(port, {async ok(args, progress) { progress(1, 2); return args.x; },
    async no() { const e = Error('nope'); e.code = 'x'; throw e; }});
  await port.onmessage({data: {id: 1, cmd: 'ok', args: {x: 5}}});
  await port.onmessage({data: {id: 2, cmd: 'no'}});
  await port.onmessage({data: {id: 3, cmd: 'constructor'}});
  assert.deepEqual(sent, [{id: 1, progress: [1, 2]}, {id: 1, ok: true, result: 5},
    {id: 2, ok: false, code: 'x', error: 'nope', detail: null}, {id: 3, ok: false, code: 'unknown', error: 'Unknown command'}]);
});

// A response as a same-origin fetch gives it: type 'basic', also when cloned.
function basic(body, init) {
  const response = new Response(body, init);
  Object.defineProperty(response, 'type', {value: 'basic'});
  const clone = response.clone.bind(response);
  response.clone = () => {
    const c = clone();
    Object.defineProperty(c, 'type', {value: 'basic'});
    Object.defineProperty(c, 'redirected', {value: response.redirected});
    return c;
  };
  return response;
}

// Load sw.js as a classic worker script into a fake worker scope.
// net(url, init) answers the network; it gets the files of FILES by default.
// httpCache: what the browser's HTTP cache holds (cache: 'force-cache'), as
// names, or as names and contents. blocked: the browser blocks storage.
// The worker's own waits run a thousand times faster.
function worker({caches = new FakeCaches(), files = FILES, net, onLine = true, httpCache = ['frame.html', 'frame.mjs'], calm = true,
  blocked = false} = {}) {
  const listeners = {};
  const toNetwork = [], posted = [], waits = [], fromHttpCache = [];
  const manifest = bytes(manifestOf(files));
  const network = net ?? (async (url) => {
    const path = url.slice(BASE.length);
    if (path === frame.MANIFEST) return basic(manifest);
    return path in files ? basic(files[path]) : basic('', {status: 404});
  });
  const scope = {
    location: new URL('sw.js', BASE),
    addEventListener: (type, fn) => { listeners[type] = fn; },
    navigator: {onLine},
    clients: {claim: async () => 'claimed', get: async (id) => ({postMessage: (m) => posted.push({id, m})})},
    caches: blocked ? BLOCKED : {open: (n) => caches.open(n),
      match: async (url, {cacheName}) => caches.all.has(cacheName) ? caches.all.get(cacheName).match(url) : undefined},
  };
  scope.self = scope;
  vm.runInNewContext(fs.readFileSync(new URL('./sw.js', import.meta.url), 'utf8'), {
    ...scope, URL, Response, TextDecoder, Blob, AbortController, clearTimeout, crypto: globalThis.crypto,
    setTimeout: (fn, ms) => setTimeout(fn, ms / 1000),
    fetch: async (input, init = {}) => {
      const url = typeof input === 'string' ? input : input.url;
      if (init.cache === 'force-cache') {
        const path = url.slice(BASE.length);
        if (Array.isArray(httpCache) ? httpCache.includes(path) : path in httpCache) {
          fromHttpCache.push(url);
          return basic(Array.isArray(httpCache) ? files[path] : httpCache[path]);
        }
      }
      toNetwork.push(url);
      return network(url, init);
    },
  });
  const settle = async () => { while (waits.length) await waits.shift(); };
  async function request(url, {method = 'GET', headers = {}, clientId = 'frame', destination = '', cache = 'default'} = {}) {
    let answered = null;
    const asked = new Request(url, {method, headers, cache});
    Object.defineProperty(asked, 'destination', {value: destination});
    listeners.fetch({request: asked, clientId,
      respondWith: (p) => { answered = p; }, waitUntil: (p) => waits.push(p)});
    if (!answered) return 'not handled';
    try {
      return await (await answered).text();
    } finally {
      await settle();
    }
  }
  const cache = () => caches.all.get(frame.cacheName(BASE));
  // The frame's word that nothing starts or runs.
  const rest = () => listeners.message({data: {type: 'runtime-calm'}});
  if (calm) rest();
  return {listeners, rest, request, toNetwork, fromHttpCache, posted, caches, cache};
}

test('the worker answers from the cache in its scope and nothing else', async () => {
  const caches = new FakeCaches();
  const saved = await caches.open(frame.cacheName(BASE));
  await saved.put(BASE + 'loader.mjs', new Response('saved loader'));
  await saved.put(BASE + 'index.html', new Response('saved notices'));
  const w = worker({caches});
  assert.equal(await w.request(BASE + 'loader.mjs'), 'saved loader');
  assert.equal(await w.request(BASE), 'saved notices', 'the folder address is the notices page');
  assert.equal(await w.request(BASE + 'loader.mjs?x=1'), 'saved loader');
  assert.equal(await w.request(new URL('../status.json', BASE).href), 'not handled');
  assert.equal(await w.request('https://example.test/runtime-linux/v0.2.0-rc.2/loader.mjs'), 'not handled');
  assert.equal(await w.request(BASE + 'loader.mjs', {headers: {[frame.SAVE_HEADER]: '1'}}), 'not handled');
  assert.equal(await w.request(BASE + 'loader.mjs', {method: 'POST'}), 'not handled');
  assert.deepEqual(w.toNetwork, []);
  let waited;
  w.listeners.activate({waitUntil: (p) => { waited = p; }});
  assert.equal(await waited, 'claimed');
  assert.equal(w.listeners.install, undefined, 'nothing is fetched at install');
});

test('the worker keeps what the runtime fetches when it matches the manifest', async () => {
  const w = worker();
  assert.equal(await w.request(BASE + 'runtime.mjs'), 'module runtime.mjs');
  const cache = w.cache();
  // The manifest and every notice and licence row first, then the file, then
  // the frame's files from the HTTP cache.
  assert.deepEqual([...cache.map.keys()].sort(), [frame.MANIFEST, 'runtime.mjs', 'frame.html', 'frame.mjs',
    ...NOTICES].map((n) => BASE + n).sort());
  assert.deepEqual(w.toNetwork.sort(), [frame.MANIFEST, 'runtime.mjs', ...NOTICES].map((n) => BASE + n).sort(),
    'only the start\'s own file, the manifest and the notices came from the network');
  assert.deepEqual(w.fromHttpCache.sort(), [BASE + 'frame.html', BASE + 'frame.mjs']);
  // A second request is answered from the cache, with no network.
  const before = w.toNetwork.length;
  assert.equal(await w.request(BASE + 'runtime.mjs'), 'module runtime.mjs');
  assert.equal(w.toNetwork.length, before);
  // A query, or a file not in the manifest, is passed on and not kept.
  await w.request(BASE + 'loader.mjs?x=1');
  await w.request(BASE + 'other.bin');
  assert.equal(cache.map.has(BASE + 'loader.mjs'), false);
  assert.equal(cache.map.has(BASE + 'other.bin'), false);
});

test('a first visit fetches the notices only when the frame is calm, and then keeps them first', async () => {
  const w = worker({calm: false});
  const first = w.request(BASE + 'runtime.mjs'), second = w.request(BASE + 'loader.mjs');
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(w.toNetwork.sort(), [BASE + 'loader.mjs', BASE + 'runtime.mjs'], 'only what the start asked for');
  assert.equal(w.cache(), undefined);
  w.rest();
  await Promise.all([first, second]);
  const kept = [...w.cache().map.keys()].map((url) => url.slice(BASE.length));
  const files = ['runtime.mjs', 'loader.mjs'].map((n) => kept.indexOf(n));
  assert.ok(files.every((at) => at > kept.indexOf(frame.MANIFEST)), kept.join());
  assert.ok(NOTICES.every((n) => kept.includes(n) && kept.indexOf(n) < kept.indexOf(frame.MANIFEST)), kept.join());
  // A frame that never says so: the worker does not wait for ever.
  const silent = worker({calm: false});
  await silent.request(BASE + 'runtime.mjs');
  assert.ok(silent.cache().map.has(BASE + 'runtime.mjs'));
  // Turned off while the files were held: nothing is kept.
  const caches = new FakeCaches();
  const off = worker({caches, calm: false});
  const held = off.request(BASE + 'runtime.mjs');
  await new Promise((resolve) => setTimeout(resolve, 20));
  await frame.commands({...env().env, caches}).keep({on: false});
  off.rest();
  await held;
  assert.equal(off.cache(), undefined);
  assert.equal(off.toNetwork.length, 1);
});

test('the frame says it is calm after the start and the first build, not between them', async (t) => {
  let calm = 0;
  const e = env();
  const commands = frame.commands({...e.env, calm: () => calm++});
  t.mock.timers.enable({apis: ['setTimeout']});
  await commands.start();
  t.mock.timers.tick(frame.CALM_MS - 1);
  assert.equal(calm, 0);
  const run = commands.run({script: 'hang'});
  t.mock.timers.tick(frame.CALM_MS * 10);
  assert.equal(calm, 0, 'a build is under way');
  e.fail(Error('boom'));
  await Promise.resolve();
  t.mock.timers.runAll();
  t.mock.timers.reset();
  await assert.rejects(run);
  const again = env();
  const more = frame.commands({...again.env, calm: () => calm++});
  await more.start();
  await more.run({script: 'x'});
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calm, 0);
});

test('the worker keeps nothing that differs, and nothing when keeping is off', async () => {
  const changed = worker({net: async (url) => url.endsWith(frame.MANIFEST)
    ? basic(bytes(manifestOf(FILES))) : basic('changed')});
  assert.equal(await changed.request(BASE + 'runtime.mjs'), 'changed', 'the page still gets the network answer');
  assert.deepEqual([...changed.cache().map.keys()], [], 'the manifest goes in only after every notice');
  const moved = worker({net: async (url) => {
    if (url.endsWith(frame.MANIFEST)) return basic(bytes(manifestOf(FILES)));
    const r = basic(FILES['runtime.mjs']);
    Object.defineProperty(r, 'redirected', {value: true});
    return r;
  }});
  await moved.request(BASE + 'runtime.mjs');
  assert.equal(moved.cache().map.has(BASE + 'runtime.mjs'), false, 'a redirected answer is not kept');
  // The same size, other bytes: only the SHA-256 check tells them apart.
  const same = 'X'.repeat(Buffer.byteLength(FILES['runtime.mjs']));
  const swapped = worker({net: async (url) => url.endsWith(frame.MANIFEST)
    ? basic(bytes(manifestOf(FILES))) : basic(url.endsWith('runtime.mjs') ? same : FILES[url.slice(BASE.length)])});
  assert.equal(await swapped.request(BASE + 'runtime.mjs'), same);
  assert.equal(swapped.cache().map.has(BASE + 'runtime.mjs'), false, 'a same-size answer with other bytes is not kept');
  assert.ok(swapped.cache().map.has(BASE + 'licences/MIT'), 'the notices were kept, so only the digest refused it');
  const opaque = worker({net: async (url) => url.endsWith(frame.MANIFEST)
    ? basic(bytes(manifestOf(FILES))) : new Response(FILES['runtime.mjs'])});
  await opaque.request(BASE + 'runtime.mjs');
  assert.equal(opaque.cache().map.has(BASE + 'runtime.mjs'), false, 'only a basic answer is kept');
  // Keeping off: no cache is made at all.
  const caches = new FakeCaches();
  await frame.commands({...env().env, caches}).keep({on: false});
  const off = worker({caches});
  assert.equal(await off.request(BASE + 'runtime.mjs'), 'module runtime.mjs');
  assert.equal(off.cache(), undefined);
  assert.equal(off.toNetwork.includes(BASE + frame.MANIFEST), false);
});

test('a full device drops the copy, never the answer', async () => {
  const caches = new FakeCaches();
  caches.all.set(frame.cacheName(BASE), new FakeCache(1));
  const w = worker({caches});
  assert.equal(await w.request(BASE + 'runtime.mjs'), 'module runtime.mjs');
  // The worker stores several notices at a time, so any of them can be the first.
  const kept = [...w.cache().map.keys()];
  assert.equal(kept.length, 1, 'one notice fitted');
  assert.ok(NOTICES.includes(kept[0].slice(BASE.length)), 'nothing but a notice was kept: ' + kept[0]);
});

test('a cache removed while the worker lives gets its notices again before any other file', async () => {
  const w = worker();
  await w.request(BASE + 'runtime.mjs');
  assert.ok(w.cache().map.has(BASE + 'licences/MIT'));
  // Remove while Linux runs, or another page deletes the cache: the same
  // worker then sees the next file the guest reads.
  await w.caches.delete(frame.cacheName(BASE));
  await w.request(BASE + 'loader.mjs');
  const after = [...w.cache().map.keys()].map((u) => u.slice(BASE.length)).sort();
  assert.ok(after.includes('loader.mjs'), 'keeping goes on');
  for (const name of [...NOTICES, frame.MANIFEST]) assert.ok(after.includes(name), name + ' is kept again first');
  // The notices are kept once, not once for each file that arrives together.
  await w.caches.delete(frame.cacheName(BASE));
  const before = w.toNetwork.length;
  await Promise.all(['prepared.gz', 'session.mjs', 'guest.mjs'].map((n) => w.request(BASE + n)));
  assert.equal(w.toNetwork.length - before, 3 + NOTICES.length, 'three files and the notices, once');
  assert.ok(['prepared.gz', 'session.mjs', 'guest.mjs', ...NOTICES, frame.MANIFEST]
    .every((n) => w.cache().map.has(BASE + n)));
  // A cache that lost only its manifest is treated the same way.
  w.cache().map.delete(BASE + frame.MANIFEST);
  w.cache().map.delete(BASE + 'licences/MIT');
  await w.request(BASE + 'ping.mjs');
  assert.ok(['ping.mjs', 'licences/MIT', frame.MANIFEST].every((n) => w.cache().map.has(BASE + n)));
});

test('a file is never kept without its notices, even when the cache goes while the notices are kept', async () => {
  // The cache is removed while the notices are being fetched: the file that
  // waited for them goes into the new cache only once it holds them too.
  const caches = new FakeCaches();
  let removeOnce = true;
  const manifest = bytes(manifestOf(FILES));
  const w = worker({caches, net: async (url) => {
    const path = url.slice(BASE.length);
    if (path === 'licences/MIT' && removeOnce) { removeOnce = false; await caches.delete(frame.cacheName(BASE)); }
    return path === frame.MANIFEST ? basic(manifest) : basic(FILES[path]);
  }});
  await w.request(BASE + 'runtime.mjs');
  await w.request(BASE + 'loader.mjs');
  const held = new Set([...w.cache().map.keys()].map((u) => u.slice(BASE.length)));
  for (const name of ['runtime.mjs', 'loader.mjs']) {
    if (held.has(name)) assert.ok([...NOTICES, frame.MANIFEST].every((n) => held.has(n)), name + ' without notices');
  }
  assert.ok(held.has('loader.mjs'), 'keeping goes on');
});

test('the worker keeps nothing more until every notice is kept, and says which file it could not get', async () => {
  let broken = true;
  const manifest = bytes(manifestOf(FILES));
  const w = worker({net: async (url) => {
    const path = url.slice(BASE.length);
    if (path === frame.MANIFEST) return basic(manifest);
    if (path === 'licences/MIT' && broken) return basic('changed licence');
    return basic(FILES[path]);
  }});
  assert.equal(await w.request(BASE + 'runtime.mjs'), 'module runtime.mjs');
  const kept = [...w.cache().map.keys()];
  assert.equal(kept.includes(BASE + 'runtime.mjs'), false, 'no binary is kept without its notices');
  assert.equal(kept.includes(BASE + 'licences/MIT'), false);
  broken = false;
  await w.request(BASE + 'loader.mjs');
  assert.ok(w.cache().map.has(BASE + 'loader.mjs'), 'keeping goes on once every notice is kept');
  assert.ok(w.cache().map.has(BASE + 'licences/MIT'));
  const offline = worker({caches: w.caches, net: async () => { throw TypeError('Failed to fetch'); }});
  await assert.rejects(offline.request(BASE + 'c-dev/7.bin'), TypeError);
  assert.deepEqual(JSON.parse(JSON.stringify(offline.posted)),
    [{id: 'frame', m: {type: 'runtime-missing', path: 'c-dev/7.bin'}}]);
  assert.equal(await offline.request(BASE + 'index.html'), FILES['index.html'], 'the notices are there offline');
  // A pack is optional: offline it is a 504 the loader does without, never a missing file.
  const before = offline.posted.length;
  let pack;
  offline.listeners.fetch({request: new Request(BASE + 'packs/abc.gz'), clientId: 'frame',
    respondWith: (p) => { pack = p; }, waitUntil: () => {}});
  assert.equal((await pack).status, 504);
  assert.equal(offline.posted.length, before);
});

test('usage reports what is kept, the totals and other versions', async () => {
  const t = env();
  const commands = frame.commands(t.env);
  const first = await commands.usage();
  assert.deepEqual({...first, sets: undefined}, {version: VERSION, saved: 'none', kept: {files: 0, bytes: 0},
    total: {files: COUNT, bytes: TOTAL}, keep: true, sets: undefined, chosen: null, others: []});
  assert.deepEqual(first.sets.core, {title: 'Everything', files: COUNT, bytes: TOTAL, kept: {files: 0, bytes: 0},
    saved: false});
  // Files kept from a visit: kept, but not saved.
  const w = worker({caches: t.caches});
  await w.request(BASE + 'runtime.mjs');
  const kept = await commands.usage();
  assert.equal(kept.saved, 'none');
  assert.equal(kept.kept.files, 2 + NOTICES.length + 1);
  assert.equal((await commands.hello()).saved, 'none', 'a copy kept from visits is never saved');
  const old = 'https://example.test/runtime-linux/v0.1.0/';
  const cache = await t.caches.open(frame.cacheName(old));
  await cache.put(old + 'x', new Response('x'));
  assert.deepEqual((await commands.usage()).others, [{version: 'v0.1.0', base: old, files: 1, bytes: null}]);
});

test('a save can resume only after the learner asked for one', async () => {
  const t = env({activated: false});
  const commands = frame.commands(t.env);
  await assert.rejects(commands.save({resume: true}), {code: 'needs-user-action'});
  const first = await commands.save({}, null, true);
  assert.equal(first.resumed, false);
  const again = await commands.save({resume: true});
  assert.deepEqual([again.resumed, again.complete, again.reused], [true, true, COUNT]);
  await assert.rejects(commands.save({}), {code: 'needs-user-action'}, 'a save without resume still needs the learner');
});

test('a save stops at the first quota error', async () => {
  const t = env();
  t.caches.all.set(frame.cacheName(BASE), new FakeCache(3));
  const result = await frame.commands(t.env).save({});
  assert.equal(result.code, 'quota');
  assert.equal(result.complete, false);
  assert.ok(result.fetched + result.errorCount < COUNT, 'it does not try every file');
});

test('keep turns keeping off for every version, and removing files keeps the setting', async () => {
  const t = env();
  const commands = frame.commands(t.env);
  await assert.rejects(commands.keep({}), {code: 'bad-request'});
  assert.deepEqual(await commands.keep({on: false}), {keep: false});
  assert.equal((await commands.hello()).keep, false);
  const next = frame.commands({...t.env, base: 'https://example.test/runtime-linux/v0.2.0-rc.2/', version: 'v0.2.0-rc.2'});
  assert.equal((await next.hello()).keep, false);
  await commands.save({});
  await commands.remove();
  assert.equal((await commands.hello()).keep, false);
  await commands.keep({on: true});
  assert.equal((await commands.hello()).keep, true);
  // Only the learner changes the setting, as with remove.
  const unasked = frame.commands({...t.env, activated: () => false});
  await assert.rejects(unasked.keep({on: false}), {code: 'needs-user-action'});
  await assert.rejects(unasked.keep({on: true}), {code: 'needs-user-action'});
  assert.equal((await commands.hello()).keep, true);
});

test('remove takes another version only on the learner\'s request', async () => {
  const t = env();
  const old = 'https://example.test/runtime-linux/v0.1.0/';
  await t.caches.open(frame.cacheName(old));
  await t.caches.open(frame.cacheName(BASE));
  await assert.rejects(frame.commands({...t.env, activated: () => false}).remove({version: 'v0.1.0'}),
    {code: 'needs-user-action'});
  const commands = frame.commands(t.env);
  await assert.rejects(commands.remove({version: '../x'}), {code: 'bad-version'});
  assert.deepEqual(await commands.remove({version: 'v0.1.0'}), {removed: true});
  assert.deepEqual(await t.caches.keys(), [frame.cacheName(BASE)]);
});

test('a crash after the start stops Linux, ends the run and tells the course in plain words', async () => {
  const t = env();
  const commands = frame.commands(t.env);
  await commands.start();
  const status = await commands.status();
  assert.deepEqual(status.memory, {guest: 256 * 1024 * 1024, emulator: 300 * 1024 * 1024});
  const hanging = commands.run({script: 'hang'});
  t.online = false;
  t.missing.push('c-dev/773.bin');
  t.fail(TypeError('Failed to fetch'));
  assert.equal(t.closed, 1, 'Linux stops at once');
  await assert.rejects(hanging, {code: 'offline-missing', message: /not on this device \(c-dev\/773.bin\)/});
  assert.equal(t.events.length, 1);
  assert.equal(t.events[0].event, 'crash');
  assert.equal(t.events[0].code, 'offline-missing');
  assert.deepEqual(t.events[0].detail.missing, ['c-dev/773.bin']);
  assert.equal(t.closed, 1);
  await assert.rejects(commands.run({script: 'true'}), {code: 'not-started'});
  assert.equal((await commands.status()).memory, null);
  // A second failure report after the stop is ignored.
  await t.fail(Error('late'));
  assert.equal(t.events.length, 1);
  // Online, with nothing missing: a plain crash.
  assert.deepEqual(frame.crashed(Error('emulator error')).code, 'crash');
  assert.match(frame.crashed(Error('emulator error')).error, /^Linux stopped unexpectedly \(emulator error\)/);
});

test('a file missing while Linux starts gives the crash report in plain words', async () => {
  const t = env({launchError: TypeError('Failed to fetch'), launchMissing: ['prepared.gz']});
  t.online = false;
  await assert.rejects(frame.commands(t.env).start(),
    {code: 'offline-missing', message: /not on this device \(prepared.gz\)/});
  assert.deepEqual(t.events.map((e) => [e.event, e.code, e.detail.missing]), [['crash', 'offline-missing', ['prepared.gz']]]);
  // Any other start failure is passed on as it is, with no event.
  const other = env({launchError: Error('Invalid boot request')});
  await assert.rejects(frame.commands(other.env).start(), /^Error: Invalid boot request$/);
  assert.deepEqual(other.events, []);
});

test('a failed restore before the start is a fallback, not a crash', async () => {
  const t = env({fallback: true});
  const started = await frame.commands(t.env).start();
  assert.deepEqual([started.restored, started.fallback], [false, 'restore failed']);
  assert.deepEqual(t.events, []);
});

test('the frame waits for its worker, but not for ever', async () => {
  assert.equal(await frame.controlled({controller: {}}), true);
  const listeners = {};
  const container = {controller: null, addEventListener: (type, fn) => { listeners[type] = fn; }};
  const waiting = frame.controlled(container, 1000);
  listeners.controllerchange();
  assert.equal(await waiting, true);
  assert.equal(await frame.controlled({controller: null, addEventListener() {}}, 10), false);
});

test('the frame gives the same TinyCC command as the runtime', () => {
  const block = (file) => {
    const text = fs.readFileSync(new URL(file, import.meta.url), 'utf8');
    const start = text.indexOf("const lib = '/usr/lib/x86_64-linux-gnu';");
    return text.slice(start, text.indexOf('});', start) + 3);
  };
  assert.ok(block('../runtime/runtime.mjs').length > 100);
  assert.equal(block('./frame.mjs'), block('../runtime/runtime.mjs'));
  assert.match(frame.tinycc.command, /^\/tmp\/tiny\/tcc /);
});

test('kept files of a version withdrawn for a rights reason do not start, as a saved copy', async () => {
  const t = env();
  const w = worker({caches: t.caches});
  await w.request(BASE + 'runtime.mjs');
  assert.equal((await frame.commands(t.env).hello()).saved, 'none');
  const withdrawn = {versions: {[VERSION]: {state: 'suspended', withdrawn: true, notice: 'Withdrawn for a rights reason.'}}};
  await assert.rejects(frame.commands({...t.env, fetcher: site({status: withdrawn}).fetcher}).start(),
    {code: 'withdrawn', message: 'Withdrawn for a rights reason.'});
  assert.equal(t.launched, 0);
  const warned = {versions: {[VERSION]: {state: 'suspended', reason: 'Source check failed.'}}};
  const started = await frame.commands({...t.env, fetcher: site({status: warned}).fetcher}).start();
  assert.deepEqual([started.status.warn, started.status.notice], [true, 'Source check failed.']);
});

test('kept files without a manifest beside them get the same checks before a start', async () => {
  // A cache that holds files but lost its manifest, as when an older worker
  // kept into a cache removed while it lived.
  const t = env();
  const w = worker({caches: t.caches});
  await w.request(BASE + 'runtime.mjs');
  const cache = t.caches.all.get(frame.cacheName(BASE));
  cache.map.delete(BASE + frame.MANIFEST);
  const withdrawn = {versions: {[VERSION]: {state: 'suspended', withdrawn: true, notice: 'Withdrawn for a rights reason.'}}};
  const blocked = site({status: withdrawn});
  await assert.rejects(frame.commands({...t.env, fetcher: blocked.fetcher}).start(),
    {code: 'withdrawn', message: 'Withdrawn for a rights reason.'});
  assert.equal(t.launched, 0);
  assert.ok(blocked.log.some((r) => r.url === new URL('../status.json', BASE).href), 'status.json was read');
  // A changed start module is found against the site's manifest.
  cache.map.set(BASE + 'runtime.mjs', new TextEncoder().encode('changed by another page'));
  await assert.rejects(frame.commands(t.env).start(), {code: 'damaged', detail: {damaged: ['runtime.mjs']}});
  // Offline there is nothing to check the files against, so they do not start.
  const offline = frame.commands({...t.env, fetcher: async () => { throw TypeError('offline'); }});
  await assert.rejects(offline.start(), {code: 'damaged', detail: {damaged: [frame.MANIFEST]}});
  assert.equal(t.launched, 0);
  // Put right, the same files start, checked.
  cache.map.set(BASE + 'runtime.mjs', new TextEncoder().encode(FILES['runtime.mjs']));
  const started = await frame.commands(t.env).start();
  assert.deepEqual([started.status.state, started.checked.modules], ['hosted', frame.START_MODULES.length]);
});

test('a save can hold core alone, then add an add-on set', async () => {
  const files = {...FILES, 'c-dev/0.bin': 'core block', 'c-dev/1.bin': 'gdb block', 'c-dev/2.bin': 'other block'};
  const sets = {core: {title: 'Core'}, gdb: {title: 'GDB and Python 3.11', files: ['c-dev/1.bin']},
    other: {title: 'Other', files: ['c-dev/2.bin']}};
  const t = env({site: site({files, sets})});
  const commands = frame.commands(t.env);
  await assert.rejects(commands.save({sets: ['nope']}), {code: 'bad-request'});
  const core = await commands.save({sets: []});
  assert.deepEqual([core.complete, core.files, core.sets], [true, Object.keys(files).length - 2, []]);
  const hello = await commands.hello();
  assert.deepEqual([hello.saved, hello.sets], ['complete', {core: true, gdb: false, other: false}]);
  const usage = await commands.usage();
  assert.deepEqual(usage.sets.gdb, {title: 'GDB and Python 3.11', files: 1, bytes: 9, kept: {files: 0, bytes: 0},
    saved: false});
  assert.deepEqual(usage.chosen, []);
  const gdb = await commands.save({sets: ['gdb']});
  assert.deepEqual([gdb.fetched, gdb.reused, gdb.sets], [1, Object.keys(files).length - 2, ['gdb']]);
  assert.deepEqual((await commands.hello()).sets, {core: true, gdb: true, other: false});
  const resumed = await frame.commands({...t.env, activated: () => false}).save({resume: true});
  assert.deepEqual([resumed.resumed, resumed.sets, resumed.fetched], [true, ['gdb'], 0]);
  await assert.rejects(frame.commands({...t.env, activated: () => false}).save({sets: ['other'], resume: true}),
    {code: 'needs-user-action'}, 'a resume never adds a set');
  const checked = await commands.verify();
  assert.deepEqual([checked.complete, checked.files], [true, Object.keys(files).length - 1]);
  // A missing file of an add-on names the add-on.
  const where = (path) => frame.setOf({files: [], sets}, path);
  const report = frame.crashed(TypeError('Failed to fetch'), ['c-dev/1.bin'], false, where);
  assert.equal(report.detail.set, 'gdb');
  assert.match(report.error, /This needs the add-on "GDB and Python 3.11". It is not saved on this device/);
  assert.equal(frame.crashed(TypeError('x'), ['c-dev/0.bin'], false, where).detail.set, undefined);
});

const GPU = {...FILES, 'gpu/lib.so': 'the library', 'gpu/gpucc': 'a script', 'licences/gpu/zlib.txt': 'zlib'};
const GPU_SETS = {core: {title: 'Core'}, gpu: {title: 'Simulated GPU', to: '/opt/gpu', files: ['gpu/lib.so', 'gpu/gpucc'],
  notices: ['licences/gpu/zlib.txt']}, gdb: {title: 'GDB', files: ['loader.mjs']}};
// Linux with a folder that the page writes to.
function withFolder(over = {}) {
  const put = [], t = env({...over, site: site({files: GPU, sets: GPU_SETS, ...over.site})});
  const start = t.env.importRuntime;
  t.env.importRuntime = async () => ({launch: async (...args) => {
    const launched = await (await start()).launch(...args);
    launched.vm.create_file = async (name, data) => { put.push([name, new TextDecoder().decode(data)]); };
    return launched;
  }});
  return Object.assign(t, {put});
}

test('an add-on of files goes into Linux once, checked, with its notices', async () => {
  const t = withFolder(), commands = frame.commands(t.env);
  await assert.rejects(commands.add({set: 'gpu'}), {code: 'not-started'});
  await commands.start();
  for (const set of ['nope', 'gdb', undefined]) await assert.rejects(commands.add({set}), {code: 'bad-request'});
  const [first, second] = await Promise.all([commands.add({set: 'gpu'}), commands.add({set: 'gpu'})]);
  assert.deepEqual(first, {set: 'gpu', folder: '/opt/gpu', files: 3, bytes: 23});
  assert.equal(second, first);
  assert.deepEqual(t.put, [['addon-gpu-0', 'zlib'], ['addon-gpu-1', 'the library'], ['addon-gpu-2', 'a script']]);
  assert.equal(t.ran.length, 1);
  assert.match(t.ran[0][0], /^ulimit -f unlimited && mkdir -p \/opt\/gpu && .*cp addon-gpu-1 \/opt\/gpu\/lib\.so .*rm -f addon-gpu-\*$/);
  // A new start of Linux has none of it.
  await commands.stop();
  await commands.start();
  await commands.add({set: 'gpu'});
  assert.equal(t.put.length, 6);
});
test('an add-on whose file is wrong or does not come puts nothing into Linux, and can be asked for again', async () => {
  const answers = {'gpu/gpucc': [404]}, t = withFolder({site: {answers}}), commands = frame.commands(t.env);
  await commands.start();
  await assert.rejects(commands.add({set: 'gpu'}), (e) => e.code === 'offline-missing' && e.detail.set === 'gpu' && /Simulated GPU/.test(e.message));
  assert.deepEqual([t.put.length, t.ran.length], [0, 0]);
  assert.equal((await commands.add({set: 'gpu'})).files, 3);
  const bad = withFolder();
  const fetcher = bad.env.fetcher;
  bad.env.fetcher = async (url, init) => url.endsWith('lib.so') ? new Response('another library') : fetcher(url, init);
  const other = frame.commands(bad.env);
  await other.start();
  await assert.rejects(other.add({set: 'gpu'}), (e) => e.code === 'offline-missing' && /Checksum/.test(e.detail.cause));
  assert.equal(bad.put.length, 0);
});
test('a version withdrawn for a rights reason gives no add-on to a Linux that already runs', async () => {
  const status = {versions: {[VERSION]: {state: 'hosted'}}}, t = withFolder({site: {status}}), commands = frame.commands(t.env);
  await commands.start();
  status.versions[VERSION] = {state: 'suspended', withdrawn: true, notice: 'Withdrawn for a rights reason.'};
  await assert.rejects(commands.add({set: 'gpu'}), {code: 'withdrawn', message: 'Withdrawn for a rights reason.'});
  assert.equal(t.put.length, 0);
});
test('a saved add-on goes into Linux without a network', async () => {
  const t = withFolder(), commands = frame.commands(t.env);
  await commands.save({sets: ['gpu']});
  t.env.fetcher = async () => { throw TypeError('network'); };
  const offline = frame.commands(t.env);
  await offline.start();
  assert.equal((await offline.add({set: 'gpu'})).files, 3);
});
test('an add-on that the site switched off is not added or saved, and all else is', async () => {
  const t = withFolder({site: {status: {versions: {[VERSION]: {state: 'hosted', off: ['gpu']}}}}}), commands = frame.commands(t.env);
  await commands.start();
  await assert.rejects(commands.add({set: 'gpu'}), (e) => e.code === 'set-off' && /Linux and everything else still work/.test(e.message));
  await assert.rejects(commands.save({sets: ['gpu']}), {code: 'set-off'});
  const all = await commands.save({});
  assert.deepEqual([all.complete, all.sets], [true, ['gdb']]);
  assert.equal((await commands.hello()).saved, 'complete');
});

test('the manifest\'s sets are checked', () => {
  const good = manifestOf(FILES);
  const ok = {...good, sets: {core: {title: 'Core'}, gdb: {title: 'GDB', files: ['loader.mjs']}}};
  assert.ok(frame.readManifest(bytes(ok), VERSION));
  // The release writes keys sorted, so core need not come first.
  assert.ok(frame.readManifest(bytes({...good, sets: {a: {title: 'A', files: []}, core: {title: 'Core'}}}), VERSION));
  for (const sets of [{gdb: {title: 'GDB', files: []}}, {core: {title: 'Core', files: []}},
    {core: {title: 'Core'}, gdb: {title: 'GDB', files: ['nope']}}, {core: {title: 'Core'}, Bad: {title: 'x', files: []}},
    ...[{to: '/etc'}, {to: '/opt/a b'}, {notices: []}, {notices: undefined}, {notices: ['nope']}, {notices: ['loader.mjs']}, {notices: ['prepared.gz']}, {files: ['licences/MIT'], notices: ['index.html']}].map((change) =>
      ({core: {title: 'Core'}, x: {title: 'X', to: '/opt/x', files: ['loader.mjs'], notices: ['licences/MIT'], ...change}}))])
    assert.throws(() => frame.readManifest(bytes({...good, sets}), VERSION), /Unexpected offline manifest sets/);
});

// A body that gives its parts and then ends, breaks or goes silent.
function body(parts, end = 'close', gapMs = 0) {
  return new Response(new ReadableStream({async start(c) {
    for (const part of parts) {
      if (gapMs) await new Promise((resolve) => setTimeout(resolve, gapMs));
      c.enqueue(new TextEncoder().encode(part));
    }
    if (end === 'close') c.close();
    if (end === 'break') c.error(TypeError('connection lost'));
  }}));
}
const text = (buffer) => new TextDecoder().decode(buffer);
const bodyless = (status) => new Response('', {status});
const never = () => new Promise(() => {});

test('a download that fails, breaks, stalls half way or never answers is tried again', async () => {
  const answers = {
    fails: () => { throw TypeError('network'); },
    busy: () => new Response('', {status: 503}),
    gateway: () => new Response('', {status: 502}),
    breaks: () => body(['ha'], 'break'),
    stalls: () => body(['ha'], 'silent'),
    'never answers': never,
  };
  for (const [name, bad] of Object.entries(answers)) {
    let calls = 0;
    const got = await frame.download('u', {sleep: noSleep, stallMs: 30,
      fetcher: async () => ++calls < 3 ? bad() : new Response('whole')});
    assert.deepEqual([name, text(got.buffer), calls], [name, 'whole', 3]);
    calls = 0;
    await assert.rejects(frame.download('u', {sleep: noSleep, stallMs: 30, tries: 4,
      fetcher: async () => { calls++; return bad(); }}), (e) => e.url === 'u' &&
      e.stalled === ['stalls', 'never answers'].includes(name));
    assert.deepEqual([name, calls], [name, 4]);
  }
  let calls = 0;
  await assert.rejects(frame.download('u', {fetcher: async () => { calls++; return new Response('', {status: 404}); }}),
    {status: 404});
  assert.equal(calls, 1, 'a missing file is not asked for again');
  const modes = [];
  const again = async (url, init) => { modes.push(init.cache); return modes.length < 2 ? bodyless(503) : new Response('x'); };
  await frame.download('u', {sleep: noSleep, fetcher: again});
  assert.deepEqual(modes, [undefined, 'reload'], 'a second try goes past the HTTP cache');
  calls = 0;
  await assert.rejects(frame.download('u', {sleep: noSleep, offline: () => true,
    fetcher: async () => { calls++; throw TypeError('network'); }}));
  assert.equal(calls, 2, 'a device that is offline gets its answer soon');
});

test('a slow download that keeps moving is never cut off', async () => {
  // 20 parts, 10 ms apart, with a limit of 60 ms without a byte and 80 ms in all without one.
  let calls = 0;
  const got = await frame.download('u', {stallMs: 60, quietMs: 80,
    fetcher: async () => { calls++; return body(Array(20).fill('x'), 'close', 10); }});
  assert.deepEqual([text(got.buffer).length, calls], [20, 1]);
});

test('a download gives up after quietMs without a byte, also when tries are left', async () => {
  let now = 0, calls = 0;
  await assert.rejects(frame.download('u', {now: () => now, sleep: async (ms) => { now += ms; }, tries: 100, quietMs: 20000,
    fetcher: async () => { calls++; now += 1000; throw TypeError('network'); }}));
  assert.ok(now >= 20000 && now < 32000, String(now));
  assert.ok(calls < 10);
  // A file cut off at the same place each time is not moving.
  now = calls = 0;
  await assert.rejects(frame.download('u', {now: () => now, sleep: noSleep, tries: 100, quietMs: 20000,
    fetcher: async () => { calls++; now += 6000; return body(['half'], 'break'); }}));
  assert.ok(calls <= 5, String(calls));
});

test('a status.json that never answers does not hold up a start', async () => {
  const t = env();
  await frame.commands(t.env).keep({keep: true}).catch(() => {});
  const w = worker({caches: t.caches});
  await w.request(BASE + 'runtime.mjs');
  const statusUrl = new URL('../status.json', BASE).href;
  const answers = [];
  const fetcher = (url, init) => url === statusUrl ? new Promise((resolve) => answers.push(resolve)) : t.s.fetcher(url, init);
  assert.deepEqual(await frame.readStatus(BASE, VERSION, fetcher, 20), {reachable: false, late: true, entry: null});
  assert.deepEqual(await frame.readStatus(BASE, VERSION, async () => body(['{"ver'], 'silent'), 20),
    {reachable: false, late: true, entry: null}, 'nor does one that stalls half way');
  answers.length = 0;
  const commands = frame.commands({...t.env, fetcher});
  const started = await commands.start();
  assert.equal(started.status.start, true);
  assert.equal(t.launched, 1);
  // The late answer still counts: a version withdrawn for a rights reason stops.
  assert.equal(answers.length, 2, 'the start goes on asking');
  answers[1](new Response(JSON.stringify({versions: {[VERSION]: {state: 'suspended', withdrawn: true, notice: 'Withdrawn.'}}})));
  const run = commands.run({script: 'hang'});
  await assert.rejects(run, {code: 'withdrawn', message: 'Withdrawn.'});
  assert.deepEqual(t.events.map((e) => [e.event, e.code, e.error]), [['crash', 'withdrawn', 'Withdrawn.']]);
  assert.equal(t.closed, 1);
});

test('a resumed save never takes more than was chosen, however the learner clicks', async () => {
  const files = {...FILES, 'c-dev/0.bin': 'core block', 'c-dev/1.bin': 'gdb block', 'c-dev/2.bin': 'other block'};
  const sets = {core: {title: 'Core'}, gdb: {title: 'GDB', files: ['c-dev/1.bin']}, other: {title: 'Other', files: ['c-dev/2.bin']}};
  const all = Object.keys(files).length;
  for (const [pick, count] of [[[], all - 2], [['gdb'], all - 1], [undefined, all]]) {
    const t = env({site: site({files, sets})});
    const first = await frame.commands(t.env).save({sets: pick});
    assert.equal(first.files, count);
    const cache = t.caches.all.get(frame.cacheName(BASE));
    cache.map.delete(BASE + 'loader.mjs');
    // The click counts before the message is read, or at any later look.
    for (const from of [0, 1, 2]) {
      let looks = 0;
      const page = frame.commands({...t.env, activated: () => looks++ >= from});
      const again = await page.save({resume: true});
      assert.deepEqual([again.files, again.sets, again.resumed, again.complete], [count, first.sets, true, true]);
      assert.equal(cache.map.has(BASE + 'c-dev/2.bin'), pick === undefined);
    }
    // From the frame's own button code too, and with add-ons named.
    assert.equal((await frame.commands(t.env).save({resume: true}, null, true)).files, count);
    for (const user of [false, true])
      await assert.rejects(frame.commands(t.env).save({sets: ['other'], resume: true}, null, user), {code: 'needs-user-action'});
    assert.deepEqual((await frame.commands(t.env).usage()).chosen, first.sets);
  }
});

test('a resume with nothing chosen downloads nothing, click or not', async () => {
  const t = env();
  await assert.rejects(frame.commands(t.env).save({resume: true}), {code: 'needs-user-action'});
  assert.deepEqual([t.s.log.length, t.caches.all.size], [0, 0]);
  // Kept from a visit, never asked for.
  const cache = await t.caches.open(frame.cacheName(BASE));
  await cache.put(BASE + 'loader.mjs', new Response(FILES['loader.mjs']));
  await assert.rejects(frame.commands(t.env).save({resume: true}, null, true), {code: 'needs-user-action'});
  assert.equal(t.s.log.length, 0);
});

test('a mark that does not say what was chosen stands for core alone', async () => {
  const files = {...FILES, 'c-dev/1.bin': 'gdb block'};
  const sets = {core: {title: 'Core'}, gdb: {title: 'GDB', files: ['c-dev/1.bin']}};
  for (const mark of ['{}', 'null', '{"sets": 7}', 'cut off {']) {
    const t = env({site: site({files, sets})});
    const cache = await t.caches.open(frame.cacheName(BASE));
    await cache.put(frame.consentKey(BASE), new Response(mark));
    const result = await frame.commands(t.env).save({resume: true});
    assert.deepEqual([result.sets, result.files, result.complete], [[], Object.keys(files).length - 1, true], mark);
    // The learner can still choose more.
    assert.deepEqual((await frame.commands(t.env).save({sets: ['gdb']})).sets, ['gdb']);
  }
});

test('a resume goes by what is chosen when the network has answered', async () => {
  const files = {...FILES, 'c-dev/1.bin': 'gdb block'};
  const sets = {core: {title: 'Core'}, gdb: {title: 'GDB', files: ['c-dev/1.bin']}};
  const slow = (t) => {
    let asked, go;
    const reached = new Promise((resolve) => { asked = resolve; }), gate = new Promise((resolve) => { go = resolve; });
    const fetcher = async (...a) => { asked(); await gate; return t.s.fetcher(...a); };
    return {page: frame.commands({...t.env, fetcher}), reached, go};
  };
  // Another tab removes the copy: it does not come back.
  const gone = env({site: site({files, sets})});
  await frame.commands(gone.env).save({sets: []});
  const one = slow(gone);
  const resumed = one.page.save({resume: true});
  await one.reached;
  await frame.commands(gone.env).remove();
  one.go();
  await assert.rejects(resumed, {code: 'needs-user-action'});
  assert.equal(gone.caches.all.has(frame.cacheName(BASE)), false);
  // Another tab adds an add-on: the learner's newer choice stays.
  const more = env({site: site({files, sets})});
  await frame.commands(more.env).save({sets: []});
  const two = slow(more);
  const later = two.page.save({resume: true});
  await two.reached;
  await frame.commands(more.env).save({sets: ['gdb']});
  two.go();
  assert.deepEqual((await later).sets, ['gdb']);
  assert.deepEqual((await frame.commands(more.env).usage()).chosen, ['gdb']);
});

test('a save that was cut off before the manifest was kept can resume', async () => {
  const s = site({answers: {'licences/MIT': [404]}});
  const t = env({site: s});
  const commands = frame.commands(t.env);
  assert.equal((await commands.save({}, null, true)).complete, false);
  const cache = t.caches.all.get(frame.cacheName(BASE));
  assert.equal(cache.map.has(BASE + frame.MANIFEST), false, 'cut off before the manifest');
  // The next visit: the page sees a partial copy and resumes with no new press.
  const later = frame.commands({...t.env, activated: () => false});
  assert.equal((await later.hello()).saved, 'partial');
  const result = await later.save({resume: true});
  assert.deepEqual([result.complete, result.resumed], [true, true]);
  assert.equal((await later.hello()).saved, 'complete');
});

test('a save with no network says so, and not that the version is gone', async () => {
  const t = env();
  const commands = frame.commands({...t.env, fetcher: async () => { throw TypeError('offline'); }});
  await assert.rejects(commands.save({}, null, true), {code: 'network', message: /network did not answer/});
});

test('Linux starts without a worker that fails or never comes', async () => {
  const waits = [];
  const sleep = async (ms) => { waits.push(ms); };
  assert.equal(await frame.workerReady({register: async () => ({}), ready: Promise.resolve({})}), true);
  assert.equal(await frame.workerReady({register: async () => { throw TypeError('failed'); }}, {sleep}), false);
  assert.equal(waits.length, 2);
  assert.equal(await frame.workerReady({register: async () => ({}), ready: never()}, {ms: 20}), false);
});

test('start modules are fetched with retries before the import, and a failure is plain', async () => {
  const log = [], answers = {'loader.mjs': [503, 'throw']};
  const s = site({answers});
  const load = async (url) => { log.push(url); return 'module'; };
  assert.equal(await frame.loadRuntime(BASE, {fetcher: s.fetcher, load, sleep: noSleep}), 'module');
  assert.deepEqual(log, [BASE + 'runtime.mjs']);
  assert.equal(s.log.filter((r) => r.url === BASE + 'loader.mjs').length, 3);
  assert.deepEqual(new Set(s.log.map((r) => r.url)), new Set(frame.START_MODULES.map((n) => BASE + n)));
  assert.ok(s.log.every((r) => r.header === undefined), 'the worker answers and keeps them');
  const down = {fetcher: async () => { throw TypeError('network'); }, load, sleep: noSleep};
  await assert.rejects(frame.loadRuntime(BASE, down), {code: 'network', message: /did not deliver/});
  await assert.rejects(frame.loadRuntime(BASE, {...down, offline: () => true}), {code: 'offline-missing'});
  await assert.rejects(frame.loadRuntime(BASE, {fetcher: s.fetcher, load: never, loadMs: 20}), {code: 'network'});
});

test('an old report of a missing file says nothing about a failure now', () => {
  let now = 0;
  const missing = frame.missingFiles(() => now, 30000);
  missing.add('a');
  now = 20000;
  missing.add('b');
  assert.deepEqual(missing.list(), ['a', 'b']);
  now = 40000;
  assert.deepEqual(missing.list(), ['b']);
});

test('the worker keeps the frame on a first visit, also when the HTTP cache does not hand it over', async () => {
  const w = worker({httpCache: ['frame.mjs']});
  await w.request(BASE + 'runtime.mjs');
  assert.ok(w.cache().map.has(BASE + 'frame.html'));
  assert.ok(w.cache().map.has(BASE + 'frame.mjs'));
  assert.deepEqual(w.toNetwork.filter((u) => u.includes('/frame.')), [BASE + 'frame.html']);
});

test('the worker tries a script and its notices again, and lets the loader\'s requests stream through', async () => {
  const left = {'runtime.mjs': [503, 'throw', 'silent'], 'licences/MIT': [503], 'c-dev.json': [503]};
  const calls = {};
  const net = async (input, init) => {
    const path = (typeof input === 'string' ? input : input.url).slice(BASE.length);
    calls[path] = (calls[path] ?? 0) + 1;
    const bad = left[path]?.shift();
    if (bad === 'throw') throw TypeError('network');
    if (bad === 'silent') return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
    if (bad) return basic('', {status: bad});
    return path === frame.MANIFEST ? basic(bytes(manifestOf(FILES))) : path in FILES ? basic(FILES[path]) : basic('', {status: 404});
  };
  const w = worker({net});
  assert.equal(await w.request(BASE + 'runtime.mjs', {destination: 'script'}), 'module runtime.mjs');
  assert.equal(calls['runtime.mjs'], 4);
  assert.equal(calls['licences/MIT'], 2);
  assert.ok(w.cache().map.has(BASE + 'runtime.mjs'), 'and keeps the script');
  await w.request(BASE + 'c-dev.json');
  assert.equal(calls['c-dev.json'], 1);
  const down = worker({net: async () => { throw TypeError('network'); }, onLine: false});
  await assert.rejects(down.request(BASE + 'runtime.mjs', {destination: 'script'}), /network/);
  assert.equal(down.toNetwork.filter((u) => u.endsWith('/runtime.mjs')).length, 2);
});

test('the network\'s state goes to the page, and a file that never came gives its own reason', async () => {
  const t = env();
  const commands = frame.commands(t.env);
  await commands.start();
  t.launchOptions.network({state: 'waiting', path: 'c-dev/7.bin'});
  t.launchOptions.network({state: 'ok'});
  assert.deepEqual(t.events, [{event: 'network', state: 'waiting', path: 'c-dev/7.bin'}, {event: 'network', state: 'ok'}]);
  t.events.length = 0;
  const run = commands.run({script: 'hang'});
  const lost = Object.assign(Error('The network did not deliver c-dev/7.bin'), {network: true, path: 'c-dev/7.bin'});
  t.fail(lost);
  await assert.rejects(run, {code: 'network', message: /did not deliver a file that it needs \(c-dev\/7\.bin\)/});
  assert.deepEqual(t.events.map((e) => [e.event, e.code, e.detail.missing]), [['crash', 'network', ['c-dev/7.bin']]]);
  // Offline, or when the worker named the file, the older words stay.
  assert.equal(frame.crashed(lost, [], false).code, 'offline-missing');
  assert.equal(frame.crashed(lost, ['c-dev/7.bin'], true).code, 'offline-missing');
  // The same during a start.
  const starting = env({launchError: lost});
  await assert.rejects(frame.commands(starting.env).start(), {code: 'network'});
  assert.equal(starting.events[0].code, 'network');
});

test('Ctrl+C goes to the running script, else to the program on the terminal', async () => {
  const calls = [];
  let state = 'wait';
  const createConsole = (options) => {
    calls.push(['create', options.built, options.compile('a.c', 'a')]);
    const method = (name) => async (args) => {
      calls.push([name, args]);
      await options.guest.run(name + ' script', '', name === 'check' ? {signals: true} : undefined);
      return {state, status: 0, ms: 1, out: ''};
    };
    return Object.fromEntries(['open', 'type', 'more', 'end', 'close', 'check', 'interrupt'].map((n) => [n, method(n)]));
  };
  const t = env({createConsole});
  const commands = frame.commands(t.env);
  await assert.rejects(commands.open({}), {code: 'not-started'});
  assert.deepEqual(await commands.interrupt(), {interrupted: false, ended: true}, 'before a start');
  await commands.start();
  assert.deepEqual(await commands.interrupt(), {interrupted: false, ended: true}, 'nothing runs');
  // A script.
  const run = commands.run({script: 'loop', interrupt: true});
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(await commands.interrupt({force: false}), {interrupted: true, ended: true});
  assert.equal((await run).status, 130);
  assert.deepEqual(t.interrupts, [{force: false}]);
  assert.deepEqual(t.ran.at(-1), ['loop', '', {signals: true}]);
  await commands.run({script: 'x'});
  assert.deepEqual(t.ran.at(-1), ['x', '', {signals: false}], 'an old page\'s run is as before');
  // A program on the terminal.
  assert.equal((await commands.open({directory: '/tmp/a'})).state, 'wait');
  assert.deepEqual(calls[0], ['create', true, 'gcc -std=gnu17 -O1 -o a a.c']);
  assert.deepEqual(t.needs, {source: false}, 'the snapshot holds the guest part');
  assert.deepEqual(await commands.interrupt(), {interrupted: true, ended: false, answer: {state: 'wait', status: 0, ms: 1, out: ''}});
  state = 'exit';
  assert.equal((await commands.interrupt()).ended, true);
  assert.equal((await commands.interrupt()).interrupted, false, 'it has ended');
  assert.equal(t.interrupts.length, 1);
  // Commands take turns with run(), and one that is under way when Linux stops ends with the reason.
  const slow = commands.run({script: 'hang'});
  const typed = commands.type({line: '1'});
  t.fail(Error('boom'));
  await assert.rejects(slow, {code: 'crash'});
  await assert.rejects(typed, {code: 'crash'});
  await assert.rejects(commands.more(), {code: 'not-started'});
});

test('Ctrl+C during a check goes to the check, not to an open program', async () => {
  let release;
  const createConsole = ({guest}) => ({
    open: async () => ({state: 'run'}),
    check: async () => { await guest.run('check', '', {signals: true}); return []; }});
  const t = env({createConsole, guestRun: (script) => script === 'check' ? new Promise((resolve) => { release = resolve; }) : {status: 0}});
  const commands = frame.commands(t.env);
  await commands.start();
  await commands.open({});
  const check = commands.check({sets: []});
  await new Promise((resolve) => setTimeout(resolve, 5));
  await commands.interrupt();
  assert.deepEqual(t.interrupts, [{force: true}]);
  release({status: 0});
  assert.deepEqual(await check, []);
});

test('stop ends a start that is under way, and another start works', async () => {
  let go;
  const wait = new Promise((resolve) => { go = resolve; });
  // Both a launch that ends at once when it is stopped, and one that comes through all the same.
  for (const launching of [
    (signal) => new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason))),
    () => wait]) {
    const ends = launching.length === 1;
    let first = true;
    const t = env({launching: (signal) => first ? launching(signal) : undefined});
    const commands = frame.commands(t.env);
    const start = commands.start();
    assert.equal(commands.start(), start, 'a second request joins the first');
    while (!t.launched) await new Promise((resolve) => setTimeout(resolve, 1));
    assert.deepEqual(await commands.stop(), {stopped: true});
    await assert.rejects(start, {code: 'stopped'});
    assert.equal(t.launchSignal.aborted, true);
    assert.deepEqual(await commands.stop(), {stopped: false});
    await assert.rejects(commands.run({script: 'x'}), {code: 'not-started'});
    t.launchOptions.network({state: 'waiting', path: 'x'});
    first = false;
    assert.equal((await commands.start()).restored, true);
    if (!ends) go();
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(t.closed, ends ? 0 : 1, 'the Linux that nobody wants is closed');
    assert.equal((await commands.run({script: 'x'})).out, 'ran x', 'the new one stays');
    assert.equal(t.launched, 2);
    assert.deepEqual(t.events, []);
  }
});

test('the frame does not say it is calm when one of two commands has ended', async (t) => {
  let calm = 0;
  const e = env({guestRun: (script) => script === 'long' ? new Promise(() => {}) : {status: 0}});
  const commands = frame.commands({...e.env, calm: () => calm++});
  await commands.start();
  t.mock.timers.enable({apis: ['setTimeout']});
  const short = commands.run({script: 'short'});
  commands.run({script: 'long'}).catch(() => {});
  await short;
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(frame.CALM_MS * 2);
  assert.equal(calm, 0);
});

test('a start does without the files that only typed input needs', async () => {
  const s = site();
  const fetcher = async (url, init) => /console\.(c|mjs)$/.test(url) ? new Response('', {status: 503}) : s.fetcher(url, init);
  assert.equal(await frame.loadRuntime(BASE, {fetcher, load: async () => 'module', sleep: noSleep}), 'module');
});

test('a second try for a wrong kept file goes to the network, and repairs the copy', async () => {
  const w = worker();
  await w.request(BASE + 'runtime.mjs');
  const url = BASE + 'runtime.mjs';
  await w.cache().put(url, new Response('damaged'));
  assert.equal(await w.request(url), 'damaged');
  assert.equal(await w.request(url, {cache: 'reload'}), 'module runtime.mjs');
  assert.equal(await w.request(url), 'module runtime.mjs');
});

// A browser that blocks storage: every use of the caches fails.
const refused = () => { throw Object.assign(Error('The operation is insecure.'), {name: 'SecurityError'}); };
const BLOCKED = {keys: async () => refused(), open: async () => refused(), match: async () => refused(), delete: async () => refused()};

test('Linux starts without storage, keeps nothing, and says so', async () => {
  for (const caches of [BLOCKED, null]) {
    const t = env();
    const commands = frame.commands({...t.env, caches, storage: null});
    const hello = await commands.hello();
    assert.deepEqual([hello.storage, hello.saved, hello.keep], ['blocked', 'none', false]);
    const started = await commands.start();
    assert.deepEqual([started.restored, started.keeping, started.kept.files], [true, 'blocked', 0]);
    assert.equal((await commands.run({script: 'x'})).out, 'ran x');
    assert.deepEqual([(await commands.usage()).others, (await commands.verify()).saved], [[], 'none']);
    // What needs storage says so in plain words.
    for (const [cmd, args] of [['save', {}], ['remove', {}], ['keep', {on: true}], ['estimate']])
      await assert.rejects(commands[cmd](args), {code: 'storage-blocked', message: /does not let this page keep files/}, cmd);
  }
  // With storage: kept, turned off by the learner, or no worker on this visit.
  const t = env();
  const commands = frame.commands(t.env);
  assert.equal((await commands.hello()).storage, 'ok');
  assert.equal((await commands.start()).keeping, 'on');
  await commands.stop();
  await commands.keep({on: false});
  assert.equal((await commands.start()).keeping, 'off');
  assert.equal((await frame.commands({...env().env, worker: async () => false}).start()).keeping, 'blocked');
});

test('the worker still passes files on when storage is blocked', async () => {
  const w = worker({blocked: true});
  assert.equal(await w.request(BASE + 'runtime.mjs'), 'module runtime.mjs');
  assert.deepEqual(w.toNetwork, [BASE + 'runtime.mjs']);
});

test('the frame says it is ready in a browser with no worker, or that blocks it', async (t) => {
  const navigators = [{onLine: true}, {onLine: true, get serviceWorker() { return refused(); }},
    {onLine: true, serviceWorker: {register: async () => refused(), ready: new Promise(() => {}), addEventListener() {}}}];
  const old = new Map(['document', 'navigator', 'caches', 'location', 'parent', 'window', 'addEventListener']
    .map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const set = (name, value) => Object.defineProperty(globalThis, name, {value, configurable: true, writable: true});
  t.after(() => { for (const [name, was] of old) was ? Object.defineProperty(globalThis, name, was) : delete globalThis[name]; });
  for (const [i, navigator] of navigators.entries()) {
    const said = [], heard = {}, page = {save: {addEventListener() {}}, state: {}};
    set('document', {getElementById: (id) => page[id]});
    set('navigator', navigator);
    set('caches', BLOCKED);
    set('location', {origin: 'https://example.test'});
    set('window', globalThis);
    set('parent', {postMessage: (data) => said.push(data)});
    set('addEventListener', (type, fn) => { heard[type] = fn; });
    await import('./frame.mjs?page=' + i);
    assert.equal(said[0]?.type, 'runtime-frame-ready');
    const {port1, port2} = new MessageChannel();
    t.after(() => port1.close());
    const next = () => new Promise((resolve) => { port1.onmessage = ({data}) => resolve(data); });
    const connected = next();
    heard.message({origin: location.origin, source: parent, data: {type: 'connect'}, ports: [port2]});
    assert.equal((await connected).ok, true);
    const answer = next();
    port1.postMessage({id: 1, cmd: 'hello'});
    assert.equal((await answer).result.storage, 'blocked');
    assert.match(page.state.textContent, /does not let this page keep files/);
  }
});

// A Wi-Fi network's sign-in page, with status 200, that the browser may keep.
const signIn = () => basic('<!doctype html><title>Sign in</title>', {headers: {'content-type': 'text/html; charset=utf-8'}});

test('a web page in place of a file is asked for again, past the browser\'s cache', async () => {
  const s = site();
  // As a browser: a wrong answer stays in its cache until a request goes past it.
  const kept = new Map(['loader.mjs', 'runtime.mjs'].map((n) => [BASE + n, true]));
  const how = [];
  const fetcher = async (url, init = {}) => {
    if (url === BASE + 'loader.mjs') how.push(init.cache);
    if (init.cache === 'reload') kept.delete(url);
    return kept.has(url) ? signIn() : s.fetcher(url, init);
  };
  const load = async () => kept.size ? Promise.reject(TypeError('Failed to fetch module')) : 'module';
  assert.equal(await frame.loadRuntime(BASE, {fetcher, load, sleep: noSleep}), 'module');
  assert.deepEqual(how, [undefined, 'reload']);
  // It stays: the network is named, after one more try.
  let asked = 0;
  await assert.rejects(frame.loadRuntime(BASE, {fetcher: async (url) => { asked += url.endsWith('/loader.mjs'); return signIn(); },
    load, sleep: noSleep}), {code: 'network'});
  assert.equal(asked, 2);
  // A web page that is asked for is right.
  const page = await frame.download(BASE + 'index.html', {fetcher: async () => signIn(), sleep: noSleep});
  assert.match(new TextDecoder().decode(page.buffer), /Sign in/);
});

test('a start whose import fails gets every file again, once, past the browser\'s cache', async () => {
  const s = site();
  let loads = 0;
  const load = async () => { if (++loads === 1) throw SyntaxError('Unexpected token'); return 'module'; };
  assert.equal(await frame.loadRuntime(BASE, {fetcher: s.fetcher, load, sleep: noSleep}), 'module');
  const asked = s.log.filter((r) => r.url === BASE + 'guest.mjs').map((r) => r.cache);
  assert.deepEqual(asked, [undefined, 'reload']);
  loads = 0;
  await assert.rejects(frame.loadRuntime(BASE, {fetcher: s.fetcher, load: async () => { loads++; throw SyntaxError('x'); },
    sleep: noSleep}), {code: 'network'});
  assert.equal(loads, 2);
});

test('the worker does not hand a web page to an import, and keeps the frame from the network instead', async () => {
  const how = [];
  const w = worker({httpCache: {'frame.html': 'Sign in', 'frame.mjs': 'Sign in'}, net: async (url, init) => {
    const path = url.slice(BASE.length);
    how.push([path, init.cache]);
    if (path === frame.MANIFEST) return basic(bytes(manifestOf(FILES)));
    return path === 'runtime.mjs' && init.cache !== 'reload' ? signIn() : basic(FILES[path]);
  }});
  assert.equal(await w.request(BASE + 'runtime.mjs', {destination: 'script'}), 'module runtime.mjs');
  assert.deepEqual(how.filter(([p]) => p === 'runtime.mjs').map(([, c]) => c), [undefined, 'reload']);
  for (const name of ['frame.html', 'frame.mjs'])
    assert.equal(await (await w.cache().match(BASE + name)).text(), FILES[name], name);
});

test('a page that is only looked at downloads no notices, and a start still keeps the frame', async () => {
  const w = worker();
  // As after a reload, when the worker already controls the frame.
  const look = async () => {
    assert.equal(await w.request(BASE + 'frame.html', {destination: 'iframe'}), FILES['frame.html']);
    assert.equal(await w.request(BASE + 'frame.mjs', {destination: 'script'}), FILES['frame.mjs']);
    assert.equal(await w.request(BASE + 'index.html', {destination: 'document'}), FILES['index.html']);
  };
  await look();
  assert.deepEqual(w.toNetwork, ['frame.html', 'frame.mjs', 'index.html'].map((n) => BASE + n));
  assert.equal(w.caches.all.size, 0);
  await w.request(BASE + 'runtime.mjs');
  for (const name of ['frame.html', 'frame.mjs', 'runtime.mjs', ...NOTICES]) assert.ok(w.cache().map.has(BASE + name), name);
  // A frame file that is lost later is kept again when it is next looked at.
  w.cache().map.delete(BASE + 'frame.mjs');
  await look();
  assert.ok(w.cache().map.has(BASE + 'frame.mjs'));
});
