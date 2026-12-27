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
export const KINDS = ['runtime', 'notice', 'licence'];
const NOTICE_KINDS = ['notice', 'licence'];

// The same name as CACHE in sw.js: one cache per version folder.
export const cacheName = (base) => 'runtime ' + base;

const hex = (buffer) => Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, '0')).join('');
export const sha256 = async (buffer) => hex(await crypto.subtle.digest('SHA-256', buffer));

// Check the decoded bytes, never Content-Length: Pages compresses some files.
export async function matches(entry, buffer) {
  return buffer.byteLength === entry.size && await sha256(buffer) === entry.sha256;
}

// The manifest's bytes: {runtime, version, files: [{path, size, sha256,
// kind}], sets: {core: {title}, name: {title, files: [path]}}}. kind is the
// inventory's: runtime, notice or licence. The worker keeps every notice and
// licence row before any other file. sets are the parts a learner can save
// (save rule 10): core is every file in no add-on; each add-on lists its
// files.
export function readManifest(bytes, version) {
  const m = JSON.parse(new TextDecoder().decode(bytes));
  if (!m || m.version !== version || !Array.isArray(m.files) || !m.files.length) throw Error('Unexpected offline manifest');
  const seen = new Set();
  for (const f of m.files) {
    if (!f || typeof f.path !== 'string' || !SAFE.test(f.path) || f.path === MANIFEST || seen.has(f.path) ||
        !Number.isSafeInteger(f.size) || f.size < 0 || !DIGEST.test(f.sha256) || !KINDS.includes(f.kind))
      throw Error('Unexpected offline manifest row');
    seen.add(f.path);
  }
  const kinds = new Map(m.files.map((f) => [f.path, f.kind]));
  if (m.sets !== undefined) {
    const names = m.sets && typeof m.sets === 'object' ? Object.keys(m.sets) : [];
    if (!names.includes('core') || m.sets.core.files !== undefined || !names.every((n) => /^[a-z][a-z0-9-]{0,31}$/.test(n) &&
        typeof m.sets[n]?.title === 'string' && (n === 'core' || (Array.isArray(m.sets[n].files) &&
        m.sets[n].files.every((p) => seen.has(p))))))
      throw Error('Unexpected offline manifest sets');
    // A set of files beside the runtime, for a folder in Linux, with the notices that go there too.
    for (const {to, notices, files} of Object.values(m.sets)) {
      const names = [...(files ?? []), ...(notices ?? [])].map((p) => p.split('/').at(-1));
      if (to === undefined ? notices !== undefined : !/^\/opt\/[a-z][a-z0-9-]{0,31}$/.test(to) || !files?.length ||
          !Array.isArray(notices) || !notices.length || !notices.every((p) => NOTICE_KINDS.includes(kinds.get(p))) ||
          !files.every((p) => kinds.get(p) === 'runtime') ||
          !names.every((n) => /^[\w.+-]+$/.test(n)) || new Set(names).size !== names.length)
        throw Error('Unexpected offline manifest sets');
    }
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

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// How long a download may go without a byte before it is tried again, and
// how long it may go without one in all, over its tries. A file that keeps
// moving is never cut off, however slow it is.
export const STALL_MS = 15000, QUIET_MS = 60000;
// The answers worth another try: the server may be busy or being changed.
const AGAIN = [408, 429, 500, 502, 503, 504];

const isOffline = () => globalThis.navigator?.onLine === false;

// One try at a file: its answer and all its bytes. Fails after stallMs
// without a byte, before the answer or half way through the body.
async function attempt(url, init, fetcher, stallMs, moved) {
  const controller = new AbortController();
  let timer, stop;
  const stalled = new Promise((_, reject) => { stop = reject; });
  stalled.catch(() => {});
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      stop(Object.assign(Error('no data for ' + stallMs / 1000 + ' seconds'), {stalled: true}));
      controller.abort();
    }, stallMs);
  };
  alive();
  try {
    const response = await Promise.race([fetcher(url, {...init, signal: controller.signal}), stalled]);
    if (!response.ok) {
      response.body?.cancel().catch(() => {});
      return {response};
    }
    const parts = [];
    let size = 0;
    const reader = response.body?.getReader();
    while (reader) {
      alive();
      const {value, done} = await Promise.race([reader.read(), stalled]);
      if (done) break;
      parts.push(value);
      size += value.length;
      moved(size);
    }
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const part of parts) {
      bytes.set(part, at);
      at += part.length;
    }
    return {response, buffer: bytes.buffer};
  } finally {
    clearTimeout(timer);
  }
}

// A web page in place of another kind of file, as the sign-in page of a Wi-Fi
// network sends with status 200. The browser may keep it for ten minutes as
// if it were the file. As in sw.js.
export const wrongFile = (url, response) => !/(?:\/|\.html)$/.test(String(url).replace(/[?#].*/s, '')) &&
  /^text\/html\b/i.test(response.headers.get('content-type') ?? '');

// Fetch one file and read all of it. Tries again when the server is busy,
// the connection breaks or nothing arrives for stallMs, and backs off on a
// 429. Gives up after `tries`, after quietMs without a byte, or after a
// second try while the device says it is offline. A web page in place of the
// file gets one more try, past the browser's HTTP cache. Resolves to
// {response, buffer}. The failure says what the last try met: status,
// stalled, or neither when the network could not be reached.
export async function download(url, {fetcher = fetch, init = {}, sleep = wait, tries = 6, stallMs = STALL_MS,
  quietMs = QUIET_MS, onRetry, now = Date.now, offline = isOffline} = {}) {
  // Only bytes past the furthest point so far count as moving, so a file that
  // is cut off at the same place each time does not go on for ever.
  let last = now(), furthest = 0, wrong = 0;
  for (let n = 1; ; n++) {
    let got, error;
    try {
      // Another try goes past the browser's HTTP cache: Chrome makes it wait
      // for a stalled one there, and a cache may hold a cut-off file.
      got = await attempt(url, n > 1 && !init.cache ? {...init, cache: 'reload'} : init, fetcher, stallMs,
        (size) => { if (size > furthest) { furthest = size; last = now(); } });
    } catch (e) {
      error = e;
    }
    if (got?.buffer) {
      if (!wrongFile(url, got.response)) return got;
      wrong++;
      error = Error('another file came in its place');
      got = null;
    }
    const status = got?.response.status;
    if (n >= tries || wrong > 1 || now() - last >= quietMs || (status && !AGAIN.includes(status)) || (n > 1 && offline())) {
      throw Object.assign(Error(url + ' ' + (status ?? String(error?.message || error))),
        {status, stalled: error?.stalled === true, url});
    }
    onRetry?.(status ?? 'network');
    const after = Number(got?.response.headers.get('retry-after'));
    await sleep(status === 429 ? Math.min(Math.max(after > 0 ? after * 1000 : 0, 5000 * n), quietMs) :
      Math.min(500 * 2 ** (n - 1), 8000));
  }
}

// Fetch one file for the saved copy, from the network and not through the
// worker's cache.
export const fetchFile = (url, options = {}) =>
  download(url, {...options, init: {cache: 'no-store', redirect: 'error', headers: {[SAVE_HEADER]: '1'}}});

// Read status.json from the network, never a cache. It counts as
// unreachable when it cannot be read, or has not answered in full after
// limitMs: it must not hold up a start for ever.
export async function readStatus(base, version, fetcher = fetch, limitMs = STALL_MS) {
  const controller = new AbortController();
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => { resolve({reachable: false, late: true, entry: null}); controller.abort(); }, limitMs);
  });
  const read = async () => {
    try {
      const response = await fetcher(new URL(STATUS, base).href, {cache: 'no-store', headers: {[SAVE_HEADER]: '1'},
        signal: controller.signal});
      if (!response.ok) return {reachable: true, http: response.status, entry: null};
      const all = await response.json();
      return {reachable: true, entry: all?.versions?.[version] ?? null};
    } catch {
      return {reachable: false, entry: null};
    }
  };
  try {
    return await Promise.race([read(), late]);
  } finally {
    clearTimeout(timer);
  }
}

// Save every file the manifest lists into the version's cache, and the
// manifest with them. A file already saved is kept if it still verifies,
// so a repair fetches only what is missing or damaged. As the worker
// keeps (save rule 9): every notice and licence row first, then the
// manifest, then the rest, and nothing more if a notice could not be
// saved. So an interrupted save never holds a binary without its notices,
// and a cache that holds the manifest holds every notice.
export async function save({base, manifestBytes, manifest, cache, fetcher = fetch, sleep = wait,
  concurrency = 6, progress} = {}) {
  const files = manifest.files;
  const stats = {files: files.length, reused: 0, fetched: 0, replaced: 0, retries: 0, errors: []};
  let done = 0, quota = false;
  async function one(entry) {
    const url = new URL(entry.path, base).href;
    const old = await cache.match(url);
    if (old) {
      if (await matches(entry, await old.arrayBuffer())) return void stats.reused++;
      stats.replaced++;
    }
    const {response, buffer} = await fetchFile(url, {fetcher, sleep, onRetry: () => stats.retries++});
    if (!await matches(entry, buffer)) throw Error('Checksum mismatch ' + entry.path);
    await cache.put(url, new Response(buffer, {headers: {
      'content-type': response.headers.get('content-type') || 'application/octet-stream',
      'x-sha256': entry.sha256}}));
    stats.fetched++;
  }
  const failed = (error) => {
    // The device is full: stop at the first quota error, not after every file.
    if (error?.name === 'QuotaExceededError') quota = true;
    stats.errors.push(String(error?.message || error));
  };
  async function each(list) {
    let next = 0;
    async function lane() {
      while (next < list.length && !quota) {
        const entry = list[next++];
        await one(entry).catch(failed);
        progress?.(++done, files.length);
      }
    }
    await Promise.all(Array.from({length: Math.min(concurrency, list.length)}, lane));
  }
  await each(files.filter((f) => NOTICE_KINDS.includes(f.kind)));
  if (!stats.errors.length) {
    await cache.put(new URL(MANIFEST, base).href,
      new Response(manifestBytes, {headers: {'content-type': 'application/json'}})).catch(failed);
  }
  if (!stats.errors.length) await each(files.filter((f) => !NOTICE_KINDS.includes(f.kind)));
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
export const START_MODULES = ['runtime.mjs', 'loader.mjs', 'profile-data.mjs', 'session.mjs', 'guest.mjs', 'ping.mjs',
  'console.mjs', 'console.c'];
// Of these, the ones that a start can do without: only typed input uses them.
const LATER = ['console.mjs', 'console.c'];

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

// The add-on sets of a manifest: [name, {title, files}], core left out.
const addons = (manifest) => Object.entries(manifest.sets ?? {}).filter(([name]) => name !== 'core');

// The rows a save of these sets holds: core, which is every file in no
// add-on, and the named add-ons. names: 'all', or a list of add-on names.
export function chosen(manifest, names) {
  if (names === 'all' || !manifest.sets) return manifest.files;
  const listed = new Set(addons(manifest).flatMap(([, set]) => set.files));
  const want = new Set(addons(manifest).filter(([name]) => names.includes(name)).flatMap(([, set]) => set.files));
  return manifest.files.filter((f) => !listed.has(f.path) || want.has(f.path));
}

// Each set's size, and what the cache holds of it: {name: {title, files,
// bytes, kept: {files, bytes}, saved}}. saved: every file of the set is there.
export async function setsHeld(base, manifest, cache) {
  const have = new Set(cache ? (await cache.keys()).map((r) => r.url) : []);
  const rows = new Map(manifest.files.map((f) => [f.path, f]));
  const sets = manifest.sets ?? {core: {title: 'Everything'}};
  const out = {};
  for (const [name, set] of Object.entries(sets)) {
    const files = name === 'core' ? chosen(manifest, []) : set.files.map((p) => rows.get(p));
    const kept = files.filter((f) => have.has(new URL(f.path, base).href));
    const sum = (list) => list.reduce((n, f) => n + f.size, 0);
    out[name] = {title: set.title, files: files.length, bytes: sum(files),
      kept: {files: kept.length, bytes: sum(kept)}, saved: kept.length === files.length};
  }
  return out;
}

// The add-on that holds a path, for a plain message: the first that lists it.
export function setOf(manifest, path) {
  const hit = addons(manifest).find(([, set]) => set.files.includes(path));
  return hit ? {set: hit[0], title: hit[1].title} : null;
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

// What this frame can do beyond the first version's commands. A page uses a
// command only when its name is here:
// - console: type into a running program (open, type, more, end, close, check);
// - interrupt: Ctrl+C (interrupt, and run with interrupt: true);
// - network: the event {event: 'network', state, path} while files do not come;
// - add: put an add-on of files beside the runtime into Linux (add).
export const FEATURES = Object.freeze(['console', 'interrupt', 'network', 'add']);

// Plain words for a runtime that stopped by itself after it started.
// missing: the files the worker could not get, because the network failed.
export function crashed(error, missing = [], online = true, where = () => null) {
  const cause = String(error?.message || error);
  const set = missing.map(where).find(Boolean);
  if (set) {
    return {code: 'offline-missing', detail: {missing: missing.slice(0, 20), set: set.set, cause},
      error: 'Linux stopped. This needs the add-on "' + set.title + '". It is not saved on this device, and the ' +
        'network could not be reached. Connect to the internet, or save that add-on for offline use while you are ' +
        'online. Then start Linux again.'};
  }
  if (missing.length || !online) {
    const which = missing.length ? ' (' + missing.slice(0, 3).join(', ') + ')' : '';
    return {code: 'offline-missing', detail: {missing: missing.slice(0, 20), cause},
      error: 'Linux stopped. It needs a file that is not on this device' + which +
        ', and the network could not be reached. Connect to the internet, then start Linux again.'};
  }
  // The loader's own mark: a file did not come, although it was tried again.
  if (error?.network === true) {
    return {code: 'network', detail: {missing: [error.path], cause},
      error: 'Linux stopped. The network did not deliver a file that it needs (' + error.path + '). Check your ' +
        'connection, then start Linux again.'};
  }
  return {code: 'crash', detail: {cause}, error: 'Linux stopped unexpectedly (' + cause + '). Start Linux again.'};
}

// How long nothing must run before the worker keeps what it holds.
export const CALM_MS = 3000;

// How long a start with kept or saved files waits for status.json.
export const STATUS_MS = 4000;

class Refused extends Error {
  constructor(code, message, detail) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

const BLOCKED = 'This browser does not let this page keep files. Linux works, but it needs the network each time. ' +
  'To save it, allow site data for this site, or leave the private window, then reload the page.';

// The frame's commands. env: {base, version, runtime, caches, fetcher,
// activated, importRuntime, importConsole, worker, storage, emit, missing,
// online, settle}. worker() says whether the worker that keeps files is there.
// activated() says whether the learner just acted. emit(event) sends an
// event to every connected port. missing() lists the files the worker could
// not get. settle() waits for late worker messages.
export function commands(env) {
  const {base, version} = env;
  const name = cacheName(base);
  const open = () => env.caches.open(name);
  let running = null, starting = null, queue = Promise.resolve(), busy = 0, still;
  // Tell the worker when nothing starts or runs, so that the notices of a
  // first visit do not compete with the first build. ms: a page often builds
  // just after a start, and runs just after a build.
  function calm(ms = CALM_MS) {
    clearTimeout(still);
    if (busy) return;
    still = setTimeout(() => env.calm?.(), ms);
    still.unref?.();
  }
  async function under(work) {
    busy++;
    clearTimeout(still);
    try {
      return await work();
    } finally {
      busy--;
      calm();
    }
  }
  // Linux needs no storage. A browser may have none for this page, or block
  // it, as with cookies off or in some private windows. Then nothing is kept,
  // and a start goes on from the network.
  const names = async () => { try { return await env.caches.keys(); } catch { return null; } };
  const blocked = async () => await names() === null;
  async function needStorage() {
    if (await blocked()) throw new Refused('storage-blocked', BLOCKED);
  }
  const exists = async (cache = name) => (await names() ?? []).includes(cache);
  const settings = async () => (await exists(SETTINGS)) ? env.caches.open(SETTINGS) : null;
  async function keeping() {
    if (await blocked()) return false;
    const hit = await (await settings())?.match(keepKey(base));
    return !hit || (await hit.json().catch(() => ({}))).on !== false;
  }
  // saved: none until the learner asks for a save; then partial until every
  // file is present, then complete. kept: what this version's cache holds,
  // from visits and saves alike. A copy kept from visits is never "saved".
  async function state() {
    if (!await exists()) return {saved: 'none', kept: {files: 0, bytes: 0}, chosen: null};
    const cache = await open();
    const manifest = await savedManifest(base, version, cache);
    const consent = await cache.match(consentKey(base));
    // A mark that does not say what was chosen stands for core alone: what is
    // not known to be chosen is not downloaded.
    const noted = consent ? (await consent.json().catch(() => null))?.sets : null;
    const sets = !consent ? null : noted === 'all' ? 'all' : Array.isArray(noted) ? noted : [];
    // A save that was cut off before every notice was here has no manifest
    // yet. The learner did ask for it, so it can be resumed.
    if (!manifest) return {saved: consent ? 'partial' : 'none', kept: {files: 0, bytes: 0}, cache, chosen: sets};
    const kept = await held(base, manifest, cache);
    if (!consent) return {saved: 'none', kept, manifest, cache, chosen: null};
    const want = chosen(manifest, sets);
    const done = (await held(base, {files: want}, cache)).files === want.length;
    return {saved: done ? 'complete' : 'partial', kept, manifest, cache, chosen: sets};
  }
  // The sets a save asks for: every file when none are named, else core
  // and the named add-ons, joined with those asked for before.
  function merge(before, names, manifest) {
    if (names === undefined) return 'all';
    const known = addons(manifest).map(([name]) => name);
    if (!Array.isArray(names) || !names.every((n) => known.includes(n)))
      throw new Refused('bad-request', 'sets must name add-ons of this version: ' + known.join(', ') + '.');
    if (before === 'all') return 'all';
    return [...new Set([...(before ?? []), ...names])];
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
    const report = await explain(error);
    reject(new Refused(report.code, report.error, report.detail));
    env.emit?.({event: 'crash', ...report});
  }
  const isOff = (title) => new Refused('set-off', 'The add-on "' + title + '" is switched off at the moment. ' +
    'Linux and everything else still work.');
  // One file of the manifest, checked: from the cache, or else from the network.
  async function readFile(manifest, path, cache) {
    const entry = manifest.files.find((f) => f.path === path), url = new URL(path, base).href;
    const hit = await (await cache?.match(url))?.arrayBuffer();
    if (hit && await matches(entry, hit)) return new Uint8Array(hit);
    const {buffer} = await download(url, {fetcher: env.fetcher});
    if (!await matches(entry, buffer)) throw Error('Checksum mismatch ' + path);
    return new Uint8Array(buffer);
  }
  // Put a set of files beside the runtime into its folder in Linux.
  async function install(name, current) {
    const {manifest: own, cache} = await state();
    const manifest = own ?? await liveManifest();
    if (!manifest) throw new Refused('network', 'The network did not answer. Check your connection, then try again.');
    const set = addons(manifest).find(([n]) => n === name)?.[1];
    if (!set?.to) throw new Refused('bad-request', 'This version has no such add-on to put into Linux.');
    // A saved copy without a network goes on: its files are the learner's.
    const {entry} = await readStatus(base, version, env.fetcher, STATUS_MS);
    const judged = judge(entry);
    if (!judged.start) throw new Refused('withdrawn', judged.notice || 'This version was withdrawn.', judged);
    if (entry?.off?.includes(name)) throw isOff(set.title);
    const paths = [...set.notices, ...set.files];
    let all;
    try {
      all = await Promise.all(paths.map((path) => readFile(manifest, path, cache)));
    } catch (error) {
      throw new Refused('offline-missing', 'This needs the add-on "' + set.title + '", and its files did not arrive. ' +
        'Connect to the internet, or save that add-on for offline use while you are online. Then try again.',
        {set: name, cause: String(error?.message || error)});
    }
    if (running !== current) throw new Refused('not-started', 'Linux stopped. Start it again.');
    for (const [i, data] of all.entries()) await current.vm.create_file('addon-' + name + '-' + i, data);
    // The limit on the size of a file is for learners' programs. This script lifts it for itself.
    const script = 'ulimit -f unlimited && mkdir -p ' + set.to + ' && cd /mnt/host' + paths.map((path, i) =>
      ' && cp addon-' + name + '-' + i + ' ' + set.to + '/' + path.split('/').at(-1)).join('') +
      ' && chmod 755 ' + set.to + '/* && rm -f addon-' + name + '-*';
    const {status, err} = await inTurn(script, '', {}, current);
    if (status !== 0) throw Error('The add-on did not get into Linux: ' + err);
    return {set: name, folder: set.to, files: paths.length, bytes: all.reduce((n, b) => n + b.length, 0)};
  }
  // This version's manifest from the network, or null.
  async function liveManifest() {
    const read = await fetchFile(new URL(MANIFEST, base).href, {fetcher: env.fetcher, tries: 2}).catch(() => null);
    return read ? readManifest(read.buffer, version) : null;
  }
  // status.json was too slow for the start. Go on asking, and stop Linux if
  // the answer is that this version was withdrawn for a rights reason.
  async function lateStatus(current) {
    const {entry} = await readStatus(base, version, env.fetcher, QUIET_MS);
    const judged = judge(entry);
    if (running === current && !judged.start) await crash(new Refused('withdrawn',
      judged.notice || 'This version was withdrawn.', judged));
  }
  // Run a script when the one before it has ended. signals: see guest.mjs.
  // reach: whether an interrupt goes to this script, and not to the program
  // that is open on a terminal.
  function inTurn(script, input, {signals = false, reach = signals} = {}, current = running) {
    // A command of a Linux that has just stopped by itself gets that reason.
    if (current?.crashing) return current.ended;
    if (!current || running !== current) return Promise.reject(new Refused('not-started', 'Start the runtime first.'));
    const {guest, ended} = current;
    // A crash stops the guest, which ends the run with "Stopped": give the
    // crash's own reason instead.
    const one = async () => {
      current.reach = reach;
      try {
        return await guest.run(script, input, {signals});
      } catch (error) {
        if (current.crashing) await ended;
        throw error;
      } finally {
        current.reach = false;
      }
    };
    const job = under(() => queue.then(() => Promise.race([one(), ended])));
    queue = job.catch(() => {});
    return job;
  }
  // Typed input (console.mjs): one learner program on a terminal. Its commands
  // take turns with run(), and end with a crash as a run does.
  async function terminal(name, args = {}) {
    if (!running) throw new Refused('not-started', 'Start the runtime first.');
    const current = running;
    current.console ??= env.importConsole({source: !current.restored}).then(({createConsole, source}) => createConsole({source,
      guest: {run: (script, input, options) => inTurn(script, input, options, current)},
      // The snapshot holds the guest part built. After a normal boot, which has
      // no TinyCC, GCC builds it at the first program.
      built: current.restored,
      compile: (from, to) => 'gcc -std=gnu17 -O1 -o ' + to + ' ' + from}));
    current.console.catch(() => { current.console = null; });
    const answer = await (await current.console)[name](args);
    if (name !== 'check') current.program = answer.state === 'wait' || answer.state === 'run';
    return answer;
  }
  // The plain-words report for a failure, once the worker's message about a
  // missing file has had a moment (env.settle) to arrive.
  async function explain(error) {
    if (error instanceof Refused) return {code: error.code, error: error.message, detail: error.detail};
    await env.settle?.();
    const {manifest} = await state().catch(() => ({}));
    const where = (path) => manifest ? setOf(manifest, path) : null;
    return crashed(error, env.missing?.() ?? [], env.online?.() ?? true, where);
  }
  // One start. signal ends it: nothing of it stays, and it tells the page nothing more.
  async function begin(owner) {
    const {signal} = owner;
    if (running) return {version, restored: running.restored, already: true};
    const {saved, kept, manifest: own, cache} = await state();
    let judged = null, checked = null, late = false;
    if (cache && (await cache.keys()).length) {
      const read = await readStatus(base, version, env.fetcher, STATUS_MS);
      judged = judge(read.entry);
      if (!judged.start) throw new Refused('withdrawn', judged.notice || 'This version was withdrawn.', judged);
      late = read.late === true;
      const started = Date.now();
      // A cache without its manifest is checked against the site's.
      const manifest = own ?? await liveManifest();
      if (!manifest) throw new Refused('damaged', 'The kept files of this version have no offline manifest, so ' +
        'they cannot be checked. Connect to the internet, or remove them.', {damaged: [MANIFEST]});
      const bad = await damagedModules(base, manifest, cache);
      if (bad.length) throw new Refused('damaged',
        'The saved copy is damaged: ' + bad.join(', ') + '. Save again to repair it.', {damaged: bad});
      checked = {modules: START_MODULES.length, ms: Date.now() - started};
    }
    const runtime = await env.importRuntime();
    signal.throwIfAborted();
    let failure = null, admitted = false;
    const fail = (e) => admitted ? void crash(e) : void (failure = String(e?.message || e));
    let launched;
    try {
      launched = await runtime.launch(signal, fail,
        {network: (state) => signal.aborted || env.emit?.({event: 'network', ...state})});
    } catch (error) {
      signal.throwIfAborted();
      // A file missing while Linux starts, as offline when a normal boot
      // needs a file that was not kept or saved: the same plain words and
      // event as a crash after the start.
      const report = await explain(error);
      if (!['offline-missing', 'network'].includes(report.code)) throw error;
      env.emit?.({event: 'crash', ...report});
      throw new Refused(report.code, report.error, report.detail);
    }
    const {vm, guest, restored} = launched;
    if (signal.aborted) {
      await guest.close().catch(() => {});
      signal.throwIfAborted();
    }
    let reject;
    const ended = new Promise((_, no) => { reject = no; });
    ended.catch(() => {});
    running = {vm, guest, restored, owner, ended, reject};
    admitted = true;
    if (late) lateStatus(running);
    // Whether the files of this visit are kept: `blocked` when the browser
    // has no storage or no worker for this page, `off` when the learner said so.
    const files = await blocked() || await env.worker?.() === false ? 'blocked' : await keeping() ? 'on' : 'off';
    return {version, restored, saved, kept, keeping: files, status: judged, checked, fallback: failure};
  }
  return {
    async hello() {
      const {saved, kept, manifest, cache} = await state();
      const sets = manifest ? Object.fromEntries(Object.entries(await setsHeld(base, manifest, cache))
        .map(([name, set]) => [name, set.saved])) : {};
      return {runtime: env.runtime, version, base, saved, kept, keep: await keeping(), tinycc, sets,
        storage: await blocked() ? 'blocked' : 'ok', features: [...FEATURES]};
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
      const {saved, kept, manifest: own, cache, chosen: asked} = await state();
      const manifest = own ?? await liveManifest();
      const total = manifest ? totals(manifest) : null;
      const sets = manifest ? await setsHeld(base, manifest, cache) : null;
      const others = [];
      for (const cache of await names() ?? []) {
        if (!cache.startsWith('runtime ') || cache === name || cache === SETTINGS) continue;
        const folder = cache.slice('runtime '.length);
        const v = new URL(folder).pathname.split('/').at(-2);
        const opened = await env.caches.open(cache);
        const theirs = await savedManifest(folder, v, opened).catch(() => null);
        const row = theirs ? await held(folder, theirs, opened) : {files: (await opened.keys()).length, bytes: null};
        others.push({version: v, base: folder, ...row});
      }
      return {version, saved, kept, total, keep: await keeping(), sets, chosen: asked, others};
    },
    // Save, update to this version, or repair. Only on the learner's
    // request, and never for a version the site does not host. sets: the
    // add-ons to save with core; every file when left out. resume: true
    // carries on a save the learner asked for earlier, without a new request.
    // It saves what was chosen then and no more, whatever the learner clicks
    // while it waits: only a call without resume can choose more.
    async save({sets: names, resume = false} = {}, progress, user = false) {
      await needStorage();
      const asked = !resume && (user || env.activated());
      const allow = (now) => {
        if (!asked && !(resume && names === undefined && now.saved !== 'none')) throw new Refused('needs-user-action',
          'Saving needs the learner to ask for it: call save from a click, or use the button in the frame.');
      };
      allow(await state());
      const status = await readStatus(base, version, env.fetcher);
      if (!status.reachable) throw new Refused('network', 'Nothing was saved: the network did not answer. ' +
        'Check your connection, then try again.', status);
      if (status.entry?.state !== 'hosted' || status.entry.withdrawn)
        throw new Refused('not-hosted', 'This version is not hosted, so it cannot be saved or repaired.', status);
      const persisted = await env.storage?.persist?.().catch(() => false) ?? false;
      const {buffer: manifestBytes} = await fetchFile(new URL(MANIFEST, base).href, {fetcher: env.fetcher});
      const manifest = readManifest(manifestBytes, version);
      // What is chosen now: the network may have taken long, and another tab
      // may have chosen more, or removed the saved copy.
      const before = await state();
      allow(before);
      let sets = asked ? merge(before.chosen, names, manifest) : before.chosen;
      // A set that the site has switched off has no files there. Saving everything leaves it out.
      const off = addons(manifest).filter(([n]) => status.entry.off?.includes(n));
      const named = off.find(([n]) => names?.includes(n));
      if (named) throw isOff(named[1].title);
      if (off.length) sets = (sets === 'all' ? addons(manifest).map(([n]) => n) : sets).filter((n) => !off.some(([o]) => o === n));
      const cache = await open();
      if (asked) await cache.put(consentKey(base), new Response(JSON.stringify({sets}),
        {headers: {'content-type': 'application/json'}}));
      const result = await save({base, manifestBytes, manifest: {...manifest, files: chosen(manifest, sets)}, cache,
        fetcher: env.fetcher, progress});
      return {...result, persisted, resumed: !asked, sets};
    },
    // Check every file of the saved sets, or, with no save, every kept file.
    async verify() {
      const {saved, manifest, cache, chosen: sets} = await state();
      if (!manifest) return {saved};
      const have = new Set((await cache.keys()).map((r) => r.url));
      const files = sets ? chosen(manifest, sets) : manifest.files.filter((f) => have.has(new URL(f.path, base).href));
      return {saved, ...await verify(base, {files}, cache)};
    },
    // Remove this version's files, or another version's ({version}), on the
    // learner's request. The keep setting stays as it is.
    async remove({version: v} = {}) {
      if (!env.activated()) throw new Refused('needs-user-action', 'Removing saved files needs the learner to ask for it.');
      await needStorage();
      const target = v === undefined || v === version ? name : other(v).cache;
      return {removed: await env.caches.delete(target)};
    },
    // Turn keeping as you go on or off for every version of this runtime,
    // on the learner's request: the setting is the learner's answer.
    async keep({on} = {}) {
      if (typeof on !== 'boolean') throw new Refused('bad-request', 'keep needs on: true or false.');
      if (!env.activated()) throw new Refused('needs-user-action',
        'Changing the keep setting needs the learner to ask for it: call keep from a click.');
      await needStorage();
      const cache = await env.caches.open(SETTINGS);
      await cache.put(keepKey(base), new Response(JSON.stringify({on}), {headers: {'content-type': 'application/json'}}));
      return {keep: on};
    },
    // Start the runtime in this frame. Files this version's cache holds,
    // kept or saved, start only if the site, when it can be read, has not
    // withdrawn this version for a rights reason, and only if the start
    // modules it holds match the manifest. Any file in the cache counts,
    // with or without a manifest beside it.
    // stop() ends a start too: it then fails with the code `stopped`.
    start() {
      if (starting) return starting.done;
      const mine = starting = {owner: new AbortController()};
      const stopped = new Promise((_, no) => mine.owner.signal.addEventListener('abort',
        () => no(new Refused('stopped', 'The start of Linux was stopped.')), {once: true}));
      stopped.catch(() => {});
      return mine.done = under(() => Promise.race([begin(mine.owner), stopped])).finally(() => {
        if (starting === mine) starting = null;
      });
    },
    // Run a shell script in the guest. One at a time. A crash ends it.
    // interrupt: true lets Ctrl+C reach a program that handles it.
    run: ({script, input = '', interrupt = false}) =>
      inTurn(String(script), String(input), {signals: interrupt === true, reach: true}),
    // Put an add-on of files beside the runtime into Linux: {set}. Once for each start of Linux: a second
    // call gets the first one's reply. hello().features has `add`.
    add({set} = {}) {
      if (!running) return Promise.reject(new Refused('not-started', 'Start the runtime first.'));
      const current = running, added = current.added ??= new Map();
      if (!added.has(set)) {
        const job = under(() => install(set, current));
        added.set(set, job);
        job.catch(() => added.delete(set));
      }
      return added.get(set);
    },
    // Ctrl+C. Linux and its files stay. It goes to the script or the check
    // that is running, which then ends its own command, or else to the
    // program that is open on the terminal. A script that does not end is
    // killed after two seconds, unless force is false; a program on the
    // terminal is left to go on, and `close` stops it.
    async interrupt({force = true} = {}) {
      const current = running;
      if (current?.reach) return current.guest.interrupt({force: force !== false});
      if (!current?.program) return {interrupted: false, ended: true};
      const answer = await terminal('interrupt');
      return {interrupted: answer.state !== 'gone', ended: !current.program, answer};
    },
    // Start a built program on a terminal: {directory, program, seconds}.
    // seconds counts only the time the program runs, not the time it waits for
    // input. Each reply is {state, status, ms, out}: state is wait, run, exit,
    // time, output, stop or gone (console.c says what each means).
    open: (args) => terminal('open', args),
    // Type one line and Enter: {line}.
    type: (args) => terminal('type', args),
    // Hear more from a program whose last state was run.
    more: (args) => terminal('more', args),
    // End the input, as Ctrl+D does on a terminal.
    end: (args) => terminal('end', args),
    // Stop the program. Linux stays.
    close: () => terminal('close'),
    // Run a built program on input sets: {directory, program, seconds, sets:
    // [{lines, end}]}. The reply has one result for each set.
    check: (args) => terminal('check', args),
    async stop() {
      if (starting && !running) {
        starting.owner.abort();
        starting = null;
        return {stopped: true};
      }
      if (!running) return {stopped: false};
      const {guest, owner} = running;
      running = null;
      owner.abort();
      await guest.close().catch(() => {});
      return {stopped: true};
    },
    async estimate() {
      const {usage, quota} = await (async () => env.storage.estimate())().catch(() => {
        throw new Refused('storage-blocked', BLOCKED);
      });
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

// Register the worker, but let a start go on without it: a worker file that
// fails or never arrives must not stop Linux. The next visit keeps.
export async function workerReady(container, {sleep = wait, ms = 10000, tries = 3} = {}) {
  const register = async () => {
    for (let n = 1; ; n++) {
      try {
        await container.register('sw.js', {scope: './'});
        await container.ready;
        return true;
      } catch (error) {
        // A browser that does not allow a worker says so each time.
        if (n >= tries || error?.name === 'SecurityError') return false;
        await sleep(500 * n);
      }
    }
  };
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, ms, false); });
  return Promise.race([register(), late]).finally(() => clearTimeout(timer));
}

// Fetch every start module with time limits and retries, then import the
// first. A browser gives an import neither, and a module that failed once
// may fail again until the page is reloaded. The import takes the bytes from
// the worker's cache or the browser's, so each file must be the right kind
// first. If the import fails all the same, every file is fetched again, past
// the browser's cache, for one more. loadMs is for the import itself.
export async function loadRuntime(base, {fetcher = fetch, load = (url) => import(url), loadMs = 30000, ...options} = {}) {
  let timer;
  const round = async (init) => {
    const get = (name) => download(new URL(name, base).href, {fetcher, init, ...options});
    // Asked for now, so that the worker keeps them, but not waited for.
    for (const name of LATER) get(name).catch(() => {});
    await Promise.all(START_MODULES.filter((name) => !LATER.includes(name)).map(get));
    clearTimeout(timer);
    return await Promise.race([load(new URL('runtime.mjs', base).href).catch((error) => { throw Object.assign(Error(
      String(error?.message || error)), {load: true}); }),
      new Promise((_, reject) => { timer = setTimeout(reject, loadMs, Error('runtime.mjs did not load')); })]);
  };
  try {
    return await round({}).catch((error) => {
      if (!error.load) throw error;
      return round({cache: 'reload'});
    });
  } catch (error) {
    const missing = START_MODULES.filter((name) => String(error?.url).endsWith('/' + name));
    if ((options.offline ?? isOffline)()) throw new Refused('offline-missing', 'Linux could not be loaded. It needs a ' +
      'file that is not on this device, and the network could not be reached. Connect to the internet, then reload ' +
      'the page.', {missing, cause: String(error?.message || error)});
    throw new Refused('network', 'Linux could not be loaded: the network did not deliver one of its files. ' +
      'Check your connection, then reload the page.', {missing, cause: String(error?.message || error)});
  } finally {
    clearTimeout(timer);
  }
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

// The files the worker reported missing in the last while. A file may come
// on a later try, so an old report says nothing about a failure now.
export function missingFiles(now = Date.now, ms = 30000) {
  const seen = new Map();
  return {add: (path) => { seen.delete(path); seen.set(path, now()); },
    list: () => [...seen].filter(([, at]) => now() - at <= ms).map(([path]) => path)};
}

function page() {
  const base = new URL('./', import.meta.url).href;
  const version = new URL(base).pathname.split('/').at(-2);
  const runtimeName = new URL(base).pathname.split('/').at(-3);
  // Reading either may throw when the browser blocks storage for this page.
  const allowed = (read) => { try { return read() ?? null; } catch { return null; } };
  const container = allowed(() => navigator.serviceWorker);
  const ready = container ? workerReady(container) : Promise.resolve(false);
  const ports = new Set();
  const missing = missingFiles();
  container?.addEventListener('message', ({data}) => {
    if (data?.type === 'runtime-missing' && typeof data.path === 'string') missing.add(data.path);
  });
  const calm = () => container?.controller?.postMessage({type: 'runtime-calm'});
  addEventListener('pagehide', calm);
  const handlers = commands({
    base, version, runtime: runtimeName,
    // Without a worker, a kept file would never be used.
    caches: container && allowed(() => caches), storage: allowed(() => navigator.storage),
    worker: () => ready, fetcher: (...a) => fetch(...a),
    activated: () => navigator.userActivation ? navigator.userActivation.isActive : false,
    emit: (event) => { for (const port of ports) port.postMessage(event); },
    missing: () => missing.list(),
    online: () => navigator.onLine,
    calm,
    settle: () => new Promise((resolve) => setTimeout(resolve, 500)),
    importRuntime: async () => {
      if (await ready) await controlled(container);
      return loadRuntime(base);
    },
    // source: whether the guest part must be built, and so its text is needed.
    // An import has no time limit and no second try, so a download comes first.
    importConsole: async ({source}) => {
      const [text] = await Promise.all([source ? download(new URL('console.c', base).href) : null,
        download(new URL('console.mjs', base).href)]);
      const {createConsole} = await import(new URL('console.mjs', base).href);
      return {createConsole, source: text && new TextDecoder().decode(text.buffer)};
    },
  });
  const button = document.getElementById('save');
  const state = document.getElementById('state');
  const show = (text) => { state.textContent = text; };
  handlers.hello().then(({saved, storage}) => show(storage === 'blocked' ? BLOCKED : saved === 'complete' ? 'Saved for offline use.' :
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

if (globalThis.document) page();
