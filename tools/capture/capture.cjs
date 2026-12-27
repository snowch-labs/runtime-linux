// SPDX-License-Identifier: MIT
// Build the runtime tree from the assembled base and the rebuilt supplement,
// capture the snapshot twice in fresh headless Chrome on 127.0.0.1, compare
// the two captures, and seal the first into the tree.
//
// Usage: node capture.cjs BASE SUPPLEMENT OUTPUT
//   BASE        the version folder assemble.py wrote, site/<version>
//   SUPPLEMENT  the tools folder build.sh wrote, with session, src/tcc,
//               src/libtcc1.a and src/include
//   OUTPUT      a new folder. The tree goes to OUTPUT/runtime-linux/<version>/,
//               and the files to upload, prepared.gz and this report as
//               capture.json, go to OUTPUT/snapshot/.
// Set CHROMIUM to the browser to use. Prints a JSON report.
// CAPTURE_METHOD is warm-gcc (the default) or normal. warm-gcc builds and
// runs one throwaway program with GCC before saving (see capture.mjs). The
// owner chose warm-gcc on 2026-12-20 while GCC is the default compiler. The
// report and its digest name the method.
// The digest's "sources" lists where the source of this snapshot can be
// had before any release exists (decision 39 of the release contract):
//   CAPTURE_SUPPLEMENT_REPORT  the JSON source.py printed
//   CAPTURE_SUPPLEMENT_URL     the URL of the supplement-source artifact of
//                              this run, which the workflow uploads first
//   CAPTURE_BASE_REPORT        the JSON assemble.py printed: the rc.4 base
//                              source asset, notices and licence texts
// In a workflow run (GITHUB_RUN_ID set), the capture fails if any of these is
// missing, or if the checkout is not clean.
//
// Every capture is scanned (scan.cjs) before it is sealed into the artifact:
// for this machine's paths, names and tokens, the capture server's address,
// URL hosts that are not the guest's own text, and the marker file that was
// in the host folder. The second capture is saved once more while the marker
// is there, to show that the scan finds it.
//
// The second capture is only compared with the first. It is not kept.
//
// The capture runs at http://127.0.0.1:<port>/runtime-linux/<version>/, the
// same path as the hosted folder (release/site.json). The scan shows that
// the state names neither that address nor the hosted one.
// The binding to https://snowch-labs.github.io/runtime-linux/<version>/ is
// written into profile-data.mjs afterwards, by stage().
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {execFileSync} = require('node:child_process');
const {serve} = require('./serve.cjs');
const scanner = require('./scan.cjs');
const stage = require('./stage.cjs');

const ROOT = path.resolve(__dirname, '../..');
const METHODS = ['warm-gcc', 'normal'];
const DEFAULT_METHOD = 'warm-gcc';

function method(env = process.env) {
  const value = env.CAPTURE_METHOD || DEFAULT_METHOD;
  assert.ok(METHODS.includes(value), 'Unexpected CAPTURE_METHOD ' + value);
  return value;
}

// Where the snapshot's source can be had before a release exists: the
// supplement source file uploaded by the same run (pinned in
// tools/supplement/source.sha256) with the newer guest package's source, the
// rc.4 base source asset, and this
// repository at the capture commit, with the rc.4 notices and licence texts.
function sources(commit, env = process.env) {
  const pin = fs.readFileSync(path.join(ROOT, 'tools/supplement/source.sha256'), 'utf8').trimEnd().split('  ');
  assert.equal(pin[1], 'supplement-source.tar', 'Unexpected source.sha256');
  const read = (name) => env[name] ? JSON.parse(fs.readFileSync(env[name], 'utf8')) : null;
  const made = read('CAPTURE_SUPPLEMENT_REPORT')?.[pin[1]] ?? null;
  if (made) assert.equal(made.sha256, pin[0], 'The supplement source differs from its pin');
  const base = read('CAPTURE_BASE_REPORT');
  const {repository} = stage.site();
  const github = 'https://github.com/' + repository;
  return {
    supplement: {artifact: 'supplement-source', file: pin[1], bytes: made?.bytes ?? null, sha256: pin[0],
      readme: 'supplement-README.md', url: env.CAPTURE_SUPPLEMENT_URL || null},
    base: base?.rc4?.source ?? null,
    // The release's base source: the same bytes, gzipped, and the source of the newer guest package.
    base_release_file: base?.source ?? null,
    // That package's source files, which the workflow puts in the supplement artifact as well.
    disk: base?.disk_source ?? null,
    repository: commit ? {commit, tree: github + '/tree/' + commit, archive: github + '/archive/' + commit + '.tar.gz'} : null,
    notices: base?.rc4?.notices ?? null,
    licences: base?.rc4?.licences ?? null,
  };
}

// The fields a workflow run must fill. Throws on the first one missing.
function requireSources(list) {
  for (const [key, value] of [['supplement.url', list.supplement.url], ['supplement.bytes', list.supplement.bytes],
    ['base', list.base], ['base_release_file', list.base_release_file],
    ['disk', list.disk], ['repository', list.repository],
    ['notices', list.notices], ['licences', list.licences]])
    assert.ok(value !== null && value !== undefined, 'Source list: ' + key + ' is missing');
  return list;
}

// The links a workflow checks after the capture: [url, bytes or null]. The
// supplement artifact needs a GitHub sign-in, so it is left out.
function links(list) {
  return [[list.base.url, list.base.bytes], [list.licences.bundle.url, list.licences.bundle.bytes],
    [list.repository.tree, null], [list.repository.archive, null], [list.notices.page, null],
    [list.notices.release, null], [list.licences.page, null]];
}
const SOURCE = ['runtime', 'tools/base', 'tools/capture', 'tools/supplement', 'release/site.json',
  '.github/workflows/capture.yml'];

// The commit the capture ran from, and the git object of each source path,
// so a release can check that it carries the snapshot with the same files.
// Null outside a git checkout; capture() refuses that in a workflow run.
function source() {
  const git = (...args) => execFileSync('git', ['-C', ROOT, ...args], {encoding: 'utf8'}).trim();
  try {
    return {commit: git('rev-parse', 'HEAD'), clean: git('status', '--porcelain') === '',
      objects: Object.fromEntries(SOURCE.map((name) => [name, git('rev-parse', 'HEAD:' + name)]))};
  } catch {
    return null;
  }
}

// The workflow run, when there is one.
function run() {
  const env = process.env;
  if (!env.GITHUB_RUN_ID) return null;
  return {repository: env.GITHUB_REPOSITORY, id: Number(env.GITHUB_RUN_ID),
    attempt: Number(env.GITHUB_RUN_ATTEMPT), workflow: env.GITHUB_WORKFLOW_REF, event: env.GITHUB_EVENT_NAME,
    url: env.GITHUB_SERVER_URL + '/' + env.GITHUB_REPOSITORY + '/actions/runs/' + env.GITHUB_RUN_ID,
    // Days the workflow keeps this run's artifacts: the snapshot, and its
    // source one day longer.
    retention_days: Number(env.CAPTURE_RETENTION_DAYS) || null,
    source_retention_days: Number(env.CAPTURE_SOURCE_RETENTION_DAYS) || null};
}

// A workflow run keeps the source longer than the snapshot, so the snapshot
// never outlives its source. GitHub keeps a public repository's artifacts at
// most 90 days.
function requireRetention(kept) {
  const snapshot = kept?.retention_days, source = kept?.source_retention_days;
  assert.ok(Number.isInteger(snapshot) && Number.isInteger(source) && snapshot >= 1 && source <= 90,
    'Retention: snapshot ' + snapshot + ' and source ' + source + ' days are not set within 1 to 90');
  assert.ok(source > snapshot, 'Retention: the source (' + source + ' days) must outlive the snapshot (' + snapshot + ' days)');
  return kept;
}

function playwrightVersion() {
  try {
    return require('playwright/package.json').version;
  } catch {
    return null;
  }
}

// Read the v86 state layout: a 32-byte header, a JSON block, then buffers and
// packed memory. Field names follow libv86.mjs save_state.
const HEADER = ['magic', 'version', 'flags', 'info_bytes', 'buffers', 'memory_bytes', 'packed_bytes', 'info_crc'];
function layout(raw) {
  const view = new DataView(raw.buffer, raw.byteOffset, raw.length);
  const header = Object.fromEntries(HEADER.map((name, i) => [name, view.getUint32(4 * i, true)]));
  const info = JSON.parse(raw.subarray(32, 32 + header.info_bytes).toString());
  return {header, info, rest: raw.length - 32 - header.info_bytes};
}

function leaves(value, prefix, out) {
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) leaves(item, prefix + '/' + key, out);
  } else out.set(prefix, value);
  return out;
}

// What differs between two captures. The memory after the JSON block is packed,
// so its bytes are compared only as a whole.
function difference(a, b) {
  const x = layout(a), y = layout(b);
  const header = HEADER.filter((name) => x.header[name] !== y.header[name]);
  const p = leaves(x.info.state, '', new Map()), q = leaves(y.info.state, '', new Map());
  const state = [...new Set([...p.keys(), ...q.keys()])].filter((key) => p.get(key) !== q.get(key));
  const buffers = x.info.buffers.map((n, i) => i).filter((i) => x.info.buffers[i] !== y.info.buffers[i]);
  return {
    same: a.equals(b), lengths: [a.length, b.length],
    header_fields_differing: Object.fromEntries(header.map((name) => [name, [x.header[name], y.header[name]]])),
    state_values: p.size, state_values_differing: state.length, state_examples: state.slice(0, 8),
    buffer_lengths_differing: buffers,
    after_info_bytes: [x.rest, y.rest],
    after_info_same: a.subarray(32 + x.header.info_bytes).equals(b.subarray(32 + y.header.info_bytes)),
  };
}

async function captureOnce(port, version, toolchain, method, probe) {
  const {chromium} = require('playwright');
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || undefined,
    headless: true,
    args: ['--no-proxy-server'],
  });
  const timer = setTimeout(() => browser.close(), 300000);
  try {
    // A fresh profile, no service workers, nothing stored.
    const context = await browser.newContext({serviceWorkers: 'block'});
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const outside = [];
    page.on('request', (r) => {
      const url = new URL(r.url());
      if (url.protocol !== 'blob:' && url.origin !== 'http://127.0.0.1:' + port) outside.push(url.origin);
    });
    page.setDefaultTimeout(240000);
    await page.goto('http://127.0.0.1:' + port + '/capture/');
    const started = Date.now();
    const marker = crypto.randomBytes(24).toString('hex');
    const result = await page.evaluate(async (args) => {
      const {capture} = await import('/capture/capture.mjs');
      return capture(args.folder, args);
    }, {folder: stage.folderPath(version), warmGcc: method === 'warm-gcc', tool: toolchain.tool, helper: toolchain.helper.toString('base64'),
      helperPin: stage.sha(toolchain.helper), marker, probe});
    assert.deepEqual(errors, []);
    assert.deepEqual(outside, [], 'Request off loopback');
    // The check of the check: saved while the marker file was there, the
    // state must hold it.
    if (probe) {
      const found = scanner.scan(Buffer.from(result.probe, 'base64'), {markers: [['marker', marker]]}).markers_found;
      assert.deepEqual(found, ['marker'], 'The scan did not find the marker in the host folder');
    }
    return {...result, probe: undefined, marker, ms: Date.now() - started, browser: browser.version()};
  } finally {
    clearTimeout(timer);
    await browser.close();
  }
}

async function main([base, supplement, output]) {
  assert.ok(base && supplement && output, 'Usage: capture.cjs BASE SUPPLEMENT OUTPUT');
  const version = path.basename(path.resolve(base));
  stage.hostedDirectory(version);
  assert.ok(!fs.existsSync(output), 'Output exists: ' + output);
  const baseSums = stage.sha(fs.readFileSync(path.join(base, 'SHA256SUMS')));
  const tree = stage.treePath(output, version);
  fs.mkdirSync(path.dirname(tree), {recursive: true});
  fs.cpSync(base, tree, {recursive: true, errorOnExist: true, force: false});
  const chosen = method();
  const report = {version, method: chosen, overlay: stage.overlay(tree, version)};
  const toolchain = stage.toolchain(supplement);
  const pages = new Map([
    ['/capture/', fs.readFileSync(path.join(__dirname, 'capture.html'))],
    ['/capture/capture.mjs', fs.readFileSync(path.join(__dirname, 'capture.mjs'))],
  ]);
  const server = await serve({tree, prefixes: [stage.folderPath(version)], pages});
  const port = server.port;
  const captures = [];
  try {
    // Two independent captures from the same tree, each in a new browser.
    // Only the second, which is not kept, is also saved with the marker.
    for (let i = 0; i < 2; i++) captures.push(await captureOnce(port, version, toolchain, chosen, i === 1));
  } finally {
    await server.close();
  }
  const sealed = captures.map((c) => stage.seal(c, toolchain.helper));
  for (const c of captures) assert.equal(c.machine, stage.machineKey(tree));
  report.captures = captures.map((c, i) => ({
    ms: c.ms, browser: c.browser, raw: sealed[i].spec.raw, gzip: sealed[i].spec.bytes,
    raw_sha256: stage.sha(sealed[i].raw), gzip_sha256: sealed[i].spec.sha256,
    // The terminal helper that TinyCC built in the guest from console.c.
    console: c.console,
  }));
  assert.deepEqual(captures[0].console, captures[1].console, 'The terminal helper differs between two captures');
  report.reproducible = difference(sealed[0].raw, sealed[1].raw);
  report.stage = stage.stage(tree, version, sealed[0], toolchain.helper);
  // Scan the snapshot as it will ship: the gzip in the tree, expanded with a
  // size limit.
  const shipped = scanner.expand(fs.readFileSync(path.join(tree, stage.STATE)));
  assert.equal(stage.sha(shipped), report.captures[0].raw_sha256);
  const guest = [...scanner.guestFiles(tree), toolchain.helper, ...toolchain.tool.map(([, b]) => Buffer.from(b, 'base64'))];
  report.scan = scanner.scan(shipped, {
    deny: ['127.0.0.1:' + port, 'localhost:' + port,
      ...scanner.local(process.env, [ROOT, path.resolve(output), path.resolve(base), path.resolve(supplement)])],
    markers: captures.map((c, i) => ['host-folder marker of capture ' + (i + 1), c.marker]),
    sources: guest,
  });
  report.scan.second_capture_marker_found_before_removal = true;
  assert.ok(report.scan.clean, 'The state scan found something: ' + JSON.stringify(report.scan));
  report.tree = {files: stage.listFiles(tree).length,
    bytes: stage.listFiles(tree).reduce((n, f) => n + fs.statSync(path.join(tree, f)).size, 0)};
  stage.verifyTree(tree);
  // What identifies this snapshot and how it was made. The workflow uploads
  // this report beside prepared.gz.
  const pin = stage.pins();
  const built = source();
  const list = sources(built?.commit);
  if (process.env.GITHUB_RUN_ID) {
    assert.ok(built?.clean, 'A workflow capture needs a clean checkout');
    requireSources(list);
    requireRetention(run());
  }
  report.digest = {
    artifact: stage.ARTIFACT,
    method: chosen,
    [stage.STATE]: {bytes: sealed[0].spec.bytes, sha256: sealed[0].spec.sha256},
    expanded: {bytes: sealed[0].spec.raw, sha256: report.captures[0].raw_sha256},
    tree: stage.describeTree(tree),
    base: {SHA256SUMS: baseSums},
    overlay: {SHA256SUMS: report.overlay.SHA256SUMS},
    source: built,
    sources: list,
    run: run(),
    tools: {browser: captures[0].browser, node: process.version, playwright: playwrightVersion()},
    supplement: Object.fromEntries(['session', 'src/tcc', 'src/libtcc1.a'].map((name) => [name, pin.get(name)])),
    second_capture: {bytes: report.captures[1].gzip, sha256: report.captures[1].gzip_sha256,
      same: report.reproducible.same, kept: false},
  };
  stage.writeArtifact(tree, path.join(output, stage.ARTIFACT), report);
  console.log(JSON.stringify(report, null, 1));
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args[0] === '--links') {
    // node capture.cjs --links capture.json: one "URL BYTES" line per link.
    for (const [url, bytes] of links(JSON.parse(fs.readFileSync(args[1], 'utf8')).digest.sources))
      console.log(url + (bytes === null ? '' : ' ' + bytes));
  } else {
    main(args).catch((e) => {
      console.error(e);
      process.exitCode = 1;
    });
  }
}
module.exports = {DEFAULT_METHOD, SOURCE, difference, links, method, requireRetention, requireSources, sources};
