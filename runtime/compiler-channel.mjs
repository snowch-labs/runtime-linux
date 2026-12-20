// SPDX-License-Identifier: MIT
// Every byte is advisory. The guest must also stop preparation at admission.
export function compilerChannel(vm, signal, {
  delay = 500, timeout = 10000, canPrepare = () => true, observe = () => {},
} = {}) {
  signal.throwIfAborted();
  if (![delay, timeout].every(n => Number.isInteger(n) && n >= 0 && n <= 60000) || !timeout)
    throw new RangeError('Invalid preparation interval');

  let timer, active = false, closed = false, armed = false;
  const event = 'serial2-output-byte';
  const available = vm.compilerEvents === true &&
    ['serial_send_bytes','add_listener','remove_listener'].every(k => typeof vm[k] === 'function');
  function send(byte) {
    try {
      vm.serial_send_bytes(2, Uint8Array.of(byte));
      return true;
    } catch {
      return false;
    }
  }
  function cancel() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    if (active) send(67);
    if (available) {
      try { vm.remove_listener(event, receive); } catch { /* guest already gone */ }
    }
  }
  function receive(byte) {
    if (closed || !active) return;
    const state = ({83:'started',68:'done',88:'interrupted',70:'failed'})[byte];
    if (!state) return;
    if (state !== 'started') {
      active = false;
      cancel();
    }
    observe(state);
  }
  function ready() {
    if (closed || armed) return;
    armed = true;
    timer = setTimeout(() => {
      if (closed || !canPrepare()) return cancel();
      active = true;
      timer = setTimeout(() => {
        cancel();
        observe('timeout');
      }, timeout);
      if (!send(87)) {
        cancel();
        observe('unavailable');
      }
    }, delay);
  }
  if (available) {
    try {
      vm.add_listener(event, receive);
      signal.addEventListener('abort', cancel, {once:true});
    } catch { cancel(); }
  } else closed = true;
  return {ready, cancel};
}

// Request-scoped wakeups. Limit noisy UARTs and retain the caller's poll budget.
export function resultHints(vm, signal) {
  const event = 'serial2-output-byte';
  let pending, hints = 0, seen = 0, listening = false;
  function receive(byte) {
    if (listening && byte === 82 && hints < 8) {
      hints++;
      pending?.abort();
    }
  }
  function close() {
    if (!listening) return;
    listening = false;
    pending?.abort();
    signal.removeEventListener('abort', close);
    try { vm.remove_listener(event, receive); } catch { /* guest gone */ }
  }
  if (vm.compilerEvents && !signal.aborted && typeof vm.serial_send_bytes === 'function' &&
      typeof vm.remove_listener === 'function') {
    try {
      vm.add_listener(event, receive);
      listening = true;
      signal.addEventListener('abort', close, {once:true});
    } catch { close(); }
  }
  return {
    ring() {
      if (!listening) return;
      try { vm.serial_send_bytes(2, Uint8Array.of(33)); } catch { close(); }
    },
    async wait(pause, ms) {
      if (!listening) return pause(ms);
      if (seen === hints) {
        pending = new AbortController();
        try { await pause(ms, pending.signal); } finally { pending = undefined; }
      }
      seen = hints;
    },
    close,
  };
}
