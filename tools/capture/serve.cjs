// SPDX-License-Identifier: MIT
// A local server for the capture and the browser checks. It answers only on
// 127.0.0.1, only GET and HEAD, and only for files the tree lists.
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const {gzipSync} = require('node:zlib');
const {MODULES, readSums} = require('./stage.cjs');

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript', '.js': 'text/javascript',
  '.json': 'application/json', '.txt': 'text/plain; charset=utf-8', '.wasm': 'application/wasm',
  '.gz': 'application/gzip',
};

// tree: the version folder. prefixes: URL folders that serve it, such as
// '/runtime-linux/v0.2.0-rc.1/'. pages: extra fixed files by URL path.
// options.pages: answer as GitHub Pages does (gzip for browsers, except files
// that are gzip already, its cache and CORS headers). options.damage: a set of
// tree paths whose first byte is flipped. options.unsteady: the first request
// for each file that the loader fetches gets a 503, half of the file, or no
// answer at all, in turn; the next request for it is answered. options.tls: {key, cert} for HTTPS.
function serve({tree, prefixes, pages, options = {}}) {
  const listed = new Set([...readSums(tree).keys(), 'SHA256SUMS']);
  const log = [], seen = new Set();
  function answer(req, res) {
    const url = new URL(req.url, 'http://local');
    log.push({host: req.headers.host, path: url.pathname});
    if (req.headers['sec-fetch-site'] === 'cross-site' || !['GET', 'HEAD'].includes(req.method) ||
        url.search || req.socket.remoteAddress !== '127.0.0.1')
      return res.writeHead(403).end();
    let body, name = url.pathname;
    if (pages.has(name)) body = pages.get(name);
    else {
      const prefix = prefixes.find((p) => name.startsWith(p));
      const relative = prefix && name.slice(prefix.length);
      if (!prefix || !listed.has(relative)) return res.writeHead(404).end();
      body = fs.readFileSync(path.join(tree, relative));
      // A page imports the modules itself, before the loader's retries exist.
      if (options.unsteady && !MODULES.includes(relative) && relative !== 'profile-data.mjs' && !seen.has(relative)) {
        const fault = seen.size % 3;
        seen.add(relative);
        log.at(-1).fault = ['503', 'half', 'silent'][fault];
        if (fault === 0) return res.writeHead(503).end();
        if (fault === 2) return undefined;
        res.writeHead(200, {'Content-Length': body.length});
        return res.write(body.subarray(0, body.length >> 1), () => res.destroy());
      }
      if (options.damage?.has(relative)) {
        body = Buffer.from(body);
        body[0] ^= 1;
      }
    }
    const headers = {
      'Content-Type': TYPES[path.extname(name)] || (name.endsWith('/') ? TYPES['.html'] : 'application/octet-stream'),
      'Cache-Control': options.pages ? 'max-age=600' : 'no-store',
    };
    if (options.pages) {
      headers['Access-Control-Allow-Origin'] = '*';
      if (!name.endsWith('.gz') && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '')) {
        body = gzipSync(body);
        headers['Content-Encoding'] = 'gzip';
      }
    }
    headers['Content-Length'] = body.length;
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
  }
  const server = options.tls ? https.createServer(options.tls, answer) : http.createServer(answer);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    port: server.address().port,
    log,
    close: () => new Promise((done) => {
      server.close(done);
      server.closeAllConnections();
    }),
  })));
}

module.exports = {serve};
