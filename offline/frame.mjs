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

// The manifest's bytes: {runtime, version, files: [{path, size, sha256}]}.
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
  let next = 0, done = 0;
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
    while (next < files.length) {
      const entry = files[next++];
      try {
        await one(entry);
      } catch (error) {
        stats.errors.push(String(error?.message || error));
      }
      progress?.(++done, files.length);
    }
  }
  await Promise.all(Array.from({length: Math.min(concurrency, files.length)}, lane));
  return {...stats, complete: stats.errors.length === 0, errors: stats.errors.slice(0, 10),
    errorCount: stats.errors.length};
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

// A quick check before a start: is every file there? All bytes are checked by
// save and verify; a start checks only the start modules' bytes.
export async function present(base, manifest, cache) {
  const have = new Set((await cache.keys()).map((r) => r.url));
  return manifest.files.every((f) => have.has(new URL(f.path, base).href));
}

class Refused extends Error {
  constructor(code, message, detail) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

// The frame's commands. env: {base, version, caches, fetcher, activated,
// importRuntime, storage}. activated() says whether the learner just acted.
export function commands(env) {
  const {base, version} = env;
  const name = cacheName(base);
  const open = () => env.caches.open(name);
  let running = null, queue = Promise.resolve();
  const exists = async () => (await env.caches.keys()).includes(name);
  async function saved() {
    if (!await exists()) return {saved: 'none'};
    const cache = await open();
    const manifest = await savedManifest(base, version, cache);
    if (!manifest) return {saved: 'none'};
    return {saved: await present(base, manifest, cache) ? 'complete' : 'partial', manifest, cache};
  }
  return {
    async hello() {
      const {saved: state} = await saved();
      return {runtime: env.runtime, version, base, saved: state};
    },
    status: () => readStatus(base, version, env.fetcher),
    // Save, update to this version, or repair. Only on the learner's
    // request, and never for a version the site does not host.
    async save(_args, progress, user = false) {
      if (!user && !env.activated()) throw new Refused('needs-user-action',
        'Saving needs the learner to ask for it: call save from a click, or use the button in the frame.');
      const status = await readStatus(base, version, env.fetcher);
      if (status.entry?.state !== 'hosted' || status.entry.withdrawn)
        throw new Refused('not-hosted', 'This version is not hosted, so it cannot be saved or repaired.', status);
      const persisted = await env.storage?.persist?.().catch(() => false) ?? false;
      const response = await fetchFile(new URL(MANIFEST, base).href, {fetcher: env.fetcher});
      const manifestBytes = await response.arrayBuffer();
      const manifest = readManifest(manifestBytes, version);
      const result = await save({base, manifestBytes, manifest, cache: await open(), fetcher: env.fetcher,
        progress});
      return {...result, persisted};
    },
    async verify() {
      const {saved: state, manifest} = await saved();
      if (state === 'none') return {saved: 'none'};
      return {saved: state, ...await verify(base, manifest, await open())};
    },
    async remove() {
      if (!env.activated()) throw new Refused('needs-user-action', 'Removing the saved copy needs the learner to ask for it.');
      return {removed: await env.caches.delete(name)};
    },
    // Start the runtime in this frame. A saved copy starts only if the site,
    // when it can be read, has not withdrawn this version for a rights reason.
    async start() {
      if (running) return {version, restored: running.restored, already: true};
      const {saved: state, manifest, cache} = await saved();
      let judged = null, checked = null;
      if (state !== 'none') {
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
      let failure = null;
      const {vm, guest, restored} = await runtime.launch(owner.signal, (e) => { failure = String(e?.message || e); });
      running = {vm, guest, restored, owner};
      return {version, restored, saved: state, status: judged, checked, fallback: failure};
    },
    // Run a shell script in the guest. One at a time.
    run({script, input = ''}) {
      if (!running) return Promise.reject(new Refused('not-started', 'Start the runtime first.'));
      const job = queue.then(() => running.guest.run(String(script), String(input)));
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

function page() {
  const base = new URL('./', import.meta.url).href;
  const version = new URL(base).pathname.split('/').at(-2);
  const runtimeName = new URL(base).pathname.split('/').at(-3);
  const ready = navigator.serviceWorker.register('sw.js', {scope: './'}).then(() => navigator.serviceWorker.ready);
  const handlers = commands({
    base, version, runtime: runtimeName, caches, storage: navigator.storage, fetcher: (...a) => fetch(...a),
    activated: () => navigator.userActivation ? navigator.userActivation.isActive : false,
    importRuntime: async () => {
      await ready;
      return import(new URL('runtime.mjs', base).href);
    },
  });
  const button = document.getElementById('save');
  const state = document.getElementById('state');
  const show = (text) => { state.textContent = text; };
  handlers.hello().then(({saved}) => show(saved === 'complete' ? 'Saved for offline use.' :
    saved === 'partial' ? 'The saved copy is incomplete. Save again to repair it.' : 'Not saved for offline use.'));
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      await ready;
      const result = await handlers.save({}, (done, total) => show(`Saving: ${done} of ${total} files.`), true);
      show(result.complete ? 'Saved for offline use, and every file checked.' :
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
    serve(event.ports[0], handlers);
    event.ports[0].postMessage({id: 0, ok: true, result: {connected: true, version}});
  });
  if (parent !== window) parent.postMessage({type: 'runtime-frame-ready', version}, location.origin);
}

if (globalThis.document && globalThis.navigator?.serviceWorker) page();
