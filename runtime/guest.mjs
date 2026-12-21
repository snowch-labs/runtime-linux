// SPDX-License-Identifier: MIT
// rc.2 lab-agent protocol on ttyS1. Only one outstanding request per guest.
//
// Ported from shared's templates/browser-linux/site/guest.mjs at
// e1382c1aeb0f15947f680edb66516131026f79d4, under shared's MIT licence.
// Changed from that file: PRELUDE, with PYTHONDONTWRITEBYTECODE=1.
const encoder = new TextEncoder();
const decode = text => new TextDecoder().decode(Uint8Array.from(atob(text), c => c.charCodeAt(0)));

// Before every script: a 96-block file size limit, and no Python byte code
// files. Python would write them to the in-memory upper layer, and the limit
// cuts a large one short, so a later Python run fails to read it.
export const PRELUDE = 'ulimit -f 96\nexport PYTHONDONTWRITEBYTECODE=1\n';

export function connect(vm) {
  let sequence = 0, pending, line = '';
  vm.add_listener('serial1-output-byte', byte => {
    if (byte === 10) {
      if (pending && line.startsWith(pending.prefix)) pending.finish(line);
      line = '';
    } else if (byte !== 13 && line.length < 300000) line += String.fromCharCode(byte);
  });
  function wait(prefix, request) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => pending.cancel('Linux stopped responding'), 540000);
      function end() { clearTimeout(timer); pending = null; }
      pending = {
        prefix,
        finish(value) { end(); resolve(value); },
        cancel(message) { end(); reject(Error(message)); }
      };
      try {
        if (request) vm.serial_send_bytes(1, encoder.encode(request + '\n'));
      } catch (error) { end(); reject(error); }
    });
  }
  return {
    ready: wait('AGENT-READY'),
    close() { pending?.cancel('Stopped'); return vm.destroy(); },
    async run(script, input = '') {
      const id = 'lesson' + ++sequence;
      for (const [type, value] of [['S', PRELUDE + script], ['I', input]]) {
        const data = btoa(String.fromCharCode(...encoder.encode(value)));
        for (let i = 0; i < data.length; i += 1024)
          await wait('A ' + id, type + ' ' + id + ' ' + data.slice(i, i + 1024));
      }
      const reply = await wait('R ' + id + ' ', 'X ' + id + ' 480');
      const [, , status, expired, stdout, stderr, end] = reply.split(' ');
      if (end !== '.') throw Error('Incomplete Linux reply');
      return {status: Number(status), expired: expired === '1', out: decode(stdout), err: decode(stderr)};
    }
  };
}
