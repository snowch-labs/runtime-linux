// A disk file that does not come during the first GCC build, in headless
// Chrome on 127.0.0.1, through the frame, as a course uses it. The learner
// must hear of the network, and never get a compiler error for it.
//
// Usage: node offline/late.cjs SITE VERSION [CASE...]
//   As check.cjs. CASE: never, back, stop, missing, signin (a web page in
//   place of the file, once), halt (stop during a start), portal (a web
//   page in place of a start module, once, that the browser may keep),
//   blocked (a browser that lets the page keep nothing), look (a course opens
//   the frame twice just to ask what is kept, and starts Linux later); all
//   when none is named.
// v0.2.0-rc.1 and rc.2 fail here: after about 190 seconds the build ends with
// "Input/output error", and so does the next one.
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const {createRequire} = require('node:module');
const {chromium} = createRequire(path.join(__dirname, '../tools/capture/package.json'))('playwright');

const TYPES = {'.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript', '.js': 'text/javascript',
  '.json': 'application/json', '.wasm': 'application/wasm'};
// Headers and a library that the snapshot's own build did not read.
const BUILD = {script: 'cd /tmp && cat > m.c && gcc -Wall -g -fsanitize=undefined -o m m.c && ./m',
  input: '#include <stdio.h>\n#include <math.h>\n#include <time.h>\nint main(void) { puts("built"); return 0; }\n'};
const LIMIT = 260000;
const OPTIONS = {executablePath: process.env.CHROMIUM, args: ['--no-proxy-server',
  '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1']};

function serve(root, folder, version) {
  // hold: what happens to the first disk file that the build asks for.
  const state = {hold: null, file: null, asked: 0, onAsked: null, log: [], online: true};
  const status = JSON.stringify({runtime: 'runtime-linux', versions: {[version]: {state: 'hosted'}}});
  const server = http.createServer((req, res) => {
    if (!state.online) return req.socket.destroy();
    const url = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    state.log.push(url);
    if (url === '/' + folder + 'status.json') return res.writeHead(200, {'Content-Type': TYPES['.json']}).end(status);
    const name = url.slice(('/' + folder + version + '/').length);
    if (state.hold === 'portal' && name === 'loader.mjs' && ++state.asked === 1)
      return res.writeHead(200, {'Content-Type': TYPES['.html'], 'Cache-Control': 'max-age=600'}).end('<title>Sign in</title>');
    if (state.hold === 'halt' && name === 'v86.wasm') return state.onAsked?.();
    if (state.hold && state.hold !== 'portal' && state.hold !== 'halt' && /^(base|c-dev)\/[0-9]+\.bin$/.test(name)) {
      state.file ??= name;
      if (name === state.file) {
        if (++state.asked === 1) state.onAsked?.();
        if (state.hold === 'missing') return res.writeHead(404).end();
        if (state.hold !== 'signin') return undefined;
        if (state.asked === 1) return res.writeHead(200, {'Content-Type': TYPES['.html']}).end('<title>Sign in</title>');
      }
    }
    const file = path.join(root, url);
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile())
      return res.writeHead(404).end();
    res.writeHead(200, {'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
      'Content-Length': fs.statSync(file).size, 'Cache-Control': 'max-age=600'});
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({server, state, port: server.address().port})));
}

// In the page: a course page's end of the frame's port.
async function connect(address) {
  const frame = document.createElement('iframe');
  frame.src = address;
  const replies = new Map();
  let id = 0;
  window.events = [];
  await new Promise((resolve) => {
    addEventListener('message', ({data}) => {
      if (data?.type !== 'runtime-frame-ready') return;
      const channel = new MessageChannel();
      channel.port1.onmessage = ({data: got}) => {
        if (got.event) window.events.push({...got, at: performance.now()});
        else if (got.id === 0) resolve();
        else if (!got.progress) replies.get(got.id)(got);
      };
      window.call = (cmd, args = {}) => new Promise((done) => {
        replies.set(++id, done);
        channel.port1.postMessage({id, cmd, args});
      });
      frame.contentWindow.postMessage({type: 'connect'}, location.origin, [channel.port2]);
    });
    document.body.append(frame);
  });
}

async function check(name, browser, root, folder, version) {
  const {server, state, port} = await serve(root, folder, version);
  // Chrome's setting that blocks all site data can only be set in a profile.
  const profile = name === 'blocked' ? fs.mkdtempSync(path.join(os.tmpdir(), 'late-')) : null;
  if (profile) {
    fs.mkdirSync(path.join(profile, 'Default'));
    fs.writeFileSync(path.join(profile, 'Default/Preferences'),
      JSON.stringify({profile: {default_content_setting_values: {cookies: 2}}}));
  }
  const context = profile ? await chromium.launchPersistentContext(profile, OPTIONS) : await browser.newContext();
  try {
    const page = await context.newPage();
    const base = `http://127.0.0.1:${port}/${folder}${version}/`;
    // Any same-origin page will do as the course's page.
    await page.goto(base + 'offline-manifest.json');
    await page.evaluate(connect, base + 'frame.html');
    const call = (cmd, args) => page.evaluate(([c, a]) => window.call(c, a), [cmd, args]);
    if (name === 'halt') {
      const asked = new Promise((resolve) => { state.onAsked = resolve; });
      state.hold = name;
      const start = call('start');
      await asked;
      const at = Date.now();
      assert.deepEqual((await call('stop')).result, {stopped: true});
      const ended = await start;
      assert.deepEqual([ended.ok, ended.code, Date.now() - at < 5000], [false, 'stopped', true], JSON.stringify(ended));
      state.hold = state.onAsked = null;
    }
    if (name === 'look') {
      const open = async () => {
        await page.goto(base + 'offline-manifest.json');
        await page.evaluate(connect, base + 'frame.html');
      };
      await page.evaluate(() => navigator.serviceWorker.ready.then(() => 0));
      state.log.length = 0;
      await open();
      assert.equal((await call('hello')).result.kept.files, 0);
      assert.equal((await call('usage')).ok, true);
      await page.waitForTimeout(3000);
      assert.ok(await page.evaluate(() => !!document.querySelector('iframe').contentWindow.navigator.serviceWorker.controller));
      const asked = state.log.map((url) => path.basename(url));
      assert.deepEqual(asked.filter((n) => !['frame.html', 'frame.mjs', 'sw.js', 'offline-manifest.json'].includes(n)), []);
      assert.equal((await call('start')).ok, true);
      assert.equal((await call('run', BUILD)).result?.out, 'built\n');
      // Every file that the start and the build asked for, and the frame's own.
      // The browser keeps the worker's own script itself.
      const own = '/' + folder + version + '/';
      const used = [...new Set(state.log)].filter((url) => url.startsWith(own)).map((url) => url.slice(own.length))
        .filter((n) => n !== 'sw.js');
      assert.ok(used.includes('c-dev.json') && used.includes('prepared.gz'));
      // Not waitForFunction: it takes the promise itself for a yes.
      let lacking = used;
      for (const end = Date.now() + 150000; lacking.length && Date.now() < end; await page.waitForTimeout(1000))
        lacking = await page.evaluate(([b, all]) => Promise.all(all.map((n) => caches.match(b + n)))
          .then((kept) => all.filter((n, i) => !kept[i])), [base, used]);
      assert.deepEqual(lacking, [], 'not kept');
      state.online = false;
      // The course's own page is not the runtime's to keep: leave it open.
      await page.evaluate(() => document.querySelector('iframe').remove());
      await page.evaluate(connect, base + 'frame.html');
    }
    if (name === 'portal') state.hold = name;
    if (name === 'blocked')
      assert.equal(await page.evaluate(() => caches.keys().then(() => 'open', () => 'blocked')), 'blocked');
    const started = await call('start');
    assert.equal(started.ok, true, JSON.stringify(started));
    let stop;
    state.onAsked = () => {
      if (name === 'back') setTimeout(() => { state.hold = null; }, 40000);
      if (name === 'stop') stop = new Promise((done) => setTimeout(done, 8000)).then(() => call('interrupt'));
    };
    if (['halt', 'portal', 'blocked', 'look'].includes(name)) {
      if (name === 'portal') assert.equal(state.asked, 2);
      state.hold = null;
      const kept = name === 'blocked' ? 'blocked' : 'on';
      assert.equal(started.result.keeping, kept, JSON.stringify(started));
      const hello = (await call('hello')).result;
      assert.equal(hello.storage, name === 'blocked' ? 'blocked' : 'ok');
      const built = await call('run', BUILD);
      assert.equal(built.result?.out, 'built\n', JSON.stringify(built));
      return {case: name, passed: true};
    }
    state.hold = name;
    const from = await page.evaluate(() => performance.now());
    let timer;
    const first = await Promise.race([call('run', BUILD), new Promise((done) => {
      timer = setTimeout(() => done({silent: true}), LIMIT);
    })]);
    clearTimeout(timer);
    const events = await page.evaluate((t) => window.events.map((e) => ({...e, at: Math.round(e.at - t)})), from);
    const report = {case: name, file: state.file, asked: state.asked, first, events};
    assert.ok(state.asked > 0, name + ': the build asked for no disk file');
    const text = JSON.stringify(report);
    assert.ok(!first.silent, 'No answer: ' + text);
    assert.ok(!text.includes('Input/output error'), 'The network\'s fault looks like the program\'s: ' + text);
    if (!['missing', 'signin'].includes(name)) assert.deepEqual([events[0]?.event, events[0]?.state], ['network', 'waiting'], text);
    state.hold = null;
    if (name === 'back') {
      assert.deepEqual([first.ok, first.result?.status, first.result?.out], [true, 0, 'built\n'], text);
      assert.deepEqual(events.map((e) => e.state), ['waiting', 'ok'], text);
    } else if (name === 'signin') {
      assert.deepEqual([first.ok, first.result?.out, state.asked], [true, 'built\n', 2], text);
      assert.deepEqual(events.filter((e) => e.event === 'crash'), [], text);
    } else if (name === 'stop') {
      assert.equal((await stop).ok, true);
      assert.deepEqual([first.ok, first.result?.interrupted], [true, true], text);
    } else {
      assert.deepEqual([first.ok, first.code, events.at(-1).event, events.at(-1).code], [false, 'network', 'crash', 'network'], text);
      const again = await call('start');
      assert.equal(again.ok, true, JSON.stringify(again));
    }
    // With the network back, the next build works.
    const next = await call('run', BUILD);
    assert.deepEqual([next.ok, next.result?.status, next.result?.out], [true, 0, 'built\n'], JSON.stringify(next));
    return {...report, passed: true};
  } finally {
    await context.close();
    if (profile) fs.rmSync(profile, {recursive: true, force: true});
    server.closeAllConnections();
    server.close();
  }
}

async function main([site, version, ...cases]) {
  assert.ok(site && version, 'Usage: late.cjs SITE VERSION [CASE...]');
  const browser = await chromium.launch(OPTIONS);
  try {
    // Side by side: each spends most of its time waiting.
    const names = cases.length ? cases : ['never', 'back', 'stop', 'missing', 'signin', 'halt', 'portal', 'blocked', 'look'];
    const done = await Promise.allSettled(names.map((n) => check(n, browser, path.resolve(site), 'runtime-linux/', version)));
    for (const [i, r] of done.entries())
      console.log(JSON.stringify(r.value ?? {case: names[i], passed: false, error: String(r.reason?.message).slice(0, 1500)}));
    if (done.some((r) => r.status === 'rejected')) process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
