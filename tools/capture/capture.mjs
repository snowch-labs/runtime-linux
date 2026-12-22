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
// TinyCC check is part of the capture; the terminal helper is built from
// runtime/console.c and kept in the state; nothing from a course is loaded; the
// copies in the host folder are removed before the state is saved, with a
// marker file whose bytes capture.cjs then looks for in the state.

const PROGRAM = '#include <stdio.h>\n#include <stdbool.h>\n#include <limits.h>\n' +
  'int main(void){bool b=true;printf("%d %u %.1f\\n",b,UINT_MAX,2.5);return 0;}\n';

// The optional GCC warm-up program. Its output proves it ran. It is this
// file's own text, never a course file (owner decision of 2026-12-20).
const WARM = '#include <stdio.h>\nint main(void){int s=0;for(int i=1;i<=10;i++)s+=i;printf("warm %d\\n",s);return 0;}\n';

// Copy TinyCC, its helper library and its headers from the host folder into
// /tmp/tiny, where -B/tmp/tiny makes TinyCC look for them.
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
      'cp /mnt/host/tcc /mnt/host/libtcc1.a /tmp/tiny/ && chmod 700 /tmp/tiny/tcc && echo TINY_READY\n');
  });
}

async function digest(bytes) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex();
}

// root: the runtime folder on this origin. tool: [name, base64] pairs.
// helper: base64 session helper. helperPin: its SHA-256. warmGcc: build and
// run one throwaway program with GCC before saving, so cc1, as, ld and the
// headers they read are in the guest's page cache in the snapshot.
// marker: 48 hex digits, written to the host folder as a file the guest
// never reads, and removed with the copies. probe: also save the state once
// while the marker file is there, so capture.cjs can show that a scan finds
// it (a check of the check, on a capture that is not kept).
export async function capture(root, {tool, helper, helperPin, warmGcc = false, marker, probe = false}) {
  const directory = new URL(root, location.href);
  if (location.hostname !== '127.0.0.1' || directory.origin !== location.origin)
    throw Error('Capture runs on loopback only');
  if (location.pathname !== '/capture/' || localStorage.length || document.cookie)
    throw Error('Capture requires a clean browser');
  if (!/^[0-9a-f]{48}$/.test(marker)) throw Error('Unexpected marker');
  const program = Uint8Array.fromBase64(helper);
  if (await digest(program) !== helperPin) throw Error('Session helper mismatch');
  const {bootProfile, machineKey} = await import(new URL('loader.mjs', directory).href);
  const {connect} = await import(new URL('guest.mjs', directory).href);
  const {tinycc, hidePlugin, waitForDisk} = await import(new URL('runtime.mjs', directory).href);
  const {install: installConsole, TOOL} = await import(new URL('console.mjs', directory).href);
  const response = await fetch(new URL('console.c', directory), {cache: 'no-store'});
  if (!response.ok) throw Error('console.c ' + response.status);
  const source = await response.text();
  const owner = new AbortController();
  const vm = await bootProfile('c-dev', directory.href, (e) => owner.abort(e),
    {compilerEvents: true, signal: owner.signal});
  try {
    const guest = connect(vm);
    await guest.ready;
    await install(vm, tool);
    // A disposable compile. It is not run. The trace must show the guest's
    // glibc headers, startup files and libc, TinyCC's own stdbool.h and its
    // helper library. This also leaves glibc's headers in the guest's memory.
    const r = await guest.run(tinycc.command + ' -vv -o /tmp/check -' + tinycc.libraries +
      ' && rm /tmp/check', PROGRAM);
    const trace = r.out + r.err;
    if (r.status || r.expired || !trace.includes('libc.so.6') ||
        !trace.includes('/usr/include/stdio.h') || !trace.includes('/tmp/tiny/include/stdbool.h') ||
        !trace.includes('/tmp/tiny/libtcc1.a') || !trace.includes('crtn.o'))
      throw Error('TinyCC check failed: ' + JSON.stringify(r));
    // Hide the LLVM linker plugin (runtime.mjs), so the snapshot has it
    // hidden. Before the GCC warm-up, so the warm-up links as a learner's
    // build will.
    await hidePlugin(guest);
    // Let the guest wait for a slow disk (runtime.mjs).
    await waitForDisk(guest);
    // Build the helper that gives a learner's program a terminal, from this
    // repository's console.c, with the TinyCC above. With no arguments it
    // does nothing and ends with status 64.
    await installConsole({guest, source, compile: (from, to) => tinycc.command + ' -o ' + to + ' ' + from +
      tinycc.libraries});
    const t = await guest.run('stat -c %s ' + TOOL + '; sha256sum < ' + TOOL + '; ' + TOOL);
    const built = /^(\d+)\n([0-9a-f]{64})  -\n$/.exec(t.out);
    if (t.status !== 64 || t.expired || !built) throw Error('Terminal helper failed: ' + JSON.stringify(t));
    if (warmGcc) {
      const g = await guest.run('mkdir /tmp/warm && cd /tmp/warm && cat > main.c && ' +
        'gcc -std=c17 -Wall -Wextra main.c -o next && ./next && cd / && rm -rf /tmp/warm', WARM);
      if (g.status || g.expired || g.out !== 'warm 55\n') throw Error('GCC warm-up failed: ' + JSON.stringify(g));
    }
    // Stage the session helper. restore runs it after every restore.
    await vm.create_file('/session', program);
    const s = await guest.run('cp /mnt/host/session /tmp/session && chmod 700 /tmp/session');
    if (s.status || s.expired) throw Error('Helper installation failed');
    // The marker file. The guest lists the folder but never opens it.
    await vm.create_file('/marker', new TextEncoder().encode('host-folder marker ' + marker + '\n'));
    const before = probe ? new Uint8Array(await vm.save_state()).toBase64() : null;
    // Remove the copies in the host folder, so the saved state holds each tool
    // once, where it is used. The host folder must then be empty, in the guest
    // and in the emulator's file system.
    const names = ['session', 'marker', ...tool.map(([name]) => name)];
    if (!names.every((name) => /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(name))) throw Error('Unexpected tool name');
    const c = await guest.run('cd /mnt/host && rm -- ' + names.join(' ') + ' && sync && ls -A /mnt/host');
    if (c.status || c.expired || c.out !== '') throw Error('Host folder cleanup failed: ' + JSON.stringify(c));
    for (const name of names)
      if (await vm.read_file('/' + name).then(() => true, () => false)) throw Error('Host folder still has ' + name);
    await new Promise((done) => setTimeout(done, 150));
    owner.signal.throwIfAborted();
    const bytes = new Uint8Array(await vm.save_state());
    return {machine: machineKey(), encoded: bytes.toBase64(), probe: before,
      console: {bytes: Number(built[1]), sha256: built[2]}};
  } finally {
    await vm.destroy();
  }
}
