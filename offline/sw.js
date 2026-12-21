// SPDX-License-Identifier: MIT
// The runtime's service worker (runtime release contract, section 3,
// "Offline copies"). Its scope is the version folder it is served from.
//
// It answers a request in its scope from this version's cache when the
// cache holds that file. Otherwise it sends the request to the network,
// and keeps a copy of the answer when the decoded bytes have the size and
// SHA-256 that offline-manifest.json lists ("keep as you go"). It keeps
// nothing else and downloads nothing extra, except, once, the manifest,
// the frame's own two files and the notices the manifest names, so that a
// kept copy carries its notices and licence texts. A learner can turn
// keeping off (frame.mjs keep()). The full save stays frame.mjs's, on the
// learner's request: its requests carry SAVE_HEADER, so they always reach
// the network. The site's status.json is outside the scope, so this
// worker never sees it and never stores it.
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

let rows = null, first = null;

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

// The manifest's rows by URL, and the notices to keep first. Read from the
// cache, or from the network once and then kept. The same checks as
// readManifest() in frame.mjs.
function manifest() {
  return rows ??= (async () => {
    const cache = await caches.open(CACHE);
    let response = await cache.match(MANIFEST);
    const fresh = !response;
    if (fresh) response = await fetch(MANIFEST, {cache: 'no-store', redirect: 'error', headers: {[SAVE_HEADER]: '1'}});
    if (!response.ok) throw Error('No offline manifest');
    const bytes = await response.arrayBuffer();
    const m = JSON.parse(new TextDecoder().decode(bytes));
    if (m?.version !== VERSION || !Array.isArray(m.files)) throw Error('Unexpected offline manifest');
    const map = new Map();
    for (const f of m.files) {
      if (!f || !SAFE.test(f.path) || !Number.isSafeInteger(f.size) || !DIGEST.test(f.sha256) || map.has(SCOPE + f.path))
        throw Error('Unexpected offline manifest row');
      map.set(SCOPE + f.path, f);
    }
    const notices = Array.isArray(m.notices) ? m.notices.filter((p) => map.has(SCOPE + p)) : [];
    if (fresh) await cache.put(MANIFEST, new Response(bytes, {headers: {'content-type': 'application/json'}}));
    return {map, notices};
  })().catch((error) => { rows = null; throw error; });
}

// Keep one response's bytes if they match the manifest. Never throws.
async function keep(url, response) {
  try {
    if (!await keeping()) return false;
    const entry = (await manifest()).map.get(url);
    if (!entry || !response.ok || response.redirected || response.type !== 'basic') return false;
    const buffer = await response.arrayBuffer();
    if (!await matches(entry, buffer)) return false;
    await (await caches.open(CACHE)).put(url, new Response(buffer, {headers: {
      'content-type': response.headers.get('content-type') || 'application/octet-stream',
      'x-sha256': entry.sha256}}));
    return true;
  } catch {
    // A full disk, a quota error or a changed file: the page still has its response.
    return false;
  }
}

// Once per worker: the frame's two files and the notices the manifest
// names (the notices page, terms.html and the licence texts), when the
// cache lacks them. Small, and only while keeping is on.
function keepFirst() {
  return first ??= (async () => {
    if (!await keeping()) return void (first = null);
    const {notices} = await manifest();
    const cache = await caches.open(CACHE);
    for (const name of [...FIRST, ...notices]) {
      const url = SCOPE + name;
      if (await cache.match(url)) continue;
      const response = await fetch(url, {cache: 'no-store', redirect: 'error', headers: {[SAVE_HEADER]: '1'}})
        .catch(() => Response.error());
      await keep(url, response);
    }
  })().catch(() => { first = null; });
}

self.addEventListener('install', (event) => event.waitUntil(keepFirst()));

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
    // Tell the page before the fetch fails, so the message comes first.
    await missing(event, path).catch(() => {});
    throw error;
  }
  // Keep a copy while the page reads its own. The loader checks its copy too.
  if (response.ok && !url.search) event.waitUntil(keep(path, response.clone()).then((kept) => kept && keepFirst()));
  return response;
}
