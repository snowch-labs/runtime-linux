# Snapshot capture

These tools turn the base tree from `tools/base/assemble.py` into the
runtime tree for one version, capture a snapshot in headless Chrome and
check it. They write nothing outside the output folder you give them.
Nothing here publishes, uploads or deploys.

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
   `capture.mjs`. That boots the guest normally, installs TinyCC with a
   one-line `stdio.h`, compiles a test program once without running it,
   checks the compiler trace, stages the session helper and saves the
   machine state. It does this twice, each time in a new browser, and
   compares the two states.
3. `stage.cjs` `stage()` seals the first capture. It writes
   `prepared.gz` and adds the binding to
   `https://snowch-labs.github.io/runtime-linux/<version>/` to
   `profile-data.mjs`. The guest's memory names no URL. The binding is
   only in `profile-data.mjs`.
4. `verify.cjs` checks the sealed tree in headless Chrome. Every request
   is answered on 127.0.0.1. The cases are:
   - loopback, hosted path: restores, then TinyCC and GCC each build and
     run a program;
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

`capture.cjs` refuses a session helper or TinyCC whose SHA-256 differs
from `tools/supplement/outputs.sha256`. The
[Snapshot capture](../../.github/workflows/capture.yml) workflow runs
these steps on a pull request that changes them. It keeps everything in
the runner's temporary folder.

## Where the files come from

`copies.txt` lists every byte-for-byte copy with its repository, commit
and path. Preflight compares each copy with its source.

| File | Kind | Source |
| --- | --- | --- |
| `runtime/loader.mjs` and `loader.test.mjs` | copy | shared `platform/experiments/rc5-profile/` |
| `runtime/session.mjs` and `session.test.mjs` | copy | the same folder |
| `runtime/compiler-channel.mjs` and `channel.test.mjs` | copy | the same folder |
| `runtime/ping.mjs` and `ping.test.mjs` | copy | shared `platform/experiments/rc6/` |
| `runtime/guest.mjs` | copy | shared `templates/browser-linux/site/guest.mjs` |
| `runtime/runtime.mjs` | port | shared `platform/experiments/rc6/runtime.mjs` |
| `tools/capture/capture.mjs` | port | shared `rc6/runtime.mjs` capture, C Foundry `experiments/rc6/bench.cjs` prepare and `install.mjs` |
| `tools/capture/stage.cjs` | port | shared `rc6/fixture.cjs` and `static.cjs`, C Foundry `experiments/rc6/compiler.cjs` |
| `tools/capture/package.json` and `package-lock.json` | copy | shared `templates/minimal-lab/tests/` |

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
not copied or ported. The runtime exposes only the TinyCC command in
`runtime.mjs` (`tinycc`), because a page needs it to call the compiler
the snapshot carries. `install.mjs` and the TinyCC check run only during
capture and are not served.

## The snapshot

The snapshot is a new binary. It needs its own licensing review before
any release. It holds the guest's memory after boot, including TinyCC in
`/tmp/tiny`, the one-line `stdio.h`, the session helper in `/tmp/session`
and the copies of those files that the capture placed in the host folder.
Two captures are not byte for byte the same. The capture report says
what differs.
