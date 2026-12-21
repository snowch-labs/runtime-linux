// SPDX-License-Identifier: MIT
// Check the offline files on a built version folder in headless Chrome:
// save through the frame's button, refuse every request, reload, and start
// the runtime and run GCC from the saved copy. Every request is answered on
// 127.0.0.1, gzipped where the browser accepts it, as Pages does.
//
// Usage: node offline/check.cjs SITE VERSION
//   SITE     the site/ folder make.py wrote, holding runtime-linux/<version>/
//   VERSION  the version, such as v0.2.0-rc.1
// Set CHROMIUM to the browser. Playwright comes from tools/capture.
// Prints a JSON report and fails on any difference from what is expected.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const assert = require('node:assert/strict');
const {createRequire} = require('node:module');
const {gzipSync} = require('node:zlib');
const {chromium} = createRequire(path.join(__dirname, '../tools/capture/package.json'))('playwright');

const TYPES = {'.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript', '.js': 'text/javascript',
  '.json': 'application/json', '.wasm': 'application/wasm', '.gz': 'application/gzip'};
const PROGRAM = '#include <stdio.h>\nint main(void){int s=0;for(int i=1;i<=10;i++)s+=i;printf("sum %d\\n",s);return 0;}\n';

function serve(root, folder, version) {
  const state = {online: true, requests: 0, refused: 0};
  const status = Buffer.from(JSON.stringify({runtime: 'runtime-linux', versions: {[version]: {state: 'hosted'}}}));
  const server = http.createServer((req, res) => {
    state.requests++;
    if (!state.online) {
      state.refused++;
      return req.socket.destroy();
    }
    const name = decodeURIComponent(new URL(req.url, 'http://local').pathname);
    let body;
    if (name === '/' + folder + 'status.json') body = status;
    else {
      const file = path.join(root, name);
      if (req.method !== 'GET' || !file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile())
        return res.writeHead(404).end();
      body = fs.readFileSync(file);
    }
    const headers = {'Content-Type': TYPES[path.extname(name)] || 'application/octet-stream', 'Cache-Control': 'max-age=600'};
    if (!name.endsWith('.gz') && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '')) {
      body = gzipSync(body);
      headers['Content-Encoding'] = 'gzip';
    }
    headers['Content-Length'] = body.length;
    res.writeHead(200, headers).end(body);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({server, state,
    port: server.address().port})));
}

// Runs in the frame: connect a port and send commands.
async function talk(commands) {
  const channel = new MessageChannel();
  const replies = new Map();
  channel.port1.onmessage = ({data}) => {
    if (data.progress) return;
    replies.get(data.id)?.(data);
  };
  const ask = (id, message) => new Promise((resolve) => {
    replies.set(id, resolve);
    if (message) channel.port1.postMessage(message);
  });
  const connected = ask(0);
  window.postMessage({type: 'connect'}, location.origin, [channel.port2]);
  await connected;
  const out = {};
  let id = 0;
  for (const [cmd, args] of commands) out[cmd] = await ask(++id, {id, cmd, args});
  return out;
}

async function main([site, version]) {
  assert.ok(site && version, 'Usage: check.cjs SITE VERSION');
  const root = path.resolve(site);
  const folder = 'runtime-linux/';
  const manifest = JSON.parse(fs.readFileSync(path.join(root, folder, version, 'offline-manifest.json'), 'utf8'));
  const {server, state, port} = await serve(root, folder, version);
  const base = `http://127.0.0.1:${port}/${folder}${version}/`;
  const browser = await chromium.launch({executablePath: process.env.CHROMIUM, args: ['--no-proxy-server']});
  const report = {base, files: manifest.files.length};
  try {
    const page = await (await browser.newContext()).newPage();
    page.on('console', (m) => m.type() === 'error' && console.error('page:', m.text()));
    await page.goto(base + 'frame.html');
    await page.evaluate(() => navigator.serviceWorker.ready);
    const started = Date.now();
    await page.click('#save');
    await page.waitForFunction(() => /checked|stopped|cannot|not hosted|failed/i.test(
      document.getElementById('state').textContent), null, {timeout: 900000, polling: 1000});
    report.save = {text: await page.textContent('#state'), ms: Date.now() - started};
    assert.equal(report.save.text, 'Saved for offline use, and every file checked.');
    report.verify = (await page.evaluate(talk, [['verify', {}]])).verify.result;
    assert.equal(report.verify.complete, true);
    assert.equal(report.verify.ok, manifest.files.length);

    state.online = false;
    await page.reload();
    report.offline = await page.evaluate(talk, [['hello', {}], ['start', {}],
      ['run', {script: 'gcc -x c -o /tmp/sum - && /tmp/sum', input: PROGRAM}]]);
    report.offline.controlled = await page.evaluate(() => !!navigator.serviceWorker.controller);
    report.offline.notices = await page.evaluate(async () => {
      const r = await fetch('index.html');
      return {status: r.status, heading: (await r.text()).includes('Complete corresponding source')};
    });
    report.offline.folder = await page.evaluate(async () => {
      const r = await fetch('./');
      return {status: r.status, heading: (await r.text()).includes('Complete corresponding source')};
    });
    report.refused = state.refused;
    assert.equal(report.offline.controlled, true);
    assert.equal(report.offline.hello.result.saved, 'complete');
    assert.equal(report.offline.start.ok, true, JSON.stringify(report.offline.start));
    assert.deepEqual(report.offline.notices, {status: 200, heading: true});
    assert.deepEqual(report.offline.folder, {status: 200, heading: true});
    assert.equal(report.offline.start.result.checked.modules, 6);
    assert.equal(report.offline.run.ok, true, JSON.stringify(report.offline.run));
    assert.equal(report.offline.run.result.out, 'sum 55\n');
  } finally {
    await browser.close();
    server.close();
  }
  return report;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((r) => console.log(JSON.stringify(r, null, 1))).catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}
