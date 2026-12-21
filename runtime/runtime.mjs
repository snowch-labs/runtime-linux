// SPDX-License-Identifier: MIT
// Start the runtime: restore the snapshot when the loader accepts it,
// otherwise boot normally. One core, cooperative mode.
//
// Ported from shared's platform/experiments/rc6/runtime.mjs (restore) at
// e1382c1aeb0f15947f680edb66516131026f79d4, under shared's MIT licence.
// Changed from that file:
// - capture() is not here. It runs only on a loopback capture page, from
//   tools/capture/capture.mjs, and is never served with the runtime.
// - The snapshot descriptor comes from this folder's profile-data.mjs,
//   which the capture step writes. A caller cannot pass one.
// - Only a snapshot with the session helper already inside it is accepted.
//   The old path fetched the helper and checked its Content-Length, which
//   is wrong when a host compresses the response. This runtime serves no
//   helper file.
// - guest.mjs sits in this folder, not in its parent.
// - launch() falls back to a normal boot with the same loader.
import {bootProfile,tryPrepared} from './loader.mjs';
import * as data from './profile-data.mjs';
import {initializeSession} from './session.mjs';
import {connect} from './guest.mjs';
import {ping} from './ping.mjs';

// The folder this module was served from. The loader binds the snapshot to it.
export const root = new URL('.', import.meta.url).href;

// How to call the TinyCC that the snapshot carries. It has its own small
// headers (stddef.h, stdarg.h, stdbool.h, float.h and a few more) and its
// runtime helper library libtcc1.a, and no startup files. It uses the guest's
// glibc headers, startup files and libc. Append the output and input options,
// then `libraries`. libtcc1.a comes after libc and before crtn.o, the order
// TinyCC uses itself.
const lib = '/usr/lib/x86_64-linux-gnu';
export const tinycc = Object.freeze({
  command: '/tmp/tiny/tcc -B/tmp/tiny -Wall -nostdlib -nostdinc -I/tmp/tiny/include ' +
    '-I/usr/include/x86_64-linux-gnu -I/usr/include ' + lib + '/crt1.o ' + lib + '/crti.o',
  libraries: ' -lc /tmp/tiny/libtcc1.a ' + lib + '/crtn.o',
});

// Hide the LLVM linker plugin from binutils. ar, nm and ranlib load every
// plugin in /usr/lib/bfd-plugins, and the LLVM one pulls in libLLVM, about
// 36 MB of the disk that only the Clang add-on needs. A bind mount puts a
// folder holding only GCC's LTO plugin over that folder, in this session's
// memory. The disk does not change. The capture runs this before it saves
// the snapshot, and launch() after a normal boot.
export const HIDE_PLUGIN = 'set -e; d=/usr/lib/bfd-plugins; gcc=$(readlink -f $d/liblto_plugin.so); ' +
  'test -f "$gcc"; mkdir -p /run/bfd-plugins; ln -sfn "$gcc" /run/bfd-plugins/liblto_plugin.so; ' +
  'mount --bind /run/bfd-plugins $d; ls -A $d';

export async function hidePlugin(guest) {
  const r = await guest.run(HIDE_PLUGIN);
  if (r.status || r.expired || r.out !== 'liblto_plugin.so\n')
    throw Error('Linker plugin setup failed: ' + JSON.stringify(r).slice(0, 400));
}

// The sealed descriptor, or null when this folder has no snapshot.
export function snapshot() {
  if (data.hosted === undefined) return null;
  const binding = JSON.parse(data.hosted);
  if (!Array.isArray(binding) || binding.length !== 2 || typeof binding[0] !== 'string' ||
      !binding[1] || typeof binding[1] !== 'object' || binding[1].staged !== true)
    throw Error('Invalid snapshot binding');
  return binding[1];
}

// Resolve to {vm, guest} after a verified restore, or null for a normal boot.
// Owner cancellation propagates.
export async function restore(fail, signal) {
  const spec = snapshot();
  if (!spec) return null;
  let guest;
  const vm = await tryPrepared(root, fail, signal, spec, async (machine, attempt) => {
    performance.mark('loaded');
    await initializeSession(machine, attempt, null, {staged: true});
    performance.mark('fresh');
    guest = connect(machine);
    // The original readiness line preceded save_state. Reopen the serial channel
    // only after the clock and nonce check. Require a real agent round trip.
    machine.serial0_send("echo AGENT-READY > /dev/ttyS1\n");
    await guest.ready;
    attempt.throwIfAborted();
    if (spec.ping === true) return ping(machine, attempt);
    const probe = await guest.run('printf ready');
    if (probe.expired || probe.status || probe.out !== 'ready') throw Error('Agent probe failed');
    attempt.throwIfAborted();
  });
  return vm ? {vm, guest} : null;
}

// Restore when allowed and accepted, otherwise boot normally.
// Resolves to {vm, guest, restored}. A normal boot has GCC but not TinyCC.
// Both hide the LLVM linker plugin: the snapshot has it hidden already.
export async function launch(signal, fail, {prepared = true} = {}) {
  if (prepared) {
    const ready = await restore(fail, signal);
    if (ready) return {...ready, restored: true};
  }
  signal.throwIfAborted();
  const vm = await bootProfile('c-dev', root, fail, {signal});
  const guest = connect(vm);
  try {
    await guest.ready;
    await hidePlugin(guest);
  } catch (error) {
    await vm.destroy();
    throw error;
  }
  return {vm, guest, restored: false};
}
