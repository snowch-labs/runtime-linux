// SPDX-License-Identifier: MIT
// The runtime's service worker (runtime release contract, section 3,
// "Offline copies"). Its scope is the version folder it is served from.
//
// It answers a request in its scope from this version's cache when the
// cache holds that file. Otherwise it sends the request to the network,
// and keeps a copy of the answer when the decoded bytes have the size and
// SHA-256 that offline-manifest.json lists ("keep as you go", contract
// section 3, save rules 1 and 9). Before it keeps any other file of the
// version, it keeps every notice and licence row, each checked, and then
// the manifest; if one cannot be kept, it keeps nothing more of the version
// until it can. Those are the only files it fetches that a start did not.
// The manifest goes in last, here and in a save, so a cache that holds it
// holds every notice and licence file. Before it keeps a file, it checks
// that the cache it puts the file in holds the manifest. If not, as when
// the cache was removed while this worker lived, it starts again.
// The frame's own two files load before this worker controls the frame. It
// takes them from the browser's HTTP cache, and asks the network again, once,
// for one that the browser does not hand over. They are 39 kB together.
// The worker tries a script and its own downloads again when the network
// fails, stalls or is busy, because a browser does not do so for an import.
// A learner can turn keeping off (frame.mjs keep()). The full save stays
// frame.mjs's, on the learner's request: its requests carry SAVE_HEADER, so
// they always reach the network. The site's status.json is outside the
// scope, so this worker never sees it and never stores it.
'use strict';

const SCOPE = new URL('./', self.location).href;
// The same names as in frame.mjs.
const CACHE = 'runtime ' + SCOPE;
const SETTINGS = 'runtime settings';
const KEEP = new URL('../keep', SCOPE).href;
const SAVE_HEADER = 'x-runtime-save';
const MANIFEST = SCOPE + 'offline-manifest.json';
const VERSION = new URL(SCOPE).pathname.split('/').at(-2);
const SAFE = /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9._+\/-]+$/;
const DIGEST = /^[0-9a-f]{64}$/;
// Loaded by the frame before this worker controls it.
const FIRST = ['frame.html', 'frame.mjs'];
const KINDS = ['runtime', 'notice', 'licence'];
const NOTICE = ['notice', 'licence'];

// rows: the manifest, read once. ready: whether every notice and licence
// row is kept, then the manifest; reset when a cache lacks the manifest.
let rows = null, ready = null;

const hex = (buffer) => Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, '0')).join('');
async function matches(entry, buffer) {
  return buffer.byteLength === entry.size && hex(await crypto.subtle.digest('SHA-256', buffer)) === entry.sha256;
}

// Keeping is on unless the learner turned it off. The mark is read each
// time, so a change applies at once. A missing cache is not created.
async function keeping() {
  const mark = await caches.match(KEEP, {cacheName: SETTINGS});
  return !mark || (await mark.json().catch(() => ({}))).on !== false;
}

// The notices are 6.7 MB, which the first start and build do not need. So a
// first visit holds its files in memory until the frame says that nothing
// runs (CALM), or CALM_MS after the first file. Then the notices are kept,
// and then the files. A learner who leaves before that keeps what was held:
// the frame says it as the page goes.
const CALM = 'runtime-calm', CALM_MS = 180000;
let calm = null, settled;
const calmed = new Promise((resolve) => { settled = resolve; });
self.addEventListener('message', (event) => { if (event.data?.type === CALM) settled(); });
function untilCalm() {
  calm ??= setTimeout(settled, CALM_MS);
  return calmed;
}

// Fetch one file whole, with time limits and retries: STALL_MS without a
// byte ends a try. Resolves to a response made of the bytes, or to the
// server's own answer when that is a definite failure. A web page in place
// of another kind of file gets one more try. As download() in frame.mjs.
const wrongFile = (url, response) => !/(?:\/|\.html)$/.test(String(url).replace(/[?#].*/s, '')) &&
  /^text\/html\b/i.test(response.headers.get('content-type') ?? '');
const STALL_MS = 15000, AGAIN = [408, 429, 500, 502, 503, 504];
async function whole(request, init = {}, tries = 4) {
  let wrong = 0;
  for (let n = 1; ; n++) {
    const controller = new AbortController();
    let timer;
    const alive = () => {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(), STALL_MS);
    };
    let failed, response;
    try {
      alive();
      // Another try goes past the browser's HTTP cache, as in frame.mjs.
      response = await fetch(request, {...init, ...(n > 1 && init.cache !== 'no-store' ? {cache: 'reload'} : {}),
        signal: controller.signal});
      if (response.ok) {
        const parts = [], reader = response.body?.getReader();
        while (reader) {
          const {value, done} = await reader.read();
          if (done) break;
          parts.push(value);
          alive();
        }
        if (wrongFile(request.url ?? request, response)) {
          wrong++;
          throw Error('Another file came in its place');
        }
        const {url, redirected, type} = response;
        return Object.assign(new Response(new Blob(parts), {headers: {'content-type':
          response.headers.get('content-type') || 'application/octet-stream'}}), {from: {url, redirected, type}});
      }
      if (!AGAIN.includes(response.status) || n >= tries) return response;
      response.body?.cancel().catch(() => {});
    } catch (error) {
      failed = error;
    } finally {
      clearTimeout(timer);
    }
    if (failed && (n >= tries || wrong > 1 || (n > 1 && self.navigator?.onLine === false))) throw failed;
    await new Promise((resolve) => setTimeout(resolve, response?.status === 429 ? 5000 * n : 500 * 2 ** (n - 1)));
  }
}

// The manifest's bytes, and its rows by URL. Read from the cache, or from
// the network once. notices() keeps it. The same checks as readManifest()
// in frame.mjs.
function manifest() {
  return rows ??= (async () => {
    const cache = await caches.open(CACHE);
    const response = await cache.match(MANIFEST) ??
      await whole(MANIFEST, {cache: 'no-store', redirect: 'error', headers: {[SAVE_HEADER]: '1'}});
    if (!response.ok) throw Error('No offline manifest');
    const bytes = await response.arrayBuffer();
    const m = JSON.parse(new TextDecoder().decode(bytes));
    if (m?.version !== VERSION || !Array.isArray(m.files)) throw Error('Unexpected offline manifest');
    const map = new Map();
    for (const f of m.files) {
      if (!f || !SAFE.test(f.path) || !Number.isSafeInteger(f.size) || !DIGEST.test(f.sha256) ||
          !KINDS.includes(f.kind) || map.has(SCOPE + f.path))
        throw Error('Unexpected offline manifest row');
      map.set(SCOPE + f.path, f);
    }
    return {bytes, map};
  })().catch((error) => { rows = null; throw error; });
}

// Store bytes that match their row. Throws on a mismatch or a full device.
async function store(cache, url, entry, response) {
  const {redirected, type} = response.from ?? response;
  if (!response.ok || redirected || type !== 'basic') throw Error('Unexpected answer');
  const buffer = await response.arrayBuffer();
  if (!await matches(entry, buffer)) throw Error('Checksum mismatch');
  await cache.put(url, new Response(buffer, {headers: {
    'content-type': response.headers.get('content-type') || 'application/octet-stream', 'x-sha256': entry.sha256}}));
}

// Save rule 9: every notice and licence row, each checked, then the
// manifest, before any other file. Resolves true when all are kept. On a
// failure it resolves false and tries again at the next file.
function notices() {
  return ready ??= (async () => {
    const {bytes, map} = await manifest();
    const cache = await caches.open(CACHE);
    const todo = [];
    for (const [url, entry] of map) if (NOTICE.includes(entry.kind) && !await cache.match(url)) todo.push([url, entry]);
    let failed = false;
    const lane = async () => {
      while (todo.length && !failed) {
        const [url, entry] = todo.shift();
        try {
          await store(cache, url, entry, await whole(url, {cache: 'no-store', redirect: 'error',
            headers: {[SAVE_HEADER]: '1'}}));
        } catch {
          failed = true;
        }
      }
    };
    await Promise.all(Array.from({length: 6}, lane));
    if (!failed && !await cache.match(MANIFEST)) {
      await cache.put(MANIFEST, new Response(bytes, {headers: {'content-type': 'application/json'}}))
        .catch(() => { failed = true; });
    }
    if (failed) ready = null;
    return !failed;
  })().catch(() => { ready = null; return false; });
}

// Whether this cache holds the manifest, and so every notice and licence
// file. When it does not, as after the cache was removed while this worker
// lived, the remembered result is dropped and the notices are kept again.
async function sealed(cache) {
  for (let tries = 0; tries < 2; tries++) {
    const was = notices();
    if (await was && await cache.match(MANIFEST)) return true;
    if (ready === was) ready = null;
  }
  return false;
}

// Keep one response's bytes if they match the manifest. Never throws.
// The file goes into the same cache that was checked for the manifest.
async function keep(url, response) {
  try {
    if (!await keeping()) return false;
    if (!await caches.match(MANIFEST, {cacheName: CACHE})) {
      await untilCalm();
      // The learner may have turned keeping off in the meantime.
      if (!await keeping()) return false;
    }
    const entry = (await manifest()).map.get(url);
    if (!entry) return false;
    const cache = await caches.open(CACHE);
    if (!await sealed(cache)) return false;
    await store(cache, url, entry, response);
    return true;
  } catch {
    // A full disk, a quota error or a changed file: the page still has its response.
    return false;
  }
}

// The frame's two files loaded before this worker controlled the frame.
// Keep them from the browser's HTTP cache, or from the network when it does
// not have them, so that the next start works offline.
async function keepFrame() {
  const cache = await caches.open(CACHE);
  for (const name of FIRST) {
    const url = SCOPE + name;
    if (await cache.match(url)) continue;
    // The browser may hold another file for this address: then ask the network.
    for (const from of ['force-cache', 'reload']) {
      const response = await whole(url, {cache: from, redirect: 'error'}, 2).catch(() => null);
      if (response && await keep(url, response)) break;
    }
  }
}

// No skipWaiting: the bytes of a version folder never change, so a worker
// never replaces another one in this scope.
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET' || request.headers.has(SAVE_HEADER)) return;
  const url = new URL(request.url);
  if (!url.href.startsWith(SCOPE)) return;
  event.respondWith(answer(event, request, url));
});

// Tell the page which file it could not get, so it can say so in plain words.
async function missing(event, path) {
  const client = event.clientId && await self.clients.get(event.clientId);
  client?.postMessage({type: 'runtime-missing', path: path.slice(SCOPE.length)});
}

// A second body for keeping. A clone loses where the answer came from.
const copy = (response) => Object.assign(response.clone(), {from: response.from ?? response});

async function answer(event, request, url) {
  // The folder address is the notices page, as Pages serves it.
  const path = url.origin + url.pathname === SCOPE ? SCOPE + 'index.html' : url.origin + url.pathname;
  // cacheName does not create the cache, so a visitor who keeps nothing has none.
  // It fails when the browser has come to block storage: then nothing is kept.
  const saved = await self.caches.match(path, {cacheName: CACHE}).catch(() => null);
  // `reload` is a second try: the kept copy was not the right file. The answer
  // takes its place.
  if (saved && request.cache !== 'reload') return saved;
  let response;
  try {
    // A script is small and is read whole. Everything else streams through: the
    // loader has its own limits and counts the bytes as they come.
    response = request.destination === 'script' ? await whole(request) : await fetch(request);
  } catch (error) {
    // A pack is optional: without it the loader reads the same blocks, all
    // in core, one by one. A 504 is an answer it does without. Not reported
    // as missing.
    if (path.startsWith(SCOPE + 'packs/')) return new Response(null, {status: 504});
    // Tell the page before the fetch fails, so the message comes first.
    await missing(event, path).catch(() => {});
    throw error;
  }
  // Keep a copy while the page reads its own. The loader checks its copy too.
  if (response.ok && !url.search) {
    // The notices come before any other file. So a page that is only looked
    // at, as the frame that a course opens to ask what is kept, starts no
    // keeping. The frame's files are kept with the first file of a start.
    const looked = FIRST.includes(path.slice(SCOPE.length)) || ['document', 'iframe'].includes(request.destination);
    const body = copy(response);
    event.waitUntil((async () => {
      if (looked && !await caches.match(MANIFEST, {cacheName: CACHE})) return;
      if (await keep(path, body)) await keepFrame();
    })().catch(() => {}));
  }
  return response;
}
