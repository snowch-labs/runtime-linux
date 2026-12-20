// SPDX-License-Identifier: MIT
// seal.cjs on small fixtures. No downloads, no browser.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {gzipSync} = require('node:zlib');
const stage = require('../capture/stage.cjs');
const {seal} = require('./seal.cjs');

const {sha} = stage;
const VERSION = 'v0.2.0-rc.1';
const RUNTIME = path.resolve(__dirname, '../../runtime');

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-seal-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

// A base tree like assemble.py's, as in tools/capture/stage.test.cjs: two
// disks of 4-byte blocks and one pack that holds two removed blocks.
function base(root) {
  const dir = path.join(root, 'base', VERSION);
  const disks = {base: Buffer.from('abcdefghij'), 'c-dev': Buffer.from('klmnop')};
  const manifest = {version: '0.1.0-rc.4', chunk: 4, files: {}};
  for (const [name, bytes] of Object.entries(disks)) {
    const parts = [];
    fs.mkdirSync(path.join(dir, name), {recursive: true});
    for (let i = 0; i * 4 < bytes.length; i++) {
      const block = bytes.subarray(i * 4, i * 4 + 4);
      fs.writeFileSync(path.join(dir, name, i + '.bin'), block);
      parts.push(sha(block));
    }
    manifest[name] = {size: bytes.length, parts};
  }
  const raw = Buffer.concat([disks.base.subarray(4, 8), disks['c-dev'].subarray(0, 4)]);
  const pack = gzipSync(raw);
  fs.mkdirSync(path.join(dir, 'packs'));
  fs.writeFileSync(path.join(dir, 'packs/p0.gz'), pack);
  fs.rmSync(path.join(dir, 'base/1.bin'));
  fs.rmSync(path.join(dir, 'c-dev/0.bin'));
  const json = Buffer.from(JSON.stringify(manifest));
  fs.writeFileSync(path.join(dir, 'c-dev.json'), json);
  const packs = {boot: [{path: 'packs/p0.gz', sha256: sha(pack), raw: raw.length, bytes: pack.length,
    keys: ['base/1', 'c-dev/0']}], gcc: []};
  const profiles = Buffer.from('// RC.4\nconst inventory = ' +
    JSON.stringify({'/c-dev.json': {sha256: sha(json), bytes: json.length}}) + ';\n' +
    'const packs = ' + JSON.stringify(packs) + ';\nexport function bootProfile() {}\n');
  fs.writeFileSync(path.join(dir, 'profiles.mjs'), profiles);
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html>');
  stage.writeSums(dir);
  return {dir, pin: sha(profiles)};
}

// A capture artifact for that tree: prepared.gz and the report capture.cjs prints.
function capture(root, dir, pin, helper) {
  const scratch = path.join(root, 'scratch', VERSION);
  fs.cpSync(dir, scratch, {recursive: true});
  stage.overlay(scratch, VERSION, RUNTIME, pin);
  const sealed = stage.seal({machine: stage.machineKey(scratch), encoded: Buffer.from('state').toString('base64')}, helper);
  fs.writeFileSync(path.join(root, 'prepared.gz'), sealed.body);
  const report = {stage: {descriptor: {...sealed.spec, encoding: 'gzip', staged: true, parallel: true, ping: true}}};
  return {state: path.join(root, 'prepared.gz'), report, sha256: sealed.spec.sha256, size: sealed.spec.bytes};
}

test('seal puts the reviewed snapshot into a fresh tree', (t) => {
  const root = temp(t);
  const {dir, pin} = base(root);
  const helper = Buffer.from('helper');
  const art = capture(root, dir, pin, helper);
  const out = path.join(root, 'out');
  const result = seal({base: dir, ...art, output: out, helper, source: RUNTIME, pin});
  const tree = path.join(out, 'runtime-linux', VERSION);
  assert.equal(stage.sha(fs.readFileSync(path.join(tree, 'prepared.gz'))), art.sha256);
  assert.match(fs.readFileSync(path.join(tree, 'profile-data.mjs'), 'utf8'), /export const hosted=/);
  assert.equal(result.stage.descriptor.sha256, art.sha256);
  stage.verifyTree(tree);
});

test('seal refuses a snapshot that is not the reviewed one', (t) => {
  const root = temp(t);
  const {dir, pin} = base(root);
  const helper = Buffer.from('helper');
  const art = capture(root, dir, pin, helper);
  const run = (over) => seal({base: dir, ...art, output: path.join(root, 'o' + Math.random()), helper,
    source: RUNTIME, pin, ...over});
  assert.throws(() => run({sha256: '0'.repeat(64)}), /not the reviewed snapshot/);
  assert.throws(() => run({size: art.size + 1}), /not the reviewed size/);
  assert.throws(() => run({report: {stage: {descriptor: {...art.report.stage.descriptor, sha256: '1'.repeat(64)}}}}),
    /names another snapshot/);
  assert.throws(() => run({report: {}}), /no stage descriptor/);
  // Another helper, or a tree whose loader differs, is refused by stage().
  assert.throws(() => run({helper: Buffer.from('other')}), /another helper/);
  assert.throws(() => run({report: {stage: {descriptor: {...art.report.stage.descriptor, machine: 'm'}}}}),
    /another machine/);
});
