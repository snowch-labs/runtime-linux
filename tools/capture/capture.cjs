// SPDX-License-Identifier: MIT
// Build the runtime tree from the assembled base and the rebuilt supplement,
// capture the snapshot twice in fresh headless Chrome on 127.0.0.1, compare
// the two captures, and seal the first into the tree.
//
// Usage: node capture.cjs BASE SUPPLEMENT OUTPUT
//   BASE        the version folder assemble.py wrote, site/<version>
//   SUPPLEMENT  the tools folder build.sh wrote, with session and src/tcc
//   OUTPUT      a new folder. The tree goes to OUTPUT/runtime-linux/<version>/.
// Set CHROMIUM to the browser to use. Prints a JSON report.
//
// The capture runs at http://127.0.0.1:<port>/runtime-linux/<version>/, the
// same path as the hosted folder. Nothing in the guest's memory names a URL.
// The binding to https://snowch-labs.github.io/runtime-linux/<version>/ is
// written into profile-data.mjs afterwards, by stage().
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {serve} = require('./serve.cjs');
const stage = require('./stage.cjs');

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

async function captureOnce(port, version, toolchain) {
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
      return capture('/runtime-linux/' + args.version + '/', args);
    }, {version, tool: toolchain.tool, helper: toolchain.helper.toString('base64'),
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
  const tree = path.join(output, 'runtime-linux', version);
  fs.mkdirSync(path.dirname(tree), {recursive: true});
  fs.cpSync(base, tree, {recursive: true, errorOnExist: true, force: false});
  const report = {version, overlay: stage.overlay(tree, version)};
  const toolchain = stage.toolchain(supplement);
  const pages = new Map([
    ['/capture/', fs.readFileSync(path.join(__dirname, 'capture.html'))],
    ['/capture/capture.mjs', fs.readFileSync(path.join(__dirname, 'capture.mjs'))],
  ]);
  const server = await serve({tree, prefixes: ['/runtime-linux/' + version + '/'], pages});
  const captures = [];
  try {
    // Two independent captures from the same tree, each in a new browser.
    for (let i = 0; i < 2; i++) captures.push(await captureOnce(server.port, version, toolchain));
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
  console.log(JSON.stringify(report, null, 1));
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}
module.exports = {difference};
