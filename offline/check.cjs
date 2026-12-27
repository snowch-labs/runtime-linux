// SPDX-License-Identifier: MIT
// Check the offline files on a built version folder in headless Chrome.
// Every request is answered on 127.0.0.1, gzipped where the browser accepts
// it, as Pages does. In order:
// 1. keep as you go: a first visit starts Linux and builds with GCC and
//    TinyCC; the worker keeps what it fetched, after every notice and
//    licence file;
// 2. a second visit online fetches no runtime file from the server;
// 3. with every request refused, Linux starts and builds from the kept
//    files; a command that needs a file not kept stops Linux with a plain
//    message and a crash event;
// 4. the full save through the frame's button, a resume, and a start and a
//    GCC build from the saved copy with every request refused;
// 5. in a new browser profile, a save of the core set alone: offline it
//    builds with GCC and TinyCC, runs make, makes a static library with
//    ar, ranlib and nm, and gdb stops Linux with a message that names its
//    set; with the snapshot taken out of the saved copy, a normal boot
//    offline does the same without the packs; after a save of that set,
//    gdb and its Python work offline.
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
  const state = {online: true, requests: 0, refused: 0, log: []};
  const status = Buffer.from(JSON.stringify({runtime: 'runtime-linux', versions: {[version]: {state: 'hosted'}}}));
  const server = http.createServer((req, res) => {
    state.requests++;
    if (!state.online) {
      state.refused++;
      return req.socket.destroy();
    }
    const name = decodeURIComponent(new URL(req.url, 'http://local').pathname);
    state.log.push(name);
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

// Runs in the frame: connect a port and send commands. Collects events.
async function talk(commands) {
  const channel = new MessageChannel();
  const replies = new Map();
  const events = [];
  channel.port1.onmessage = ({data}) => {
    if (data.event) return events.push(data);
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
  for (const [cmd, args, key = cmd] of commands) {
    // 'idle' waits until the page's transient user activation has lapsed:
    // Playwright gives evaluate() one.
    if (cmd === 'idle') {
      while (navigator.userActivation.isActive) await new Promise((resolve) => setTimeout(resolve, 250));
      out[key] = {ok: true};
      continue;
    }
    out[key] = await ask(++id, {id, cmd, args});
  }
  await new Promise((resolve) => setTimeout(resolve, 200));
  out.events = events;
  return out;
}

const gcc = ['run', {script: 'gcc -x c -o /tmp/sum - && /tmp/sum', input: PROGRAM}, 'gcc'];
// TinyCC's command comes from hello, so the check uses what a course gets.
const tinycc = (t) => ['run', {script: 'cat > /tmp/t.c && ' + t.command + ' -o /tmp/t /tmp/t.c' + t.libraries +
  ' && /tmp/t', input: PROGRAM}, 'tinycc'];

// Wait until the worker has kept what it fetched: the count stops growing.
async function settled(page) {
  let last = -1;
  for (let i = 0; i < 60; i++) {
    const reply = (await page.evaluate(talk, [["usage", {}]])).usage;
    if (!reply.ok) throw Error(JSON.stringify(reply));
    const usage = reply.result;
    // A first visit keeps nothing until the frame has been calm for a while.
    if (usage.kept.files && usage.kept.files === last) return usage;
    last = usage.kept.files;
    await page.waitForTimeout(1000);
  }
  throw Error('Keeping did not settle');
}

const ok = (reply) => assert.equal(reply.ok, true, JSON.stringify(reply));
// A command that ran in the guest, exited 0 and printed what was expected.
function ran(reply, out) {
  ok(reply);
  assert.equal(reply.result.status, 0, JSON.stringify(reply));
  if (typeof out === 'string') assert.equal(reply.result.out, out, JSON.stringify(reply));
  else if (out) assert.match(reply.result.out, out, JSON.stringify(reply));
}
const make = ['run', {script: 'mkdir -p /tmp/mk && cd /tmp/mk && printf \'all:\\n\\t@echo made\\n\' > Makefile && make'},
  'make'];
// A static library: ar and ranlib, then nm lists it. Without the runtime's
// plugin setting these load libLLVM, which is in the Clang add-on.
const ar = ['run', {script: 'cd /tmp && gcc -c -x c -o add.o - && ar rcs libadd.a add.o && ranlib libadd.a && ' +
  'nm libadd.a', input: 'int add(int a, int b) { return a + b; }\n'}, 'ar'];

// Type into a program, stop it with Ctrl+C, and run it on one input set.
const typed = [['run', {script: 'mkdir -p /tmp/ask && cd /tmp/ask && gcc -x c -o program -',
  input: '#include <stdio.h>\nint main(void) { int n; while (printf("N: "), scanf("%d", &n) == 1) printf("got %d\\n", n); }\n'},
'build'], ['open', {directory: '/tmp/ask', seconds: 10}], ['type', {line: '5'}], ['interrupt', {}],
['check', {directory: '/tmp/ask', seconds: 10, sets: [{lines: ['1'], end: true}]}]];

async function main([site, version]) {
  assert.ok(site && version, 'Usage: check.cjs SITE VERSION');
  const root = path.resolve(site);
  const folder = 'runtime-linux/';
  const manifest = JSON.parse(fs.readFileSync(path.join(root, folder, version, 'offline-manifest.json'), 'utf8'));
  const {server, state, port} = await serve(root, folder, version);
  const base = `http://127.0.0.1:${port}/${folder}${version}/`;
  const prefix = `/${folder}${version}/`;
  const browser = await chromium.launch({executablePath: process.env.CHROMIUM, args: ['--no-proxy-server']});
  const notices = manifest.files.filter((f) => f.kind === 'notice' || f.kind === 'licence').map((f) => f.path);
  const report = {base, files: manifest.files.length, notices: notices.length};
  try {
    const page = await (await browser.newContext()).newPage();
    page.on('console', (m) => m.type() === 'error' && console.error('page:', m.text()));

    // 1. First visit: start, build with GCC and TinyCC, keep what was fetched.
    await page.goto(base + 'frame.html');
    let started = Date.now();
    const hello = (await page.evaluate(talk, [['hello', {}]])).hello.result;
    assert.deepEqual([hello.saved, hello.kept.files, hello.keep], ['none', 0, true]);
    const first = await page.evaluate(talk, [['start', {}], gcc, tinycc(hello.tinycc), ['status', {}]]);
    ok(first.start);
    ok(first.gcc);
    ok(first.tinycc);
    assert.equal(first.start.result.restored, true);
    assert.equal(first.gcc.result.out, 'sum 55\n');
    assert.equal(first.tinycc.result.out, 'sum 55\n');
    assert.ok(first.status.result.memory.guest > 0 && first.status.result.memory.emulator > 0);
    const kept = await settled(page);
    report.first = {ms: Date.now() - started, kept: kept.kept, total: kept.total, memory: first.status.result.memory};
    assert.equal(kept.saved, 'none');
    assert.deepEqual(kept.total, {files: manifest.files.length,
      bytes: manifest.files.reduce((n, f) => n + f.size, 0)});
    const names = await page.evaluate(async (c) => (await (await caches.open(c)).keys()).map((r) => r.url), 'runtime ' + base);
    for (const n of [...notices, 'frame.html', 'frame.mjs', 'prepared.gz', 'loader.mjs'])
      assert.ok(names.includes(base + n), 'kept ' + n);

    // 2. Second visit online: no runtime file comes from the server.
    state.log.length = 0;
    await page.reload();
    started = Date.now();
    const second = await page.evaluate(talk, [['start', {}], gcc]);
    ok(second.start);
    ok(second.gcc);
    report.second = {ms: Date.now() - started, server: [...new Set(state.log)]};
    const fetched = state.log.filter((n) => n.startsWith(prefix) && n !== prefix + 'sw.js');
    assert.deepEqual(fetched, [], 'runtime files fetched again: ' + fetched.join(', '));

    // 3. Every request refused: start and build from the kept files, then a
    // command that needs a file that was never kept.
    state.online = false;
    await page.reload();
    const offline = await page.evaluate(talk, [['hello', {}], ['start', {}], gcc, tinycc(hello.tinycc),
      ['run', {script: 'gdb --version'}, 'gdb'], ['run', {script: 'true'}, 'after']]);
    ok(offline.start);
    ok(offline.gcc);
    ok(offline.tinycc);
    assert.equal(offline.hello.result.saved, 'none');
    assert.equal(offline.gdb.ok, false);
    assert.equal(offline.gdb.code, 'offline-missing', JSON.stringify(offline.gdb));
    assert.match(offline.gdb.error, /not on this device/);
    assert.equal(offline.after.code, 'not-started');
    // First that the file is late, then that Linux stopped.
    const stopped = offline.events.filter((e) => e.event === 'crash');
    assert.equal(stopped.length, 1);
    assert.deepEqual([offline.events[0].event, offline.events[0].state], ['network', 'waiting']);
    report.offline = {gdb: offline.gdb.error, event: stopped[0].code, refused: state.refused};

    // 4. The full save through the button, a resume, and a start from the
    // saved copy with every request refused.
    state.online = true;
    await page.reload();
    await page.evaluate(() => navigator.serviceWorker.ready);
    started = Date.now();
    await page.click('#save');
    await page.waitForFunction(() => /checked|stopped|cannot|not hosted|failed/i.test(
      document.getElementById('state').textContent), null, {timeout: 900000, polling: 1000});
    report.save = {text: await page.textContent('#state'), ms: Date.now() - started};
    assert.equal(report.save.text, 'Saved for offline use, and every file checked.');
    // A resume must work without a fresh user action.
    const after = await page.evaluate(talk, [['verify', {}], ['idle', {}], ['save', {resume: true}], ['usage', {}]]);
    report.verify = after.verify.result;
    assert.equal(report.verify.complete, true);
    assert.equal(report.verify.ok, manifest.files.length);
    ok(after.save);
    assert.deepEqual([after.save.result.resumed, after.save.result.reused], [true, manifest.files.length]);
    assert.equal(after.usage.result.saved, 'complete');

    state.online = false;
    await page.reload();
    report.saved = await page.evaluate(talk, [['hello', {}], ['start', {}], gcc, ...typed]);
    assert.deepEqual(report.saved.hello.result.features, ['console', 'interrupt', 'network', 'add']);
    for (const [key, want] of Object.entries({open: ['wait', 0, 'N: '], type: ['wait', 0, 'got 5\nN: ']})) {
      ok(report.saved[key]);
      const {state: at, status, out} = report.saved[key].result;
      assert.deepEqual([at, status, out], want);
    }
    ok(report.saved.interrupt);
    const {interrupted, ended, answer} = report.saved.interrupt.result;
    assert.deepEqual([interrupted, ended, answer.state, answer.status], [true, true, 'exit', 130]);
    ok(report.saved.check);
    assert.deepEqual(report.saved.check.result.map((r) => [r.state, r.turns]), [['exit', ['N: ', 'got 1\nN: ', '']]]);
    report.saved.controlled = await page.evaluate(() => !!navigator.serviceWorker.controller);
    report.saved.notices = await page.evaluate(async () => {
      const r = await fetch('index.html');
      return {status: r.status, heading: (await r.text()).includes('Complete corresponding source')};
    });
    report.saved.folder = await page.evaluate(async () => {
      const r = await fetch('./');
      return {status: r.status, heading: (await r.text()).includes('Complete corresponding source')};
    });
    report.refused = state.refused;
    assert.equal(report.saved.controlled, true);
    assert.equal(report.saved.hello.result.saved, 'complete');
    ok(report.saved.start);
    assert.deepEqual(report.saved.notices, {status: 200, heading: true});
    assert.deepEqual(report.saved.folder, {status: 200, heading: true});
    assert.equal(report.saved.start.result.checked.modules, 8);
    ok(report.saved.gcc);
    assert.equal(report.saved.gcc.result.out, 'sum 55\n');
    report.saved = {start: report.saved.start.result.restored, gcc: report.saved.gcc.result.out};

    // 5. Core alone, then the GDB set.
    if (manifest.sets) {
      state.online = true;
      const fresh = await (await browser.newContext()).newPage();
      await fresh.goto(base + 'frame.html');
      await fresh.evaluate(() => navigator.serviceWorker.ready);
      const core = await fresh.evaluate(talk, [['save', {sets: []}], ['hello', {}], ['usage', {}]]);
      ok(core.save);
      assert.equal(core.save.result.complete, true);
      assert.equal(core.hello.result.saved, 'complete');
      assert.equal(core.hello.result.sets.core, true);
      assert.equal(core.hello.result.sets.gdb, false);
      report.core = {files: core.save.result.files, sets: Object.fromEntries(Object.entries(core.usage.result.sets)
        .map(([name, set]) => [name, {files: set.files, bytes: set.bytes}]))};
      state.online = false;
      await fresh.reload();
      const off = await fresh.evaluate(talk, [['start', {}], gcc, tinycc(hello.tinycc), make, ar,
        ['run', {script: 'gdb --version'}, 'gdb']]);
      ok(off.start);
      assert.equal(off.start.result.restored, true);
      ran(off.gcc, 'sum 55\n');
      ran(off.tinycc, 'sum 55\n');
      ran(off.make, 'made\n');
      ran(off.ar, /^0+ T add$/m);
      assert.equal(off.gdb.code, 'offline-missing', JSON.stringify(off.gdb));
      assert.equal(off.gdb.detail.set, 'gdb');
      assert.equal(off.events.find((e) => e.event === 'crash')?.detail?.set, 'gdb');
      report.core.gdb = off.gdb.error;
      // A normal boot with core alone, as when the fast restore fails: the
      // snapshot is taken out of the saved copy. The packs are not saved, so
      // the worker answers them with a 504 and the loader reads core blocks.
      const removed = await fresh.evaluate(async (folder) => {
        for (const name of await caches.keys())
          if (name.endsWith(folder)) return (await caches.open(name)).delete(folder + 'prepared.gz');
        return false;
      }, base);
      assert.equal(removed, true);
      await fresh.reload();
      started = Date.now();
      const normal = await fresh.evaluate(talk, [['start', {}], gcc, ar, make]);
      ok(normal.start);
      assert.equal(normal.start.result.restored, false);
      ran(normal.gcc, 'sum 55\n');
      ran(normal.ar, /^0+ T add$/m);
      ran(normal.make, 'made\n');
      // The missing snapshot is late once, and the page then hears that files
      // come again. No event is left open.
      assert.deepEqual(normal.events.map((e) => [e.event, e.state]), [['network', 'waiting'], ['network', 'ok']]);
      report.core.normal = {ms: Date.now() - started, fallback: normal.start.result.fallback};
      state.online = true;
      await fresh.reload();
      const add = await fresh.evaluate(talk, [['save', {sets: ['gdb']}]]);
      ok(add.save);
      assert.equal(add.save.result.complete, true);
      state.online = false;
      await fresh.reload();
      const debug = await fresh.evaluate(talk, [['hello', {}], ['start', {}],
        ['run', {script: "gdb -batch -ex 'python print(2+2)'"}, 'gdb']]);
      ok(debug.start);
      ran(debug.gdb, /^4$/m);
      assert.equal(debug.hello.result.sets.gdb, true);
      report.core.added = {fetched: add.save.result.fetched, gdb: debug.gdb.result.out.trim()};
    }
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
