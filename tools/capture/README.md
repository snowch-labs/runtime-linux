# Snapshot capture

These tools turn the base tree from `tools/base/assemble.py` into the
runtime tree for one version, capture a snapshot in headless Chrome and
check it. They write nothing outside the output folder you give them.
Nothing here publishes or deploys. The
[Snapshot capture](../../.github/workflows/capture.yml) workflow uploads
the snapshot as a workflow artifact for review (below).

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
   It stages the session helper in `/tmp/session`, removes every copy it
   put in the 9p host folder (`/mnt/host`), checks that the folder is
   empty, and saves the machine state. It does this twice, each time in a
   new browser, and compares the two states. Only the first is kept.
3. `stage.cjs` `stage()` seals the first capture. It writes
   `prepared.gz` and adds the binding to
   `https://snowch-labs.github.io/runtime-linux/<version>/` to
   `profile-data.mjs`. The guest's memory names no URL. The binding is
   only in `profile-data.mjs`. `capture.cjs` then writes the files to
   upload to `OUTPUT/snapshot/` (below).
4. `verify.cjs` checks the sealed tree in headless Chrome. Every request
   is answered on 127.0.0.1. The cases are:
   - loopback, hosted path: restores; the digests of the session helper,
     TinyCC, `libtcc1.a` and the seven headers, where they are used, match
     their pins; the host folder is empty; TinyCC builds and runs a hello
     program and a program that needs `libtcc1.a` (a variadic function,
     unsigned long long to and from double, `alloca`); GCC builds and runs
     a program;
   - simulated Pages, hosted path: the same, with the page at
     `https://snowch-labs.github.io/`;
   - simulated Pages, another path: the loader refuses the snapshot
     before it asks for it, and the runtime boots normally with GCC;
   - simulated Pages, damaged snapshot: the digest check fails and the
     runtime boots normally;
   - loopback, another path: restores. The loader does not bind loopback
     folders, so a local or offline copy can restore anywhere.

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
headers they read are in the guest's page cache. The snapshot is about
twice the size, and the first GCC build after restore fetches almost no
disk blocks. `normal` (`CAPTURE_METHOD=normal`, or the `method` input when
the workflow is run by hand) skips that build. It may become the default
if a course makes TinyCC its default. The report and its digest name the
method.

`capture.cjs` refuses a session helper, TinyCC, `libtcc1.a` or header
whose SHA-256 differs from `tools/supplement/outputs.sha256`. The
[Snapshot capture](../../.github/workflows/capture.yml) workflow runs
these steps on a pull request that changes them, on a push to `main`
that changes them, and by hand. It then runs the carry step below on its
own upload, and uploads.

## Capture once, carry by digest

Two captures of the same tree are not the same bytes. So the snapshot is
captured once, the licensing review checks those exact bytes, and the
release carries them by digest. The owner decided this on 2026-12-20.

What a capture run keeps. When every step passes, the run uploads one
workflow artifact, named `snapshot`, kept 90 days, with exactly two files:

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
  `.github/workflows/capture.yml`; the run's repository, id, attempt,
  workflow and URL; the browser, Node and Playwright versions; the pins
  of the session helper, TinyCC and `libtcc1.a`; and the second
  capture's size and SHA-256. The second capture is not kept. The rest
  of the report is the comparison of the two captures.

The same run also uploads the supplement's source file as a second
artifact, `supplement-source`, kept 90 days: `supplement-source.tar` and
`supplement-README.md`, made by `tools/supplement/source.py` and checked
against `tools/supplement/source.sha256`. The job summary links the base
source (the RC.4 `complete-corresponding-source.tar` on shared's release)
and this repository at the capture commit. So anyone who downloads a
capture before a release exists can get its source from the same run.
`digest.sources` in `capture.json` records the same three.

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
   `tools/supplement/` or the workflow may have changed since.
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
| `runtime/loader.mjs` and `loader.test.mjs` | copy | shared `platform/experiments/rc5-profile/` |
| `runtime/session.mjs` and `session.test.mjs` | copy | the same folder |
| `runtime/ping.mjs` and `ping.test.mjs` | copy | shared `platform/experiments/rc6/` |
| `runtime/guest.mjs` | copy | shared `templates/browser-linux/site/guest.mjs` |
| `runtime/runtime.mjs` | port | shared `platform/experiments/rc6/runtime.mjs` |
| `tools/capture/capture.mjs` | port | shared `rc6/runtime.mjs` capture, C Foundry `experiments/rc6/bench.cjs` prepare and `install.mjs` |
| `tools/capture/stage.cjs` | port | shared `rc6/fixture.cjs` and `static.cjs`, C Foundry `experiments/rc6/compiler.cjs` |
| `tools/capture/package.json` and `package-lock.json` | copy | shared `templates/minimal-lab/tests/` |
| `tools/capture/carry.cjs` | own | |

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
`/tmp/tiny/include`, the session helper in `/tmp/session`, and glibc
headers that the test compile read. A `warm-gcc` capture also holds, in
the guest's page cache, the GCC, binutils and glibc files that the
throwaway build read. All of these are guest components already, so the
snapshot's component list does not change. The capture removes its copies from
the 9p host folder before it saves the state, so the emulator's file
system holds none of them. Freed guest pages may still hold old bytes.
Two captures are not byte for byte the same. The capture report says
what differs.
