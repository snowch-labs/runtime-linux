// SPDX-License-Identifier: MIT
// Rebuild the sealed runtime tree from the base tree and a carried snapshot,
// without capturing again. This is how the reviewed snapshot reaches a
// release: the capture workflow uploads it once, the licensing review checks
// those bytes, and the release workflow carries them by digest.
//
// Usage: node carry.cjs BASE ARTIFACT OUTPUT SHA256
//   BASE      the version folder assemble.py wrote, site/<version>
//   ARTIFACT  the unpacked artifact "snapshot": prepared.gz and capture.json,
//             nothing else
//   OUTPUT    a new folder. The tree goes to OUTPUT/runtime-linux/<version>/.
//   SHA256    the reviewed SHA-256 of prepared.gz, from the repository
// Prints a JSON report. Fails closed: any difference from the capture report
// or from the reviewed SHA-256 stops it.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {gunzipSync} = require('node:zlib');
const stage = require('./stage.cjs');

const MAX_RAW = 64 * 1024 ** 2;

// source, pin and helper are for tests with small fixtures. helper is the
// session helper's SHA-256; by default its pin in tools/supplement/outputs.sha256.
function carry(base, artifact, output, expected, {source, pin, helper} = {}) {
  const {body, report} = stage.readArtifact(artifact, expected);
  const version = path.basename(path.resolve(base));
  assert.equal(report.version, version, 'Snapshot is for another version');
  assert.ok(!fs.existsSync(output), 'Output exists: ' + output);
  const tree = stage.treePath(output, version);
  fs.mkdirSync(path.dirname(tree), {recursive: true});
  fs.cpSync(base, tree, {recursive: true, errorOnExist: true, force: false});
  const overlay = stage.overlay(tree, version, source, pin);
  assert.equal(overlay.SHA256SUMS, report.overlay?.SHA256SUMS, 'Runtime tree differs from the captured one');
  const raw = gunzipSync(body, {maxOutputLength: MAX_RAW});
  const spec = {machine: stage.machineKey(tree), bytes: body.length, raw: raw.length, sha256: expected,
    helper: helper ?? stage.pins().get('session')};
  const staged = stage.stage(tree, version, {raw, body, spec}, spec.helper);
  assert.deepEqual(staged.descriptor, report.stage.descriptor, 'Descriptor differs from the captured one');
  assert.equal(staged.SHA256SUMS, report.stage.SHA256SUMS, 'Sealed tree differs from the captured one');
  stage.verifyTree(tree);
  return {version, snapshot: expected, bytes: body.length, SHA256SUMS: staged.SHA256SUMS,
    captured_at: report.digest?.source?.commit ?? null, run: report.digest?.run ?? null};
}

if (require.main === module) {
  try {
    const [base, artifact, output, expected] = process.argv.slice(2);
    assert.ok(base && artifact && output && expected, 'Usage: carry.cjs BASE ARTIFACT OUTPUT SHA256');
    console.log(JSON.stringify(carry(base, artifact, output, expected), null, 1));
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  }
}
module.exports = {carry};
