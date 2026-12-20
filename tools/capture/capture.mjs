// SPDX-License-Identifier: MIT
// Capture the runtime snapshot in a fresh browser on a blank loopback page.
// capture.cjs serves this module and the page. They are never part of the
// runtime tree.
//
// Ported from shared's platform/experiments/rc6/runtime.mjs (capture) at
// e1382c1aeb0f15947f680edb66516131026f79d4, under shared's MIT licence, and
// from C Foundry's experiments/rc6/bench.cjs (prepare, staged mode) and
// install.mjs at 2110b8bd6f11dcc908d5addafe097e6617525578, under the MIT terms
// in tools/supplement/BUILD-LICENSE.txt. Changed from those files: the tool,
// helper and pin come in as arguments; the helper is never fetched; the
// TinyCC check is part of the capture; nothing from a course is loaded.

const PROGRAM = '#include <stdio.h>\nint main(void){puts("preparation");return 0;}\n';

// Copy TinyCC and its header from the host folder into /tmp/tiny.
async function install(vm, tool) {
  for (const [name, bytes] of tool) await vm.create_file('/' + name, Uint8Array.fromBase64(bytes));
  await new Promise((resolve, reject) => {
    let line = '';
    const timer = setTimeout(() => reject(Error('Tool setup timeout')), 15000);
    const handler = (b) => {
      if (b === 10) {
        if (line === 'TINY_READY') {
          clearTimeout(timer);
          vm.remove_listener('serial0-output-byte', handler);
          resolve();
        }
        line = '';
      } else if (b !== 13) line = (line + String.fromCharCode(b)).slice(-64);
    };
    vm.add_listener('serial0-output-byte', handler);
    vm.serial0_send('mkdir -p /tmp/tiny/include && cp /mnt/host/*.h /tmp/tiny/include/ && ' +
      'cp /mnt/host/tcc /tmp/tiny/ && chmod 700 /tmp/tiny/tcc && echo TINY_READY\n');
  });
}

async function digest(bytes) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex();
}

// root: the runtime folder on this origin. tool: [name, base64] pairs.
// helper: base64 session helper. helperPin: its SHA-256.
export async function capture(root, {tool, helper, helperPin}) {
  const directory = new URL(root, location.href);
  if (location.hostname !== '127.0.0.1' || directory.origin !== location.origin)
    throw Error('Capture runs on loopback only');
  if (location.pathname !== '/capture/' || localStorage.length || document.cookie)
    throw Error('Capture requires a clean browser');
  const program = Uint8Array.fromBase64(helper);
  if (await digest(program) !== helperPin) throw Error('Session helper mismatch');
  const {bootProfile, machineKey} = await import(new URL('loader.mjs', directory).href);
  const {connect} = await import(new URL('guest.mjs', directory).href);
  const {tinycc} = await import(new URL('runtime.mjs', directory).href);
  const owner = new AbortController();
  const vm = await bootProfile('c-dev', directory.href, (e) => owner.abort(e),
    {compilerEvents: true, signal: owner.signal});
  try {
    const guest = connect(vm);
    await guest.ready;
    await install(vm, tool);
    // A disposable compile. It is not run. The trace must show the guest's
    // glibc and startup files, the one-line header and no TinyCC runtime archive.
    const r = await guest.run(tinycc.command + ' -vv -o /tmp/check -' + tinycc.libraries +
      ' && rm /tmp/check', PROGRAM);
    const trace = r.out + r.err;
    if (r.status || r.expired || /libtcc1/.test(trace) || !trace.includes('libc.so.6') ||
        !trace.includes('/tmp/tiny/include/stdio.h') || !trace.includes('crtn.o'))
      throw Error('TinyCC check failed: ' + JSON.stringify(r));
    // Stage the session helper. restore runs it after every restore.
    await vm.create_file('/session', program);
    const s = await guest.run('cp /mnt/host/session /tmp/session && chmod 700 /tmp/session');
    if (s.status || s.expired) throw Error('Helper installation failed');
    await new Promise((done) => setTimeout(done, 150));
    owner.signal.throwIfAborted();
    const bytes = new Uint8Array(await vm.save_state());
    return {machine: machineKey(), encoded: bytes.toBase64()};
  } finally {
    await vm.destroy();
  }
}
