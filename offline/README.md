# Offline files

The runtime saves itself for offline use (runtime release contract,
section 3, "Offline copies": option C, with the offline archive as a plain
link). These files do that. From v0.2.0-rc.2 the worker also keeps the
files a start fetches ("keep as you go": contract decision 46, save rules
1 and 9 to 13, in the amendment on shared). They are this repository's own, under the MIT
licence in `LICENSE`. None is copied from another repository, so
`copies.txt` has no row for them.

| File | Served as | What it does |
| --- | --- | --- |
| `sw.js` | `sw.js`, copied | The runtime's service worker. Its scope is the version folder. It answers a request from the version's cache when the cache has the file, and sends the rest to the network. It keeps a copy of a network answer whose decoded bytes match the manifest (below, "Keeping as you go"). The folder address itself answers with the kept `index.html`, the notices page. It never sees `status.json`, which is outside its scope. |
| `frame.html` | `frame.html`, filled in | The page a course loads in a same-origin frame to start the runtime. It shows the runtime name and version and a link to the notices page as static HTML. Beside its save button it offers the source files, with size and SHA-256, the offline archive, the release page and the reporting route as plain links. The archive holds `frame.html`, so `frame.html` cannot give the archive's own size and SHA-256. It says that the release page lists them. |
| `frame.mjs` | `frame.mjs`, with a comment first that names the notices page and the release page | The frame's module. It registers the worker, saves and checks the copy, reads `status.json`, starts the runtime and runs commands for the course. |
| none | `offline-manifest.json` | Written by `tools/release/offline_files.py`: path, size, SHA-256 and inventory kind (`runtime`, `notice` or `licence`) of every file in the version folder except itself. The worker reads the kind to find the notice and licence rows. |

`check.cjs` and `offline.test.mjs` are checks, never served.

## Where they live

This folder is outside every capture path (`runtime/`, `tools/base/`,
`tools/capture/`, `tools/supplement/`, `release/site.json` and
`capture.yml`), and must stay so. A change here does not change the
reviewed snapshot or the tree `tools/capture/carry.cjs` rebuilds. The
release build adds these files after the carry: `make.py` copies them in
before the notices page, writes the folder's `SHA256SUMS`, then writes
`offline-manifest.json` last over the final folder. So `SHA256SUMS` does
not list the manifest, and the manifest lists `SHA256SUMS`. The inventory
has a row for each. `offline_files.check` fails the build and the release
check unless the manifest's rows equal the inventory's other Pages rows,
every notice and licence row among them (rule 8).

## Keeping as you go

- When the runtime fetches a file of this version from the network, the
  worker keeps a copy in the version's cache. It keeps it only if the
  answer is a same-origin answer with no redirect and no query, and its
  decoded bytes have the size and SHA-256 the manifest lists. The page
  gets the network answer either way.
- Before it keeps any other file of the version, it keeps every `notice`
  and `licence` row, each checked the same way (save rule 9): 256 files,
  about 6.7 MB, in v0.2.0-rc.2. Then it keeps the manifest. If one cannot
  be kept, it keeps nothing more of the version, and tries again at the
  next file. So no kept binary is in the browser without its notices.
- On a first visit the notices wait until nothing starts or runs, so that
  they do not slow the first build. Until then the worker holds the
  start's files in memory and keeps nothing. The frame sends
  `{type: 'runtime-calm'}` when no command has run for 3 seconds, and when
  the page goes. The worker waits 3 minutes at most.
- The manifest goes into the cache last, after every notice and licence
  file, here and in a save. So a cache that holds the manifest holds them
  all. Before it keeps each file, the worker checks that the cache it puts
  the file in holds the manifest. If not, as when the cache was removed
  while the worker lived (Remove while Linux runs, or another page), it
  keeps the notices and the manifest again first.
- `frame.html` and `frame.mjs` load before the worker controls the frame.
  It keeps them from the browser's HTTP cache, and asks the network again
  for one that the browser does not hand over. So the next start works
  offline after one visit.
- A page that is only looked at starts no keeping, also when the worker
  controls it, as after a reload: a course may open the frame just to ask
  what is kept, and the notices are about 7 MB. With the notices there, a
  frame file that is missing is kept as any other.
- Those notices, and `frame.html` and `frame.mjs` (39 kB together), are
  the only files it fetches that a start did not. It
  installs without fetching anything. The full save stays the learner's
  choice.
- A quota error or a changed file drops that copy only.
- The learner can turn keeping off (`keep({on: false})`, called from a
  click, like `remove`). The mark is in
  the cache `runtime settings`, one for every version of this runtime, so
  removing a version's files does not turn keeping back on. With keeping
  off, the worker makes no cache.
- When a file cannot be fetched because the network failed, the worker
  tells the frame which file. If Linux stops within 30 seconds of that,
  the frame says in plain words that a file is not on this device, and
  sends a `crash` event. An older report does not count: the file may have
  come on a later try.
- Kept files are never called saved. `saved` stays `none` until the
  learner asks for a save.
- The frame waits up to 4 seconds for its worker to control it before it
  imports the runtime, so that a first visit's own requests are kept.

## Time limits and retries

A browser puts no time limit on a download and does not try an import
again. So:

| What | No byte for | Then |
| --- | --- | --- |
| The start modules, before the import (`loadRuntime`) | 15 s ends a try | up to 6 tries |
| A file of a save, and the manifest | 15 s ends a try | up to 6 tries; 2 for the manifest when nothing is being saved |
| A script or a notice that the worker fetches | 15 s ends a try | up to 4 tries |
| `status.json` at a start | 4 s in all | Linux starts. The frame goes on asking for up to a minute, and stops Linux if this version was withdrawn for a rights reason |
| The worker's registration | 10 s in all, 3 tries | Linux starts without it, and nothing is kept on this visit |

- A file that keeps moving is never cut off, however slow it is. Only
  bytes past the furthest point so far count as moving.
- A 408, 429, 500, 502, 503, 504, a broken connection and a stall are
  tried again. Any other answer is final.
- A file that comes with status 200 but is not the right one, such as the
  sign-in page of a Wi-Fi network, is asked for once more. That request
  goes past a kept copy, and the worker then keeps the right file in its
  place, so a damaged copy repairs itself while the device is online.
- A start does not wait for `console.mjs` and `console.c`. Only typed input
  needs them.
- The frame gives up on a file after 60 seconds without a new byte,
  checked at the end of a try, or after the second try when the device
  says it is offline.
- A start whose modules do not come fails with the code `network`, or
  `offline-missing` when the device says it is offline.
- Another try goes past the browser's HTTP cache. Chrome makes a second
  request wait for a stalled first one there.
- The worker passes the loader's own requests on once. The loader has the
  same limits (`runtime/loader.mjs`), during the start and after it.
- `frame.html` and `frame.mjs` load before any of this runs. If one of them
  fails on a first visit, no ready message comes. The course page sees that,
  and can load the frame again. A kept copy comes from the worker.

## Sets

The save can be split into sets (contract save rules 10 to 12).
`release/sets.json` lists the c-dev disk blocks of each set, and
`tools/release/offline_files.py` writes them into the manifest's `sets`.

- `core` is every file in no other set: the machine, the base disk, the
  snapshot, every notice and licence file, and the c-dev blocks that GCC,
  binutils, make, nano and the C headers use. About 126 MB in
  v0.2.0-rc.1. TinyCC is in the snapshot.
- `gdb` (GDB and Python 3.11), `clang` (Clang and LLVM 14) and
  `gcc-extras` (sanitizers, OpenMP, the static C library, gold, gcov,
  lto-dump and gprofng) are add-ons. Each lists every block it needs
  outside core, so a block shared by two add-ons is in both, and saved
  once.
- `other` holds the rest of the disk and the packs. A restore never reads
  the packs; only a normal boot does.
- `save({sets: []})` saves core. `save({sets: ['gdb']})` adds GDB to what
  was saved before. `save({})` saves every file, as before.
- `hello` reports `sets`: for each set, whether every file is there.
  `usage` gives each set's files and bytes, and what is kept of it.
- Offline, a command that needs a block of an unsaved add-on stops Linux.
  The `crash` event and the `run` error name the add-on
  (`detail.set`). So a course does not offer such a command offline until
  the set is saved (save rule 12).
- The binutils tools `ar`, `nm` and `ranlib` load the LLVM linker plugin
  from `/usr/lib/bfd-plugins`, which pulls in libLLVM from the Clang
  add-on. Core does not hold it. With core alone they work offline only on
  a runtime that hides the plugin in every session. v0.2.0-rc.1 does not;
  from v0.2.0-rc.2 the runtime hides it (`hidePlugin` in
  `runtime/runtime.mjs`), after a restore and after a normal boot.
  `check.cjs` stage 5 runs them, so it fails without that change.
  The disk has no `llvm-ar`. With the plugin hidden, plain `ar` on objects
  from `clang -flto` makes an archive with no symbol index, and the LTO link
  then fails with "archive has no index". Name the plugin to make such an
  archive: `ar --plugin /usr/lib/llvm-14/lib/LLVMgold.so rcs`. `gcc -flto`
  with `gcc-ar`, and `clang` without `-flto`, are not affected.

`tools/release/sets_from_disk.py` makes `sets.json` from a released
version folder, by hand. It needs `unsquashfs`, `readelf` and the Python
packages PySquashfsImage 0.9.0 and lz4. The release build fails if the
disk differs from the one `sets.json` was made from, if a block is in no
set, if an add-on repeats a core block, or if a pack holds a c-dev block
outside core. The packs are in `other`, but a normal boot without them
reads the same blocks one by one. Offline, the worker answers a pack it
does not hold with a 504, which the loader does without, and does not
report it missing. So a learner who saved only core can still boot
offline when the fast restore fails.

### A set of files beside the runtime

A set can hold files of the version folder instead of blocks of the disk. In
`release/sets.json` it has `title`, `files`, `notices` and `to`:

- `files` are all the files of a folder with the set's name, such as `gpu/`;
- `notices` are all the files of `licences/` and the set's name. They go into Linux with
  the others. The build and the frame check that they are notice or licence rows, so core
  holds them and a save stores them first;
- `to` is the folder in Linux, `/opt/` and the set's name.

The disk and the snapshot do not hold these files, so another version of them
needs no new disk. The frame's `add` command puts them into Linux.

The one such set is `gpu`, a simulated GPU for C++ programs. `runtime-gpu` builds and publishes its files.
`release/addons.json` names them, and `tools/release/README.md` says how they get into a release. The folder
`sources/gpu/` of the version holds the add-on's own source files, so that they are served beside it. They stay when the
set is switched off, and they are in the set `other`: neither core nor `gpu` needs them. To build a changed program
without a network a learner needs core, `clang` and `gpu`, and nothing of `other`.

`release/off.json` switches a set of files off for a hosted version, as
`{"off": {"v0.2.0-rc.4": ["gpu"]}}`. The next deploy then leaves out the files in
`gpu/`, and the row of the version in `status.json` says `off: ["gpu"]`. Notices, source, Linux
and the other sets stay. `add` and `save` answer with the code `set-off`. A copy
that a learner saved before goes on without a network. An urgent takedown keeps off what the live site
leaves out and what `off.json` on `main` names. A deploy planned before a set was switched off stops: right before it
goes live it reads the live site and `off.json` at the head of `main`. The weekly hosting check compares the two, and
opens an issue when they differ (`tools/release/README.md`, "Take a version down").
A deploy that only switches sets off counts as a removal, so a source file that is missing does not
stop it. A name that is no such set of that version stops the deploy,
but not an urgent takedown.

The switch is for a fault in an add-on. It does not end its distribution: the version's offline archive on
the release page still holds the files. For a rights problem or missing source, suspend the version and
withdraw its offline archive, as the [incident
procedure](https://github.com/snowch-labs/course-and-lab-shared/blob/main/docs/licence-compliance-and-remediation.md#respond-to-a-report-or-failed-check) says.

`offline/addon-check.cjs` tries the set in a browser, on a `make.py` output: every test program of the add-on, a saved
copy without a network, an add-on that was not saved, and one that is switched off. No phone was tried.

## The save

- It starts only on the learner's request: the frame's button, or a
  `save` command sent while the course page has a fresh user action, as
  `navigator.userActivation` reports it. Where a browser does not report
  it, the course shows the frame's button.
- A save the learner asked for writes a consent mark in the version's
  cache. `save({resume: true})` carries it on later without a new user
  action, for example after the tab was closed. It saves the add-ons that
  the mark names and no more, also when the learner clicks while it waits.
  With `sets`, or without the mark, it is refused with
  `needs-user-action`, click or not. A mark that does not say what was
  chosen stands for the core set alone.
- The mark is there from the start of a save. So a save that was cut off
  before every notice was kept, and so before the manifest was, counts as
  `partial` and can be resumed too.
- It stops at the first quota error and returns `code: 'quota'`.
- It first reads `../status.json` from the network, and refuses unless
  this version is hosted and not withdrawn. With no answer it refuses with
  the code `network`. So a repair or an update never
  fetches a retired or suspended version.
- It asks for persistent storage, and goes on whatever the answer.
- It stores every file the manifest lists in one cache for the version
  folder, the same cache the worker keeps into. As the worker keeps, it
  stores every notice and licence row first, then the manifest, then the
  rest. If a notice or licence file cannot be stored, it stores nothing
  more. So an interrupted save, as on a full device, never holds a binary
  without its notices. Each file is fetched with `cache: 'no-store'` and the
  `x-runtime-save` header, which the worker leaves to the network. Its
  decoded bytes must have the listed size and SHA-256. Content-Length is
  never used.
- It retries as "Time limits and retries" says, and waits at least
  5 seconds on a 429, longer, up to a minute, if `Retry-After` says so.
- A file already saved is kept if it still verifies, so a repair fetches
  only missing or damaged files.
- No source file of the release page is saved: a page cannot read release files. The copies in `sources/`
  belong to the set `other`, so only a save of everything takes them.

## The start

`start` launches the runtime in the frame, so the worker sees every
request. With nothing kept it starts from the network. When the
version's cache holds files, kept or saved, and the page is online, it
first reads `status.json`:

- withdrawn for a rights reason: it refuses, with the notice;
- suspended, or retired for another reason: it starts, and returns the
  reason, any correction notice and corrected source link, and the update
  offer, for the course to show;
- retired because a newer version replaced it: it starts, and returns the
  update offer;
- unreadable, as when offline, or no answer in 4 seconds: it starts.

A start needs no storage. When the browser blocks it for this page, or
offers no service worker, Linux starts from the network and nothing is
kept. `hello` then says `storage: 'blocked'` and `start` says
`keeping: 'blocked'`, so that the course can tell the learner. What needs
storage (`save`, `remove`, `keep`, `estimate`) fails with
`storage-blocked` and a sentence for the learner.

A Wi-Fi network may answer with its sign-in page, with status 200, and the
browser may keep that page for ten minutes as if it were the file. A web
page in place of another kind of file is therefore asked for once more,
past the browser's cache, and then counts as a failure. If the import of
the start modules fails all the same, all six are fetched once more in the
same way.

These checks only decide what the project's own page starts. They never
delete or change saved files. Removal is only on the learner's request.

What is checked, and when:

- `save` and `verify` check the size and SHA-256 of every saved file.
- Before a start with kept or saved files, the frame checks the SHA-256
  of the eight files the start imports or builds from (`START_MODULES`) that the cache
  holds against the saved manifest, and refuses with `damaged` if one
  differs. These are a few small files. A module the cache lacks comes
  from the network.
- Any file in the version's cache counts, with or without a manifest
  beside it. A cache with files but no manifest gets the same `status.json`
  read, and its modules are checked against the site's manifest. Offline,
  with nothing to check them against, it refuses with `damaged`, naming
  `offline-manifest.json`.
- The loader checks the SHA-256 of every other file it fetches against
  `profile-data.mjs`, snapshot included.
- `sw.js` and `frame.mjs` are not checked at a start, because they are
  the code that runs the check.

Every page on `snowch-labs.github.io` can read and write this cache
(contract section 3). Every page there is the project's own, so this is
an accepted risk. The start check stops a changed module from running,
but it is not a security boundary.

## Pages that frame the frame

The frame accepts `connect` only from its own origin and only from the
window that embeds it, or from itself when it is not framed. A course
page on the same origin can still script the frame directly. That is a
property of the shared origin, not a boundary.

Pages cannot send `frame-ancestors`, and a `<meta>` policy cannot set
it, so a page on another site can frame `frame.html` and lead a learner
to press Save. The harm is storage use only. A save needs a hosted
version, fetches only this version's files from this site, and sends
nothing anywhere. Nothing more is done about it for now.

## Commands

A course page on the same origin sends `{type: 'connect'}` with a
`MessagePort` to the frame window. Then each message `{id, cmd, args}`
gets `{id, ok: true, result}`, or `{id, ok: false, code, error}`, and a
save sends `{id, progress: [done, total]}` as it goes. Events have no
`id`: `{event: 'crash', code, error, detail}` when Linux stops by itself
or while it starts. All of `offline-missing` and `network` mean that a file
did not come, and never that the learner's program failed. `code` is
`offline-missing` when the file was not on the device and no answer came at
all, also when the device believes that it is online (`detail.missing`
names the file). It is `network` when the network answered late, broke off,
or sent something else in place of the file. It is `withdrawn` when a late
`status.json` says so, else `crash`. A waiting `run` ends with the same
code and message.

`{event: 'network', state, path}` says that files are slow to come.
`state` is `waiting` when a file has had no byte for 5 seconds or is tried
again, and `ok` when files come again. It can come during the start and at
any time after it, because Linux reads its disk as it needs it. If the
file never comes, a `crash` event follows about a minute later.

`hello` lists in `features` what a frame can do beyond the first version's
commands: `console` (the commands `open` to `check` below), `interrupt`
(`interrupt`, and `run` with `interrupt: true`) and `network` (the event).
v0.2.0-rc.1 and rc.2 have no `features`. A page uses such a command only
when its name is there. When it is not, it hides the control, or offers
what that version can do: `stop` and then `start` in place of
`interrupt`. A frame answers a command it does not have with the code
`unknown`. A page passes over an event it does not know, and shows a
general message for a code it does not know.

| Command | Result |
| --- | --- |
| `hello` | runtime, version, address; `saved`: `none` until the learner asks for a save, then `partial` or `complete`; `kept`: files and bytes the cache holds; `keep`: whether keeping is on; `tinycc`: the TinyCC `command` and `libraries`, usable when `start` returns `restored: true`; `storage`: `blocked` when this browser lets the page keep nothing, else `ok`; `features`, above |
| `status` | this version's row of `status.json`, or `reachable: false`; `memory`: the guest's memory and the emulator's WebAssembly memory in bytes while Linux runs, else `null` |
| `usage` | `kept` and `total` (files and bytes) for this version, `saved`, `keep`, and `others`: every other runtime version's cache on this site, with what it holds |
| `save` | counts of reused, fetched and replaced files, `complete`, errors, `code: 'quota'` when the device was full, `resumed`. Args: `{resume: true}` |
| `verify` | every kept or saved file read back and checked |
| `remove` | deletes this version's cache, or `{version}`'s, on the learner's request. The keep setting stays. It does not stop a running Linux: with keeping on, the files the guest reads next are kept again at once, after the notices and the manifest. Stop Linux first, or turn keeping off, to keep nothing more. |
| `keep` | `{on: true or false}`: keep as you go, for every version of this runtime, on the learner's request. The setting stays when files are removed. |
| `start` | `restored`, `saved`, `kept`, `keeping` (`on`, `off` when the learner turned it off, or `blocked` when the browser keeps nothing on this visit), what `status.json` said, and `fallback` when a restore failed and Linux booted normally. A second `start` during a start gets the same reply. A page that gives up a start must send `stop` at once: a later `stop` also ends a start that came after it |
| `run` | `{script, input}` run in the guest: `status`, `out`, `err`. With `interrupt: true`, `interrupt` reaches a program that handles Ctrl+C; this costs about 0.1 s |
| `add` | `{set}`: put a set of files beside the runtime into Linux, checked, once for each start of Linux. The reply has the `folder`, the number of `files` and their `bytes`. Codes: `bad-request` for a set that this version does not have, `set-off`, and `offline-missing` when a file did not come. A page calls it only when `features` has `add` |
| `interrupt` | Ctrl+C. Linux and its files stay. It goes to the script of a `run`, or to a `check`, that is under way: the reply is `{interrupted, ended}`, and the `run` itself ends with `interrupted: true` and its status, 130 for a program that Ctrl+C ended. A script that has not ended after 2 seconds, or one run without `interrupt: true`, is killed: status 137. The reply always comes within about 8 seconds. `ended: false` then means that Linux cannot end the script, as when it is short of memory: offer `stop`, and `start` again. `{force: false}` kills nothing. With nothing of that kind under way, it goes to the program that `open` started, and the reply also has `answer`, as `more` gives it. A program that handles Ctrl+C goes on: `close` stops it |
| `open` | `{directory, program, seconds}`: start a built program on a terminal of its own, to type into. One at a time. The reply, here and for `type`, `more`, `end` and `close`, is `{state, status, ms, out}`: `state` is `wait` (for a line), `run` (still running: call `more`), `exit`, `time` (it ran for `seconds`), `output` (it wrote 48 kB), `stop` or `gone`. `ms` is the time it ran. Waiting for the learner does not count. A program with a child or a thread that runs on is not waiting: it is `run`, also when it asks for a line, and its time counts. So a program that prints from a second thread while it asks for input uses up its limit slowly: with a limit of 30 s, in about three minutes. A program that waits in `poll()`, or whose child or second thread reads the line, also counts as `run` |
| `type` | `{line}`: type one line and Enter |
| `more` | hear more from a program whose last state was `run` |
| `end` | end the input, as Ctrl+D does |
| `close` | stop the program |
| `check` | `{directory, program, seconds, sets: [{lines, end}]}`: run a built program once for each input set. Each line is typed when the program waits for it. The reply has one result for each set: `state`, `status`, `ms`, `out`, `err` and `turns`, what it wrote before each line. After an interrupt, the set under way has `stop` and the rest `skip` |
| `stop` | stops the runtime. During a start, that `start` ends with the code `stopped` |
| `estimate` | storage usage, quota and whether it is persistent |

## Checks

```sh
node --test 'offline/*.test.mjs'
CHROMIUM=$(command -v google-chrome) node offline/check.cjs OUT/site VERSION
CHROMIUM=$(command -v google-chrome) node offline/late.cjs OUT/site VERSION
CHROMIUM=$(command -v google-chrome) node offline/addon-check.cjs OUT/site VERSION
```

`late.cjs` holds back a disk file during the first GCC build: for good, for
40 seconds, until the learner stops the build, with a 404, or with a web
page in place of the file. It also stops Linux during a start, gives a web page in place
of a start module, starts Linux in a browser that blocks storage, and opens the
frame without a start: no notice may be fetched. The page must
hear of the network, never get a compiler error for it, and build again
when the network is back. v0.2.0-rc.1 and rc.2 fail it.

`check.cjs` needs a `make.py` output and Playwright from `tools/capture`
(`npm ci` there). In order, it:

1. starts Linux on a first visit, builds with GCC and TinyCC, and checks
   that the worker kept what it fetched, after every notice and licence file;
2. reloads online and checks that no runtime file reached the server;
3. refuses every request, reloads, and builds with GCC and TinyCC from the
   kept files; then runs `gdb`, which needs files never kept, and checks
   the plain message and the `crash` event;
4. saves through the button, resumes without a user action, refuses every
   request, reloads, and starts and runs GCC from the saved copy;
5. when the manifest has sets, saves core alone in a new profile, builds
   with GCC, TinyCC and make offline, checks that `gdb` names its set,
   then saves the GDB set and runs GDB's Python offline.
