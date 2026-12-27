# Working in runtime-linux

This repository builds the browser Linux runtime, publishes each version
as a GitHub release and serves the hosted versions on Pages. The
[runtime release contract](https://github.com/snowch-labs/course-and-lab-shared/blob/main/docs/design/runtime-release-contract.md)
says what a release must contain and how it goes live and comes down.
The [licensing decisions](https://github.com/snowch-labs/course-and-lab-shared/blob/main/docs/licensing/decisions.md#runtime-releases)
say why. Both live on shared `main` and bind work here. This file only
points at them. If they disagree with it, they win.

## Rules

- Source is offered only as files on the release, linked beside each
  binary with size and SHA-256. Never delete or replace a release source
  file. The one exception is the owner's recorded decision in an
  incident, with a corrected, separately named file beside it
  ([Release source](https://github.com/snowch-labs/course-and-lab-shared/blob/main/docs/licensing/decisions.md#release-source)).
- Make no written offer
  ([Runtime releases](https://github.com/snowch-labs/course-and-lab-shared/blob/main/docs/licensing/decisions.md#runtime-releases)).
- Merging a reviewed change to `main` approves the release that
  `release/manifest.json` names and the Pages deploy of that commit,
  after its checks pass. A merge does not approve a deploy that removes
  source, which is a retirement, or one that brings back a suspended
  version. That needs the pull request that clears the suspension and
  records the incident steps. A deploy that only removes hosted versions
  never waits
  ([Protection and approval](https://github.com/snowch-labs/course-and-lab-shared/blob/main/docs/design/runtime-release-contract.md#protection-and-approval)).
- The attest step and the Pages deploy stay in this repository's own
  workflow files. Shared's reusable workflows, pinned by commit, only
  check ([Where the attest step lives](https://github.com/snowch-labs/course-and-lab-shared/blob/main/docs/design/runtime-release-contract.md#where-the-attest-step-lives)).
- No token crosses repositories. Read other repositories anonymously or
  with this repository's own default token. Give each job only the
  permissions in the contract's
  [Permissions](https://github.com/snowch-labs/course-and-lab-shared/blob/main/docs/design/runtime-release-contract.md#permissions)
  table. Pin every action by full commit SHA.
- This repository stays public. It is never made private, deleted or
  transferred, and has no custom Pages domain
  ([One operator](https://github.com/snowch-labs/course-and-lab-shared/blob/main/docs/design/runtime-release-contract.md#one-operator)).
- Private repository names and personal details never go in public
  text: files, commits, pull requests, issues or release notes.
- Each new binary or snapshot needs its own licensing review before
  release. Follow the
  [independent review procedure](https://github.com/snowch-labs/course-and-lab-shared/blob/main/docs/licence-compliance-and-remediation.md#independent-licensing-review).
  For a report or a failed check, follow the
  [incident procedure](https://github.com/snowch-labs/course-and-lab-shared/blob/main/docs/licence-compliance-and-remediation.md#respond-to-a-report-or-failed-check).
- Never commit binaries, disk images or third-party source. Never refresh
  a hash just to make a check pass.

## State files

| File | Idle form | Meaning |
| --- | --- | --- |
| `release/manifest.json` | `null` | The next release: `version`, `title`, `notes` and `expect.snapshot`, the reviewed snapshot's capture run, SHA-256 and size. |
| `release/hosted.json` | `{"hosted": []}` | The versions Pages must serve, at most two. |
| `release/suspended.json` | `{"suspended": []}` | Versions whose binary is suspended. Every deploy leaves them out. |
| `release/rights.json` | `{"withdrawn": {}}` | Versions withdrawn for a rights reason, each with a short notice for `status.json`. Only the owner's recorded decision in an incident sets one. Such a version is never hosted unless suspended. |
| `release/reasons.json` | `{"reasons": {}}` | Why a version is suspended or retired, for `status.json`: `reason`, and for a failed source check `correction` and `source`. A version with no row gets a default reason, and a retired one counts as replaced by a newer version. A saved offline copy shows the reason when online. |
| `release/off.json` | `{"off": {}}` | Sets of files beside the runtime that the next deploy leaves out, by hosted version. Their notices and source stay. See [offline/README.md](offline/README.md#a-set-of-files-beside-the-runtime). |
| `release/consumers.json` | `{"consumers": []}` | The known courses and demos that pin a version: name, repository and site. A deploy does not retire a version that one of them still pins, on its site or on its `main`. Add a consumer here in a reviewed pull request. |

These files are policy, not state:

| File | Meaning |
| --- | --- |
| `release/site.json` | The runtime's address: the one setting every tool builds Pages and release addresses from. |
| `release/components.json` | Each component's served files, licences, notice files and source files, and the release's source files. |
| `release/licences.json` | Each licence identifier and its text in the version folder. |
| `release/addons.json` | The add-ons of files beside the runtime that another repository of the project built: the release that has them, and each file by size and SHA-256. Another version of a file is a new binary and needs its own licensing review. Never commit the files. |
| `release/sets.json` | The offline sets of the c-dev disk, by block: core and the add-ons. Made by `tools/release/sets_from_disk.py`, pinned to `c-dev.json`'s SHA-256. See [offline/README.md](offline/README.md#sets). |

## Checks

The required check is `preflight` in
[checks.yml](.github/workflows/checks.yml). Run the same checks before
you push, from the repository root, with Python 3:

```sh
set -eu
git diff --cached --check
python3 -B tools/checks/source_check.py
python3 -B -m unittest discover -s tools/checks
python3 -B -m unittest discover -s tools/base
python3 -B -m unittest discover -s tools/supplement
python3 -B -m unittest discover -s tools/release
node --test 'offline/*.test.mjs'
for file in offline/*.js offline/*.mjs offline/*.cjs; do node --check "$file"; done
node --test 'runtime/*.test.mjs' 'tools/capture/*.test.*'
for file in tools/capture/*.cjs; do node --check "$file"; done
python3 -B tools/checks/release_state.py
```

The Node checks need Node 24.

`tools/checks/source_check.py` and its test are copies of shared's
`platform/distribution` files at the commit in `checks.yml`. CI compares
them. Change them on shared first, then move the pin. The same holds for
the files listed in `tools/supplement/copies.txt` and
`tools/capture/copies.txt`, which CI compares with their sources at the
commits listed there.

`runtime/loader.mjs`, `loader.test.mjs`, `guest.mjs` and `runtime.mjs`
are ports, not copies. This repository owns them and changes them here.
Their first lines name the shared file, commit and licence they came from,
and what changed. `tools/capture/stage.test.cjs` lists them. A change to
them is a capture-path change like any other: it needs a new capture and
review.

## Base assembly

`tools/base/assemble.py` builds the runtime's base tree and base source
from the RC.4 offline bundle and the RC.7 paired source, checked against
the sizes and SHA-256 pinned in that file. `tools/base/disk.py` updates one
Debian package on the C development disk and writes the disk, its checksums
and the base source again, each checked against a pin. It needs
squashfs-tools 4.6.1. `tools/supplement/build.sh`
rebuilds TinyCC and the session helper in Docker. Together they download
about 2 GB, so the unit tests use small fixtures instead. The
[Base assembly](.github/workflows/base-assembly.yml) workflow runs the
real downloads on a pull request that changes these tools, or by hand. It
is not a required check, and it uploads and publishes nothing. Never
change a pin to match a new download. A different download is a failure.
`tools/supplement/README.md` also travels inside the supplement source
tar, and its "Rebuild from this file" and "Relink TinyCC" steps must work
from the tar alone. Changing it, or any other file the tar holds, changes
the tar: make the new `source.sha256` with `source.py` in the same change.
For GCC's start-up objects `crtbeginS.o` and `crtendS.o` in the static
tools, the project relies on the GCC Runtime Library Exception and does
not ship GCC's source (owner decision, 2026-12-21).
`tools/supplement/GCC-RUNTIME-NOTICE.txt` says so, and `build.sh` fails if
any other GCC code is linked in. Do not change that check to pass.

## Runtime modules and snapshot

`runtime/` holds the modules served beside the base files: the loader,
its session, ping and guest modules, `runtime.mjs`,
which restores the snapshot or boots normally, and the terminal helper
`console.mjs` with its guest part `console.c`. The loader tries each file
again when it fails, or when no byte comes for 15 seconds, and gives it up
after about a minute without a byte. A file that keeps moving is never cut
off. A restore that gives up, or takes 10 minutes in all, falls back to a
normal boot. A needed file that never comes ends the start, or stops Linux,
with an error that has `network: true`. Every guest script runs with `ulimit -f 96` and
`PYTHONDONTWRITEBYTECODE=1`. The LLVM linker plugin is hidden from
binutils in every session, so `ar`, `nm` and `ranlib` need no Clang
blocks. `guest.mjs` records each script's process id, so `interrupt()` can
signal the script over the guest's other serial line. `tools/capture/` adds
the modules
to the base tree, captures the snapshot in headless Chrome on 127.0.0.1,
binds it to `https://snowch-labs.github.io/runtime-linux/<version>/` and
checks it. See its [README](tools/capture/README.md). The
[Snapshot capture](.github/workflows/capture.yml) workflow runs the real
thing on a pull request or a push to `main` that changes `runtime/`,
`tools/base/`, `tools/capture/`, `tools/supplement/`, `release/site.json`
or the workflow, or by hand. It is not a required check. It makes no
release and deploys nothing, but its artifacts are public to any
signed-in GitHub user while kept. A run on `main` keeps the snapshot 89
days and its source 90, the most GitHub allows; a pull request run keeps
them 1 and 2 days. The source always outlives the snapshot.

Capture once, carry by digest. Each capture run first uploads the
supplement source file, checked against `tools/supplement/source.sha256`,
as the artifact `supplement-source`. Only then does it capture; if every
step passes it uploads the artifact `snapshot`: `prepared.gz` and the
capture report `capture.json`, with the snapshot's method, SHA-256,
size, commit, sealed tree digest, tool versions, the state scan, and the
source list: that artifact's URL, the source files of the newer guest
package in it (`tools/base/disk.py`), the rc.4 base source asset, this
repository's archive at the commit, and the rc.4 notices and licence
texts. A workflow capture fails if any of these is missing or a link does
not answer. The method is `warm-gcc` by default, the owner's choice while
GCC is the default compiler; `normal` stays selectable. The warm build
compiles the `WARM` program in `capture.mjs`, never a course file. The
scan (`tools/capture/scan.cjs`) fails the capture on the runner's paths,
names or tokens, the capture server's address, URL hosts that are not
guest text, or the host-folder marker. Only a run on `main` can
ship. The licensing review checks that run's bytes, and a pull request
pins the run id, SHA-256 and size in `release/manifest.json`. The
release workflow finds the artifact by that run id, checks it against
the pin, fails closed on any difference, and seals it with
`tools/capture/carry.cjs`. It never captures. A snapshot is a new
binary, and so is every recapture. Never commit one, and never release
one without its own licensing review. Any change under the capture paths
after the reviewed run, `.md` files included, needs a new capture and a
new review: the supplement README is inside the pinned source tar.

## Release files

`tools/release/make.py` turns a sealed tree into the release's files: the
version folder for Pages with the notices page, every source file,
`inventory.json`, `SHA256SUMS` and the offline archive.
`tools/release/addon.py` first downloads the add-ons that
`release/addons.json` names, and `make.py` puts them, their notices and
their source files in. The reviewed snapshot's SHA-256 and size are inputs. The tree must hold exactly that
snapshot. See its [README](tools/release/README.md). It writes only into
its output folder. Never change `components.json` or `licences.json` to
make a check pass. They record what the licensing review accepted.

The offline files, `sw.js`, `frame.html` and `frame.mjs`, live in
[`offline/`](offline/README.md), outside every capture path. Keep them
there, never under `runtime/`. `make.py` adds them after the carry and
writes `offline-manifest.json` last. A test pins the reviewed capture's
git object for each capture path, so a change there fails until it has a
new capture and review.

## Release, Pages and the hosting check

Three workflows run the release. Each job has only the permissions in
the contract's table, and every action is pinned by commit.

- [Release](.github/workflows/release.yml) runs after `Checks` passes on
  a push to `main`. `pipeline.py plan` does nothing when the manifest is
  null. Otherwise it finds the capture run that `expect.snapshot` names.
  The run must be `capture.yml` on `main` and have passed, and no file
  under the capture paths, `.md` files included, may have changed since.
  Its artifact `snapshot` must hold the reviewed `prepared.gz`, and its
  report must show a clean scan, the pinned supplement source and a
  source kept longer than the snapshot. A release must start at least 6
  hours before the snapshot artifact expires: 89 days after a capture on
  `main`. The build assembles the base, rebuilds the supplement, carries
  that snapshot into the tree with `tools/capture/carry.cjs` without
  capturing again, and runs `make.py`. The publish job
  attests every file, publishes them together as a prerelease and checks
  every anonymous download. On a definite failure it removes only the
  offline archive. Source files stay.
- [Pages](.github/workflows/pages.yml) runs after `Release` passes.
  `hosting.py` deploys every version that `hosted.json` lists and
  `suspended.json` does not, from its own release, after checking every
  source file. It writes `status.json` and `index.html` at the root, then
  checks the decoded bytes of every row for up to 15 minutes. Run it by
  hand with versions to take down for a removal-only deploy. Never run an
  old Pages run again: a deploy of an older `main` stops
  (`tools/release/README.md`, "Take a version down").
- [Hosting check](.github/workflows/weekly.yml) runs weekly, and every
  4 to 8 hours while its issue is open. A definite failure of a hosted
  version, or 24 hours of transient failures, starts a removal-only
  deploy. A second issue stays open until every suspension on the site is
  recorded, and a third while the site and `off.json` do not switch off the
  same add-ons.
  `watch.py` opens, updates and closes them.

Record a removal-only suspension in `suspended.json` by pull request.
Only that pull request, or one that clears it, changes what a normal
deploy serves for that version.
