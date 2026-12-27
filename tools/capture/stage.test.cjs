// SPDX-License-Identifier: MIT
// The runtime tree steps on small fixtures. No downloads, no browser.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {gzipSync, gunzipSync} = require('node:zlib');
const stage = require('./stage.cjs');
const {DEFAULT_METHOD, SOURCE, difference, links, method, requireRetention, requireSources, sources} = require('./capture.cjs');
const {carry} = require('./carry.cjs');

const {sha} = stage;
const VERSION = 'v0.2.0-rc.1';
const RUNTIME = path.resolve(__dirname, '../../runtime');

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-stage-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

// A base tree like assemble.py's: two disks of 4-byte blocks, one pack that
// holds base/1 and c-dev/0, and those two blocks removed.
function base(t, {badPack = false} = {}) {
  const dir = path.join(temp(t), VERSION);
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
  const raw = Buffer.concat([disks.base.subarray(4, 8), badPack ? Buffer.from('zzzz') : disks['c-dev'].subarray(0, 4)]);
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

test('rows sort part by part, as Python sorts paths', () => {
  const names = ['base/0.bin', 'base.json', 'base/10.bin', 'base/2.bin', 'a/b/c', 'a.b'];
  assert.deepEqual(names.sort(stage.byParts), ['a/b/c', 'a.b', 'base/0.bin', 'base/10.bin', 'base/2.bin', 'base.json']);
});

test('the hosted folder and directions follow the version', () => {
  assert.equal(stage.hostedDirectory(VERSION), 'https://snowch-labs.github.io/runtime-linux/v0.2.0-rc.1/');
  assert.equal(stage.directions(VERSION),
    '// runtime-linux v0.2.0-rc.1\n' +
    '// Notices and source: https://snowch-labs.github.io/runtime-linux/v0.2.0-rc.1/index.html\n' +
    '// Release page: https://github.com/snowch-labs/runtime-linux/releases/tag/runtime-linux-v0.2.0-rc.1\n');
  for (const bad of ['0.2.0', 'v0.2', 'v01.2.0', 'v0.2.0-rc', 'v0.2.0/../x', 'latest'])
    assert.throws(() => stage.hostedDirectory(bad), /Unexpected version/);
});

test('overlay writes back packed blocks, adds the modules and lists every file', (t) => {
  const {dir, pin} = base(t);
  const report = stage.overlay(dir, VERSION, RUNTIME, pin);
  assert.equal(report.restored_blocks, 2);
  assert.equal(report.disks.count, 5);
  assert.equal(fs.readFileSync(path.join(dir, 'base/1.bin'), 'utf8'), 'efgh');
  assert.equal(fs.readFileSync(path.join(dir, 'c-dev/0.bin'), 'utf8'), 'klmn');
  for (const name of stage.MODULES) {
    const served = fs.readFileSync(path.join(dir, name));
    const original = fs.readFileSync(path.join(RUNTIME, name));
    if (['loader.mjs', 'runtime.mjs'].includes(name))
      assert.ok(served.equals(Buffer.concat([Buffer.from(stage.directions(VERSION)), original])), name);
    else assert.ok(served.equals(original), name);
  }
  const data = fs.readFileSync(path.join(dir, 'profile-data.mjs'), 'utf8');
  assert.match(data, /^export const inventory=\{.*\},packs=\{.*\};$/);
  assert.ok(data.includes(JSON.stringify({sha256: sha(fs.readFileSync(path.join(dir, 'loader.mjs')))})));
  assert.ok(!data.includes('hosted'));
  stage.verifyTree(dir);
  assert.equal(report.SHA256SUMS, sha(fs.readFileSync(path.join(dir, 'SHA256SUMS'))));
  // The same inputs give the same tree.
  const again = base(t);
  assert.equal(stage.overlay(again.dir, VERSION, RUNTIME, again.pin).SHA256SUMS, report.SHA256SUMS);
});

test('overlay refuses a changed base', async (t) => {
  await t.test('profiles.mjs', (t) => {
    const {dir} = base(t);
    assert.throws(() => stage.overlay(dir, VERSION, RUNTIME, '0'.repeat(64)), /Unexpected profiles/);
  });
  await t.test('an unlisted file', (t) => {
    const {dir, pin} = base(t);
    fs.writeFileSync(path.join(dir, 'extra.txt'), 'x');
    assert.throws(() => stage.overlay(dir, VERSION, RUNTIME, pin), /differs from its SHA256SUMS/);
  });
  await t.test('a changed file', (t) => {
    const {dir, pin} = base(t);
    fs.writeFileSync(path.join(dir, 'index.html'), 'x');
    assert.throws(() => stage.overlay(dir, VERSION, RUNTIME, pin), /index.html/);
  });
  await t.test('a pack block that differs from the disk manifest', (t) => {
    const {dir, pin} = base(t, {badPack: true});
    assert.throws(() => stage.overlay(dir, VERSION, RUNTIME, pin), /c-dev\/0/);
  });
  await t.test('a module already there', (t) => {
    const {dir, pin} = base(t);
    fs.writeFileSync(path.join(dir, 'runtime.mjs'), 'x');
    stage.writeSums(dir);
    assert.throws(() => stage.overlay(dir, VERSION, RUNTIME, pin), /already has runtime.mjs/);
  });
  await t.test('a link', (t) => {
    const {dir, pin} = base(t);
    fs.symlinkSync('index.html', path.join(dir, 'link.html'));
    assert.throws(() => stage.overlay(dir, VERSION, RUNTIME, pin), /Link in tree/);
  });
});

function sealed(dir, helper, changes = {}) {
  const raw = Buffer.from('a captured machine state');
  return stage.seal({machine: stage.machineKey(dir), encoded: raw.toString('base64'), ...changes}, helper);
}

test('stage binds the snapshot to the hosted folder and lists it', (t) => {
  const {dir, pin} = base(t);
  stage.overlay(dir, VERSION, RUNTIME, pin);
  const helper = Buffer.from('helper');
  const image = sealed(dir, helper);
  assert.equal(gunzipSync(image.body).toString(), 'a captured machine state');
  assert.deepEqual(image.spec, {machine: stage.machineKey(dir), bytes: image.body.length, raw: 24,
    sha256: sha(image.body), helper: sha(helper)});
  const report = stage.stage(dir, VERSION, image, helper);
  assert.deepEqual(report.descriptor, {...image.spec, encoding: 'gzip', staged: true, parallel: true, ping: true});
  const data = fs.readFileSync(path.join(dir, 'profile-data.mjs'), 'utf8');
  const binding = JSON.stringify(['https://snowch-labs.github.io/runtime-linux/v0.2.0-rc.1/', report.descriptor]);
  assert.ok(data.endsWith('\nexport const hosted=' + JSON.stringify(binding) + ';\n'));
  assert.ok(fs.readFileSync(path.join(dir, stage.STATE)).equals(image.body));
  assert.ok(!fs.existsSync(path.join(dir, 'session')));
  assert.ok(stage.verifyTree(dir).has(stage.STATE));
  assert.throws(() => stage.stage(dir, VERSION, image, helper), /already has a snapshot/);
});

test('stage refuses a capture for another machine, helper or size', async (t) => {
  const setup = (t) => {
    const {dir, pin} = base(t);
    stage.overlay(dir, VERSION, RUNTIME, pin);
    return dir;
  };
  const helper = Buffer.from('helper');
  await t.test('machine', (t) => {
    const dir = setup(t);
    assert.throws(() => stage.stage(dir, VERSION, sealed(dir, helper, {machine: 'other'}), helper), /another machine/);
  });
  await t.test('helper', (t) => {
    const dir = setup(t);
    assert.throws(() => stage.stage(dir, VERSION, sealed(dir, helper), Buffer.from('other')), /another helper/);
  });
  await t.test('changed body', (t) => {
    const dir = setup(t);
    const image = sealed(dir, helper);
    image.body = Buffer.concat([image.body, Buffer.from('x')]);
    assert.throws(() => stage.stage(dir, VERSION, image, helper));
  });
  await t.test('wrong expanded size', (t) => {
    const dir = setup(t);
    const image = sealed(dir, helper);
    image.spec.raw += 1;
    assert.throws(() => stage.stage(dir, VERSION, image, helper));
  });
  await t.test('version', (t) => {
    const dir = setup(t);
    assert.throws(() => stage.stage(dir, 'latest', sealed(dir, helper), helper), /Unexpected version/);
  });
});

// Capture once: seal a fixture capture and write the artifact folder, with a
// report shaped as capture.cjs writes it.
function captured(t) {
  const {dir, pin} = base(t);
  const overlay = stage.overlay(dir, VERSION, RUNTIME, pin);
  const helper = Buffer.from('helper');
  const image = sealed(dir, helper);
  const report = {version: VERSION, overlay, stage: stage.stage(dir, VERSION, image, helper)};
  report.digest = {artifact: stage.ARTIFACT, tree: stage.describeTree(dir), source: {commit: 'c'.repeat(40)}};
  const folder = path.join(temp(t), 'snapshot');
  stage.writeArtifact(dir, folder, report);
  return {dir, folder, report, expected: image.spec.sha256, helper: sha(helper)};
}

test('the address comes from release/site.json', (t) => {
  assert.deepEqual(stage.site(), {runtime: 'runtime-linux', repository: 'snowch-labs/runtime-linux',
    origin: 'https://snowch-labs.github.io/', folder: 'runtime-linux/',
    report: stage.site().report});
  assert.equal(stage.folderPath(VERSION), '/runtime-linux/v0.2.0-rc.1/');
  assert.equal(stage.treePath('/out', VERSION), path.join('/out', 'runtime-linux', VERSION));
  const file = path.join(temp(t), 'site.json');
  for (const bad of [{}, {...stage.site(), origin: 'http://x/'}, {...stage.site(), folder: 'a'},
    {...stage.site(), extra: 1}]) {
    fs.writeFileSync(file, JSON.stringify(bad));
    assert.throws(() => stage.site(file));
  }
});

test('the artifact holds exactly the snapshot and the capture report', (t) => {
  const {dir, folder, report, expected} = captured(t);
  assert.equal(stage.ARTIFACT, 'snapshot');
  assert.deepEqual(fs.readdirSync(folder).sort(), ['capture.json', 'prepared.gz']);
  assert.ok(fs.readFileSync(path.join(folder, 'prepared.gz')).equals(fs.readFileSync(path.join(dir, 'prepared.gz'))));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(folder, 'capture.json'))), report);
  assert.equal(report.stage.descriptor.sha256, expected);
  assert.equal(report.digest.tree.SHA256SUMS, sha(fs.readFileSync(path.join(dir, 'SHA256SUMS'))));
  assert.equal(report.digest.tree.files, stage.listFiles(dir).length);
  const other = {...report, stage: {...report.stage, descriptor: {...report.stage.descriptor, bytes: 1}}};
  assert.throws(() => stage.writeArtifact(dir, path.join(temp(t), 'x'), other), /another snapshot/);
});

test('a carried snapshot gives the same sealed tree without capturing again', (t) => {
  const {dir, folder, report, expected, helper} = captured(t);
  const fresh = base(t);
  const output = path.join(temp(t), 'out');
  const result = carry(fresh.dir, folder, output, expected, {source: RUNTIME, pin: fresh.pin, helper});
  assert.equal(result.SHA256SUMS, report.stage.SHA256SUMS);
  assert.equal(result.captured_at, 'c'.repeat(40));
  assert.deepEqual(stage.verifyTree(stage.treePath(output, VERSION)), stage.verifyTree(dir));
});

test('carrying fails closed', async (t) => {
  const attempt = (t, change, expectedError, {expected: other, helper: otherHelper} = {}) => {
    const {folder, expected, helper} = captured(t);
    change(folder);
    const fresh = base(t);
    assert.throws(() => carry(fresh.dir, folder, path.join(temp(t), 'out'), other ?? expected,
      {source: RUNTIME, pin: fresh.pin, helper: otherHelper ?? helper}), expectedError);
  };
  const edit = (folder, f) => {
    const file = path.join(folder, 'capture.json');
    const report = JSON.parse(fs.readFileSync(file));
    f(report);
    fs.writeFileSync(file, JSON.stringify(report));
  };
  await t.test('another reviewed digest', (t) => attempt(t, () => {}, /not the reviewed one/, {expected: '0'.repeat(64)}));
  await t.test('not a digest', (t) => attempt(t, () => {}, /Expected a SHA-256/, {expected: 'latest'}));
  await t.test('a changed snapshot', (t) => attempt(t, (folder) =>
    fs.appendFileSync(path.join(folder, 'prepared.gz'), 'x'), /not the reviewed one/));
  await t.test('an extra file', (t) => attempt(t, (folder) =>
    fs.writeFileSync(path.join(folder, 'extra'), 'x'), /Unexpected artifact files/));
  await t.test('a missing report', (t) => attempt(t, (folder) =>
    fs.rmSync(path.join(folder, 'capture.json')), /Unexpected artifact files/));
  await t.test('a report for another snapshot', (t) => attempt(t, (folder) =>
    edit(folder, (r) => { r.stage.descriptor.sha256 = '0'.repeat(64); }), /does not name the snapshot/));
  await t.test('another version', (t) => attempt(t, (folder) =>
    edit(folder, (r) => { r.version = 'v0.2.0-rc.2'; }), /another version/));
  await t.test('other runtime files', (t) => attempt(t, (folder) =>
    edit(folder, (r) => { r.overlay.SHA256SUMS = '0'.repeat(64); }), /Runtime tree differs/));
  await t.test('another helper', (t) => attempt(t, () => {}, /Descriptor differs/, {helper: sha('other')}));
  await t.test('another sealed tree', (t) => attempt(t, (folder) =>
    edit(folder, (r) => { r.stage.SHA256SUMS = '0'.repeat(64); }), /Sealed tree differs/));
});

test('the capture method is warm-gcc unless normal is asked for', () => {
  assert.equal(DEFAULT_METHOD, 'warm-gcc');
  assert.equal(method({}), 'warm-gcc');
  assert.equal(method({CAPTURE_METHOD: 'normal'}), 'normal');
  assert.equal(method({CAPTURE_METHOD: 'warm-gcc'}), 'warm-gcc');
  assert.throws(() => method({CAPTURE_METHOD: 'hot'}), /Unexpected CAPTURE_METHOD/);
});

test('the report lists the three sources, the notices and the licence texts', (t) => {
  const pin = fs.readFileSync(path.resolve(__dirname, '../supplement/source.sha256'), 'utf8').split('  ')[0];
  const dir = temp(t);
  const rc4 = {
    source: {name: 'complete-corresponding-source.tar', url: 'https://example.test/s.tar', bytes: 2, sha256: 'a'.repeat(64)},
    notices: {page: 'https://example.test/index.html', release: 'https://example.test/rc4'},
    licences: {page: 'https://example.test/terms.html', bundle: {url: 'https://example.test/b.tar', bytes: 3}},
  };
  const gz = {name: 'linux-base-source.tar', bytes: 1, sha256: 'b'.repeat(64)};
  const disk = [{name: 'package.dsc', bytes: 4, sha256: 'e'.repeat(64)}];
  fs.writeFileSync(path.join(dir, 'base.json'), JSON.stringify({version: VERSION, source: gz, disk_source: disk, rc4}));
  fs.writeFileSync(path.join(dir, 'source.json'), JSON.stringify({'supplement-source.tar': {bytes: 9, sha256: pin}}));
  const env = {CAPTURE_BASE_REPORT: path.join(dir, 'base.json'), CAPTURE_SUPPLEMENT_REPORT: path.join(dir, 'source.json'),
    CAPTURE_SUPPLEMENT_URL: 'https://github.com/snowch-labs/runtime-linux/actions/runs/1/artifacts/2'};
  const commit = 'c'.repeat(40);
  const list = sources(commit, env);
  assert.deepEqual(list, {
    supplement: {artifact: 'supplement-source', file: 'supplement-source.tar', bytes: 9, sha256: pin,
      readme: 'supplement-README.md', url: env.CAPTURE_SUPPLEMENT_URL},
    base: rc4.source,
    base_release_file: gz,
    disk,
    // The repository comes from release/site.json, not from the run.
    repository: {commit, tree: 'https://github.com/snowch-labs/runtime-linux/tree/' + commit,
      archive: 'https://github.com/snowch-labs/runtime-linux/archive/' + commit + '.tar.gz'},
    notices: rc4.notices,
    licences: rc4.licences,
  });
  assert.equal(requireSources(list), list);
  assert.deepEqual(links(list), [['https://example.test/s.tar', 2], ['https://example.test/b.tar', 3],
    [list.repository.tree, null], [list.repository.archive, null], ['https://example.test/index.html', null],
    ['https://example.test/rc4', null], ['https://example.test/terms.html', null]]);
  // A workflow run refuses a list with anything missing.
  for (const [drop, field] of [['CAPTURE_SUPPLEMENT_URL', 'supplement.url'], ['CAPTURE_SUPPLEMENT_REPORT', 'supplement.bytes'],
    ['CAPTURE_BASE_REPORT', 'base']]) {
    const partial = sources(commit, {...env, [drop]: undefined});
    assert.throws(() => requireSources(partial), new RegExp('Source list: ' + field.replace('.', '\\.') + ' is missing'));
  }
  assert.throws(() => requireSources({...list, disk: null}), /disk is missing/);
  assert.throws(() => requireSources(sources(null, env)), /repository is missing/);
  // A supplement source file that differs from its pin is refused.
  fs.writeFileSync(path.join(dir, 'source.json'), JSON.stringify({'supplement-source.tar': {bytes: 9, sha256: 'd'.repeat(64)}}));
  assert.throws(() => sources(commit, env), /differs from its pin/);
});

test('a workflow run keeps the source longer than the snapshot', () => {
  for (const kept of [{retention_days: 1, source_retention_days: 2}, {retention_days: 89, source_retention_days: 90}])
    assert.equal(requireRetention(kept), kept);
  for (const [kept, message] of [[{retention_days: 90, source_retention_days: 90}, /must outlive/],
    [{retention_days: 2, source_retention_days: 1}, /must outlive/],
    [{retention_days: 90, source_retention_days: 91}, /within 1 to 90/],
    [{retention_days: null, source_retention_days: 2}, /not set/], [null, /not set/]])
    assert.throws(() => requireRetention(kept), message);
});

test('the capture source includes the address setting', () => {
  assert.ok(SOURCE.includes('release/site.json'));
  for (const name of SOURCE) assert.ok(fs.existsSync(path.resolve(__dirname, '../..', name)), name);
});

test('the toolchain must match the supplement pins', (t) => {
  const dir = temp(t);
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'session'), 'not the helper');
  fs.writeFileSync(path.join(dir, 'src/tcc'), 'not tcc');
  assert.throws(() => stage.toolchain(dir), /session differs from its pin/);
});

// A v86 state as libv86.mjs writes it: a 32-byte header, JSON, then buffers.
function state(values, buffers, rest) {
  const info = Buffer.from(JSON.stringify({state: values, buffers, extended_pages: 0, sparse_buffers: []}));
  const header = Buffer.alloc(32);
  [2255914614, 11, 0, info.length, buffers.length, 64, rest.length, 0]
    .forEach((n, i) => header.writeUInt32LE(n, 4 * i));
  return Buffer.concat([header, info, Buffer.from(rest)]);
}

test('two captures are compared by layout', () => {
  const a = state([1, [2, 3]], [4, 8], 'memory');
  assert.deepEqual(difference(a, Buffer.from(a)), {same: true, lengths: [a.length, a.length],
    header_fields_differing: {}, state_values: 3, state_values_differing: 0, state_examples: [],
    buffer_lengths_differing: [], after_info_bytes: [6, 6], after_info_same: true});
  const b = state([1, [2, 5]], [4, 9], 'memory!');
  const d = difference(a, b);
  assert.equal(d.same, false);
  assert.deepEqual(d.header_fields_differing, {packed_bytes: [6, 7]});
  assert.deepEqual([d.state_values_differing, d.state_examples], [1, ['/1/1']]);
  assert.deepEqual(d.buffer_lengths_differing, [1]);
  assert.equal(d.after_info_same, false);
});

// copies.txt lists every copy here and in runtime/. Everything else is our own.
const OWN = {
  runtime: ['runtime.mjs', 'runtime.test.mjs', 'loader.mjs', 'loader.test.mjs', 'guest.mjs',
    'guest.test.mjs', 'console.c', 'console.mjs', 'console.test.mjs'],
  'tools/capture': ['README.md', 'capture.cjs', 'capture.html', 'carry.cjs', 'capture.mjs', 'capture.test.mjs',
    'copies.txt', 'scan.cjs', 'scan.test.cjs', 'serve.cjs', 'stage.cjs', 'stage.test.cjs', 'verify.cjs'],
};

test('copies.txt lists each copied file once, with a full commit', () => {
  const root = path.resolve(__dirname, '../..');
  const rows = fs.readFileSync(path.join(__dirname, 'copies.txt'), 'utf8').trimEnd().split('\n')
    .filter((line) => !line.startsWith('#')).map((line) => line.split(' '));
  const listed = new Set();
  for (const row of rows) {
    assert.equal(row.length, 4, row.join(' '));
    const [repo, commit, there, here] = row;
    assert.ok(['snowch-labs/course-and-lab-shared', 'snowch-labs/c-foundry'].includes(repo));
    assert.match(commit, /^[0-9a-f]{40}$/);
    for (const name of [there, here]) assert.match(name, /^[A-Za-z0-9_+-]+(?:[./][A-Za-z0-9_+-]+)*$/);
    assert.ok(!listed.has(here), 'Listed twice ' + here);
    listed.add(here);
    const stat = fs.lstatSync(path.join(root, here));
    assert.ok(stat.isFile() && !stat.isSymbolicLink(), here);
  }
  for (const [folder, own] of Object.entries(OWN)) {
    const present = fs.readdirSync(path.join(root, folder), {withFileTypes: true})
      .filter((item) => item.isFile()).map((item) => folder + '/' + item.name);
    assert.deepEqual(present.filter((name) => !own.includes(path.basename(name))).sort(),
      [...listed].filter((name) => path.dirname(name) === folder).sort(), folder);
  }
  // Every served module is a listed copy or one of the ports.
  for (const name of stage.MODULES)
    assert.ok(OWN.runtime.includes(name) || listed.has('runtime/' + name), name + ' is a listed copy or a port');
});
