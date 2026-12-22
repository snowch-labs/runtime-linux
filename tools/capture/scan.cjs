// SPDX-License-Identifier: MIT
// Scan a saved state for data that must not be in a snapshot: paths, names
// and tokens of the machine that captured it, the capture server's address,
// the hosted address, and URLs that the guest's own files do not hold.
//
// Usage: node scan.cjs PREPARED_GZ [TREE]
//   PREPARED_GZ  the snapshot, as the artifact "snapshot" holds it
//   TREE         the runtime version folder, for the URL check: a URL host
//                in the state must also be in the guest's own files there
// Prints a JSON report and fails if anything is found. capture.cjs runs the
// same scan on every capture, with the capture's own paths and port added.
//
// The state (libv86.mjs save_state, format 11) is a 32-byte header, a JSON
// manifest, then records, each with a 32-byte header and a payload that
// Zstandard may have compressed, then a 32-byte trailer. The scan expands
// every record, checks its length and CRC-32, and searches the manifest and
// all expanded payloads.
//
// What this proves: none of these byte strings is anywhere in the state.
// Memory is saved page by page with zero pages left out, so a string split
// across two pages that are not next to each other is not seen.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

// The gzip of a warm capture expands to about 26 MB, and its records to
// about 70 MB. Both limits stop a damaged or hostile file early.
const LIMIT = 64 * 1024 * 1024;
const RECORDS_LIMIT = 1024 * 1024 * 1024;
const MAGIC = 2255914614;
const TRAILER = 1414090051;
// Always refused. None of these is in the guest's own files. 127.0.0.1 with
// a port is the capture server's address form.
const FIXED = ['/home/runner', 'GITHUB_', 'ACTIONS_', 'RUNNER_', 'snowch-labs.github.io', '127.0.0.1:'];
// GitHub token forms, whole, so that random bytes do not match a prefix.
const TOKENS = [/gh[pousr]_[A-Za-z0-9]{36}/, /github_pat_[A-Za-z0-9_]{22,}/];
// The guest's own files in a version folder: the disk blocks, the kernel,
// the boot archive and the firmware.
const GUEST = /^(?:(?:base|c-dev)\/[0-9]+\.bin|linux\.bin|boot\.cpio|seabios\.bin|vgabios\.bin)$/;
const URL_HOST = /https?:\/\/([A-Za-z0-9.-]+(?::[0-9]+)?)/g;
// URL hosts that are never allowed, wherever they come from: loopback, an
// address in place of a name, or a port.
const REFUSED_HOST = /^(?:localhost|[0-9.]+)(?::|$)|:[0-9]+$/;
// A host name: dotted labels ending in letters. Anything else after
// "http://", such as pieces of a compression dictionary, is only listed.
const NAME = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,24}$/;
// Hosts seen in captures that are the guest's own text, but that the file
// check cannot find, because the base disk stores those files compressed.
// Add a host here only after reading its context in a failed scan.
const KNOWN = {
  'translationproject.org': 'coreutils --help text ("Report any translation bugs to ...")',
  'www.language': 'a compression dictionary of web text in a guest library, next to "javascript"',
  'lore.kernel.org': 'a comment in /usr/include/asm-generic/bitsperlong.h, which building the terminal helper reads',
};

function expand(gz) {
  return zlib.gunzipSync(gz, {maxOutputLength: LIMIT});
}

function fail(message) {
  throw Error('State: ' + message);
}

// The manifest and every record payload, expanded and checked, in file order.
function contents(raw) {
  const view = new DataView(raw.buffer, raw.byteOffset, raw.length);
  if (raw.length < 64 || view.getUint32(0, true) !== MAGIC || view.getUint32(4, true) !== 11) fail('unknown format');
  const info = view.getUint32(12, true);
  if (32 + info > raw.length) fail('manifest length');
  const parts = [raw.subarray(0, 32 + info)];
  let at = 32 + info, total = 0, records = 0;
  for (;;) {
    if (at + 32 > raw.length) fail('truncated');
    if (view.getUint32(at, true) === TRAILER) {
      if (at + 32 !== raw.length) fail('data after the trailer');
      break;
    }
    const length = view.getUint32(at + 16, true), stored = view.getUint32(at + 20, true);
    const packed = view.getUint32(at + 24, true), crc = view.getUint32(at + 28, true);
    if (packed > 1 || at + 32 + stored > raw.length) fail('record header');
    total += length;
    if (total > RECORDS_LIMIT) fail('records too large');
    const payload = raw.subarray(at + 32, at + 32 + stored);
    const data = packed ? zlib.zstdDecompressSync(payload, {maxOutputLength: length}) : payload;
    if (data.length !== length || zlib.crc32(data) !== crc) fail('record ' + records + ' length or CRC');
    parts.push(data);
    at += 32 + stored;
    records++;
  }
  return {data: Buffer.concat(parts), records, expanded: total};
}

// The paths, host name and secrets of this machine and run, worth refusing.
function local(env = process.env, extra = []) {
  const values = [os.homedir(), os.hostname(), env.RUNNER_TEMP, env.RUNNER_TOOL_CACHE, env.GITHUB_WORKSPACE,
    env.RUNNER_NAME, ...extra];
  for (const [name, value] of Object.entries(env))
    if (/TOKEN|SECRET|PASSWORD|_KEY$/i.test(name)) values.push(value);
  // Short or general values would match the guest's own bytes.
  return [...new Set(values.filter((v) => typeof v === 'string' && v.length >= 8 && v !== '/root'))];
}

// One LZ4 block (the LZ4 block format), at most max bytes out.
function lz4Block(src, max) {
  const out = Buffer.alloc(max);
  let i = 0, o = 0;
  const more = (n) => {
    let b;
    do {
      b = src[i++];
      n += b;
    } while (b === 255 && i < src.length);
    return n;
  };
  while (i < src.length) {
    const token = src[i++];
    let literal = token >> 4;
    if (literal === 15) literal = more(literal);
    if (i + literal > src.length || o + literal > max) throw Error('LZ4 literal');
    src.copy(out, o, i, i + literal);
    i += literal;
    o += literal;
    if (i >= src.length) break;
    const offset = src[i] | (src[i + 1] << 8);
    i += 2;
    let match = token & 15;
    if (match === 15) match = more(match);
    match += 4;
    if (!offset || offset > o || o + match > max) throw Error('LZ4 match');
    for (let k = 0; k < match; k++) out[o + k] = out[o - offset + k];
    o += match;
  }
  return out.subarray(0, o);
}

// The kernel image holds the kernel as an LZ4 legacy frame. Its text is
// what the guest has in memory, so the URL check reads it expanded.
function kernelText(image) {
  const start = image.indexOf(Buffer.from([0x02, 0x21, 0x4c, 0x18]));
  if (start < 0) return null;
  const parts = [];
  let at = start + 4, total = 0;
  while (at + 4 <= image.length) {
    const size = image.readUInt32LE(at);
    if (!size || size > 8 << 20 || at + 4 + size > image.length) break;
    let block;
    try {
      block = lz4Block(image.subarray(at + 4, at + 4 + size), 8 << 20);
    } catch {
      break;
    }
    parts.push(block);
    total += block.length;
    if (total > LIMIT) break;
    at += 4 + size;
  }
  return parts.length ? Buffer.concat(parts) : null;
}

// The guest's own bytes: its files, and the kernel expanded.
function guestFiles(tree) {
  const out = [];
  for (const entry of fs.readdirSync(tree, {recursive: true})) {
    const name = entry.split(path.sep).join('/');
    if (GUEST.test(name)) out.push(path.join(tree, entry));
  }
  out.sort();
  const kernel = kernelText(fs.readFileSync(path.join(tree, 'linux.bin')));
  return kernel ? [kernel, ...out] : out;
}

// Every URL host in the state that none of the guest's files holds after
// "://". sources: file paths or buffers.
function unexpectedHosts(raw, sources, text = raw.toString('latin1')) {
  const hosts = new Set([...text.matchAll(URL_HOST)].map((m) => m[1]));
  const refused = [...hosts].filter((host) => REFUSED_HOST.test(host));
  const names = [...hosts].filter((host) => !REFUSED_HOST.test(host) && NAME.test(host));
  const left = new Set(names.filter((host) => !(host in KNOWN)));
  for (const source of sources) {
    if (!left.size) break;
    const bytes = Buffer.isBuffer(source) ? source : fs.readFileSync(source);
    for (const host of [...left]) if (bytes.includes('://' + host)) left.delete(host);
  }
  const unexpected = [...refused, ...left].sort();
  // Where each one is, so that a person can judge it.
  const context = Object.fromEntries(unexpected.map((host) => {
    const at = text.indexOf('://' + host);
    return [host, text.slice(Math.max(0, at - 120), at + 80).replace(/[^\x20-\x7e]/g, '.')];
  }));
  return {hosts: names.sort(), fragments: [...hosts].filter((h) => !REFUSED_HOST.test(h) && !NAME.test(h)).sort(),
    known: Object.keys(KNOWN).filter((host) => hosts.has(host)), unexpected, context};
}

// deny: byte strings that must not occur. markers: [name, string] pairs that
// must not occur either, reported by name only. sources: the guest's files.
function scan(state, {deny = [], markers = [], sources = null} = {}) {
  const {data: raw, records, expanded} = contents(state);
  const strings = [...new Set([...FIXED, ...deny])];
  const text = raw.toString('latin1');
  const found = [...strings.filter((s) => raw.includes(s)),
    ...TOKENS.filter((re) => re.test(text)).map((re) => 'token ' + re.source)];
  const report = {bytes: state.length, sha256: require('node:crypto').createHash('sha256').update(state).digest('hex'),
    records, expanded_bytes: expanded, strings_checked: strings.length, found, markers_found: markers.filter(([, s]) => raw.includes(s)).map(([n]) => n)};
  if (sources) report.urls = unexpectedHosts(raw, sources, text);
  report.clean = !found.length && !report.markers_found.length && !(report.urls?.unexpected.length);
  return report;
}

function main([file, tree]) {
  if (!file) throw Error('Usage: scan.cjs PREPARED_GZ [TREE]');
  const raw = expand(fs.readFileSync(file));
  const report = scan(raw, {deny: local(), sources: tree ? guestFiles(tree) : null});
  console.log(JSON.stringify(report, null, 1));
  if (!report.clean) process.exitCode = 1;
}

if (require.main === module) main(process.argv.slice(2));
module.exports = {FIXED, GUEST, KNOWN, NAME, REFUSED_HOST, TOKENS, LIMIT, contents, expand, guestFiles, kernelText, lz4Block, local, scan, unexpectedHosts};
