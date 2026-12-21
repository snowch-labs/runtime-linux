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
  'licences/MIT': 'mit', 'SHA256SUMS': 'sums'};
const COUNT = Object.keys(FILES).length;
const manifestOf = (files) => ({runtime: 'runtime-linux', version: VERSION,
  files: Object.entries(files).map(([path, text]) => ({path, size: Buffer.byteLength(text), sha256: sha(text)}))});
const bytes = (value) => new TextEncoder().encode(JSON.stringify(value));

class FakeCache {
  constructor() { this.map = new Map(); }
  async put(url, response) { this.map.set(url, new Uint8Array(await response.arrayBuffer())); }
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
function site({files = FILES, status = {versions: {[VERSION]: {state: 'hosted'}}}, answers = {}} = {}) {
  const log = [];
  const manifest = bytes(manifestOf(files));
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
  let launched = 0;
  const guest = {run: async (script) => ({status: 0, expired: false, out: 'ran ' + script, err: ''}),
    close: async () => {}};
  return {s, caches, get launched() { return launched; }, env: {
    base: BASE, version: VERSION, runtime: 'runtime-linux', caches, fetcher: s.fetcher,
    activated: () => over.activated ?? true, storage: {persist: async () => false,
      estimate: async () => ({usage: 1, quota: 2}), persisted: async () => false},
    importRuntime: async () => ({launch: async () => { launched++; return {vm: {}, guest, restored: true}; }}),
  }};
}

const noSleep = async () => {};

test('the manifest is checked before anything is saved', () => {
  const good = manifestOf(FILES);
  assert.equal(frame.readManifest(bytes(good), VERSION).files.length, COUNT);
  for (const bad of [{...good, version: 'v0.1.0'}, {...good, files: []},
    {...good, files: [{path: '../x', size: 1, sha256: '0'.repeat(64)}]},
    {...good, files: [{path: '/x', size: 1, sha256: '0'.repeat(64)}]},
    {...good, files: [{path: frame.MANIFEST, size: 1, sha256: '0'.repeat(64)}]},
    {...good, files: [good.files[0], good.files[0]]},
    {...good, files: [{path: 'x', size: '1', sha256: '0'.repeat(64)}]}])
    assert.throws(() => frame.readManifest(bytes(bad), VERSION), /Unexpected offline manifest/);
});

test('save checks decoded bytes, keeps the manifest and reuses what verifies', async () => {
  const {caches, env: e, s} = env();
  const commands = frame.commands(e);
  assert.deepEqual(await commands.hello(), {runtime: 'runtime-linux', version: VERSION, base: BASE, saved: 'none'});
  const first = await commands.save({});
  assert.equal(first.complete, true);
  assert.equal(first.fetched, COUNT);
  const cache = caches.all.get(frame.cacheName(BASE));
  assert.ok(cache.map.has(BASE + frame.MANIFEST));
  assert.equal(cache.map.has(new URL('../status.json', BASE).href), false, 'status.json is never stored');
  assert.ok(s.log.filter((r) => r.url.startsWith(BASE)).every((r) => r.header === '1' && r.cache === 'no-store'));
  assert.equal((await commands.hello()).saved, 'complete');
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

// Load sw.js as a classic worker script into a fake worker scope.
function worker(saved) {
  const listeners = {};
  const toNetwork = [];
  const scope = {
    location: new URL('sw.js', BASE),
    addEventListener: (type, fn) => { listeners[type] = fn; },
    clients: {claim: async () => 'claimed'},
    caches: {match: async (url, {cacheName}) => (cacheName === frame.cacheName(BASE) && saved.has(url)
      ? new Response('saved ' + url) : undefined)},
  };
  scope.self = scope;
  vm.runInNewContext(fs.readFileSync(new URL('./sw.js', import.meta.url), 'utf8'), {
    ...scope, URL, Response, fetch: async (request) => { toNetwork.push(request.url); return new Response('network'); },
  });
  async function request(url, {method = 'GET', headers = {}} = {}) {
    let answered = null;
    listeners.fetch({request: new Request(url, {method, headers}), respondWith: (p) => { answered = p; }});
    return answered ? (await answered).text() : 'not handled';
  }
  return {listeners, request, toNetwork};
}

test('the worker serves the saved copy in its scope and nothing else', async () => {
  const w = worker(new Set([BASE + 'loader.mjs', BASE + 'index.html']));
  assert.equal(await w.request(BASE + 'loader.mjs'), 'saved ' + BASE + 'loader.mjs');
  assert.equal(await w.request(BASE), 'saved ' + BASE + 'index.html', 'the folder address is the notices page');
  assert.equal(await w.request(BASE + 'loader.mjs?x=1'), 'saved ' + BASE + 'loader.mjs');
  assert.equal(await w.request(BASE + 'runtime.mjs'), 'network');
  assert.deepEqual(w.toNetwork, [BASE + 'runtime.mjs']);
  assert.equal(await w.request(new URL('../status.json', BASE).href), 'not handled');
  assert.equal(await w.request('https://example.test/runtime-linux/v0.2.0-rc.2/loader.mjs'), 'not handled');
  assert.equal(await w.request(BASE + 'loader.mjs', {headers: {[frame.SAVE_HEADER]: '1'}}), 'not handled');
  assert.equal(await w.request(BASE + 'loader.mjs', {method: 'POST'}), 'not handled');
  let waited;
  w.listeners.activate({waitUntil: (p) => { waited = p; }});
  assert.equal(await waited, 'claimed');
  assert.equal(w.listeners.install, undefined, 'no skipWaiting');
});
