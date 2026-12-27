# Snapshot capture

These tools turn the base tree from `tools/base/assemble.py` into the
runtime tree for one version, capture a snapshot in headless Chrome and
check it. They write nothing outside the output folder you give them.
Nothing here makes a release or deploys. The
[Snapshot capture](../../.github/workflows/capture.yml) workflow uploads
the snapshot and its supplement source as workflow artifacts for review
(below). While they are kept, any signed-in GitHub user can download
them. A run on `main` keeps the snapshot 89 days and its source 90, the
most GitHub allows for a public repository; a pull request run keeps them
1 and 2 days. The source always outlives the snapshot.

The runtime's address comes from one setting, `release/site.json`: the
hosted folder, the directions comment and the paths here all follow it.

The first release ships cooperative mode only, on one core, with no
service worker shim and no `v86-parallel.wasm`. The loader always asks
for one core.

## Steps

1. `stage.cjs` `overlay()` checks the base tree against its `SHA256SUMS`
   and the RC.4 `profiles.mjs` pin. It writes back the 140 disk blocks
   that `assemble.py` removed, from the packs that hold them, and checks
   each against the disk manifest. A restored guest reads single blocks
   before it loads any pack, so every block must be a file, as on RC.7.
   It then adds the modules from `runtime/` and writes `profile-data.mjs`
   and `SHA256SUMS` again.
2. `capture.cjs` serves the tree on 127.0.0.1 at
   `/runtime-linux/<version>/`, the same path as the hosted folder. In a
   fresh browser it opens the blank page `capture.html` and runs
   `capture.mjs`. That boots the guest normally and installs TinyCC in
   `/tmp/tiny`: the compiler, its runtime helper library `libtcc1.a` and
   its own seven headers in `/tmp/tiny/include`, each checked against
   `tools/supplement/outputs.sha256`. It compiles a test program once
   without running it and checks the compiler trace: glibc's `stdio.h`,
   TinyCC's `stdbool.h`, `libtcc1.a`, the guest's startup files and libc.
   It hides the LLVM linker plugin from binutils (`hidePlugin` in
   `runtime/runtime.mjs`): a bind mount puts a folder holding only GCC's
   LTO plugin over `/usr/lib/bfd-plugins`, in the guest's memory. It makes
   the guest wait an hour, not 30 seconds, for one disk read
   (`waitForDisk`): the loader decides when a file has failed. It builds
   the terminal helper from `runtime/console.c` with that TinyCC, as
   `/tmp/lab-console/console`, removes the source, and runs it once with no
   arguments, which does nothing. The report gives its size and SHA-256, and
   both captures must agree on them. With the
   `warm-gcc` method it then builds the throwaway program.
   It stages the session helper in `/tmp/session`. It writes a marker
   file with a new random value to the 9p host folder (`/mnt/host`); the
   guest never opens it. It removes every file it put there, checks that
   the folder is empty, and saves the machine state. It does this twice,
   each time in a new browser, and compares the two states. Only the first
   is kept. The second is also saved once while the marker file is there.
3. `stage.cjs` `stage()` seals the first capture. It writes
   `prepared.gz` and adds the binding to
   `https://snowch-labs.github.io/runtime-linux/<version>/` to
   `profile-data.mjs`. The binding is only in `profile-data.mjs`.
4. `scan.cjs` scans the sealed `prepared.gz` (below, "The state scan").
   `capture.cjs` then writes the files to upload to `OUTPUT/snapshot/`
   (below).
5. `verify.cjs` checks the sealed tree in headless Chrome. Every request
   is answered on 127.0.0.1. The cases are:
   - loopback, hosted path: restores; the digests of the session helper,
     TinyCC, `libtcc1.a` and the seven headers, where they are used, match
     their pins; the host folder is empty; TinyCC builds and runs a hello
     program and a program that needs `libtcc1.a` (a variadic function,
     unsigned long long to and from double, `alloca`); GCC builds and runs
     a program; `ar`, `ranlib` and `nm` make and list a static library;
     Python runs twice; GDB runs Python; the terminal helper in the
     snapshot is byte for byte what the served `console.c` and TinyCC make, with and
     without `libtcc1.a`, so nothing of that library is in it;
     it types into a program, sends it Ctrl+C and runs it on two input
     sets; the time limit ends a program whose child loops while it asks;
     an interrupt ends a script with status 130, and kills one that
     ignores it and one that starts processes without end, with its files
     left in place;
   - loopback, hosted path, with Chrome's network throttle at 10 Mbit/s
     and 40 ms: still restores. The loader gives up a file only when no
     byte comes for about a minute, over several tries, and a restore after
     10 minutes in all, so a slow but steady download is not cut off;
   - loopback, unsteady network: the first request for each file that the
     loader fetches gets a 503, breaks off half way or gets no answer, in
     turn. It still restores, both compilers work, and the page hears that
     files are late and that they come again;
   - simulated Pages, hosted path: the same, with the page at
     `https://snowch-labs.github.io/`;
   - simulated Pages, another path: the loader refuses the snapshot
     before it asks for it, and the runtime boots normally with GCC. GCC
     builds the terminal helper there, and the same typed input, input sets
     and interrupts work;
   - simulated Pages, damaged snapshot: the digest check fails and the
     runtime boots normally;
   - loopback, another path: restores. The loader does not bind loopback
     folders, so a local or offline copy can restore anywhere.

   In every case the LLVM linker plugin is hidden and the guest waits for a
   slow disk: from the snapshot after a restore, and by `runtime.mjs` after
   a normal boot.

For the simulated Pages cases, Chrome resolves `snowch-labs.github.io` to
a local HTTPS server with a throwaway certificate. That server answers
as spike test 1 saw Pages answer: gzip for browsers except for files that
are gzip already, the compressed Content-Length, `max-age=600`, and no
COOP or COEP. This tests the loader's binding rule on the real hosted
URL. It does not test GitHub Pages itself.

## Run

On Linux with Node 24, Chrome, Python 3 and Docker:

```sh
set -eu
npm ci --prefix tools/capture --ignore-scripts --no-audit --no-fund
python3 -B tools/base/assemble.py "$PWD/.work/base" "$PWD/.work/cache"
bash tools/supplement/build.sh "$PWD/.work/supplement"
export CHROMIUM="$(command -v google-chrome)"
node tools/capture/capture.cjs .work/base/site/v0.2.0-rc.1 .work/supplement/tools .work/runtime
node tools/capture/verify.cjs .work/runtime
```

Two capture methods exist. `warm-gcc` is the default: the owner chose it
on 2026-12-20 while GCC is the default compiler. It also builds and runs
one throwaway program with GCC before saving, so cc1, as, ld and the
headers they read are in the guest's page cache. That program is the
`WARM` text in `capture.mjs`, a file of this repository. It is never a
course file (owner decision). The snapshot is about
twice the size, and the first GCC build after restore fetches almost no
disk blocks. `normal` (`CAPTURE_METHOD=normal`, or the `method` input when
the workflow is run by hand) skips that build. It may become the default
if a course makes TinyCC its default. The report and its digest name the
method.

`capture.cjs` refuses a session helper, TinyCC, `libtcc1.a` or header
whose SHA-256 differs from `tools/supplement/outputs.sha256`. The
[Snapshot capture](../../.github/workflows/capture.yml) workflow runs
these steps on a pull request that changes them, on a push to `main`
that changes them, and by hand. Its paths are `runtime/`, `tools/base/`,
`tools/capture/`, `tools/supplement/`, `release/site.json` and the
workflow, the same as `SOURCE` in `capture.cjs`. It then runs the carry
step below on its own upload, checks the source links, and uploads.

## The state scan

`scan.cjs` reads the state as `libv86.mjs` writes it: a header, a JSON
manifest, then records that Zstandard may have compressed. It expands
the gzip with a 64 MB limit, then every record, checks each record's
length and CRC-32, and searches the manifest and the expanded records.
The capture fails if it finds:

- a path or name of the capturing machine: `/home/runner`, the runner's
  home, temporary and work folders, its host name, this checkout's path,
  or the value of any variable whose name says token, secret, password or
  key;
- `GITHUB_`, `ACTIONS_` or `RUNNER_`, or a whole GitHub token
  (`ghp_`, `ghs_` and the like, with its 36 characters, or `github_pat_`);
- `127.0.0.1:`, `localhost:` with the capture server's port, or the
  hosted address `snowch-labs.github.io`;
- a URL whose host is loopback, an address or has a port, or a host that
  is neither in the guest's own files (disk blocks, the kernel expanded
  from its LZ4 frame, boot archive, firmware, and the supplement tools)
  nor in the short reviewed list `KNOWN` in `scan.cjs`. The base disk
  stores many files compressed, so some guest text cannot be found in
  the block files. A host is added to `KNOWN` only after a person reads
  its context, which the failed scan prints. Text after `http://` that is
  not a host name, such as pieces of a compression dictionary in a guest
  library, is listed as `fragments` and not refused;
- the marker value of either capture.

The scan proves that none of these byte strings is in the state as plain
bytes, in the expanded records. Memory
is saved page by page with zero pages left out, so a string split across
two pages that are not next to each other is not seen. The report's
`scan` field lists what was checked and the URL hosts found.

What the host-folder check proves. After the removal, `ls -A /mnt/host`
prints nothing, and the emulator cannot read any of the names. So the
names are gone, from the guest and from the emulator's 9p tree. The
marker shows that the bytes are gone from the emulator's 9p store too:
the second capture is saved once with the marker file present, and the
scan must find the marker there, and must not find either capture's
marker in the one state that is kept. The guest never opened the marker
file, so this says nothing about guest memory. The copies of the tools
were read by the guest, and freed guest pages may still hold their
bytes. Those bytes are the same pinned files that are in `/tmp/tiny` and
`/tmp/session` anyway.

For a downloaded artifact, `node tools/capture/scan.cjs prepared.gz TREE`
runs the same scan, with that machine's paths, against the runtime
version folder `TREE`.

## Capture once, carry by digest

Two captures of the same tree are not the same bytes. So the snapshot is
captured once, the licensing review checks those exact bytes, and the
release carries them by digest. The owner decided this on 2026-12-20.

What a capture run keeps. A run on `main` keeps the snapshot 89 days and
its source 90. A pull request run keeps them 1 and 2 days: it only checks
the method, and a shorter life leaves less public. The source is kept one
day longer, so the snapshot never outlives it, and a workflow capture
fails unless that holds (`requireRetention` in `capture.cjs`).
`capture.json` records both (`run.retention_days`,
`run.source_retention_days`). The run first uploads the supplement
source (below). Only then does it capture, and when every later step
passes it uploads one workflow artifact, named `snapshot`, with exactly
two files:

- `prepared.gz`: the snapshot, the same bytes the sealed tree serves.
- `capture.json`: the capture report. `stage.descriptor` is what
  `profile-data.mjs` binds: SHA-256, size, expanded size, machine key and
  session helper digest. `stage.SHA256SUMS` is the digest of the sealed
  tree's `SHA256SUMS`. `digest` adds: the size and SHA-256 of
  `prepared.gz` and of its expanded state; the sealed tree's file count,
  bytes and `SHA256SUMS` digest; the `SHA256SUMS` digests of the base
  tree and of the tree before sealing; the commit the capture ran from,
  whether it was clean, and the git object of `runtime`, `tools/base`,
  `tools/capture`, `tools/supplement` and
  `release/site.json` and `.github/workflows/capture.yml`; the run's
  repository, id, attempt, workflow, URL and the days its artifacts are
  kept; the browser, Node and Playwright versions; the pins of the
  session helper, TinyCC and `libtcc1.a`; the second capture's size and
  SHA-256; and `sources` (below). The second capture is not kept. The
  rest of the report is the comparison of the two captures and the scan.

The source beside the snapshot (decision 39 of the release contract).
Before it captures, the run uploads the supplement's source file as the
artifact `supplement-source`, kept one day longer than the snapshot:
`supplement-source.tar` and `supplement-README.md`, made by
`tools/supplement/source.py` and checked against
`tools/supplement/source.sha256`. If that upload fails, nothing is
captured. `digest.sources` in `capture.json` then lists:

- `supplement`: that artifact's URL, the tar's size and SHA-256, and the
  README's name. The README says how to rebuild every tool from the tar
  alone.
- `base`: the rc.4 base source asset `complete-corresponding-source.tar`
  on shared's rc.4 release, which can be downloaded on its own: URL,
  816,824,320 bytes and its SHA-256. `assemble.py` checks that the copy
  in the rc.4 bundle and the expanded base gzip both have that SHA-256.
  `base_release_file` is the file the runtime release will carry
  (`linux-base-source.tar`): the same source gzipped, with the source of the
  guest package that is newer than it.
- `disk`: that package's source files. The run puts them in the artifact
  `supplement-source` too, so they can be had before a release exists.
- `repository`: this repository's tree and archive at the capture commit.
- `notices` and `licences`: the rc.4 notices and licence texts, on
  shared's Pages copy of rc.4 and in the rc.4 offline bundle.

In a workflow run the capture fails if any of these is missing, if the
checkout is not clean, or if the supplement tar differs from its pin.
After the carry step, the run fetches one byte of every link but the
artifact (which needs a sign-in) and fails if one does not answer, or if
a release asset's size differs. The job summary shows the same list.

The job summary shows `digest`. The job log shows the whole report.
Before it uploads, the run rebuilds the sealed tree from those two files
with `carry.cjs`, as a release would, and compares `SHA256SUMS`.

Which run can ship. A pull request run checks the method. Its bytes
cannot ship. The release workflow accepts only a passed run of
`capture.yml` on `main`, started by a push or by hand. So the snapshot
that ships, and that the licensing review must check, comes from a run
on `main` after this capture code merges. A pull request run and a main
run are different captures and never the same bytes.

What the review records. A pull request pins the reviewed run id,
SHA-256 and size of `prepared.gz` in `release/manifest.json`
(`expect.snapshot`). Nothing else names the reviewed snapshot.

What the release workflow must do. Fail closed at each step:

1. Read the run id, SHA-256 and size from `release/manifest.json`, never
   from an input or from the artifact.
2. Ask this repository's API for that run. It must be a passed run of
   `.github/workflows/capture.yml` on `main` of this repository, by push
   or by hand. Its commit must be an ancestor of the release commit, and
   no file under `runtime/`, `tools/base/`, `tools/capture/`,
   `tools/supplement/`, `release/site.json` or the workflow may have
   changed since. That includes `.md` files: the supplement README is
   inside the pinned supplement source tar.
3. Find the run's one artifact named `snapshot` by the run id. It must
   not be expired. Download it with this repository's own token. Unpack
   exactly `prepared.gz` and `capture.json`.
4. Check that `prepared.gz` has the pinned size and SHA-256, and that
   `capture.json` names that snapshot.
5. Assemble the base tree and seal that `prepared.gz` into it without
   capturing again: `node tools/capture/carry.cjs BASE ARTIFACT OUTPUT
   SHA256`. It refuses anything but the two files, a `prepared.gz` with
   another SHA-256, a report that names another snapshot or version,
   runtime files that give another tree, another session helper, and a
   sealed tree whose `SHA256SUMS` differs from the captured one.
6. Release only that tree.

Never capture in the release workflow and never accept a snapshot by size
or name alone. A recapture, for any reason, is a new binary. It needs its
own licensing review before any release. If the artifact expires before
the release, capture again and review again.

## Where the files come from

`copies.txt` lists every byte-for-byte copy with its repository, commit
and path. Preflight compares each copy with its source.

| File | Kind | Source |
| --- | --- | --- |
| `runtime/loader.mjs` and `loader.test.mjs` | port (a copy up to v0.2.0-rc.1) | shared `platform/experiments/rc5-profile/` |
| `runtime/session.mjs` and `session.test.mjs` | copy | the same folder |
| `runtime/ping.mjs` and `ping.test.mjs` | copy | shared `platform/experiments/rc6/` |
| `runtime/guest.mjs` | port (a copy up to v0.2.0-rc.1) | shared `templates/browser-linux/site/guest.mjs` |
| `runtime/runtime.mjs` | port | shared `platform/experiments/rc6/runtime.mjs` |
| `tools/capture/capture.mjs` | port | shared `rc6/runtime.mjs` capture, C Foundry `experiments/rc6/bench.cjs` prepare and `install.mjs` |
| `tools/capture/stage.cjs` | port | shared `rc6/fixture.cjs` and `static.cjs`, C Foundry `experiments/rc6/compiler.cjs` |
| `tools/capture/package.json` and `package-lock.json` | copy | shared `templates/minimal-lab/tests/` |
| `tools/capture/carry.cjs`, `scan.cjs` | own | |

Shared files are at commit `e1382c1aeb0f15947f680edb66516131026f79d4`
under shared's MIT licence. C Foundry files are at commit
`2110b8bd6f11dcc908d5addafe097e6617525578` under the MIT terms in
`tools/supplement/BUILD-LICENSE.txt`, which names `bench.cjs`,
`compiler.cjs` and `install.mjs`. The other files here are this
repository's own. Each port says at its top what changed.

The served `loader.mjs` and `runtime.mjs` start with a comment that gives
the notices page and release page URLs, as section 2 of the runtime
release contract asks. `stage.cjs` adds it, so the copy here stays
byte for byte the same as its source.

## What the runtime does not carry

C Foundry's `eligibility.mjs` decides when a lesson may use TinyCC, and
`start.mjs` falls back to GCC for a lesson. That is course logic. It is
not copied or ported. The owner decided on 2026-12-20 that course logic
stays out: the runtime offers both compilers, and each course decides
which lessons may use TinyCC. The runtime exposes only the TinyCC
command in `runtime.mjs` (`tinycc`), because a page needs it to call the
compiler the snapshot carries. `install.mjs` and the TinyCC check run
only during capture and are not served.

## The snapshot

The snapshot is a new binary. It needs its own licensing review before
any release. It holds the guest's memory after boot, including TinyCC in
`/tmp/tiny`, its helper library `/tmp/tiny/libtcc1.a` and its headers in
`/tmp/tiny/include`, the session helper in `/tmp/session`, the terminal
helper in `/tmp/lab-console/console`, and the glibc and Linux headers that
the test compile and the helper's build read. The helper is this
repository's `console.c`, built in the guest by that TinyCC and linked
with the guest's glibc start-up files, `crt1.o`, `crti.o` and `crtn.o`. It
uses the guest's C library at run time. A `warm-gcc` capture also holds, in
the guest's page cache, the GCC, binutils and glibc files that the
throwaway build read. These files and headers are guest components
already. The terminal helper has its own row in `release/components.json`. The capture removes its
copies from the 9p host folder before it saves the state; "The state
scan" above says what that proves. Freed guest pages may still hold old
bytes. Two captures are not byte for byte the same. The capture report says
what differs.
