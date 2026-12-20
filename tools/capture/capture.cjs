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
// CAPTURE_BASE_REPORT may name the JSON assemble.py printed. Its base source
// entry then goes into the digest.
//
// The second capture is only compared with the first. It is not kept.
//
// The capture runs at http://127.0.0.1:<port>/runtime-linux/<version>/, the
// same path as the hosted folder (release/site.json). Nothing in the guest's memory names a URL.
// The binding to https://snowch-labs.github.io/runtime-linux/<version>/ is
// written into profile-data.mjs afterwards, by stage().
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {serve} = require('./serve.cjs');
const stage = require('./stage.cjs');

const ROOT = path.resolve(__dirname, '../..');
// The files the snapshot's source includes from this repository.
const METHODS = ['warm-gcc', 'normal'];
const DEFAULT_METHOD = 'warm-gcc';

function method(env = process.env) {
  const value = env.CAPTURE_METHOD || DEFAULT_METHOD;
  assert.ok(METHODS.includes(value), 'Unexpected CAPTURE_METHOD ' + value);
  return value;
}

// Where the snapshot's source can be had before a release exists: the
// supplement source file uploaded by the same run (pinned in
// tools/supplement/source.sha256), the base source, and this repository at
// the capture commit.
function sources(commit, env = process.env) {
  const pin = fs.readFileSync(path.join(ROOT, 'tools/supplement/source.sha256'), 'utf8').trimEnd().split('  ');
  assert.equal(pin[1], 'supplement-source.tar', 'Unexpected source.sha256');
  const base = env.CAPTURE_BASE_REPORT ? JSON.parse(fs.readFileSync(env.CAPTURE_BASE_REPORT, 'utf8')).source : null;
  const repository = env.GITHUB_REPOSITORY || 'snowch-labs/runtime-linux';
  return {
    supplement: {artifact: 'supplement-source', file: 'supplement-source.tar', sha256: pin[0]},
    base,
    repository: commit ? {commit, archive: 'https://github.com/' + repository + '/archive/' + commit + '.tar.gz'} : null,
  };
}
const SOURCE = ['runtime', 'tools/base', 'tools/capture', 'tools/supplement', '.github/workflows/capture.yml'];

// The commit the capture ran from, and the git object of each source folder,
// so a release can check that it carries the snapshot with the same files.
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
    url: env.GITHUB_SERVER_URL + '/' + env.GITHUB_REPOSITORY + '/actions/runs/' + env.GITHUB_RUN_ID};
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

async function captureOnce(port, version, toolchain, method) {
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
    const result = await page.evaluate(async (args) => {
      const {capture} = await import('/capture/capture.mjs');
      return capture(args.folder, args);
    }, {folder: stage.folderPath(version), warmGcc: method === 'warm-gcc', tool: toolchain.tool, helper: toolchain.helper.toString('base64'),
      helperPin: stage.sha(toolchain.helper)});
    assert.deepEqual(errors, []);
    assert.deepEqual(outside, [], 'Request off loopback');
    return {...result, ms: Date.now() - started, browser: browser.version()};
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
  const captures = [];
  try {
    // Two independent captures from the same tree, each in a new browser.
    for (let i = 0; i < 2; i++) captures.push(await captureOnce(server.port, version, toolchain, chosen));
  } finally {
    await server.close();
  }
  const sealed = captures.map((c) => stage.seal(c, toolchain.helper));
  for (const c of captures) assert.equal(c.machine, stage.machineKey(tree));
  report.captures = captures.map((c, i) => ({
    ms: c.ms, browser: c.browser, raw: sealed[i].spec.raw, gzip: sealed[i].spec.bytes,
    raw_sha256: stage.sha(sealed[i].raw), gzip_sha256: sealed[i].spec.sha256,
  }));
  report.reproducible = difference(sealed[0].raw, sealed[1].raw);
  report.stage = stage.stage(tree, version, sealed[0], toolchain.helper);
  report.tree = {files: stage.listFiles(tree).length,
    bytes: stage.listFiles(tree).reduce((n, f) => n + fs.statSync(path.join(tree, f)).size, 0)};
  stage.verifyTree(tree);
  // What identifies this snapshot and how it was made. The workflow uploads
  // this report beside prepared.gz.
  const pin = stage.pins();
  const built = source();
  report.digest = {
    artifact: stage.ARTIFACT,
    method: chosen,
    [stage.STATE]: {bytes: sealed[0].spec.bytes, sha256: sealed[0].spec.sha256},
    expanded: {bytes: sealed[0].spec.raw, sha256: report.captures[0].raw_sha256},
    tree: stage.describeTree(tree),
    base: {SHA256SUMS: baseSums},
    overlay: {SHA256SUMS: report.overlay.SHA256SUMS},
    source: built,
    sources: sources(built?.commit),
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
  main(process.argv.slice(2)).catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}
module.exports = {DEFAULT_METHOD, difference, method, sources};
