// SPDX-License-Identifier: MIT
// The runtime's frame (runtime release contract, section 3, "Offline
// copies"). A course loads frame.html from the runtime's version folder in a
// same-origin frame, so the runtime's own worker, sw.js, sees every request
// the runtime makes. The course talks to the frame over a MessageChannel.
//
// The exported functions take what they need as arguments, so the tests can
// run them in Node with a fake cache and fetch. The page code at the end runs
// only in a browser.

export const MANIFEST = 'offline-manifest.json';
export const STATUS = '../status.json';
// Whether the worker keeps what the runtime fetches: one mark for every
// version of this runtime, in a cache of its own, so that removing a
// version's files does not turn keeping back on.
export const SETTINGS = 'runtime settings';
export const keepKey = (base) => new URL('../keep', base).href;
// Written by a save the learner asked for. A resume needs it.
export const consentKey = (base) => new URL(MANIFEST + '?consent', base).href;
const VERSION_FORM = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-rc\.(?:0|[1-9][0-9]*))?$/;

// How to call the TinyCC that the snapshot carries. The same text as
// tinycc in runtime.mjs (a test compares them). Only a start that returns
// restored: true has TinyCC: a normal boot has GCC alone.
const lib = '/usr/lib/x86_64-linux-gnu';
export const tinycc = Object.freeze({
  command: '/tmp/tiny/tcc -B/tmp/tiny -Wall -nostdlib -nostdinc -I/tmp/tiny/include ' +
    '-I/usr/include/x86_64-linux-gnu -I/usr/include ' + lib + '/crt1.o ' + lib + '/crti.o',
  libraries: ' -lc /tmp/tiny/libtcc1.a ' + lib + '/crtn.o',
});
// Save requests carry this header, so the worker sends them to the network.
export const SAVE_HEADER = 'x-runtime-save';
const SAFE = /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9._+\/-]+$/;
const DIGEST = /^[0-9a-f]{64}$/;

// The same name as CACHE in sw.js: one cache per version folder.
export const cacheName = (base) => 'runtime ' + base;

const hex = (buffer) => Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, '0')).join('');
export const sha256 = async (buffer) => hex(await crypto.subtle.digest('SHA-256', buffer));

// Check the decoded bytes, never Content-Length: Pages compresses some files.
export async function matches(entry, buffer) {
  return buffer.byteLength === entry.size && await sha256(buffer) === entry.sha256;
}

// The manifest's bytes: {runtime, version, files: [{path, size, sha256}],
// notices: [path]}. notices names the files the worker keeps first: the
// notices page, terms.html and the licence texts.
export function readManifest(bytes, version) {
  const m = JSON.parse(new TextDecoder().decode(bytes));
  if (!m || m.version !== version || !Array.isArray(m.files) || !m.files.length) throw Error('Unexpected offline manifest');
  const seen = new Set();
  for (const f of m.files) {
    if (!f || typeof f.path !== 'string' || !SAFE.test(f.path) || f.path === MANIFEST || seen.has(f.path) ||
        !Number.isSafeInteger(f.size) || f.size < 0 || !DIGEST.test(f.sha256))
      throw Error('Unexpected offline manifest row');
    seen.add(f.path);
  }
  if (m.notices !== undefined && (!Array.isArray(m.notices) || !m.notices.every((p) => seen.has(p))))
    throw Error('Unexpected offline manifest notices');
  return m;
}

// What the site's status.json says about this version, for a saved copy:
// start: whether the page may start the saved copy;
// notice: why it may not (a rights withdrawal), or why it warns;
// update: whether the learner should move to the version the course pins.
// An unreadable status.json (offline) never stops a saved copy.
export function judge(entry) {
  if (!entry) return {start: true, state: 'unknown'};
  if (entry.withdrawn) return {start: false, state: entry.state, withdrawn: true, notice: entry.notice, update: true};
  if (entry.state === 'hosted') return {start: true, state: 'hosted'};
  if (entry.state === 'retired' && entry.superseded) return {start: true, state: 'retired', update: true};
  const warning = {start: true, state: entry.state, warn: true, notice: entry.reason ?? null, update: true};
  for (const key of ['correction', 'source']) if (entry[key]) warning[key] = entry[key];
  return warning;
}

// Read status.json from the network, never a cache. Null when unreachable.
export async function readStatus(base, version, fetcher = fetch) {
  try {
    const response = await fetcher(new URL(STATUS, base).href, {cache: 'no-store', headers: {[SAVE_HEADER]: '1'}});
    if (!response.ok) return {reachable: true, http: response.status, entry: null};
    const all = await response.json();
    return {reachable: true, entry: all?.versions?.[version] ?? null};
  } catch {
    return {reachable: false, entry: null};
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Fetch one file for the saved copy, from the network. Retries a 503 and
// network errors, and backs off on a 429, as Pages answered in the tests.
export async function fetchFile(url, {fetcher = fetch, sleep = wait, tries = 6, onRetry} = {}) {
  for (let attempt = 1; ; attempt++) {
    let response, error;
    try {
      response = await fetcher(url, {cache: 'no-store', redirect: 'error', headers: {[SAVE_HEADER]: '1'}});
    } catch (e) {
      error = e;
    }
    if (response?.ok) return response;
    const status = response?.status;
    if (attempt >= tries || (response && status !== 503 && status !== 429)) {
      throw Error(url + ' ' + (status ?? String(error?.message || error)));
    }
    onRetry?.(status ?? 'network');
    const after = Number(response?.headers.get('retry-after'));
    await sleep(status === 429 ? Math.max(after > 0 ? after * 1000 : 0, 5000 * attempt) : 500 * attempt);
  }
}

// Save every file the manifest lists into the version's cache, and the
// manifest with them. A file already saved is kept if it still verifies,
// so a repair fetches only what is missing or damaged.
export async function save({base, manifestBytes, manifest, cache, fetcher = fetch, sleep = wait,
  concurrency = 6, progress} = {}) {
  await cache.put(new URL(MANIFEST, base).href,
    new Response(manifestBytes, {headers: {'content-type': 'application/json'}}));
  const files = manifest.files;
  const stats = {files: files.length, reused: 0, fetched: 0, replaced: 0, retries: 0, errors: []};
  let next = 0, done = 0, quota = false;
  async function one(entry) {
    const url = new URL(entry.path, base).href;
    const old = await cache.match(url);
    if (old) {
      if (await matches(entry, await old.arrayBuffer())) return void stats.reused++;
      stats.replaced++;
    }
    const response = await fetchFile(url, {fetcher, sleep, onRetry: () => stats.retries++});
    const buffer = await response.arrayBuffer();
    if (!await matches(entry, buffer)) throw Error('Checksum mismatch ' + entry.path);
    await cache.put(url, new Response(buffer, {headers: {
      'content-type': response.headers.get('content-type') || 'application/octet-stream',
      'x-sha256': entry.sha256}}));
    stats.fetched++;
  }
  async function lane() {
    while (next < files.length && !quota) {
      const entry = files[next++];
      try {
        await one(entry);
      } catch (error) {
        // The device is full: stop at the first quota error, not after every file.
        if (error?.name === 'QuotaExceededError') quota = true;
        stats.errors.push(String(error?.message || error));
      }
      progress?.(++done, files.length);
    }
  }
  await Promise.all(Array.from({length: Math.min(concurrency, files.length)}, lane));
  const result = {...stats, complete: stats.errors.length === 0 && !quota, errors: stats.errors.slice(0, 10),
    errorCount: stats.errors.length};
  if (quota) result.code = 'quota';
  return result;
}

// The saved manifest, or null when this version was never saved here.
export async function savedManifest(base, version, cache) {
  const hit = await cache.match(new URL(MANIFEST, base).href);
  return hit ? readManifest(await hit.arrayBuffer(), version) : null;
}

// Read every saved file back and check its size and SHA-256.
export async function verify(base, manifest, cache) {
  const result = {files: manifest.files.length, ok: 0, missing: [], damaged: []};
  for (const entry of manifest.files) {
    const hit = await cache.match(new URL(entry.path, base).href);
    if (!hit) result.missing.push(entry.path);
    else if (await matches(entry, await hit.arrayBuffer())) result.ok++;
    else result.damaged.push(entry.path);
  }
  return {...result, complete: result.ok === result.files};
}

// The modules a start imports. The loader checks the SHA-256 of every other
// file it fetches against profile-data.mjs, so checking these against the
// saved manifest before a start covers every file the start runs.
export const START_MODULES = ['runtime.mjs', 'loader.mjs', 'profile-data.mjs', 'session.mjs', 'guest.mjs', 'ping.mjs'];

// Return the start modules whose saved bytes differ from the saved manifest.
// A module the copy does not hold comes from the network, as any missing file.
export async function damagedModules(base, manifest, cache) {
  const bad = [];
  for (const name of START_MODULES) {
    const entry = manifest.files.find((f) => f.path === name);
    const hit = entry && await cache.match(new URL(name, base).href);
    if (!entry || (hit && !await matches(entry, await hit.arrayBuffer()))) bad.push(name);
  }
  return bad;
}

// How much of the manifest a cache holds, by the manifest's sizes.
export async function held(base, manifest, cache) {
  const have = new Set((await cache.keys()).map((r) => r.url));
  let files = 0, bytes = 0;
  for (const f of manifest.files) {
    if (have.has(new URL(f.path, base).href)) {
      files++;
      bytes += f.size;
    }
  }
  return {files, bytes};
}

export const totals = (manifest) => ({files: manifest.files.length,
  bytes: manifest.files.reduce((sum, f) => sum + f.size, 0)});

// Plain words for a runtime that stopped by itself after it started.
// missing: the files the worker could not get, because the network failed.
export function crashed(error, missing = [], online = true) {
  const cause = String(error?.message || error);
  if (missing.length || !online) {
    const which = missing.length ? ' (' + missing.slice(0, 3).join(', ') + ')' : '';
    return {code: 'offline-missing', detail: {missing: missing.slice(0, 20), cause},
      error: 'Linux stopped. It needs a file that is not on this device' + which +
        ', and the network could not be reached. Connect to the internet, then start Linux again.'};
  }
  return {code: 'crash', detail: {cause}, error: 'Linux stopped unexpectedly (' + cause + '). Start Linux again.'};
}

class Refused extends Error {
  constructor(code, message, detail) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

// The frame's commands. env: {base, version, runtime, caches, fetcher,
// activated, importRuntime, storage, emit, missing, online, settle}.
// activated() says whether the learner just acted. emit(event) sends an
// event to every connected port. missing() lists the files the worker could
// not get. settle() waits for late worker messages.
export function commands(env) {
  const {base, version} = env;
  const name = cacheName(base);
  const open = () => env.caches.open(name);
  let running = null, queue = Promise.resolve();
  const exists = async (cache = name) => (await env.caches.keys()).includes(cache);
  const settings = async () => (await exists(SETTINGS)) ? env.caches.open(SETTINGS) : null;
  async function keeping() {
    const hit = await (await settings())?.match(keepKey(base));
    return !hit || (await hit.json().catch(() => ({}))).on !== false;
  }
  // saved: none until the learner asks for a save; then partial until every
  // file is present, then complete. kept: what this version's cache holds,
  // from visits and saves alike. A copy kept from visits is never "saved".
  async function state() {
    if (!await exists()) return {saved: 'none', kept: {files: 0, bytes: 0}};
    const cache = await open();
    const manifest = await savedManifest(base, version, cache);
    if (!manifest) return {saved: 'none', kept: {files: 0, bytes: 0}, cache};
    const kept = await held(base, manifest, cache);
    const asked = Boolean(await cache.match(consentKey(base)));
    const saved = !asked ? 'none' : kept.files === manifest.files.length ? 'complete' : 'partial';
    return {saved, kept, manifest, cache};
  }
  // Another version of this runtime on this site: its folder and cache name.
  function other(v) {
    if (typeof v !== 'string' || !VERSION_FORM.test(v)) throw new Refused('bad-version', 'Unexpected version.');
    const folder = new URL('../' + v + '/', base).href;
    return {version: v, base: folder, cache: cacheName(folder)};
  }
  // Stop the runtime after a failure it did not ask for, and tell the course.
  // The worker's message about a missing file may come just after the
  // failure, so the report waits a moment (env.settle) for it.
  async function crash(error) {
    if (!running) return;
    const {guest, owner, reject} = running;
    running.crashing = true;
    running = null;
    owner.abort();
    guest.close().catch(() => {});
    await env.settle?.();
    const report = crashed(error, env.missing?.() ?? [], env.online?.() ?? true);
    reject(new Refused(report.code, report.error, report.detail));
    env.emit?.({event: 'crash', ...report});
  }
  return {
    async hello() {
      const {saved, kept} = await state();
      return {runtime: env.runtime, version, base, saved, kept, keep: await keeping(), tinycc};
    },
    async status() {
      const read = await readStatus(base, version, env.fetcher);
      const cpu = running?.vm?.v86?.cpu;
      const memory = running ? {guest: cpu?.memory_size?.[0] ?? null,
        emulator: cpu?.wasm_memory?.buffer?.byteLength ?? null} : null;
      return {...read, memory};
    },
    // What is kept for this version, the manifest's totals, and the other
    // versions of runtimes on this site with what each holds.
    async usage() {
      const {saved, kept, manifest} = await state();
      let total = manifest ? totals(manifest) : null;
      if (!total) {
        const read = await env.fetcher(new URL(MANIFEST, base).href, {cache: 'no-store', headers: {[SAVE_HEADER]: '1'}})
          .catch(() => null);
        if (read?.ok) total = totals(readManifest(await read.arrayBuffer(), version));
      }
      const others = [];
      for (const cache of await env.caches.keys()) {
        if (!cache.startsWith('runtime ') || cache === name || cache === SETTINGS) continue;
        const folder = cache.slice('runtime '.length);
        const v = new URL(folder).pathname.split('/').at(-2);
        const opened = await env.caches.open(cache);
        const theirs = await savedManifest(folder, v, opened).catch(() => null);
        const row = theirs ? await held(folder, theirs, opened) : {files: (await opened.keys()).length, bytes: null};
        others.push({version: v, base: folder, ...row});
      }
      return {version, saved, kept, total, keep: await keeping(), others};
    },
    // Save, update to this version, or repair. Only on the learner's
    // request, and never for a version the site does not host. resume: true
    // carries on a save the learner asked for earlier, without a new request.
    async save({resume = false} = {}, progress, user = false) {
      const asked = user || env.activated();
      if (!asked && !(resume && (await state()).saved !== 'none')) throw new Refused('needs-user-action',
        'Saving needs the learner to ask for it: call save from a click, or use the button in the frame.');
      const status = await readStatus(base, version, env.fetcher);
      if (status.entry?.state !== 'hosted' || status.entry.withdrawn)
        throw new Refused('not-hosted', 'This version is not hosted, so it cannot be saved or repaired.', status);
      const persisted = await env.storage?.persist?.().catch(() => false) ?? false;
      const response = await fetchFile(new URL(MANIFEST, base).href, {fetcher: env.fetcher});
      const manifestBytes = await response.arrayBuffer();
      const manifest = readManifest(manifestBytes, version);
      const cache = await open();
      await cache.put(consentKey(base), new Response('{}', {headers: {'content-type': 'application/json'}}));
      const result = await save({base, manifestBytes, manifest, cache, fetcher: env.fetcher, progress});
      return {...result, persisted, resumed: !asked};
    },
    async verify() {
      const {saved, manifest} = await state();
      if (!manifest) return {saved: 'none'};
      return {saved, ...await verify(base, manifest, await open())};
    },
    // Remove this version's files, or another version's ({version}), on the
    // learner's request. The keep setting stays as it is.
    async remove({version: v} = {}) {
      if (!env.activated()) throw new Refused('needs-user-action', 'Removing saved files needs the learner to ask for it.');
      const target = v === undefined || v === version ? name : other(v).cache;
      return {removed: await env.caches.delete(target)};
    },
    // Turn keeping as you go on or off for every version of this runtime.
    async keep({on} = {}) {
      if (typeof on !== 'boolean') throw new Refused('bad-request', 'keep needs on: true or false.');
      const cache = await env.caches.open(SETTINGS);
      await cache.put(keepKey(base), new Response(JSON.stringify({on}), {headers: {'content-type': 'application/json'}}));
      return {keep: on};
    },
    // Start the runtime in this frame. Files this version's cache holds,
    // kept or saved, start only if the site, when it can be read, has not
    // withdrawn this version for a rights reason, and only if the start
    // modules it holds match the manifest.
    async start() {
      if (running) return {version, restored: running.restored, already: true};
      const {saved, kept, manifest, cache} = await state();
      let judged = null, checked = null;
      if (manifest) {
        judged = judge((await readStatus(base, version, env.fetcher)).entry);
        if (!judged.start) throw new Refused('withdrawn', judged.notice || 'This version was withdrawn.', judged);
        const started = Date.now();
        const bad = await damagedModules(base, manifest, cache);
        if (bad.length) throw new Refused('damaged',
          'The saved copy is damaged: ' + bad.join(', ') + '. Save again to repair it.', {damaged: bad});
        checked = {modules: START_MODULES.length, ms: Date.now() - started};
      }
      const runtime = await env.importRuntime();
      const owner = new AbortController();
      let failure = null, admitted = false;
      const fail = (e) => admitted ? void crash(e) : void (failure = String(e?.message || e));
      const {vm, guest, restored} = await runtime.launch(owner.signal, fail);
      let reject;
      const ended = new Promise((_, no) => { reject = no; });
      ended.catch(() => {});
      running = {vm, guest, restored, owner, ended, reject};
      admitted = true;
      return {version, restored, saved, kept, status: judged, checked, fallback: failure};
    },
    // Run a shell script in the guest. One at a time. A crash ends it.
    run({script, input = ''}) {
      if (!running) return Promise.reject(new Refused('not-started', 'Start the runtime first.'));
      const current = running;
      const {guest, ended} = current;
      // A crash stops the guest, which ends the run with "Stopped": give the
      // crash's own reason instead.
      const one = () => guest.run(String(script), String(input)).catch(async (error) => {
        if (current.crashing) await ended;
        throw error;
      });
      const job = queue.then(() => Promise.race([one(), ended]));
      queue = job.catch(() => {});
      return job;
    },
    async stop() {
      if (!running) return {stopped: false};
      const {guest, owner} = running;
      running = null;
      owner.abort();
      await guest.close().catch(() => {});
      return {stopped: true};
    },
    async estimate() {
      const {usage, quota} = await env.storage.estimate();
      return {usage, quota, persisted: await env.storage.persisted?.().catch(() => null) ?? null};
    },
  };
}

// Serve the commands on a MessagePort: {id, cmd, args} in, {id, ok, result}
// or {id, ok: false, code, error} out, and {id, progress: [done, total]}.
// Events have no id: {event: 'crash', code, error, detail}.
export function serve(port, handlers) {
  port.onmessage = async ({data}) => {
    const {id, cmd, args} = data || {};
    if (!Object.hasOwn(handlers, cmd)) return port.postMessage({id, ok: false, code: 'unknown', error: 'Unknown command'});
    try {
      const result = await handlers[cmd](args || {}, (done, total) => port.postMessage({id, progress: [done, total]}));
      port.postMessage({id, ok: true, result});
    } catch (error) {
      port.postMessage({id, ok: false, code: error?.code || 'failed', error: String(error?.message || error),
        detail: error?.detail ?? null});
    }
  };
}

// Wait until the worker controls this page, so that the start's own
// requests go through it and are kept. On a first visit the worker takes
// control when it activates. Give up after a few seconds: the start then
// works from the network, and the next visit keeps.
export function controlled(container, ms = 4000) {
  if (container.controller) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    container.addEventListener('controllerchange', () => { clearTimeout(timer); resolve(true); }, {once: true});
  });
}

function page() {
  const base = new URL('./', import.meta.url).href;
  const version = new URL(base).pathname.split('/').at(-2);
  const runtimeName = new URL(base).pathname.split('/').at(-3);
  const ready = navigator.serviceWorker.register('sw.js', {scope: './'}).then(() => navigator.serviceWorker.ready);
  const ports = new Set();
  const missing = [];
  navigator.serviceWorker.addEventListener('message', ({data}) => {
    if (data?.type === 'runtime-missing' && typeof data.path === 'string' && !missing.includes(data.path))
      missing.push(data.path);
  });
  const handlers = commands({
    base, version, runtime: runtimeName, caches, storage: navigator.storage, fetcher: (...a) => fetch(...a),
    activated: () => navigator.userActivation ? navigator.userActivation.isActive : false,
    emit: (event) => { for (const port of ports) port.postMessage(event); },
    missing: () => missing.slice(),
    online: () => navigator.onLine,
    settle: () => new Promise((resolve) => setTimeout(resolve, 500)),
    importRuntime: async () => {
      await ready;
      await controlled(navigator.serviceWorker);
      return import(new URL('runtime.mjs', base).href);
    },
  });
  const button = document.getElementById('save');
  const state = document.getElementById('state');
  const show = (text) => { state.textContent = text; };
  handlers.hello().then(({saved}) => show(saved === 'complete' ? 'Saved for offline use.' :
    saved === 'partial' ? 'The saved copy is incomplete. Save again to finish it.' : 'Not saved for offline use.'));
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      await ready;
      const result = await handlers.save({}, (done, total) => show(`Saving: ${done} of ${total} files.`), true);
      show(result.complete ? 'Saved for offline use, and every file checked.' :
        result.code === 'quota' ? 'Saving stopped: not enough storage on this device.' :
        `Saving stopped: ${result.errorCount} files failed. Save again to repair the copy.`);
    } catch (error) {
      show(String(error?.message || error));
    } finally {
      button.disabled = false;
    }
  });
  addEventListener('message', (event) => {
    // Only the embedding page, or this page when it is not framed, may connect.
    if (event.origin !== location.origin || event.source !== parent || event.data?.type !== 'connect' ||
        !event.ports[0]) return;
    ports.add(event.ports[0]);
    serve(event.ports[0], handlers);
    event.ports[0].postMessage({id: 0, ok: true, result: {connected: true, version}});
  });
  if (parent !== window) parent.postMessage({type: 'runtime-frame-ready', version}, location.origin);
}

if (globalThis.document && globalThis.navigator?.serviceWorker) page();
