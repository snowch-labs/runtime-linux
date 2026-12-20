// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {ping} from './ping.mjs';

function agent(reply) {
  let listener;
  return {
    add_listener(name, fn) {
      assert.equal(name, 'serial1-output-byte');
      listener = fn;
    },
    remove_listener(name, fn) {
      assert.equal(name, 'serial1-output-byte');
      assert.equal(listener, fn);
      listener = null;
    },
    serial_send_bytes(port, bytes) {
      assert.equal(port, 1);
      const line = new TextDecoder().decode(bytes);
      assert.match(line, /^P [0-9a-f]{32}\n$/);
      for (const b of new TextEncoder().encode(reply(line))) listener(b);
    },
    detached() { return listener === null; },
  };
}

test('a fresh challenge must match exactly and release its listener', async () => {
  const seen = new Set();
  const vm = agent(line => { seen.add(line); return line; });
  for (let i = 0; i < 2; i++) {
    await ping(vm, new AbortController().signal);
    assert.ok(vm.detached());
  }
  assert.equal(seen.size, 2);
  for (const reply of [() => 'P stale\n', line => line.trim()+'x\n']) {
    const bad = agent(reply);
    await assert.rejects(ping(bad, new AbortController().signal), /agent reply/);
    assert.ok(bad.detached());
  }
});

test('stopping during a missing reply cancels the probe', async () => {
  const vm = agent(() => '');
  const owner = new AbortController();
  const pending = ping(vm, owner.signal);
  owner.abort();
  await assert.rejects(pending, {name:'AbortError'});
  assert.ok(vm.detached());
});
