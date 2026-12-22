// SPDX-License-Identifier: MIT
// Check a sealed runtime tree in headless Chrome. Every request is answered on
// 127.0.0.1. Nothing is sent to another host.
//
// Usage: node verify.cjs OUTPUT
//   OUTPUT  the folder capture.cjs wrote, with runtime-linux/<version>/
// Set CHROMIUM to the browser to use. Prints one JSON line per case.
// One case throttles the page's network to 10 Mbit/s with 40 ms latency. In
// another, the first request for each file fails, breaks off half way or gets
// no answer.
//
// The hosted cases load the tree from https://snowch-labs.github.io/, but
// Chrome resolves that name to a local HTTPS server with a throwaway
// certificate. That server answers as spike test 1 saw Pages answer: gzip for
// browsers, except gzip files, with the compressed Content-Length, and no
// COOP or COEP headers. So the page is not cross-origin isolated, and the
// runtime runs in cooperative mode on one core.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {chromium} = require('playwright');
const {serve} = require('./serve.cjs');
const stage = require('./stage.cjs');

const HOST = new URL(stage.site().origin).hostname;
const BLANK = Buffer.from('<!doctype html><meta charset="utf-8"><title>runtime-linux check</title>');
// A program that needs TinyCC's helper library: a user variadic function
// (__va_arg), unsigned long long to and from double (__floatundidf,
// __fixunsdfdi) and alloca.
const HELPED = '#include <stdio.h>\n#include <stdarg.h>\n#include <alloca.h>\n#include <string.h>\n' +
  'static int sum(int n, ...) { va_list ap; va_start(ap, n); int s = 0;\n' +
  '  for (int i = 0; i < n; i++) s += va_arg(ap, int); va_end(ap); return s; }\n' +
  'int main(void) { volatile unsigned long long u = 18446744073709551615ULL; volatile double big = 1e19;\n' +
  '  double d = (double)u; unsigned long long v = (unsigned long long)big;\n' +
  '  char *p = alloca(8); strcpy(p, "alloca");\n' +
  '  printf("%d %.0f %llu %s\\n", sum(3, 1, 2, 3), d, v, p); return 0; }\n';
// A program that asks, for the terminal helper.
const ASKS = '#include <stdio.h>\nint main(void) { int n; printf("Number: ");\n' +
  '  while (scanf("%d", &n) != 1) { getchar(); printf("Again: "); }\n' +
  '  printf("Got %d.\\n", n); while (n == 7) { } return 0; }\n';
// Asks too, while a child of its own loops.
const BUSY = '#include <stdio.h>\n#include <unistd.h>\nint main(void) { int n; if (!fork()) for (;;) { }\n' +
  '  printf("Number: "); fflush(stdout); scanf("%d", &n); return 0; }\n';
// Starts processes without end, each of which starts the next and ends. All
// ignore Ctrl+C. It stops by itself after 60 seconds if nothing else ends it.
const STORM = 'trap "" INT\n[ $(cut -d. -f1 /proc/uptime) -lt $1 ] || exit\nsh /tmp/storm $1 &\n';
const HELPED_OUT = '6 18446744073709551616 10000000000000000000 alloca\n';

// A throwaway certificate for the local HTTPS server. It is never kept.
function certificate() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-linux-tls-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-nodes', '-days', '1', '-subj', '/CN=' + HOST, '-addext', 'subjectAltName=DNS:' + HOST,
      '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem')], {stdio: 'ignore'});
    return {key: fs.readFileSync(path.join(dir, 'key.pem')), cert: fs.readFileSync(path.join(dir, 'cert.pem'))};
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
}

// Runs in the page. Start the runtime, then compile and run C with TinyCC
// (only a restored guest has it) and with GCC. Every case checks that the
// LLVM linker plugin is hidden. more: also make a static library with ar,
// ranlib and nm, run Python twice and run GDB's Python. asks: also type into
// a program, stop one with Ctrl+C, check one on input sets, and stop a script.
async function exercise({folder, helped, more, asks, busy, storm}) {
  const runtime = await import(folder + 'runtime.mjs');
  const owner = new AbortController();
  let failure = null;
  const network = [];
  const started = performance.now();
  const {vm, guest, restored} = await runtime.launch(owner.signal, (e) => { failure = String(e); },
    {network: (e) => network.push(e.state)});
  const result = {restored, ready_ms: Math.round(performance.now() - started),
    isolated: crossOriginIsolated, secure: isSecureContext};
  try {
    result.nproc = (await guest.run('nproc')).out.trim();
    result.plugins = (await guest.run('ls -A /usr/lib/bfd-plugins')).out;
    result.disk_wait = (await guest.run('cat /sys/block/sd?/device/timeout')).out;
    if (asks) {
      const {createConsole, TOOL} = await import(folder + 'console.mjs');
      const source = await (await fetch(folder + 'console.c')).text();
      if (restored) {
        // The helper in the snapshot is what this version's console.c and
        // TinyCC make, and holds nothing of libtcc1.a: without that library
        // it has the same bytes (components.json says so).
        const again = await guest.run('cat > /tmp/again.c && cd /tmp && ' + runtime.tinycc.command +
          ' -o again again.c' + runtime.tinycc.libraries + ' && cmp again ' + TOOL + ' && ' + runtime.tinycc.command +
          ' -o bare again.c' + runtime.tinycc.libraries.replace(' /tmp/tiny/libtcc1.a', '') + ' && cmp bare again && stat -c %s again && sha256sum < again',
        source);
        result.helper_rebuilt = {status: again.status, out: again.out, err: again.err.slice(0, 400)};
      }
      const terminal = createConsole({guest, source, built: restored, compile: (a, b) => 'gcc -std=gnu17 -O1 -o ' + b + ' ' + a});
      const build = await guest.run('mkdir -p /tmp/asks && cd /tmp/asks && gcc -x c -o program -', asks);
      if (build.status) throw Error(build.err);
      const at = {directory: '/tmp/asks', seconds: 20};
      const states = [];
      const step = async (answer) => { const {state, status, out} = await answer; states.push([state, status, out]); };
      await step(terminal.open(at));
      await step(terminal.type({line: 'x'}));
      await step(terminal.type({line: '5'}));
      await step(terminal.open(at));
      await step(terminal.type({line: '7'}));
      await step(terminal.interrupt());
      result.asks = states;
      result.checks = (await terminal.check({...at, sets: [{lines: ['1']}, {lines: ['x', '2']}]}))
        .map(({state, status, turns}) => [state, status, turns]);
      // Ctrl+C for a script, with the program's own process group, and one
      // that ignores it.
      result.interrupts = [];
      for (const [script, options] of [['echo on; timeout 60 sleep 50; echo after', {signals: true}],
        ['trap "" INT; echo on; while :; do :; done', {signals: true}], ['echo on; sleep 50', {}]]) {
        const run = guest.run(script, '', options);
        await new Promise((done) => setTimeout(done, 2500));
        await guest.interrupt();
        const r = await run;
        result.interrupts.push([r.status, r.out, r.interrupted]);
      }
      // The limit counts a child that loops while the program asks.
      const slow = await guest.run('cat > /tmp/busy.c && gcc -o /tmp/busy /tmp/busy.c', busy);
      if (slow.status) throw Error(slow.err);
      const first = await terminal.open({directory: '/tmp', program: './busy', seconds: 2});
      await new Promise((done) => setTimeout(done, 4000));
      const last = await terminal.more();
      result.busy = [first.state, first.out, last.state, last.ms < 3000,
        (await guest.run('for p in /proc/[0-9]*; do read -r n < $p/comm && [ "$n" = busy ] && echo $p; done')).out];
      const wild = guest.run('cat > /tmp/storm; set -- $(($(cut -d. -f1 /proc/uptime) + 60)); ' +
        'timeout 70 sh -c \'trap "" INT; sh /tmp/storm \'$1\'; while :; do sleep 1; done\'', storm, {signals: true});
      await new Promise((done) => setTimeout(done, 3000));
      const asked = performance.now();
      const answer = await guest.interrupt();
      result.storm = [answer.ended, performance.now() - asked < 9000, // 130 when the outer shell, which kept the Ctrl+C, ended before its own kill.
        answer.ended && [130, 137].includes((await wild).status),
        answer.ended && (await guest.run('echo next')).out];
      result.files_stay = (await guest.run('ls /tmp/asks')).out;
    }
    if (restored) {
      // What the snapshot carries beyond the base guest, where it is used.
      const carried = await guest.run('cd / && sha256sum tmp/session tmp/tiny/tcc tmp/tiny/libtcc1.a ' +
        'tmp/tiny/include/*.h');
      result.carried = carried.out;
      // The capture removed the copies it put in the host folder.
      const host = await guest.run('ls -A /mnt/host');
      result.host_folder = {status: host.status, out: host.out};
      const tiny = await guest.run(runtime.tinycc.command + ' -o /tmp/tiny-hello -' +
        runtime.tinycc.libraries + ' && /tmp/tiny-hello',
      '#include <stdio.h>\nint main(void){puts("hello from TinyCC");return 0;}\n');
      result.tinycc = {status: tiny.status, out: tiny.out, err: tiny.err.slice(0, 400)};
      const library = await guest.run(runtime.tinycc.command + ' -o /tmp/tiny-helped -' +
        runtime.tinycc.libraries + ' && /tmp/tiny-helped', helped);
      result.helper_library = {status: library.status, out: library.out, err: library.err.slice(0, 400)};
    }
    await vm.prepareCompiler();
    const gcc = await guest.run('gcc -std=c17 -Wall -Wextra -x c -o /tmp/gcc-hello - && /tmp/gcc-hello',
      '#include <stdio.h>\nint main(void){int s=0;for(int i=1;i<=10;i++)s+=i;printf("GCC sum %d\\n",s);return 0;}\n');
    result.gcc = {status: gcc.status, out: gcc.out, err: gcc.err.slice(0, 400)};
    if (more) {
      const one = async (script, input) => {
        const t = performance.now();
        const r = await guest.run(script, input);
        return {status: r.status, out: r.out, err: r.err.slice(0, 400), ms: Math.round(performance.now() - t)};
      };
      result.ar = await one('cd /tmp && gcc -c -x c -o add.o - && ar rcs libadd.a add.o && ranlib libadd.a && ' +
        'nm libadd.a', 'int add(int a, int b) { return a + b; }\n');
      const python = 'python3 -c "import enum, json, re; print(2 + 2)"';
      result.python = [await one(python), await one(python)];
      result.gdb_python = await one("gdb -q -batch -ex 'python print(2 + 2)'");
    }
  } finally {
    await guest.close();
  }
  result.failure = failure;
  result.network = network;
  return result;
}

async function check(browser, {name, origin, folder, server, expect, throttle, more, asks}) {
  const context = await browser.newContext({serviceWorkers: 'block', ignoreHTTPSErrors: origin.startsWith('https:')});
  const page = await context.newPage();
  page.setDefaultTimeout(300000);
  const errors = [], requests = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('request', (r) => requests.push(r.url()));
  const from = server.log.length;
  try {
    await page.goto(origin + '/check/');
    if (throttle) {
      // Chrome's own network throttle, for this page's requests.
      const cdp = await context.newCDPSession(page);
      await cdp.send('Network.enable');
      await cdp.send('Network.emulateNetworkConditions', {offline: false, latency: 40,
        downloadThroughput: throttle * 1e6 / 8, uploadThroughput: throttle * 1e6 / 8});
    }
    const result = await page.evaluate(exercise, {folder: origin + folder, helped: HELPED, more: Boolean(more),
      asks: asks && ASKS, busy: BUSY, storm: STORM});
    const served = server.log.slice(from).map((row) => row.path);
    const faults = server.log.slice(from).filter((row) => row.fault).length;
    const report = {case: name, faults, origin, folder, ...result,
      state_requested: served.includes(folder + stage.STATE)};
    // Every request stays on this origin, or is a blob the loader made.
    for (const url of requests) assert.ok(url.startsWith(origin + '/') || url.startsWith('blob:' + origin + '/'), url);
    assert.deepEqual(errors, []);
    assert.equal(result.failure, null);
    assert.equal(result.secure, true);
    assert.equal(result.isolated, false);
    assert.equal(result.nproc, '1');
    assert.equal(result.restored, expect.restored, name + ': restored');
    assert.equal(result.plugins, 'liblto_plugin.so\n', name + ': the LLVM linker plugin is not hidden');
    assert.equal(result.disk_wait, '3600\n3600\n', name + ': how long the guest waits for its disk');
    if (asks) {
      assert.deepEqual(result.asks, [['wait', 0, 'Number: '], ['wait', 0, 'Again: '], ['exit', 0, 'Got 5.\n'],
        ['wait', 0, 'Number: '], ['run', 0, 'Got 7.\n'], ['exit', 130, '']], name + ': typed input');
      assert.deepEqual(result.checks, [['exit', 0, ['Number: ', 'Got 1.\n']],
        ['exit', 0, ['Number: ', 'Again: ', 'Got 2.\n']]], name + ': input sets');
      assert.deepEqual(result.interrupts, [[130, 'on\n', true], [137, 'on\n', true], [137, 'on\n', true]],
        name + ': interrupts');
      assert.deepEqual(result.busy, ['run', 'Number: ', 'time', true, ''], name + ': a child that loops');
      assert.deepEqual(result.storm, [true, true, true, 'next\n'], name + ': processes without end');
      assert.equal(result.files_stay, 'program\n');
      if (expect.restored) assert.equal(result.helper_rebuilt.status, 0, 'The helper is not what console.c makes: ' +
        JSON.stringify(result.helper_rebuilt));
    }
    // Each kind of fault at least three times, and the page heard of it.
    if (server.unsteady) assert.ok(faults >= 9 && result.network.includes('waiting') && result.network.at(-1) === 'ok',
      name + ': ' + faults + ' faults, ' + result.network);
    if (more) {
      assert.deepEqual([result.ar.status, /^0+ T add$/m.test(result.ar.out)], [0, true], 'ar, ranlib and nm');
      for (const run of result.python) assert.deepEqual([run.status, run.out], [0, '4\n'], 'Python');
      assert.deepEqual([result.gdb_python.status, result.gdb_python.out], [0, '4\n'], "GDB's Python");
    }
    assert.equal(report.state_requested, expect.stateRequested, name + ': snapshot requested');
    if (expect.restored) {
      assert.deepEqual([result.tinycc.status, result.tinycc.out], [0, 'hello from TinyCC\n']);
      assert.deepEqual([result.helper_library.status, result.helper_library.out], [0, HELPED_OUT]);
      const pin = stage.pins();
      const headers = [...pin.keys()].filter((name) => name.startsWith('src/include/')).sort();
      assert.equal(result.carried, [['session', 'tmp/session'], ['src/tcc', 'tmp/tiny/tcc'],
        ['src/libtcc1.a', 'tmp/tiny/libtcc1.a'],
        ...headers.map((name) => [name, 'tmp/tiny/include/' + path.basename(name)])]
        .map(([name, at]) => pin.get(name) + '  ' + at + '\n').join(''), 'Snapshot carries other tools');
      assert.deepEqual(result.host_folder, {status: 0, out: ''}, 'Host folder is not empty');
    } else assert.equal(result.tinycc, undefined);
    assert.deepEqual([result.gcc.status, result.gcc.out], [0, 'GCC sum 55\n']);
    console.log(JSON.stringify({...report, passed: true}));
  } finally {
    await context.close();
  }
}

async function main([output]) {
  assert.ok(output, 'Usage: verify.cjs OUTPUT');
  const parent = path.dirname(stage.treePath(output, 'v0.0.0'));
  const [version, ...more] = fs.readdirSync(parent).filter((name) => name !== 'snapshot');
  assert.equal(more.length, 0, 'Expected one version');
  const tree = stage.treePath(output, version);
  const before = stage.verifyTree(tree);
  assert.ok(before.has(stage.STATE), 'Tree has no snapshot');
  const canonical = stage.folderPath(version);
  const moved = canonical.replace(/[^/]+\/$/, 'moved/');
  const pages = new Map([['/check/', BLANK]]);
  const prefixes = [canonical, moved];
  const local = await serve({tree, prefixes, pages});
  const hosted = await serve({tree, prefixes, pages, options: {pages: true, tls: certificate()}});
  const damaged = await serve({tree, prefixes, pages,
    options: {pages: true, tls: certificate(), damage: new Set([stage.STATE])}});
  const unsteady = Object.assign(await serve({tree, prefixes, pages, options: {unsteady: true}}), {unsteady: true});
  const servers = [local, hosted, damaged, unsteady];
  try {
    const loopback = 'http://127.0.0.1:' + local.port;
    const https = 'https://' + HOST;
    const cases = [
      {name: 'loopback, hosted path', origin: loopback, folder: canonical, server: local, more: true, asks: true,
        expect: {restored: true, stateRequested: true}},
      // A slow but steady network still restores: the restore deadline
      // counts time without progress, not the whole download.
      {name: 'loopback, hosted path, 10 Mbit/s', origin: loopback, folder: canonical, server: local, throttle: 10,
        expect: {restored: true, stateRequested: true}},
      // Every file fails once in some way, during the start and after it.
      {name: 'loopback, unsteady network', origin: 'http://127.0.0.1:' + unsteady.port, folder: canonical,
        server: unsteady, expect: {restored: true, stateRequested: true}},
      {name: 'simulated Pages, hosted path', origin: https, folder: canonical, server: hosted,
        expect: {restored: true, stateRequested: true}},
      {name: 'simulated Pages, other path', origin: https, folder: moved, server: hosted, asks: true,
        expect: {restored: false, stateRequested: false}},
      {name: 'simulated Pages, hosted path, damaged snapshot', origin: https, folder: canonical,
        server: damaged, expect: {restored: false, stateRequested: true}},
      // The loader lets any loopback folder restore, for local and offline use.
      {name: 'loopback, other path', origin: loopback, folder: moved, server: local,
        expect: {restored: true, stateRequested: true}},
    ];
    for (const item of cases) {
      const target = item.origin === https ? item.server.port : null;
      const rules = (target ? 'MAP ' + HOST + ':443 127.0.0.1:' + target + ',' : '') +
        'MAP * ~NOTFOUND,EXCLUDE 127.0.0.1';
      const browser = await chromium.launch({
        executablePath: process.env.CHROMIUM || undefined,
        headless: true,
        args: ['--no-proxy-server', '--host-resolver-rules=' + rules],
      });
      try {
        await check(browser, item);
      } finally {
        await browser.close();
      }
    }
  } finally {
    for (const server of servers) await server.close();
  }
  // The checks changed no byte of the tree.
  assert.deepEqual(stage.verifyTree(tree), before);
  console.log(JSON.stringify({version, snapshot: before.get(stage.STATE),
    bytes: fs.statSync(path.join(tree, stage.STATE)).size, unchanged: true}));
}

main(process.argv.slice(2)).catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
