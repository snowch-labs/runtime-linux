// SPDX-License-Identifier: MIT
export async function initializeSession(vm, signal, helper, {staged=false} = {}) {
  signal.throwIfAborted();
  const packet = crypto.getRandomValues(new Uint8Array(48));
  const challenge = Array.from(packet.subarray(32),v=>v.toString(16).padStart(2,'0')).join('');
  try {
    if(!staged) await vm.create_file('/session',helper);
    signal.throwIfAborted();
    await vm.create_file('/fresh',packet.slice());
  } finally { packet.fill(0); }
  signal.throwIfAborted();
  let line = '', sent = false;
  const {promise,resolve,reject} = Promise.withResolvers();
  const abort = () => reject(signal.reason);
  function receive(byte) {
    if (byte !== 10) {
      if (byte !== 13) line = (line + String.fromCharCode(byte)).slice(-128);
      return;
    }
    const message = line;
    line = '';
    if (message === 'SESSION_TIME' && !sent) {
      sent = true;
      const wall = new Uint8Array(8);
      new DataView(wall.buffer).setBigInt64(0,BigInt(Date.now()),true);
      vm.create_file('/wall',wall).catch(reject);
    } else if (message.startsWith('SESSION_')) {
      const match = /^SESSION_OK (\d{13}) ([0-9a-f]{32})$/.exec(message);
      if (sent && match && match[2] === challenge && Math.abs(Date.now()-Number(match[1])) <= 1000)
        resolve();
      else reject(Error('Guest initialization failed'));
    }
  }
  vm.add_listener('serial0-output-byte',receive);
  signal.addEventListener('abort',abort,{once:true});
  try {
    const install = staged ? '' : 'cp /mnt/host/session /tmp/session && chmod 700 /tmp/session && ';
    vm.serial0_send(install+'/tmp/session || echo SESSION_FAILED\n');
    await promise;
  } finally {
    signal.removeEventListener('abort',abort);
    vm.remove_listener('serial0-output-byte',receive);
  }
}
