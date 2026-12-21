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
// The frame's own two files load before this worker controls the frame; it
// keeps them from the browser's HTTP cache only, never from the network.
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

// The manifest's bytes, and its rows by URL. Read from the cache, or from
// the network once. notices() keeps it. The same checks as readManifest()
// in frame.mjs.
function manifest() {
  return rows ??= (async () => {
    const cache = await caches.open(CACHE);
    const response = await cache.match(MANIFEST) ??
      await fetch(MANIFEST, {cache: 'no-store', redirect: 'error', headers: {[SAVE_HEADER]: '1'}});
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
  if (!response.ok || response.redirected || response.type !== 'basic') throw Error('Unexpected answer');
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
          await store(cache, url, entry, await fetch(url, {cache: 'no-store', redirect: 'error',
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
// Keep them from the browser's HTTP cache only: nothing is fetched for them.
async function keepFrame() {
  const cache = await caches.open(CACHE);
  for (const name of FIRST) {
    const url = SCOPE + name;
    if (await cache.match(url)) continue;
    const response = await fetch(url, {cache: 'only-if-cached', mode: 'same-origin', redirect: 'error'})
      .catch(() => null);
    if (response) await keep(url, response);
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

async function answer(event, request, url) {
  // The folder address is the notices page, as Pages serves it.
  const path = url.origin + url.pathname === SCOPE ? SCOPE + 'index.html' : url.origin + url.pathname;
  // cacheName does not create the cache, so a visitor who keeps nothing has none.
  const saved = await self.caches.match(path, {cacheName: CACHE});
  if (saved) return saved;
  let response;
  try {
    response = await fetch(request);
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
    event.waitUntil(keep(path, response.clone()).then((kept) => kept && keepFrame()).catch(() => {}));
  }
  return response;
}
