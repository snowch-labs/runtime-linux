// SPDX-License-Identifier: MIT
// Try an add-on of files beside the runtime in headless Chrome, before any release carries one.
// It serves a released version folder with this repository's frame.mjs and sw.js, and puts the
// add-on's files and notices into its manifest, as a build would. Then, through the frame:
// 1. `add` puts the files into Linux, and SCRIPT runs with them;
// 2. with a saved copy and no network, a new visit does the same;
// 3. with the add-on switched off in status.json, `add` says so and Linux still works.
//
// Usage: node offline/addon-check.cjs SITE VERSION NAME FILES NOTICES SCRIPT EXPECTED
//   SITE holds runtime-linux/<version>/. FILES and NOTICES are folders. SCRIPT is a shell script for
//   Linux, EXPECTED the text that it must print. Set CHROMIUM to the browser.
const assert = require('node:assert/strict'), fs = require('node:fs'), http = require('node:http'), path = require('node:path');
const {createHash} = require('node:crypto'), {createRequire} = require('node:module');
let chromium;
try { ({chromium} = createRequire(path.join(__dirname, '../tools/capture/package.json'))('playwright')); } catch { ({chromium} = require('playwright')); }
const [site, version, name, files, notices, script, expected] = process.argv.slice(2);
if (!expected) throw Error('usage: addon-check.cjs SITE VERSION NAME FILES NOTICES SCRIPT EXPECTED');
const TYPES = {'.html': 'text/html', '.mjs': 'text/javascript', '.js': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm'};
const root = `/runtime-linux/${version}/`, extra = new Map();
const list = (folder, to) => fs.readdirSync(folder).filter((n) => fs.statSync(path.join(folder, n)).isFile()).sort()
  .map((n) => { extra.set(to + n, fs.readFileSync(path.join(folder, n))); return to + n; });
const manifest = JSON.parse(fs.readFileSync(path.join(site, root, 'offline-manifest.json')));
const set = {title: 'Add-on under test', to: '/opt/' + name, files: list(files, name + '/'), notices: list(notices, `licences/${name}/`)};
for (const own of ['frame.mjs', 'sw.js']) extra.set(own, fs.readFileSync(path.join(__dirname, own)));
const pin = (p, kind) => ({path: p, size: extra.get(p).length, sha256: createHash('sha256').update(extra.get(p)).digest('hex'), kind});
manifest.files = [...manifest.files.filter((f) => !extra.has(f.path)), ...['frame.mjs', 'sw.js', ...set.files].map((p) => pin(p, 'runtime')),
  ...set.notices.map((p) => pin(p, 'notice'))];
manifest.sets[name] = set;
extra.set('offline-manifest.json', Buffer.from(JSON.stringify(manifest)));
let off = [], online = true;
const server = http.createServer((request, response) => {
  if (!online) return request.socket.destroy();
  const at = decodeURIComponent(new URL(request.url, 'http://x').pathname), file = path.join(site, path.normalize(at));
  let data;
  if (at === '/runtime-linux/status.json') data = JSON.stringify({runtime: 'runtime-linux', versions: {[version]: {state: 'hosted', ...(off.length ? {off} : {})}}});
  else if (at.startsWith(root) && extra.has(at.slice(root.length)) && !(off.includes(name) && at.startsWith(root + name + '/'))) data = extra.get(at.slice(root.length));
  else if (fs.existsSync(file) && fs.statSync(file).isFile()) data = fs.readFileSync(file);
  if (data === undefined) return response.writeHead(404).end();
  response.writeHead(200, {'content-type': TYPES[path.extname(at)] ?? 'application/octet-stream', 'cache-control': 'no-store'}).end(data);
});
// Runs in the frame: connect, then send each command and give its reply.
const talk = async (commands) => {
  const {port1, port2} = new MessageChannel(), wait = new Map();
  port1.onmessage = ({data}) => { if (!data.event && !data.progress) wait.get(data.id)?.(data); };
  const connected = new Promise((done) => wait.set(0, done));
  window.postMessage({type: 'connect'}, location.origin, [port2]);
  await connected;
  const out = [];
  for (const [i, [cmd, args]] of commands.entries()) {
    port1.postMessage({id: i + 1, cmd, args});
    out.push(await new Promise((done) => wait.set(i + 1, done)));
  }
  return out;
};
(async () => {
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const browser = await chromium.launch({executablePath: process.env.CHROMIUM || undefined}), context = await browser.newContext();
  const visit = async (commands) => {
    const page = await context.newPage();
    page.setDefaultTimeout(0);
    await page.goto(`http://127.0.0.1:${server.address().port}${root}frame.html`);
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => 0));
    const out = await page.evaluate(talk, commands);
    await page.close();
    return out;
  };
  const text = fs.readFileSync(script, 'utf8'), want = fs.readFileSync(expected, 'utf8');
  const works = ([started, added, ran], where) => {
    assert.equal(started.ok, true, JSON.stringify(started)); assert.equal(added.ok, true, JSON.stringify(added));
    assert.deepEqual([added.result.set, added.result.folder, added.result.files], [name, set.to, set.files.length + set.notices.length]);
    assert.deepEqual([ran.result?.status, ran.result?.out], [0, want], JSON.stringify(ran));
    console.log(where + ': right');
  };
  try {
    works(await visit([['start'], ['add', {set: name}], ['run', {script: text}]]), 'with a network');
    const [saved] = await visit([['save', {}]]);
    assert.equal(saved.result?.complete, true, JSON.stringify(saved));
    online = false;
    works(await visit([['start'], ['add', {set: name}], ['run', {script: text}]]), 'saved, without a network');
    online = true; off = [name];
    const [, refused, still] = await visit([['start'], ['add', {set: name}], ['run', {script: 'echo works'}]]);
    assert.deepEqual([refused.ok, refused.code, still.result.out], [false, 'set-off', 'works\n']);
    console.log('switched off: ' + refused.error);
  } finally { await browser.close(); server.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
