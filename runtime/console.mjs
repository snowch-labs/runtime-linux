// SPDX-License-Identifier: MIT
// Give a learner's program a terminal, so that a lesson can type into it while
// it runs, and run it on fixed input sets for a check. It needs only the
// guest agent's run(), which runs one shell script to its end. The guest part
// is console.c, beside this file. The snapshot holds it built. After a normal
// boot its source goes to the guest and is built there, once for each start of
// Linux, at the first program.
//
// Between turns nothing runs for the page. When the program is blocked in
// read(), and nothing it started runs either, Linux is idle and no time limit
// runs while the learner thinks or types. A program with a child or a thread
// that runs on is not waiting: its state is `run`, and its time counts.

const DIR = '/tmp/lab-console';
export const TOOL = DIR + '/console';
// Enough for base64 of the largest answer. The program itself gets 48 KB.
const ROOM = 'ulimit -f 4096 2>/dev/null; ';
export const OUTPUT_MAX = 48 * 1024;
// One line must fit the terminal's line buffer of 4,096 bytes.
export const LINE_MAX = 1000;

// How long one answer may take while the program neither waits nor ends.
const TURN_MS = 400;

const encoder = new TextEncoder();
const quote = text => "'" + String(text).replaceAll("'", "'\\''") + "'";
const whole = value => {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error('Expected a whole number above 0.');
  return value;
};
const bytes = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));

// One typed line: no line ends, no control characters except a tab, and at
// most LINE_MAX bytes. A control character would be a terminal command.
export function cleanLine(text) {
  let line = String(text).replace(/[\r\n].*$/s, '').replace(/[\u0000-\u0008\u000a-\u001f\u007f]/g, '');
  while (encoder.encode(line).length > LINE_MAX) line = [...line].slice(0, -1).join('');
  return line;
}

const STATES = new Set(['wait', 'run', 'exit', 'time', 'output', 'stop', 'gone', 'skip']);

// Read console.c's answers. decoder: a TextDecoder kept for one program, so a
// character split between two answers comes out whole.
export function readAnswer(text, decoder = new TextDecoder()) {
  let out = '';
  for (const line of text.split('\n')) {
    const [tag, value, ms] = line.split(' ');
    if (tag === 'o') out += decoder.decode(bytes(value), {stream: true});
    else if (STATES.has(tag)) return {state: tag, status: Number(value), ms: Number(ms), out};
  }
  throw new Error('Incomplete answer from the program.');
}

// The result of each input set, in order: {state, status, ms, out, err, turns}.
// turns[0] is what the program printed before it first waited, and turns[n]
// what it printed after line n was typed. out is all of it, without the input.
export function readChecks(text) {
  const results = [];
  let turns = [''], err = '', out = new TextDecoder(), bad = new TextDecoder();
  for (const line of text.split('\n')) {
    const [tag, value, ms] = line.split(' ');
    if (tag === 'o') turns[turns.length - 1] += out.decode(bytes(value), {stream: true});
    else if (tag === 'e') err += bad.decode(bytes(value), {stream: true});
    else if (tag === 'i' || tag === 'z') turns.push('');
    else if (STATES.has(tag)) {
      results.push({state: tag, status: Number(value), ms: Number(ms), out: turns.join(''), err, turns});
      [turns, err, out, bad] = [[''], '', new TextDecoder(), new TextDecoder()];
    }
  }
  return results;
}

// Build the guest part. The capture does this before it saves the snapshot.
export async function install({guest, source, compile}) {
  const result = await guest.run('mkdir -p ' + DIR + ' && cd ' + DIR + ' && cat > console.c && (' + ROOM +
    compile('console.c', 'console') + ') && rm console.c && test -x console', await source);
  if (result.status || result.expired) throw new Error('The program’s terminal could not be built.');
}

// guest: {run(script, input, options)} for one start of Linux.
// source: the text of console.c, or a promise of it.
// compile(input, output): the shell command that builds a C file.
// built: whether the snapshot already holds it.
// Every method but check resolves with {state, status, ms, out}, console.c's
// answer. `run` means still running: call more(). One program at a time.
export function createConsole({guest, source, compile, built = false}) {
  let ready = built ? Promise.resolve() : null, decoder = new TextDecoder();
  async function ask(command, input = '', options) {
    ready ??= install({guest, source, compile}).catch(error => { ready = null; throw error; });
    await ready;
    const result = await guest.run(ROOM + command, input, options);
    if (result.status || result.expired) throw new Error('The program’s terminal was lost.');
    return result.out;
  }
  const turn = async (command, input) => readAnswer(await ask(command, input), decoder);
  const at = directory => 'cd ' + quote(directory) + ' && exec ' + TOOL + ' ';
  return {
    open({directory, program = './program', seconds = 10, turnMs = TURN_MS}) {
      decoder = new TextDecoder();
      return turn(at(directory) + 'start ' + [DIR, whole(seconds) * 1000, OUTPUT_MAX, whole(turnMs)].join(' ') + ' ' + quote(program));
    },
    type: ({line, turnMs = TURN_MS}) => turn(TOOL + ' talk ' + DIR + ' ' + whole(turnMs), cleanLine(line) + '\n'),
    more: ({turnMs = TURN_MS} = {}) => turn(TOOL + ' talk ' + DIR + ' ' + whole(turnMs)),
    end: ({turnMs = TURN_MS} = {}) => turn(TOOL + ' eof ' + DIR + ' ' + whole(turnMs)),
    // Ctrl+C. The program may handle it and go on: then its state says so.
    interrupt: ({turnMs = TURN_MS} = {}) => turn(TOOL + ' interrupt ' + DIR + ' ' + whole(turnMs)),
    close: () => turn(TOOL + ' stop ' + DIR),
    // Run the built program once for each set, {lines: [text], end: boolean}.
    // Each line is typed when the program waits for it, never before, so the
    // check knows what the program printed before each one.
    async check({directory, program = './program', sets, seconds = 10, outputMax = 4096}) {
      const input = sets.map(set => set.lines.map(line => 'i ' + cleanLine(line) + '\n').join('') + (set.end ? 'z\n' : '') + '.\n').join('');
      const results = readChecks(await ask(at(directory) + 'check ' + [whole(seconds) * 1000, whole(outputMax)].join(' ') + ' ' + quote(program), input,
        // An interrupt reaches the helper, which stops the program and answers.
        {signals: true}));
      if (results.length !== sets.length) throw new Error('The check did not finish.');
      return results;
    },
  };
}
