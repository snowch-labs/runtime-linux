// SPDX-License-Identifier: MIT
// Try the add-on `gpu`, files beside the runtime, in headless Chrome: a make.py output, through the frame, as a
// course uses it. The programs, right and wrong ones, and what they must print come from the add-on's own source
// file, sources/gpu/runtime-gpu-source.tar.gz (tests/linux). Four visitors, each with a browser profile of its own:
// 1. network: `add` puts exactly the listed files and notices into Linux, and every program does what it should;
// 2. saved: core, clang and gpu are saved, no other set. Without a network a new visit builds and runs programs;
// 3. missing: core and clang are saved. Without a network `add` says which add-on is missing, and Linux goes on;
// 4. off: the add-on is switched off in status.json and its files are gone, as release/off.json does it. `add`
//    says so, its notices and source are still served, and Linux and the other sets still work.
//
// Usage: node offline/addon-check.cjs OUT/site VERSION [VISITOR...]
//   Set CHROMIUM to the browser. Playwright comes from tools/capture (npm ci there).
const assert = require('node:assert/strict'), fs = require('node:fs'), http = require('node:http'), os = require('node:os'), path = require('node:path');
const {createHash} = require('node:crypto'), {createRequire} = require('node:module'), {execFileSync} = require('node:child_process');
const {pathToFileURL} = require('node:url');
let chromium;
try { ({chromium} = createRequire(path.join(__dirname, '../tools/capture/package.json'))('playwright')); } catch { ({chromium} = require('playwright')); }
const [site, version, ...only] = process.argv.slice(2);
if (!version) throw Error('usage: addon-check.cjs OUT/site VERSION [VISITOR...]');
const NAME = 'gpu', SOURCE = 'sources/gpu/runtime-gpu-source.tar.gz';
const TYPES = {'.html': 'text/html', '.mjs': 'text/javascript', '.js': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm'};
const root = `/runtime-linux/${version}/`, folder = path.join(site, root);
const manifest = JSON.parse(fs.readFileSync(path.join(folder, 'offline-manifest.json'))), set = manifest.sets[NAME];
assert.ok(set, `${version} has no add-on ${NAME}`);
const rows = new Map(manifest.files.map((f) => [f.path, f]));

// A server of its own for each visitor: what one switches off, another still gets.
async function serve() {
  const state = {online: true, off: []};
  const server = http.createServer((request, response) => {
    if (!state.online) return request.socket.destroy();
    const at = decodeURIComponent(new URL(request.url, 'http://x').pathname), file = path.join(site, path.normalize(at));
    let data;
    if (at === '/runtime-linux/status.json') data = JSON.stringify({runtime: 'runtime-linux', versions: {[version]: {state: 'hosted', ...(state.off.length ? {off: state.off} : {})}}});
    else if (!state.off.some((n) => at.startsWith(root + n + '/')) && fs.existsSync(file) && fs.statSync(file).isFile()) data = fs.readFileSync(file);
    if (data === undefined) return response.writeHead(404).end();
    response.writeHead(200, {'content-type': TYPES[path.extname(at)] ?? 'application/octet-stream', 'cache-control': 'no-store'}).end(data);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return Object.assign(state, {address: `http://127.0.0.1:${server.address().port}${root}`, close: () => server.close()});
}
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
const good = (reply) => { assert.equal(reply.ok, true, JSON.stringify(reply)); return reply.result; };

(async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'addon-'));
  execFileSync('tar', ['xzf', path.join(folder, SOURCE), '-C', work, '--strip-components=1']);
  const {files, tests, wrong} = await import(pathToFileURL(path.join(work, 'tests/linux/programs.mjs')).href);
  const put = 'set -e; mkdir -p /tmp/w; cd /tmp/w\n' + Object.entries(files).map(([n, text]) => {
    assert.ok(!text.includes('\nEND_OF_FILE') && text.endsWith('\n'));
    return `cat > ${n} <<'END_OF_FILE'\n${text}END_OF_FILE\n`;
  }).join('');
  // Each program is two commands: the build, and the run when there is one.
  const steps = (chosen) => chosen.flatMap((t) => [['run', {script: `cd /tmp/w && ${set.to}/gpucc ${t.build}`}],
    ...(t.run ? [['run', {script: `cd /tmp/w && ${t.run}`}]] : [])]);
  const judge = (chosen, replies, where) => {
    for (const t of chosen) {
      let step = good(replies.shift());
      if (t.run) {
        assert.deepEqual([step.status, step.out, step.err], [0, '', ''], where + ': gpucc ' + t.build);
        step = good(replies.shift());
      }
      const problem = wrong(t, step);
      assert.ok(!problem, `${where}: gpucc ${t.build}: ${problem} is not as expected\n${JSON.stringify(step, null, 1)}`);
    }
    return chosen.length;
  };
  const browser = await chromium.launch({executablePath: process.env.CHROMIUM || undefined});
  const visitor = async (name, act) => {
    if (only.length && !only.includes(name)) return;
    const began = Date.now(), web = await serve(), context = await browser.newContext();
    const visit = async (commands) => {
      const page = await context.newPage();
      page.setDefaultTimeout(0);
      await page.goto(web.address + 'frame.html');
      await page.evaluate(() => navigator.serviceWorker.ready.then(() => 0));
      const out = await page.evaluate(talk, commands);
      await page.close();
      return out;
    };
    try {
      console.log(`${name}: right, ${await act(web, visit)} (${((Date.now() - began) / 1000).toFixed(0)} s)`);
    } catch (error) { error.message = name + ': ' + error.message; throw error; }
    finally { await context.close(); web.close(); }
  };
  const few = tests.filter((t) => /^(add\.cu -o|-Wall rows\.cu)/.test(t.build)), start = ['start'], add = ['add', {set: NAME}];
  assert.equal(few.length, 2);
  try {
    const all = await Promise.allSettled([
      visitor('network', async (web, visit) => {
        const [started, added, sums, made, ...ran] = await visit([start, add, ['run', {script: `cd ${set.to} && sha256sum *`}], ['run', {script: put}], ...steps(tests)]);
        good(started); good(made);
        const listed = [...set.files, ...set.notices];
        assert.deepEqual([good(added).folder, added.result.files], [set.to, listed.length]);
        assert.deepEqual(good(sums).out.trim().split('\n').sort(),
          listed.map((p) => rows.get(p).sha256 + '  ' + p.split('/').at(-1)).sort(), 'the files in Linux are those of the manifest');
        return judge(tests, ran, 'network') + ' programs';
      }),
      visitor('saved', async (web, visit) => {
        good((await visit([['save', {sets: ['clang', NAME]}]]))[0]);
        web.online = false;
        const [hello, started, added, made, ...ran] = await visit([['hello'], start, add, ['run', {script: put}], ...steps(few)]);
        const have = good(hello).sets;
        assert.deepEqual([have.core, have.clang, have[NAME], have.other], [true, true, true, false], JSON.stringify(have));
        good(started); good(added); good(made);
        return judge(few, ran, 'saved') + ' programs without a network';
      }),
      visitor('missing', async (web, visit) => {
        good((await visit([['save', {sets: ['clang']}]]))[0]);
        web.online = false;
        const [started, refused, still] = await visit([start, add, ['run', {script: 'echo works'}]]);
        good(started);
        assert.deepEqual([refused.ok, refused.code, good(still).out], [false, 'offline-missing', 'works\n'], JSON.stringify(refused));
        assert.ok(refused.error.includes(set.title));
        return refused.error;
      }),
      visitor('off', async (web, visit) => {
        web.off = [NAME];
        for (const [p, status] of [[set.files[0], 404], [set.notices[0], 200], [SOURCE, 200]]) assert.equal((await fetch(web.address + p)).status, status, p);
        const [started, refused, still] = await visit([start, add, ['run', {script: 'cd /tmp && echo "int main(){return 7;}" >x.c && gcc x.c -o x; ./x; echo $?'}]]);
        good(started);
        assert.deepEqual([refused.ok, refused.code, good(still).out], [false, 'set-off', '7\n'], JSON.stringify(refused));
        return refused.error;
      }),
    ]);
    const failed = all.filter((r) => r.status === 'rejected');
    for (const {reason} of failed) console.error(reason);
    if (failed.length) process.exitCode = 1;
  } finally { await browser.close(); fs.rmSync(work, {recursive: true}); }
})().catch((error) => { console.error(error); process.exit(1); });
