# Release files

These tools turn a sealed runtime tree into the files of one release, as
section 2 of the
[runtime release contract](https://github.com/snowch-labs/course-and-lab-shared/blob/main/docs/design/runtime-release-contract.md)
asks. They write only into the output folder. Nothing here uploads,
publishes or deploys.

## Inputs

- The sealed version folder from `tools/capture` (`stage.cjs` `stage()`).
  It must match its own `SHA256SUMS`.
- The folder `tools/supplement/build.sh` wrote.
- The base source, `linux-base-source.tar`, from `tools/base/assemble.py`.
  It must have the size and SHA-256 in `release/components.json`.
- The add-ons of files beside the runtime, as `addon.py` downloaded them. They
  must match `release/addons.json` and the pins in `release/components.json`.
- The version and the release commit.
- The reviewed snapshot: the SHA-256 and size of `prepared.gz`. The tree's
  `prepared.gz` and the binding in `profile-data.mjs` must name exactly
  this snapshot, bound to this version's address. A new capture changes
  only this input.

The runtime's address comes from one setting, `release/site.json`.

## What `make.py` writes

- `site/<folder><version>/`: the version folder for Pages. The notices
  page replaces the RC.4 `index.html`. The supplement's licence texts and
  notices go under `licences/supplement/` and `notices/supplement/`: the
  GPL and LGPL texts, TinyCC's Debian copyright file, musl's COPYRIGHT,
  `GCC-RUNTIME-NOTICE.txt` and `GCC-exception-3.1.txt`. Each add-on's files go
  into a folder of its name, its notices under `licences/`, and a second copy
  of its source files under `sources/`. The offline
  files from `offline/` come next (`offline_files.py`): `sw.js` copied,
  `frame.mjs` with the directions comment first, and `frame.html` with
  the version and the source links filled in. The check fails if
  `runtime.mjs`, `loader.mjs` or `frame.mjs` does not start with that
  comment, which names the notices page and the release page (contract
  section 2, "Directions for third parties"). `SHA256SUMS` in the folder is written again, then
  `offline-manifest.json` last, over the final folder. See
  [offline/README.md](../../offline/README.md).
- `sources/`: every source file of the release.
  - `linux-base-source.tar`, the base source: the RC.4 one,
    `complete-corresponding-source.tar.gz`, byte for byte, and the source of
    the guest package that is newer (`tools/base/disk.py`).
  - `supplement-source.tar`: made by `tools/supplement/source.py`, the
    same code and bytes as the capture run's `supplement-source`
    artifact, checked against `tools/supplement/source.sha256`. It holds
    the pinned TinyCC and musl inputs, the licence and copyright texts,
    the GCC start-up code notice and exception text, and the supplement
    scripts. No course files.
  - `supplement-README.md`: the supplement's build and relinking steps.
  - `runtime-linux-source.tar.gz`: this repository at the release commit.
    It is the source of the runtime modules, of the terminal helper in the
    snapshot (`runtime/console.c`) and of the snapshot's capture scripts and
    configuration.
  - The source files of each add-on, byte for byte as on the release that built
    it, and a README of this repository (`addons/`). An archive with files taken
    out has the list beside it, and the build checks that none of them is in the
    archive. zlib's archive comes whole from that release, and `addon.py` keeps only
    the files at its top, which are all that the build uses. No component with a licence that asks for the full source may name
    such an archive.
- `release/`: `inventory.json`, `SHA256SUMS` and
  `runtime-linux-<version>-offline.tar`.

`release/components.json` says, for each component, which served files
it has, its licences, its notice files and its source files.
`release/licences.json` maps each licence to its text in the folder. The
inventory fails closed if a runtime file is in no component, a licence
has no text, a pattern matches nothing, or a source file differs from
its pin. Both files are a starting list for the licensing review.

## The offline archive

One top folder, `runtime-linux-<version>/`, holding every Pages file at
its Pages path, every source file, `inventory.json`, `SHA256SUMS`,
`OFFLINE.md`, `start.html` and `preview.py`. `sha256sum -c SHA256SUMS`
works in that folder. Every member is a plain file with fixed owner,
mode and time, so the same inputs give the same bytes. `archive.py check`
proves the archive equals the standalone files.

`preview.py` checks every file against `inventory.json`, then serves the
folder on 127.0.0.1 only, at the same paths as Pages, with folder
addresses and the trailing-slash redirect. It refuses other hosts and
cross-site requests. The loader restores the snapshot from any
127.0.0.1 folder, so `start.html` restores it offline.

## Run

```sh
python3 -B tools/release/addon.py ADDONS CACHE
python3 -B tools/release/make.py TREE BUILD BASE ADDONS VERSION COMMIT SNAPSHOT_SHA256 SNAPSHOT_SIZE OUTPUT
python3 -B -m unittest discover -s tools/release
```

The unit tests use small fixtures and the file names of a real sealed
tree in `testdata/tree-names.txt`.

## Add-ons

`release/addons.json` names the release of another repository of the project
that built an add-on, and each of its files by size and SHA-256. `addon.py`
takes the files and notices from the offline archive there, and the source
files from the release itself, all without credentials. The site of that
repository can drop a version, so it is not used. A retired version loses its
offline archive too. So before `runtime-gpu` retires the version that
`addons.json` names, no release here may be waiting that needs it.

Today there is one, `gpu`. Its library holds small pieces of GCC and glibc.
Their source is in `linux-base-source.tar`, because the C development disk has the same versions
(contract decision 57). A disk with other versions of them needs that source
added, or the library built again.

## Release workflows

- `pipeline.py` runs the jobs of `release.yml`: `plan`, `artifact`,
  `snapshot`, `record`, `stage` and `publish`. It finds the capture
  artifact named `snapshot` on the run that `expect.snapshot` in the
  manifest names, and fails closed on anything unexpected. It refuses:
  - a change since the capture under `runtime/`, `tools/base/`,
    `tools/capture/`, `tools/supplement/`, `release/site.json` or
    `capture.yml`, `.md` files included. These are `SOURCE` in
    `tools/capture/capture.cjs`. The build job also compares each path's
    git object with the one `capture.json` names;
  - a report whose `digest` names another snapshot, run or commit, whose
    `scan` is not clean, whose source list lacks the pinned supplement
    source of that run, the base source, the repository, the notices or
    the licence texts, or whose run does not keep the source
    (`source_retention_days`) longer than the snapshot
    (`retention_days`);
  - an artifact that expires within 6 hours, or a snapshot whose
    `retention_days` from the capture end within 6 hours. A capture on
    `main` keeps it 89 days.
- The build carries the snapshot into the tree with
  `tools/capture/carry.cjs`, the step the capture workflow ran on its own
  upload. It refuses a runtime tree or a sealed tree that differs from
  the capture report.
- `stage` compares the release with the newest version before it (contract
  rule 7). A source file that keeps its bytes must still belong to the same
  binaries. For TinyCC, its library and the session helper, which only the
  snapshot holds, the programs count and not the snapshot: `record` checks in
  the build job that the capture holds the programs that the supplement source
  pins.
- `hosting.py` builds and checks the Pages site: `plan`, `build`,
  `check`, `consumers` and the hosting check's `sources`.
  `consumers VERSION` says whether a version may be retired: it reads
  `runtime.json` from the site and the `main` of each consumer in
  `release/consumers.json`. `plan` does the same before a deploy retires a
  version. It stops if a consumer still pins the version, or if a site
  cannot be read. A suspension never waits for this. That stop comes after
  the release is published, so run `consumers VERSION` for each version
  that a release pull request retires, before it is merged.
- `watch.py` acts on the hosting check: `gate` and `report`.

Release notes live in `release/notes/`. Placeholders such as
`{{files}}` and `{{inventory_sha256}}` are filled from the built files,
and `{{snapshot_run}}`, `{{snapshot_url}}` and `{{snapshot_sha256}}` from
`expect.snapshot`.
The notes must keep both warnings.

## Take a version down

Run `pages.yml` by hand and name the version. Only the site changes: the
release and its source stay. See that the run ends green. If it is red or
cancelled, start a new run. Then record the takedown in
`release/suspended.json` by pull request, before you merge anything else.

A takedown only takes down. It serves what the site serves at that time,
without the versions you name. A change of `hosted.json` that is merged but
not deployed yet waits for its own deploy, which asks the consumers and
checks every source file.

Pages can serve an old `status.json` for 10 to 15 minutes. So a deploy
also reads which takedowns GitHub lists for the last 30 minutes, from the
names of their runs. It looks at those, at the live site and at the head
of `main` when it plans, after the build, and right before it goes live.
It stops, red, when `main` has moved on or when it would bring a version
back. That is meant: do not run it again. A takedown goes on when `main`
moves while it runs, unless a pull request changed meanwhile what else is
to be served, or another deploy changed the site. Then it stops too: start
a new one. An old one cannot be run again. If you take a version down within
15 minutes of another deploy, look at the site afterwards: Pages may still
have told the takedown what it served before.

A new head of `main` is deployed only after its Checks and Release runs
pass. If one of them hangs or is red, a deploy that you need waits, and
nothing tries again by itself: run that one again, or fix `main`. A
takedown by hand works meanwhile.

One gap is left. A deploy that finishes its site at the very moment a
takedown starts can still cancel the takedown's waiting job. The takedown
then ends as cancelled, never green.

To bring a version back, take it out of `suspended.json` by pull request,
an hour or more after the takedown.

A version that is published but not in `hosted.json` yet has
`pending: true` in `status.json`, and the site says that it is not hosted
yet. Its state is still `retired`, because released frames know only
hosted, retired and suspended.

The hosting check asks when the last check on this repository's own `main`
was done, so a late or missing scheduled run is made up for by the next
one. A check is done when its report has ended too. It asks for a run each
hour, and GitHub starts one every 4 to 8 hours. Passing faults take a
version down only after 24 hours of failed checks of that version, one
after the other. The issue's body keeps since when, in a hidden last line.
Leave that line as it is: without it, the hours start again. They also
start again when no check ran for 12 hours. When the check closes the
issue, it removes the line. The check asks for a takedown before it writes
anything, so a fault with the issues cannot stop one after a definite
failure. When GitHub refuses a read or a write, the report tries again for
about a minute. To check again, start a new run. Do not run an old report
again. When two such issues are open, the check goes on with the oldest,
and a check that passes closes both. A suspension that is not recorded has
an issue of its own, "Record a suspension".

So has a difference between `release/off.json` and what the live site leaves
out: "An add-on is not switched as off.json says". It can come about when a
set is switched off and on again, or on and off, while the site still shows
the first state. Then no deploy follows. Run the Release run of the newest
commit on `main` again, and Pages deploys what `main` says. This check takes
nothing down. An urgent switch-off that must not wait for the weekly check
needs a look at `status.json` after its deploy.

## The reviewed capture

For v0.2.0-rc.5 the licensing review passed run 52177616998 of the
capture workflow, on `main` at commit `286d7cd`, on 2026-12-27. The owner
approves it with the release pull request, which pins it in
`release/manifest.json`:

```json
"expect": {"snapshot": {"run": 52177616998, "size": 26072178,
  "sha256": "16f931dc2f58ddaf9cec9fed43a70c07cd23f56c0ffc300ce58911c571f079aa"}}
```

Its `snapshot` artifact expires on 2027-03-26 at 22:05 UTC, so the
release must start before 2027-03-26 at 15:00 UTC. After that, or after
any change under the capture paths, capture again and review the new
snapshot.

v0.2.0-rc.4 used run 52115486926, on `main` at commit `1ec8d9c`.
v0.2.0-rc.3 used run 51187421575, on `main` at commit `2b00b49`.
v0.2.0-rc.2 used run 50853992674, on `main` at commit `e925e38`.
v0.2.0-rc.1 used run 50736230891, on `main` at commit `bcbc813`.

The tests use a fake GitHub API and a local server. They cannot prove a
real publication, attestation or Pages deploy.
