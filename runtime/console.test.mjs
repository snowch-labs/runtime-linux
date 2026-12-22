// SPDX-License-Identifier: MIT
// console.mjs and console.c together, on the test machine: run() is a shell
// here, as the guest agent's is in the guest. Needs Linux on x86-64 and gcc.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createConsole, cleanLine, readAnswer, readChecks} from './console.mjs';

const here = process.platform === 'linux' && process.arch === 'x64';
const source = fs.readFileSync(new URL('console.c', import.meta.url), 'utf8');
const b = text => Buffer.from(text).toString('base64');

test('a typed line has no line end, no control character, and a size limit', () => {
  assert.equal(cleanLine('5\nrm'), '5');
  assert.equal(cleanLine('a\u0004b\u0003\tc'), 'ab\tc');
  assert.equal(Buffer.byteLength(cleanLine('é'.repeat(900))), 1000);
});

test('answers and checks are read by turn, and split characters come out whole', () => {
  const decoder = new TextDecoder();
  const [one, two] = [Buffer.from('é').subarray(0, 1), Buffer.from('é').subarray(1)];
  assert.deepEqual(readAnswer('o ' + one.toString('base64') + '\nrun 0 5\n', decoder), {state: 'run', status: 0, ms: 5, out: ''});
  assert.equal(readAnswer('o ' + two.toString('base64') + '\nwait 0 6\n', decoder).out, 'é');
  assert.throws(() => readAnswer('o ' + b('x') + '\n'), /Incomplete/);
  assert.deepEqual(readChecks(`o ${b('N: ')}\ni 0\no ${b('ok\n')}\ne ${b('bad')}\nexit 0 3\nwait 137 9\n`), [
    {state: 'exit', status: 0, ms: 3, out: 'N: ok\n', err: 'bad', turns: ['N: ', 'ok\n']},
    {state: 'wait', status: 137, ms: 9, out: '', err: '', turns: ['']}]);
});

const PROGRAMS = {
  ask: `#include <stdio.h>
int main(void) { int n = 0; printf("Number: ");
  while (scanf("%d", &n) != 1 || n < 1 || n > 10) { while (getchar() != '\\n') { } printf("Again: "); }
  printf("Got %d.\\n", n); return 0; }`,
  flood: `#include <stdio.h>
int main(void) { int n = 0; while (scanf("%d", &n) != 1) printf("Again: "); return 0; }`,
  loop: `#include <stdio.h>
int main(void) { int n = 1; printf("N: "); scanf("%d", &n); while (n) { } return 3; }`,
  lines: `#include <stdio.h>
#include <stdlib.h>
int main(void) { char s[80]; while (printf("> "), fgets(s, sizeof s, stdin)) { fputs("E", stderr); printf("got %s", s); }
  puts("end"); abort(); }`,
};

test('programs that ask, on a real terminal', {skip: !here && 'needs Linux on x86-64'}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'console-'));
  // One shell for each run, its output in files, as the guest agent has it.
  const guest = {run: (script, input = '') => new Promise(resolve => {
    const [out, err] = ['out', 'err'].map(name => fs.openSync(path.join(root, name), 'w'));
    // The guest folder is fixed; a test keeps its own.
    const child = spawn('sh', ['-c', script.replaceAll('/tmp/lab-console', root + '/console-dir')], {stdio: ['pipe', out, err]});
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    child.on('exit', status => {
      fs.closeSync(out); fs.closeSync(err);
      resolve({status, expired: false, out: fs.readFileSync(path.join(root, 'out'), 'utf8'), err: fs.readFileSync(path.join(root, 'err'), 'utf8')});
    });
  })};
  const compile = (from, to) => `gcc -std=gnu17 -Wall -Wextra -Werror -o ${to} ${from}`;
  for (const [name, text] of Object.entries(PROGRAMS)) {
    fs.writeFileSync(path.join(root, name + '.c'), text);
    assert.equal((await guest.run(`cd ${root} && gcc -w ${name}.c -o ${name}`)).status, 0);
  }
  const terminal = createConsole({guest, source, compile});
  const open = (name, more) => terminal.open({directory: root, program: './' + name, seconds: 2, ...more});
  t.after(async () => { await terminal.close(); fs.rmSync(root, {recursive: true}); });

  await t.test('a prompt with no newline arrives before the program waits', async () => {
    assert.deepEqual({...await open('ask'), ms: 0}, {state: 'wait', status: 0, ms: 0, out: 'Number: '});
    assert.equal((await terminal.type({line: 'abc'})).out, 'Again: ');
    assert.deepEqual({...await terminal.type({line: ''}), ms: 0}, {state: 'wait', status: 0, ms: 0, out: ''});
    assert.deepEqual({...await terminal.type({line: '10'}), ms: 0}, {state: 'exit', status: 0, ms: 0, out: 'Got 10.\n'});
    assert.equal((await terminal.more()).state, 'gone');
  });
  await t.test('waiting costs no time, and a loop does', async () => {
    const first = await open('loop');
    await new Promise(resolve => setTimeout(resolve, 2500));
    const waited = await terminal.more();
    assert.deepEqual([waited.state, waited.ms - first.ms < 200], ['wait', true]);
    let answer = await terminal.type({line: '1'});
    assert.equal(answer.state, 'run');
    while (answer.state === 'run') answer = await terminal.more();
    assert.equal(answer.state, 'time');
    assert.ok(answer.ms >= 2000 && answer.ms < 2600, String(answer.ms));
  });
  await t.test('close stops a loop, and a new program replaces an old one', async () => {
    await open('loop');
    await terminal.type({line: '1'});
    assert.equal((await terminal.close()).state, 'stop');
    await open('loop');
    assert.equal((await open('ask')).out, 'Number: ');
    assert.equal((await terminal.close()).state, 'stop');
  });
  await t.test('end of input, a signal, and output in the order it was written', async () => {
    await open('lines');
    assert.equal((await terminal.type({line: 'é'})).out, 'Egot é\n> ');
    assert.deepEqual({...await terminal.end(), ms: 0}, {state: 'exit', status: 134, ms: 0, out: 'end\n'});
  });
  await t.test('a program that prints for ever is stopped by the output limit', async () => {
    await open('flood');
    const answer = await terminal.type({line: 'abc'});
    assert.equal(answer.state, 'output');
    assert.equal(answer.out.length, 48 * 1024);
  });
  await t.test('check types each line when the program waits, and never before', async () => {
    const sets = [['5'], ['abc', '0', '11', '10'], ['0'], ['5', '6']].map(lines => ({lines}));
    const results = await terminal.check({directory: root, program: './ask', seconds: 2, sets});
    assert.deepEqual(results.map(r => [r.state, r.status, r.turns]), [
      ['exit', 0, ['Number: ', 'Got 5.\n']],
      ['exit', 0, ['Number: ', 'Again: ', 'Again: ', 'Again: ', 'Got 10.\n']],
      ['wait', 137, ['Number: ', 'Again: ']],
      ['exit', 0, ['Number: ', 'Got 5.\n']]]);
    const ends = await terminal.check({directory: root, program: './lines', seconds: 2, sets: [{lines: ['a'], end: true}]});
    assert.deepEqual([ends[0].status, ends[0].err, ends[0].turns], [134, 'E', ['> ', 'got a\n> ', 'end\n']]);
    const [loop, flood] = [await terminal.check({directory: root, program: './loop', seconds: 1, sets: [{lines: ['0']}, {lines: ['1']}, {lines: ['1']}]}),
      await terminal.check({directory: root, program: './flood', seconds: 1, sets: [{lines: ['x']}]})];
    assert.deepEqual([loop.map(r => r.state), flood[0].state], [['exit', 'time', 'skip'], 'output']);
  });
  await t.test('the turns are the same every time', async () => {
    const lines = ['abc', '0', '11', '-1', 'x', '100', '7'];
    const results = await terminal.check({directory: root, program: './ask', seconds: 5, sets: Array.from({length: 200}, () => ({lines}))});
    const want = JSON.stringify(['Number: ', ...Array(6).fill('Again: '), 'Got 7.\n']);
    assert.equal(results.filter(r => JSON.stringify(r.turns) === want).length, 200);
  });
});
