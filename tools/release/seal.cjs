// SPDX-License-Identifier: MIT
// Put the reviewed snapshot into a freshly assembled runtime tree, without capturing again.
//
// The capture workflow captures once and keeps prepared.gz and its report as
// an artifact. The licensing review checks those exact bytes. The release
// build assembles the base tree and rebuilds the supplement itself, then
// calls this: overlay() adds the runtime modules, and stage() seals the
// reviewed snapshot into the tree. stage() refuses a snapshot whose machine
// key differs from the tree's (c-dev.json and the served loader.mjs) or whose
// session helper differs from the one rebuilt here. This script refuses a
// snapshot that is not the reviewed SHA-256 and size.
//
// Usage: node seal.cjs BASE SUPPLEMENT STATE REPORT SHA256 SIZE OUTPUT
//   BASE        the version folder assemble.py wrote, site/<version>
//   SUPPLEMENT  the tools folder build.sh wrote, with session and src/tcc
//   STATE       the reviewed prepared.gz from the capture artifact
//   REPORT      the capture report from the same artifact (capture.cjs output)
//   SHA256 SIZE the reviewed digest and size of prepared.gz
//   OUTPUT      a new folder. The tree goes to OUTPUT/runtime-linux/<version>/.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const stage = require('../capture/stage.cjs');

const FIELDS = ['machine', 'bytes', 'raw', 'sha256', 'helper'];

// The descriptor the capture sealed, read from its report.
function descriptor(report) {
  const d = report && report.stage && report.stage.descriptor;
  assert.ok(d && typeof d === 'object', 'The capture report has no stage descriptor');
  for (const key of FIELDS) assert.ok(key in d, 'The capture descriptor lacks ' + key);
  return Object.fromEntries(FIELDS.map((key) => [key, d[key]]));
}

// overlay and helper are for tests with small fixtures.
function seal({base, state, report, sha256, size, output, helper, source, pin}) {
  const version = path.basename(path.resolve(base));
  stage.hostedDirectory(version);
  assert.match(sha256, /^[0-9a-f]{64}$/, 'Unexpected snapshot digest');
  assert.ok(Number.isSafeInteger(size) && size > 0, 'Unexpected snapshot size');
  const body = fs.readFileSync(state);
  assert.equal(body.length, size, 'prepared.gz is not the reviewed size');
  assert.equal(stage.sha(body), sha256, 'prepared.gz is not the reviewed snapshot');
  const spec = descriptor(report);
  assert.equal(spec.sha256, sha256, 'The capture report names another snapshot');
  assert.equal(spec.bytes, size, 'The capture report names another size');
  assert.ok(!fs.existsSync(output), 'Output exists: ' + output);
  const tree = path.join(output, 'runtime-linux', version);
  fs.mkdirSync(path.dirname(tree), {recursive: true});
  fs.cpSync(base, tree, {recursive: true, errorOnExist: true, force: false});
  const overlay = stage.overlay(tree, version, source, pin);
  const staged = stage.stage(tree, version, {spec, body}, helper);
  stage.verifyTree(tree);
  return {version, overlay, stage: staged};
}

if (require.main === module) {
  const [base, supplement, state, report, sha256, size, output] = process.argv.slice(2);
  try {
    assert.ok(output, 'Usage: seal.cjs BASE SUPPLEMENT STATE REPORT SHA256 SIZE OUTPUT');
    // toolchain() refuses a helper or TinyCC that differs from tools/supplement/outputs.sha256.
    const {helper} = stage.toolchain(supplement);
    const result = seal({base, state, report: JSON.parse(fs.readFileSync(report, 'utf8')), sha256,
      size: Number(size), output, helper});
    console.log(JSON.stringify(result, null, 1));
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  }
}
module.exports = {seal, descriptor};
