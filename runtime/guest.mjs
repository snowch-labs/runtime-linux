// SPDX-License-Identifier: MIT
// rc.2 lab-agent protocol on ttyS1. Only one outstanding request per guest.
//
// Ported from shared's templates/browser-linux/site/guest.mjs at
// e1382c1aeb0f15947f680edb66516131026f79d4, under shared's MIT licence.
// Changed from that file: PRELUDE, with PYTHONDONTWRITEBYTECODE=1. In
// v0.2.0-rc.3: interrupt(), with the process id that every script records.
const encoder = new TextEncoder();
const decode = text => new TextDecoder().decode(Uint8Array.from(atob(text), c => c.charCodeAt(0)));

// Before every script: a 96-block file size limit, and no Python byte code
// files. Python would write them to the in-memory upper layer, and the limit
// cuts a large one short, so a later Python run fails to read it.
export const PRELUDE = 'ulimit -f 96\nexport PYTHONDONTWRITEBYTECODE=1\n';

// The agent keeps a run's files here, by id, and removes them after its reply.
const FOLDER = '/run/lab/agent/';
// The agent gives each script a session of its own. The script's first act is
// to record its process id, which is the session's id, for interrupt().
const record = id => 'echo $$ > ' + FOLDER + id + '.pid\n';
const quote = text => "'" + text.replaceAll("'", "'\\''") + "'";
// The agent starts a script in the background, so its shell and all it starts
// ignore SIGINT and SIGQUIT, and a shell cannot undo that by itself. This
// starts the script again with both as a terminal gives them.
const asOnTerminal = script => 'exec env --default-signal=INT,QUIT sh -c ' + quote(script);

// Send a signal to every process of a run's session, from the guest's other
// serial line. It uses the shell's own commands only, so it needs nothing from
// the disk. A program started with timeout has a process group of its own, so
// a signal to one group would miss it. The script may not have recorded its
// id yet, so this waits up to a second for it. It is one line with no output.
// KILL also goes to each process group of the session, which Linux does in one
// step: a program that starts processes without end cannot get ahead of it.
export const signalSession = (id, name) => ' (f=' + FOLDER + id + '.pid; for i in 1 2 3 4 5 6 7 8 9 10; do ' +
  '[ -s $f ] && break; sleep 0.1; done; read -r s < $f || exit; for p in /proc/[0-9]*; do ' +
  '{ read -r l < $p/stat; } || continue; set -- ${l##*) }; [ "$4" = "$s" ] && kill -' + name +
  (name === 'KILL' ? ' -$3' : '') + ' ${p#/proc/}; done) > /dev/null 2>&1\n';

// How long a script may take to end after an interrupt before it is killed.
export const GRACE_MS = 2000;
// How long to wait for the script's end after a kill, and how often to kill it.
// Then interrupt() answers in any case, so that the page can offer to stop
// Linux: a guest that is short of memory or processes may be too slow.
export const KILL_MS = 3000, KILLS = 2;

// Remove what an unstarted run left behind. The agent does it after a reply.
export const forget = id => ' rm -f ' + FOLDER + id + '.* > /dev/null 2>&1\n';

export function connect(vm) {
  let sequence = 0, pending, line = '', job = null;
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
    // signals: true gives the script and its programs SIGINT as a terminal
    // does, so that interrupt() reaches a program that handles it. It costs
    // about 0.1 s. Without it most programs ignore SIGINT, so interrupt()
    // kills the script at once.
    async run(script, input = '', {signals = false} = {}) {
      const id = 'lesson' + ++sequence;
      const mine = {id, signals, started: false, interrupted: false};
      mine.done = new Promise(resolve => { mine.end = resolve; });
      job = mine;
      try {
        const text = PRELUDE + record(id) + (signals ? asOnTerminal(script) : script);
        for (const [type, value] of [['S', text], ['I', input]]) {
          const data = btoa(encoder.encode(value).reduce((all, byte) => all + String.fromCharCode(byte), ''));
          for (let i = 0; i < data.length; i += 1024)
            await wait('A ' + id, type + ' ' + id + ' ' + data.slice(i, i + 1024));
        }
        // Interrupted before it started: it does not start.
        if (mine.interrupted) {
          vm.serial0_send(forget(id));
          return {status: 130, expired: false, out: '', err: '', interrupted: true};
        }
        mine.started = true;
        const reply = await wait('R ' + id + ' ', 'X ' + id + ' 480');
        const [, , status, expired, stdout, stderr, end] = reply.split(' ');
        if (end !== '.') throw Error('Incomplete Linux reply');
        return {status: Number(status), expired: expired === '1', out: decode(stdout), err: decode(stderr),
          ...(mine.interrupted ? {interrupted: true} : {})};
      } finally {
        if (job === mine) job = null;
        mine.end();
      }
    },
    // Ctrl+C for the script that run() is waiting for. Linux, its files and
    // the script's output stay, and run() resolves with the script's own
    // status, 130 when SIGINT ended it. A script that has not ended after
    // GRACE_MS, or that runs without signals: true, is killed: status 137.
    // With force: false nothing is killed, as a terminal leaves a program
    // that handles Ctrl+C. Resolves to {interrupted, ended}, always within
    // GRACE_MS + KILLS * KILL_MS. ended: false after a kill means that Linux
    // does not get the script to end: only a new start is sure to.
    async interrupt({force = true} = {}) {
      const mine = job;
      if (!mine) return {interrupted: false, ended: true};
      mine.interrupted = true;
      const kind = force && !mine.signals ? 'KILL' : 'INT';
      if (mine.started) vm.serial0_send(signalSession(mine.id, kind));
      const ends = async ms => {
        let timer;
        const late = new Promise(resolve => { timer = setTimeout(resolve, ms, false); });
        const ended = await Promise.race([mine.done.then(() => true), late]);
        clearTimeout(timer);
        return ended;
      };
      let ended = await ends(GRACE_MS);
      for (let n = 0; force && !ended && n < KILLS; n++) {
        if (mine.started) vm.serial0_send(signalSession(mine.id, 'KILL'));
        ended = await ends(KILL_MS);
      }
      return {interrupted: true, ended};
    }
  };
}
