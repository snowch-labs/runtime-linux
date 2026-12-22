// SPDX-License-Identifier: MIT
// RC.5 API v1 consumes the immutable RC.4 C machine format.
//
// Ported from shared's platform/experiments/rc5-profile/loader.mjs at
// e1382c1aeb0f15947f680edb66516131026f79d4, under shared's MIT licence.
// Changed from that file (v0.2.0-rc.2):
// - tryPrepared() gives up after STALL_MS with no progress, or LIMIT_MS in
//   all, instead of 15 seconds in all. create() takes a progress callback.
// - An optional pack that cannot be fetched at all counts as absent.
// Changed in v0.2.0-rc.3:
// - Every file has a time limit without a byte and is tried again (receive).
//   A file that still does not come ends the launch with an error that has
//   network: true, and the page hears about the wait (watchNetwork).
import * as profile from './profile-data.mjs';
const {inventory, packs} = profile;
export const profileVersion = 1;

// How a download is tried. TRY_MS without a byte ends a try; the next one
// starts again from the beginning. A file gives up after TRIES tries, or when
// neither it nor any other file has had a byte for QUIET_MS. So a file that
// keeps moving is never cut off, however slow it is, and a network that has
// stopped is noticed in about QUIET_MS + TRY_MS, also when a start needs one
// file after another. After NOTICE_MS without a byte the page is told.
export const TRY_MS = 15000, QUIET_MS = 60000, TRIES = 6, NOTICE_MS = 5000;
// Answers worth another try: the server may be busy or being changed. BUSY_MS
// is the longest wait after one that asks for a pause (429).
const AGAIN = [408,429,500,502,503,504], BUSY_MS = 10000;

// A file's path in the version folder, for a message.
const short = url => /(?:^|\/)((?:(?:base|c-dev|packs)\/)?[^/]*)$/.exec(url.pathname)[1];

// What the page is told when a file does not come: {network: true, path}.
const lost = (url, reason) => Object.assign(Error('The network did not deliver ' + short(url) + ' (' + reason + ')'),
  {network:true, path:short(url)});

// One launch's view of the network, shared by every file it fetches.
// report({state: 'waiting' or 'ok', path}) hears when files stop coming and
// when they come again.
export function watchNetwork(report = () => {}) {
  const late = new Set();
  let open = 0, since = 0, failed = false, told = false;
  // Every 'waiting' is followed by an 'ok', or by a failure that ends Linux.
  // A snapshot that did not come ends nothing: the 'ok' then waits for the
  // first bytes of the normal boot.
  const settle = () => {
    if (!told || late.size || failed) return;
    told = false;
    report({state:'ok'});
  };
  return {
    // The first needed file that did not come.
    failure: null,
    begin() { if (open++ === 0 && !failed) since = Date.now(); },
    // A file that ends is not late any more. One that is needed and was given
    // up is followed by a failure, so it says no 'ok'.
    end(url) {
      open--;
      late.delete(url.href);
      settle();
    },
    // Bytes of any file show that the network works.
    moved() { since = Date.now(); failed = false; settle(); },
    failed(error) { failed = true; this.failure ??= error; },
    quiet: () => Date.now() - since,
    late(url) {
      late.add(url.href);
      if (told) return;
      told = true;
      report({state:'waiting', path:short(url)});
    },
    came(url) { late.delete(url.href); settle(); },
  };
}

// Wait, unless the launch ends first.
function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    const end = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', end); resolve(); }, ms);
    signal.addEventListener('abort', end, {once:true});
  });
}

// One try. Resolves to {data}, {absent: status} or {again: reason, status,
// wrong}. Bounds the decoded body, including responses without a trustworthy
// Content-Length. wrong: another file came with status 200, as from the
// sign-in page of a Wi-Fi network. fresh: ask the network, not a kept copy.
async function once(url, size, pin, signal, optional, fresh, moved, late) {
  const attempt = new AbortController();
  const cancel = () => attempt.abort(signal.reason);
  signal.addEventListener('abort', cancel, {once:true});
  let timer, notice, stop;
  const stalled = new Promise((_, reject) => { stop = reject; });
  stalled.catch(() => {});
  const alive = () => {
    clearTimeout(timer);
    clearTimeout(notice);
    notice = setTimeout(late, NOTICE_MS);
    timer = setTimeout(() => {
      stop(Object.assign(Error('no data for ' + TRY_MS / 1000 + ' seconds'), {stalled:true}));
      attempt.abort();
    }, TRY_MS);
  };
  const ended = new Promise((_, reject) =>
    attempt.signal.addEventListener('abort', () => reject(attempt.signal.reason), {once:true}));
  ended.catch(() => {});
  const live = promise => Promise.race([promise, stalled, ended]);
  let reader;
  alive();
  try {
    let response;
    try {
      response = await live(fetch(url, {
        signal:attempt.signal, redirect:'manual', credentials:'same-origin', cache:fresh ? 'reload' : 'no-store',
      }));
    } catch (error) {
      signal.throwIfAborted();
      if (error?.stalled || error?.name === 'TypeError') return {again:error.message};
      throw error;
    }
    if (response.redirected || response.status !== 200) {
      response.body?.cancel().catch(() => {});
      if (!response.redirected && optional && response.status === 404) return {absent:404};
      if (!response.redirected && AGAIN.includes(response.status))
        return {again:'status ' + response.status, status:response.status};
      // Another answer in its place, such as a 404, will not get better in a
      // minute. It is still the file that did not come, not the program.
      throw lost(url, 'Unexpected runtime response ' + response.status);
    }
    if (!response.body) throw Error('Missing runtime response');
    reader = response.body.getReader();
    const bytes = new Uint8Array(size);
    let offset = 0;
    while (true) {
      let part;
      try {
        part = await live(reader.read());
      } catch (error) {
        signal.throwIfAborted();
        return {again:String(error?.message || error)};
      }
      if (part.done) break;
      if (part.value.length > size - offset) return {again:'Oversized runtime response', wrong:true};
      bytes.set(part.value, offset);
      offset += part.value.length;
      alive();
      moved(part.value.length, offset);
    }
    clearTimeout(timer);
    clearTimeout(notice);
    if (offset !== size) return {again:'Truncated runtime response', wrong:true};
    if (!await matches(bytes, pin)) return {again:'Block SHA-256 mismatch', wrong:true};
    signal.throwIfAborted();
    return {data:bytes.buffer};
  } finally {
    clearTimeout(timer);
    clearTimeout(notice);
    signal.removeEventListener('abort', cancel);
    reader?.cancel().catch(() => {});
  }
}

// Fetch one file whole and check it against its SHA-256, pin. progress, when given, is called with each chunk's
// length as it arrives, and with 0 at the start of each try and each wait:
// this function has its own limits, so a caller's limit must not cut a try
// short. An optional file that cannot be fetched counts as absent, after
// two tries: nothing depends on it. A wrong file is asked for once more, past
// any copy kept in the browser, and the worker (offline/sw.js) then keeps the
// right one in its place.
async function receive(url, size, pin, signal, optional = false, progress, watch = watchNetwork()) {
  const tries = optional ? 2 : TRIES;
  let last = Date.now(), furthest = 0, wrong = 0;
  const moved = (count, offset) => {
    // Only bytes past the furthest point so far count as moving: a file cut
    // off at the same place each time must not go on for ever.
    if (offset > furthest) {
      furthest = offset;
      last = Date.now();
      watch.moved();
      watch.came(url);
    }
    progress?.(count);
  };
  signal.throwIfAborted();
  watch.begin();
  try {
    for (let n = 1; ; n++) {
      progress?.(0);
      const got = await once(url, size, pin, signal, optional, wrong > 0, moved, () => watch.late(url));
      if (got.data) return got.data;
      if (got.absent) return null;
      if (got.wrong) wrong++;
      const offline = globalThis.navigator?.onLine === false;
      if (n >= tries || wrong > 1 || Date.now() - last >= QUIET_MS || watch.quiet() >= QUIET_MS || (offline && n > 1)) {
        if (optional) return null;
        const error = lost(url, got.again);
        watch.failed(error);
        throw error;
      }
      if (!optional) watch.late(url);
      progress?.(0);
      await pause(got.status === 429 ? Math.min(5000 * n, BUSY_MS) : Math.min(500 * 2 ** (n - 1), 8000), signal);
    }
  } finally {
    watch.end(url);
  }
}

export function bootProfile(name, root, onError, options = {}) {
  return create(name, root, onError, options);
}

// Only the verified restore path can supply initial state.
async function create(name, root, onError, {signal: owner, compilerEvents = false, initramfs, progress, watch = watchNetwork()}, prepared) {
  if (!['c-dev'].includes(name) || typeof onError !== 'function') throw Error('Invalid boot request');
  if (typeof compilerEvents !== 'boolean') throw Error('Invalid compiler capability');
  if (progress !== undefined && typeof progress !== 'function') throw Error('Invalid progress callback');
  if (initramfs) validateImage(initramfs);
  const directory = new URL(root, document.baseURI);
  if (!directory.pathname.endsWith('/') || directory.search || directory.hash ||
      directory.username || directory.password) throw Error('Expected runtime directory');
  const url = new URL(name + '.json', directory);
  const controller = new AbortController();
  const {signal} = controller;
  const held = new Map();
  let vm, destroy, disposed, compiler;
  function stop() {
    if (signal.aborted) return disposed;
    owner?.removeEventListener('abort', stop);
    controller.abort();
    held.clear();
    // Abort listeners cannot await asynchronous emulator cleanup.
    disposed = Promise.resolve().then(() => destroy?.());
    disposed.catch(() => {});
    return disposed;
  }
  function fail(error) {
    if (signal.aborted) return;
    try { stop(); } finally { onError(error); }
  }
  async function read(path, pin, size) {
    const data = await receive(path, size, pin, signal, false, progress, watch);
    signal.throwIfAborted();
    return data;
  }
  async function loadPart(diskName, i, path, pin, size) {
    signal.throwIfAborted();
    return held.get(diskName + '/' + i) ?? read(path, pin, size);
  }
  function disk(root, name, {size, parts}, chunk, fail) {
    const cache = new Map();
    let header;
    function part(i) {
      if (!cache.has(i)) {
        const url = new URL(name + '/' + i + '.bin', root);
        const length = Math.min(chunk, size - i * chunk);
        cache.set(i, loadPart(name, i, url, parts[i], length).then(bytes => new Uint8Array(bytes)));
      }
      return cache.get(i);
    }
    return {
      byteLength: size,
      load() { this.onload(); },
      get_and_cache(offset, length, done) {
        this.get(offset, length, bytes => {
          if (offset === 0) header = bytes.slice(0, 512);
          done(bytes);
        });
      },
      get_from_cache(offset, length) {
        if (header && offset === 0 && length <= header.length) return header.slice(0, length);
      },
      get(offset, length, done) {
        (async () => {
          if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) ||
              length < 0 || offset + length > size) throw Error('Invalid disk read');
          const result = new Uint8Array(length);
          for (let n = 0; n < length;) {
            const start = (offset + n) % chunk;
            const bytes = await part(Math.floor((offset + n) / chunk));
            const count = Math.min(bytes.length - start, length - n);
            result.set(bytes.subarray(start, start + count), n);
            n += count;
          }
          if (!signal.aborted) done(result);
        })().catch(fail);
      },
      set() { fail(Error('Read-only disk ' + name)); },
      get_state() { return []; },
      set_state(state) { if (state.length) throw Error('Unexpected writable state'); },
    };
  }

  owner?.throwIfAborted();
  owner?.addEventListener('abort', stop, {once:true});
  try {
    const entry = inventory['/' + name + '.json'];
    const bytes = await read(url, entry.sha256, entry.bytes);
    const manifest = JSON.parse(new TextDecoder().decode(bytes));
    if (manifest.version !== '0.1.0-rc.4' || Boolean(manifest['c-dev']) !== (name === 'c-dev')) {
      throw Error('Unexpected runtime profile');
    }
    async function install(spec) {
      if (typeof DecompressionStream === 'undefined') return;
      const body = await receive(new URL(spec.path, url), spec.bytes, spec.sha256, signal, true, progress, watch);
      if (body === null) return; // Missing optional bundle uses verified demand reads.
      const blocks = await unpack(body, spec, manifest);
      signal.throwIfAborted();
      for (const [key, block] of blocks) held.set(key, block);
    }
    const file = path => read(new URL(path, url), manifest.files[path], inventory['/' + path].bytes);
    const initialDisk = () => initramfs
      ? read(new URL(initramfs.path,url),initramfs.sha256,initramfs.bytes)
      : file('boot.cpio');
    const [js, wasm, bios, vga, linux, initrd] = await Promise.all([
      ...['libv86.mjs','v86.wasm','seabios.bin','vgabios.bin'].map(file),
      ...(prepared ? [prepared(), null] : [file('linux.bin'), initialDisk()]),
      ...(!prepared && name === 'c-dev' ? packs.boot.map(install) : []),
    ]);
    signal.throwIfAborted();
    const script = URL.createObjectURL(new Blob([js], {type:'text/javascript'}));
    try {
      const {V86} = await import(script);
      signal.throwIfAborted();
      vm = new V86({
        jit_switches: {x64_first_heat:16000, x64_recompile_misses:4096},
        wasm_fn: async imports => (await WebAssembly.instantiate(wasm, imports)).instance.exports,
        bios: {buffer: bios}, vga_bios: {buffer: vga},
        ...(prepared ? {initial_state:{buffer:linux}} : {bzimage:{buffer:linux}, initrd:{buffer:initrd}}),
        cmdline: 'console=ttyS0 rdinit=/init tsc=reliable mitigations=auto random.trust_cpu=off random.trust_bootloader=off loglevel=5 v64_profile=c-dev',
        hda: disk(url, 'base', manifest.base, manifest.chunk, fail),
        hdb: disk(url, 'c-dev', manifest['c-dev'], manifest.chunk, fail),
        memory_size: 256 * 1024 * 1024, filesystem: {},
        machine_type: 'q35', cpu_type: 'x86_64', cpu_cores: 1, acpi: true,
        net_device: {type: 'none'}, graphics_adapter: 'none', audio_device: 'none', uart1: true, uart2: compilerEvents,
        disable_keyboard: true, disable_mouse: true, disable_speaker: true, autostart: true,
      });
      if (prepared) vm.loaded = new Promise(resolve => vm.add_listener('emulator-loaded', resolve));
      vm.add_listener('emulator-error', fail);
      destroy = vm.destroy.bind(vm);
      vm.destroy = stop;
      vm.sessionSignal = signal;
      vm.compilerEvents = compilerEvents;
      if (name === 'c-dev') {
        vm.prepareCompiler = async () => {
          signal.throwIfAborted();
          compiler ??= Promise.all(packs.gcc.map(install)).catch(error => {
            fail(error);
            throw error;
          });
          await compiler;
          signal.throwIfAborted();
        };
      }
      return vm;
    } finally {
      URL.revokeObjectURL(script);
    }
  } catch (error) {
    stop();
    throw error;
  }
}

async function matches(bytes,pin) {
  const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  return Array.from(hash,n=>n.toString(16).padStart(2,'0')).join('')===pin;
}
async function check(bytes,pin) {
  if(!await matches(bytes,pin)) throw Error('Block SHA-256 mismatch');
}

async function unpack(body,spec,m) {
  if(body.byteLength!==spec.bytes)throw Error('Pack length');
  await check(body,spec.sha256);
  const raw=new Uint8Array(spec.raw);
  const stream=new Blob([body]).stream().pipeThrough(new DecompressionStream('gzip'));
  const reader=stream.getReader();
  let offset=0;
  for(;;) {
    const {value,done}=await reader.read();
    if(done) break;
    if(offset+value.length>raw.length) {
      await reader.cancel();
      throw Error('Pack overflow');
    }
    raw.set(value,offset);
    offset+=value.length;
  }
  if(offset!==raw.length)throw Error('Truncated pack');
  const verified=new Map();
  offset=0;
  for(const key of spec.keys) {
    const [name,index]=key.split('/');
    const disk=m[name], len=Math.min(m.chunk,disk.size-index*m.chunk);
    if(!(len>0)||offset+len>raw.length||verified.has(key))throw Error('Pack layout');
    const block=raw.subarray(offset,offset+len);
    await check(block,disk.parts[index]);
    verified.set(key,block);
    offset+=len;
  }
  if(offset!==raw.length)throw Error('Trailing bytes');
  return verified;
}

// This ABI covers the complete v64 settings above, including UART2 and 256 MiB.
// The manifest pin transitively covers the emulator, firmware, kernel and disks.
function validateImage(image) {
  if (!/^[a-z0-9-]+\.cpio$/.test(image.path) || !/^[0-9a-f]{64}$/.test(image.sha256) ||
      !Number.isSafeInteger(image.bytes) || image.bytes < 1 || image.bytes > 16*1024*1024)
    throw Error('Invalid initramfs descriptor');
}

export function machineKey(image) {
  if (image) validateImage(image);
  return 'v64-c-dev-q35-256-uart2-v1:'+inventory['/c-dev.json'].sha256+':'+inventory['/loader.mjs'].sha256 +
    (image ? ':'+image.sha256+':'+image.bytes : '');
}

export async function inflateState(body, raw) {
  if (!Number.isSafeInteger(raw) || raw <= 0 || raw > 64*1024*1024)
    throw Error('Invalid state size');
  const bytes = new Uint8Array(raw);
  const reader = new Blob([body]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  let offset = 0;
  try {
    for (;;) {
      const {value,done} = await reader.read();
      if (done) break;
      if (offset + value.length > raw) throw Error('State overflow');
      bytes.set(value,offset);
      offset += value.length;
    }
  } finally {
    await reader.cancel().catch(()=>{});
    reader.releaseLock();
  }
  if (offset !== raw) throw Error('Truncated state');
  return bytes.buffer;
}

// The restore gives up, and the caller boots normally, when no byte of a
// runtime file has arrived, no try at one has started and no restore step has
// finished for STALL_MS, or when the whole restore takes longer than LIMIT_MS.
// STALL_MS is longer than a try and than a wait between tries, so receive()
// decides when the network has failed. A slow but steady network still restores.
export const STALL_MS = 20000, LIMIT_MS = 600000;

// Pins come from the trusted local capture, never from a fetched sidecar or URL.
// The VM stays private until guest initialization acknowledges this launch.
export async function tryPrepared(root, onError, owner, spec, initialize, image, watch = watchNetwork()) {
  owner.throwIfAborted();
  const attempt = new AbortController();
  const cancel = () => attempt.abort();
  const {signal} = attempt;
  owner.addEventListener('abort',cancel,{once:true});
  const limit = setTimeout(cancel,LIMIT_MS);
  // Disk reads after the restore also report progress: they must not
  // restart the deadline once the attempt has settled.
  let stall, settled = false;
  const progress = () => {
    clearTimeout(stall);
    if (!signal.aborted && !settled) stall = setTimeout(cancel,STALL_MS);
  };
  progress();
  let vm, admitted = false;
  const state = new URL(spec.encoding === 'raw' ? 'prepared.bin' : 'prepared.gz',new URL(root,document.baseURI));
  const aborted = new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  async function restore() {
    const directory = new URL(root,document.baseURI);
    // A hosted build binds a single descriptor to the module's exact HTTPS directory.
    // Legacy profiles have no hosted export and remain loopback-only.
    spec = Object.freeze({...spec});
    if (directory.origin !== location.origin ||
        (directory.hostname !== '127.0.0.1' &&
          (directory.protocol !== 'https:' || directory.href !== new URL('.', import.meta.url).href ||
           profile.hosted !== JSON.stringify([directory.href, spec]))) ||
        spec.machine !== machineKey(image) || !Number.isSafeInteger(spec.bytes) ||
        spec.bytes < 1 || spec.bytes > 32*1024*1024 || !/^[a-f0-9]{64}$/.test(spec.sha256))
      throw Error('Incompatible state');
    const raw = spec.encoding === 'raw';
    if (raw ? spec.bytes !== spec.raw : ![undefined,'gzip'].includes(spec.encoding))
      throw Error('Invalid snapshot format');
    const loadState = async () => {
      const body = await receive(state,spec.bytes,spec.sha256,signal,
        false,progress,watch);
      signal.throwIfAborted();
      const bytes = raw ? body : await inflateState(body,spec.raw);
      progress();
      return bytes;
    };
    // In parallel mode create starts the state read alongside its verified machine files.
    // Promise.all must complete before any emulator code runs.
    const ready = spec.parallel === true ? null : await loadState();
    vm = await create('c-dev',root,error=>admitted ? onError(error) : cancel(),
      {signal,compilerEvents:true,progress,watch},ready ? () => ready : loadState);
    progress();
    await Promise.race([vm.loaded,aborted]);
    signal.throwIfAborted();
    progress();
    await initialize(vm,signal);
    signal.throwIfAborted();
  }
  try {
    await Promise.race([restore(),aborted]);
    signal.throwIfAborted();
    admitted = true;
    signal.addEventListener('abort',()=>owner.removeEventListener('abort',cancel),{once:true});
    return vm;
  } catch {
    cancel();
    owner.removeEventListener('abort',cancel);
    // Cancellation synchronously detaches the guest even if emulator cleanup stalls.
    vm?.destroy()?.catch(()=>{});
    owner.throwIfAborted();
    // A normal boot does without the snapshot, but not without the other
    // files. So it would only wait for the same file again.
    if (watch.failure && watch.failure.path !== short(state)) throw watch.failure;
    return null;
  } finally {
    settled = true;
    clearTimeout(limit);
    clearTimeout(stall);
  }
}
