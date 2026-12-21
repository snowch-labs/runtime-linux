// SPDX-License-Identifier: MIT
// The runtime's service worker (runtime release contract, section 3,
// "Offline copies"). Its scope is the version folder it is served from.
//
// It answers a request in its scope from this version's saved copy when the
// copy holds that file, and sends every other request to the network. It
// never saves anything itself: frame.mjs saves the copy, on the learner's
// request, and its save requests carry SAVE_HEADER so that they always reach
// the network. The site's status.json is outside the scope, so this worker
// never sees it and never stores it.
'use strict';

const SCOPE = new URL('./', self.location).href;
// The same name as cacheName() in frame.mjs.
const CACHE = 'runtime ' + SCOPE;
const SAVE_HEADER = 'x-runtime-save';

// No skipWaiting: the bytes of a version folder never change, so a worker
// never replaces another one in this scope.
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET' || request.headers.has(SAVE_HEADER)) return;
  const url = new URL(request.url);
  if (!url.href.startsWith(SCOPE)) return;
  event.respondWith(answer(request, url));
});

async function answer(request, url) {
  // The folder address is the notices page, as Pages serves it.
  const path = url.origin + url.pathname === SCOPE ? SCOPE + 'index.html' : url.origin + url.pathname;
  // cacheName does not create the cache, so a visitor who never saved keeps none.
  const saved = await self.caches.match(path, {cacheName: CACHE});
  return saved || fetch(request);
}
