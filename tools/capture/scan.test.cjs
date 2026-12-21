// SPDX-License-Identifier: MIT
// The state scan on small made-up states. No browser.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const scanner = require('./scan.cjs');

// A state in libv86.mjs format 11: header, manifest, records, trailer.
function state(payloads, {compress = true, crc = null} = {}) {
  const manifest = Buffer.from(JSON.stringify({state: [], buffers: payloads.map((p) => p.length)}));
  const header = Buffer.alloc(32);
  [2255914614, 11, 1048576, manifest.length, payloads.length, 0, 0, 0].forEach((v, i) => header.writeUInt32LE(v, 4 * i));
  const records = payloads.map((data, i) => {
    const stored = compress ? zlib.zstdCompressSync(data) : data;
    const head = Buffer.alloc(32);
    head.writeUInt32LE(1, 0);
    head.writeUInt32LE(i, 4);
    head.writeUInt32LE(data.length, 16);
    head.writeUInt32LE(stored.length, 20);
    head.writeUInt32LE(compress ? 1 : 0, 24);
    head.writeUInt32LE(crc ?? zlib.crc32(data), 28);
    return Buffer.concat([head, stored]);
  });
  const trailer = Buffer.alloc(32);
  trailer.writeUInt32LE(1414090051, 0);
  return Buffer.concat([header, manifest, ...records, trailer]);
}

test('the scan reads every compressed record and finds what is in it', () => {
  const memory = Buffer.concat([Buffer.alloc(5000, 1), Buffer.from('at /home/runner/work and GITHUB_SHA'), Buffer.alloc(5000)]);
  const report = scanner.scan(state([Buffer.from('first'), memory]));
  assert.equal(report.records, 2);
  assert.deepEqual(report.found, ['/home/runner', 'GITHUB_']);
  assert.equal(report.clean, false);
  assert.equal(scanner.scan(state([Buffer.from('nothing here')])).clean, true);
});

test('the scan finds whole token forms, markers and extra strings', () => {
  const token = 'ghs_' + 'A1'.repeat(18);
  const report = scanner.scan(state([Buffer.from('x ' + token + ' 127.0.0.1:43210 marker-123 /runner/temp/x')]),
    {deny: ['/runner/temp'], markers: [['host folder', 'marker-123'], ['other', 'marker-456']]});
  assert.deepEqual(report.found, ['127.0.0.1:', '/runner/temp', 'token gh[pousr]_[A-Za-z0-9]{36}']);
  assert.deepEqual(report.markers_found, ['host folder']);
  // A bare prefix in random bytes is not a token.
  assert.deepEqual(scanner.scan(state([Buffer.from('ghs_ab ghp_')])).found, []);
});

test('URL hosts must be the guest text or known', () => {
  const guest = [Buffer.from('see https://www.gnu.org/licenses/ and http://lwn.net/')];
  const raw = state([Buffer.from('https://www.gnu.org/x http://lwn.net/a https://translationproject.org/team/ ' +
    'http://127.0.0.1:8123/runtime-linux/ https://example.com/ http://localhost/ http://ator" http://www.C//DTD')]);
  const {urls, clean} = scanner.scan(raw, {sources: guest});
  assert.deepEqual(urls.known, ['translationproject.org']);
  // Pieces that are not host names are listed, not refused.
  assert.deepEqual(urls.fragments, ['ator', 'www.C']);
  assert.deepEqual(urls.unexpected, ['127.0.0.1:8123', 'example.com', 'localhost']);
  assert.match(urls.context['example.com'], /https:\/\/example\.com\//);
  assert.equal(clean, false);
});

test('a damaged state is refused', () => {
  const good = state([Buffer.from('payload one')]);
  assert.throws(() => scanner.scan(state([Buffer.from('payload')], {crc: 1})), /length or CRC/);
  assert.throws(() => scanner.scan(good.subarray(0, good.length - 40)), /truncated|record header/);
  const other = Buffer.from(good);
  other.writeUInt32LE(10, 4);
  assert.throws(() => scanner.scan(other), /unknown format/);
  assert.throws(() => scanner.scan(Buffer.concat([good, Buffer.from('x')])), /truncated|after the trailer/);
  // Uncompressed records are read as they are.
  assert.equal(scanner.scan(state([Buffer.from('GITHUB_')], {compress: false})).found[0], 'GITHUB_');
});

test('the gzip is expanded with a size limit', () => {
  assert.equal(scanner.expand(zlib.gzipSync(Buffer.from('small'))).toString(), 'small');
  assert.throws(() => scanner.expand(zlib.gzipSync(Buffer.alloc(scanner.LIMIT + 1))), /larger than|buffer/i);
});

test('LZ4 blocks and the kernel frame expand', () => {
  // Literal "abc", then a match of 6 at offset 3, then the final literal "d".
  const block = Buffer.from([0x32, 0x61, 0x62, 0x63, 0x03, 0x00, 0x10, 0x64]);
  assert.equal(scanner.lz4Block(block, 64).toString(), 'abcabcabcd');
  assert.throws(() => scanner.lz4Block(Buffer.from([0x10, 0x61, 0x09, 0x00]), 64), /LZ4 match/);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(block.length);
  const image = Buffer.concat([Buffer.from('setup code'), Buffer.from([0x02, 0x21, 0x4c, 0x18]), size, block, Buffer.alloc(4)]);
  assert.equal(scanner.kernelText(image).toString(), 'abcabcabcd');
  assert.equal(scanner.kernelText(Buffer.from('no frame')), null);
});

test('the guest files are the disk blocks, kernel, boot archive and firmware', (t) => {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-scan-'));
  t.after(() => fs.rmSync(tree, {recursive: true, force: true}));
  for (const name of ['base/0.bin', 'c-dev/12.bin', 'linux.bin', 'boot.cpio', 'seabios.bin', 'vgabios.bin',
    'index.html', 'profile-data.mjs', 'packs/base-0.gz', 'licences/x.bin']) {
    fs.mkdirSync(path.dirname(path.join(tree, name)), {recursive: true});
    fs.writeFileSync(path.join(tree, name), name);
  }
  assert.deepEqual(scanner.guestFiles(tree).map((f) => path.relative(tree, f)).sort(),
    ['base/0.bin', 'boot.cpio', 'c-dev/12.bin', 'linux.bin', 'seabios.bin', 'vgabios.bin']);
});

test('the local strings are long enough not to match the guest by chance', () => {
  const values = scanner.local({RUNNER_TEMP: '/home/runner/work/_temp', GITHUB_TOKEN: 'short', API_TOKEN: 'a-long-secret-value',
    HOME: '/root'}, ['/tmp']);
  assert.ok(values.includes('/home/runner/work/_temp'));
  assert.ok(values.includes('a-long-secret-value'));
  assert.ok(!values.includes('short') && !values.includes('/tmp') && !values.includes('/root'));
});
