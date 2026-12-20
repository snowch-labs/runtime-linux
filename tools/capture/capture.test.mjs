// SPDX-License-Identifier: MIT
// The capture refuses to run anywhere but a clean loopback page.
import test from 'node:test';
import assert from 'node:assert/strict';
import {capture} from './capture.mjs';

function page(t, href, {stored = 0, cookie = ''} = {}) {
  globalThis.location = new URL(href);
  globalThis.localStorage = {length: stored};
  globalThis.document = {cookie};
  t.after(() => {
    delete globalThis.location;
    delete globalThis.localStorage;
    delete globalThis.document;
  });
}

const args = {tool: [], helper: '', helperPin: '0'.repeat(64)};

test('capture runs only on loopback and only for a folder on the same origin', async (t) => {
  page(t, 'https://snowch-labs.github.io/capture/');
  await assert.rejects(capture('/runtime-linux/v0.2.0-rc.1/', args), /loopback only/);
  page(t, 'http://127.0.0.1:8000/capture/');
  await assert.rejects(capture('http://127.0.0.1:9000/runtime-linux/v0.2.0-rc.1/', args), /loopback only/);
  await assert.rejects(capture('https://snowch-labs.github.io/runtime-linux/v0.2.0-rc.1/', args), /loopback only/);
});

test('capture needs the blank page in a clean browser', async (t) => {
  for (const [href, state] of [['http://127.0.0.1:8000/', {}], ['http://127.0.0.1:8000/capture/', {stored: 1}],
    ['http://127.0.0.1:8000/capture/', {cookie: 'a=b'}]]) {
    page(t, href, state);
    await assert.rejects(capture('/runtime-linux/v0.2.0-rc.1/', args), /clean browser/);
  }
});

test('capture needs a marker of 48 hex digits', async (t) => {
  page(t, 'http://127.0.0.1:8000/capture/');
  for (const marker of [undefined, 'ab', 'g'.repeat(48)])
    await assert.rejects(capture('/runtime-linux/v0.2.0-rc.1/', {...args, marker}), /Unexpected marker/);
});
