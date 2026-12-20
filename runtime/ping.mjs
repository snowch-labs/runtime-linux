// SPDX-License-Identifier: MIT
// Probe the existing lab-agent without starting a shell or sending learner code.
export async function ping(vm, signal) {
  signal.throwIfAborted();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const request = 'P ' + Array.from(bytes, x => x.toString(16).padStart(2, '0')).join('');
  let line = '';
  const {promise, resolve, reject} = Promise.withResolvers();
  const abort = () => reject(signal.reason);
  function receive(byte) {
    if (byte === 10) {
      if (line === request) resolve();
      else reject(Error('Unexpected agent reply'));
    } else if (byte !== 13) {
      if (line.length >= request.length) reject(Error('Oversized agent reply'));
      else line += String.fromCharCode(byte);
    }
  }
  vm.add_listener('serial1-output-byte', receive);
  signal.addEventListener('abort', abort, {once:true});
  try {
    vm.serial_send_bytes(1, new TextEncoder().encode(request + '\n'));
    await promise;
  } finally {
    signal.removeEventListener('abort', abort);
    vm.remove_listener('serial1-output-byte', receive);
  }
}
