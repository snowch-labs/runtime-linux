// SPDX-License-Identifier: MIT
// Turn the assembled base tree into the runtime tree, and seal a capture into it.
//
// Ported from shared's platform/experiments/rc6/fixture.cjs (fixture, seal,
// complete, auditDisks) and static.cjs (stage), at commit
// e1382c1aeb0f15947f680edb66516131026f79d4, under shared's MIT licence, and
// from C Foundry's experiments/rc6/compiler.cjs at commit
// 2110b8bd6f11dcc908d5addafe097e6617525578, under the MIT terms in
// tools/supplement/BUILD-LICENSE.txt. Changed from those files:
// - it writes files into one version folder instead of a map in memory;
// - the folder must match its SHA256SUMS first, and SHA256SUMS is written
//   again at each step;
// - the pins of the session helper, TinyCC, libtcc1.a and TinyCC's headers come
//   from tools/supplement/outputs.sha256;
// - the loader and runtime modules get the directions comment that section 2
//   of the runtime release contract asks for;
// - the hosted folder is fixed by the version, and the helper file is never
//   written into the tree.
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {gzipSync, gunzipSync} = require('node:zlib');
const assert = require('node:assert/strict');

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const ROOT = path.resolve(__dirname, '../..');
// The RC.4 loader with the checksums of the disk that tools/base/disk.py makes, which pins it too.
// Its inventory and pack layout are read as data, never run.
const PROFILES = '6199111f2d85e750cbf7447883ec7ca03f2aff7e1d71612b0fcad92db7298468';
const NUMBER = '(?:0|[1-9][0-9]*)';
const VERSION = new RegExp(`^v${NUMBER}\\.${NUMBER}\\.${NUMBER}(?:-rc\\.${NUMBER})?$`);
// Served beside the base files. session.mjs and ping.mjs are copies listed in
// tools/capture/copies.txt. runtime.mjs, loader.mjs and guest.mjs are ports.
// console.c is the source of the guest part of console.mjs: the snapshot holds
// it built, and a normal boot builds it from here.
const MODULES = ['loader.mjs', 'runtime.mjs', 'session.mjs', 'ping.mjs', 'guest.mjs', 'console.mjs', 'console.c'];
// The two modules a page imports start with the directions.
const DIRECTED = new Set(['loader.mjs', 'runtime.mjs']);
const STATE = 'prepared.gz';
// What the capture workflow uploads, as one artifact named ARTIFACT: the
// snapshot and the capture report. See README.md, "Capture once, carry by digest".
const ARTIFACT = 'snapshot';
const REPORT = 'capture.json';
const ARTIFACT_FILES = [REPORT, STATE];
const MAX_BODY = 32 * 1024 ** 2;
const MAX_RAW = 64 * 1024 ** 2;

// The runtime's address, one setting (section 3 of the runtime release
// contract, "The runtime's address"). The release tools read the same file.
function site(file = path.join(ROOT, 'release/site.json')) {
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(s).sort(), ['folder', 'origin', 'report', 'repository', 'runtime'], 'Unexpected site.json fields');
  assert.match(s.runtime, /^[a-z][a-z0-9-]*$/, 'Unexpected runtime');
  assert.match(s.repository, /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/, 'Unexpected repository');
  assert.match(s.origin, /^https:\/\/[a-z0-9.-]+\/$/, 'The origin must be https://<host>/');
  assert.match(s.folder, /^(?:|(?:[a-z0-9][a-z0-9._-]*\/)+)$/, 'The folder must be empty or end with /');
  return s;
}

function hostedDirectory(version) {
  assert.match(version, VERSION, 'Unexpected version');
  const s = site();
  return s.origin + s.folder + version + '/';
}

// The URL path of a version folder on its host, and where the tools put the
// tree under an output folder: the same path.
function folderPath(version) {
  assert.match(version, VERSION, 'Unexpected version');
  return '/' + site().folder + version + '/';
}

function treePath(output, version) {
  return path.join(output, ...folderPath(version).split('/').filter(Boolean));
}

// Section 2, "Directions for third parties".
function directions(version) {
  const hosted = hostedDirectory(version);
  const s = site();
  return '// ' + s.runtime + ' ' + version + '\n' +
    '// Notices and source: ' + hosted + 'index.html\n' +
    '// Release page: https://github.com/' + s.repository + '/releases/tag/' + s.runtime + '-' +
    version + '\n';
}

// Order rows as Python sorts paths, part by part, as assemble.py does.
function byParts(a, b) {
  const x = a.split('/'), y = b.split('/');
  for (let i = 0; i < Math.min(x.length, y.length); i++)
    if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return x.length - y.length;
}

// Every file under dir, relative. Links and special files fail.
function listFiles(dir) {
  const found = [];
  for (const item of fs.readdirSync(dir, {recursive: true, withFileTypes: true})) {
    const name = path.relative(dir, path.join(item.parentPath, item.name)).split(path.sep).join('/');
    assert.ok(!item.isSymbolicLink(), 'Link in tree ' + name);
    if (item.isDirectory()) continue;
    assert.ok(item.isFile(), 'Special file in tree ' + name);
    found.push(name);
  }
  return found.sort(byParts);
}

function readSums(dir) {
  const rows = new Map();
  for (const row of fs.readFileSync(path.join(dir, 'SHA256SUMS'), 'utf8').split('\n')) {
    if (!row) continue;
    const match = /^([0-9a-f]{64}) {2}([A-Za-z0-9._+/-]+)$/.exec(row);
    assert.ok(match, 'Bad SHA256SUMS row');
    assert.ok(!rows.has(match[2]), 'Repeated row ' + match[2]);
    rows.set(match[2], match[1]);
  }
  return rows;
}

// The tree must hold exactly the files SHA256SUMS lists, with those digests.
function verifyTree(dir) {
  const rows = readSums(dir);
  const present = listFiles(dir).filter((name) => name !== 'SHA256SUMS');
  assert.deepEqual(present, [...rows.keys()].sort(byParts), 'Tree differs from its SHA256SUMS');
  for (const [name, pin] of rows) assert.equal(sha(fs.readFileSync(path.join(dir, name))), pin, name);
  return rows;
}

function writeSums(dir) {
  const rows = listFiles(dir).filter((name) => name !== 'SHA256SUMS')
    .map((name) => sha(fs.readFileSync(path.join(dir, name))) + '  ' + name + '\n');
  fs.writeFileSync(path.join(dir, 'SHA256SUMS'), rows.join(''));
  return sha(fs.readFileSync(path.join(dir, 'SHA256SUMS')));
}

// A const line of profiles.mjs, read as JSON.
function config(profiles, key) {
  const line = profiles.toString().split('\n').find((row) => row.startsWith('const ' + key + ' = '));
  assert.ok(line && line.endsWith(';'), 'Missing ' + key);
  return JSON.parse(line.slice(('const ' + key + ' = ').length, -1));
}

// Write back the disk blocks that assemble.py removed because a pack holds them.
// A restored guest reads single blocks before it loads any pack.
function complete(dir, manifest, packs) {
  let written = 0;
  for (const spec of [...packs.boot, ...packs.gcc]) {
    const compressed = fs.readFileSync(path.join(dir, spec.path));
    assert.equal(sha(compressed), spec.sha256, spec.path);
    const raw = gunzipSync(compressed, {maxOutputLength: spec.raw});
    let offset = 0;
    for (const key of spec.keys) {
      const [disk, i] = key.split('/');
      assert.ok(['base', 'c-dev'].includes(disk) && /^(0|[1-9][0-9]*)$/.test(i), 'Pack key ' + key);
      const size = Math.min(manifest.chunk, manifest[disk].size - i * manifest.chunk);
      assert.ok(size > 0 && offset + size <= raw.length, 'Pack layout ' + key);
      const part = raw.subarray(offset, offset + size);
      assert.equal(sha(part), manifest[disk].parts[i], key);
      const file = path.join(dir, key + '.bin');
      if (fs.existsSync(file)) assert.ok(fs.readFileSync(file).equals(part), 'Different block ' + key);
      else {
        fs.writeFileSync(file, part, {flag: 'wx'});
        written++;
      }
      offset += size;
    }
    assert.equal(offset, spec.raw, 'Trailing pack bytes ' + spec.path);
  }
  return written;
}

// Check every disk block as a file, including the short final blocks.
function auditDisks(dir, manifest) {
  const inventory = createHash('sha256');
  let count = 0;
  for (const disk of ['base', 'c-dev']) {
    const {size, parts} = manifest[disk];
    assert.equal(parts.length, Math.ceil(size / manifest.chunk), disk + ' part count');
    for (const [i, digest] of parts.entries()) {
      const name = disk + '/' + i + '.bin';
      const bytes = fs.readFileSync(path.join(dir, name));
      assert.equal(bytes.length, Math.min(manifest.chunk, size - i * manifest.chunk), name);
      assert.equal(sha(bytes), digest, name);
      inventory.update(digest + '  ' + name + '\n');
      count++;
    }
  }
  return {count, sha256: inventory.digest('hex')};
}

// Add the runtime modules and profile-data.mjs to an assembled base tree.
// source and pin are for tests with small fixtures.
function overlay(dir, version, source = path.join(ROOT, 'runtime'), pin = PROFILES) {
  verifyTree(dir);
  const profiles = fs.readFileSync(path.join(dir, 'profiles.mjs'));
  assert.equal(sha(profiles), pin, 'Unexpected profiles.mjs');
  const inventory = config(profiles, 'inventory');
  const packs = config(profiles, 'packs');
  const manifestBytes = fs.readFileSync(path.join(dir, 'c-dev.json'));
  assert.equal(sha(manifestBytes), inventory['/c-dev.json'].sha256, 'Unexpected c-dev.json');
  const manifest = JSON.parse(manifestBytes);
  const restored = complete(dir, manifest, packs);
  const disks = auditDisks(dir, manifest);
  const written = {};
  for (const name of [...MODULES, 'profile-data.mjs'])
    assert.ok(!fs.existsSync(path.join(dir, name)), 'Base tree already has ' + name);
  for (const name of MODULES) {
    let bytes = fs.readFileSync(path.join(source, name));
    if (DIRECTED.has(name)) bytes = Buffer.concat([Buffer.from(directions(version)), bytes]);
    fs.writeFileSync(path.join(dir, name), bytes, {flag: 'wx'});
    written[name] = sha(bytes);
  }
  inventory['/loader.mjs'] = {sha256: written['loader.mjs']};
  // Trusted build output, never fetched as configuration.
  const data = Buffer.from('export const inventory=' + JSON.stringify(inventory) +
    ',packs=' + JSON.stringify(packs) + ';');
  fs.writeFileSync(path.join(dir, 'profile-data.mjs'), data, {flag: 'wx'});
  return {restored_blocks: restored, disks, modules: written, SHA256SUMS: writeSums(dir)};
}

// The machine identity loader.mjs computes, from the bytes this tree serves.
function machineKey(dir) {
  return 'v64-c-dev-q35-256-uart2-v1:' + sha(fs.readFileSync(path.join(dir, 'c-dev.json'))) + ':' +
    sha(fs.readFileSync(path.join(dir, 'loader.mjs')));
}

function pins() {
  const rows = new Map();
  for (const row of fs.readFileSync(path.join(ROOT, 'tools/supplement/outputs.sha256'), 'utf8')
    .trimEnd().split('\n')) {
    const [pin, name] = row.split('  ');
    rows.set(name, pin);
  }
  return rows;
}

// The rebuilt session helper, TinyCC, its helper library libtcc1.a and its own
// headers (include/*.h of its source) from tools/supplement/build.sh, each
// checked against its pin. The guest's glibc headers in /usr/include supply
// the rest. tool lists [name, base64] pairs for the host folder.
function toolchain(supplement) {
  const pin = pins();
  const pinned = (name) => {
    const bytes = fs.readFileSync(path.join(supplement, name));
    assert.equal(sha(bytes), pin.get(name), name + ' differs from its pin');
    return bytes;
  };
  const helper = pinned('session');
  const headers = fs.readdirSync(path.join(supplement, 'src/include')).sort();
  assert.deepEqual(headers.map((name) => 'src/include/' + name),
    [...pin.keys()].filter((name) => name.startsWith('src/include/')).sort(), 'TinyCC headers differ from their pins');
  return {
    helper,
    tool: [
      ['tcc', pinned('src/tcc').toString('base64')],
      ['libtcc1.a', pinned('src/libtcc1.a').toString('base64')],
      ...headers.map((name) => [name, pinned('src/include/' + name).toString('base64')]),
    ],
  };
}

// Compress a capture and describe it. Only the capture step may call this.
function seal({machine, encoded}, helper) {
  const raw = Buffer.from(encoded, 'base64');
  const body = gzipSync(raw, {level: 1});
  return {raw, body, spec: {machine, bytes: body.length, raw: raw.length, sha256: sha(body), helper: sha(helper)}};
}

// Bind a sealed capture to the hosted folder of this version and add it to the tree.
// helper is the session helper's bytes, or its SHA-256 when a carried snapshot
// is staged without rebuilding the supplement.
function stage(dir, version, sealed, helper) {
  const {spec, body} = sealed;
  verifyTree(dir);
  assert.equal(spec.machine, machineKey(dir), 'Capture is for another machine');
  assert.equal(spec.helper, typeof helper === 'string' ? helper : sha(helper), 'Capture used another helper');
  assert.equal(body.length, spec.bytes);
  assert.ok(body.length > 0 && body.length <= MAX_BODY, 'Snapshot size');
  assert.equal(sha(body), spec.sha256);
  assert.ok(Number.isSafeInteger(spec.raw) && spec.raw > 0 && spec.raw <= MAX_RAW, 'Expanded size');
  assert.equal(gunzipSync(body, {maxOutputLength: spec.raw}).length, spec.raw);
  const disks = auditDisks(dir, JSON.parse(fs.readFileSync(path.join(dir, 'c-dev.json'))));
  // parallel is the parallel download of state and machine files, not a second core.
  const descriptor = {...spec, encoding: 'gzip', staged: true, parallel: true, ping: true};
  const hosted = hostedDirectory(version);
  const binding = JSON.stringify([hosted, descriptor]);
  const data = path.join(dir, 'profile-data.mjs');
  const config = fs.readFileSync(data);
  assert.ok(!config.includes('export const hosted'), 'Tree already has a snapshot');
  fs.writeFileSync(data, Buffer.concat([config,
    Buffer.from('\nexport const hosted=' + JSON.stringify(binding) + ';\n')]));
  fs.writeFileSync(path.join(dir, STATE), body, {flag: 'wx'});
  return {hosted, descriptor, disks, SHA256SUMS: writeSums(dir)};
}

// Files, bytes and SHA256SUMS digest of a tree.
function describeTree(tree) {
  const files = listFiles(tree);
  return {files: files.length, bytes: files.reduce((n, f) => n + fs.statSync(path.join(tree, f)).size, 0),
    SHA256SUMS: sha(fs.readFileSync(path.join(tree, 'SHA256SUMS')))};
}

// Write the artifact folder: the sealed tree's prepared.gz and the capture report.
function writeArtifact(tree, folder, report) {
  verifyTree(tree);
  const body = fs.readFileSync(path.join(tree, STATE));
  const spec = report.stage.descriptor;
  assert.deepEqual([spec.sha256, spec.bytes], [sha(body), body.length], 'Report names another snapshot');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, STATE), body, {flag: 'wx'});
  fs.writeFileSync(path.join(folder, REPORT), JSON.stringify(report, null, 1) + '\n', {flag: 'wx'});
}

// Read an artifact folder. Fail unless it holds exactly the two files and its
// snapshot has the reviewed SHA-256, and the report names that snapshot.
function readArtifact(folder, expected) {
  assert.match(String(expected), /^[0-9a-f]{64}$/, 'Expected a SHA-256');
  assert.deepEqual(fs.readdirSync(folder).sort(), [...ARTIFACT_FILES].sort(), 'Unexpected artifact files');
  const body = fs.readFileSync(path.join(folder, STATE));
  assert.equal(sha(body), expected, 'Snapshot is not the reviewed one');
  const report = JSON.parse(fs.readFileSync(path.join(folder, REPORT), 'utf8'));
  const spec = report?.stage?.descriptor;
  assert.ok(spec && spec.sha256 === expected && spec.bytes === body.length, 'Report does not name the snapshot');
  return {body, report};
}

module.exports = {
  ARTIFACT, ARTIFACT_FILES, MODULES, REPORT, STATE, auditDisks, byParts, complete, describeTree, directions,
  folderPath, hostedDirectory, listFiles, machineKey, overlay, pins, readArtifact, readSums, seal, sha,
  site, stage, toolchain, treePath, verifyTree, writeArtifact, writeSums,
};
