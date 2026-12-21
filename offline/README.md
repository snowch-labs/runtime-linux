# Offline files

The runtime saves itself for offline use (runtime release contract,
section 3, "Offline copies": option C, with the offline archive as a plain
link). These files do that. They are this repository's own, under the MIT
licence in `LICENSE`. None is copied from another repository, so
`copies.txt` has no row for them.

| File | Served as | What it does |
| --- | --- | --- |
| `sw.js` | `sw.js`, copied | The runtime's service worker. Its scope is the version folder. It answers a request from the saved copy when the copy has the file, and sends the rest to the network. It never saves anything, and never sees `status.json`, which is outside its scope. |
| `frame.html` | `frame.html`, filled in | The page a course loads in a same-origin frame to start the runtime. It shows the runtime name and version and a link to the notices page as static HTML. Beside its save button it offers the source files, with size and SHA-256, the offline archive, the release page and the reporting route as plain links. |
| `frame.mjs` | `frame.mjs`, copied | The frame's module. It registers the worker, saves and checks the copy, reads `status.json`, starts the runtime and runs commands for the course. |
| none | `offline-manifest.json` | Written by `tools/release/offline_files.py`: path, size and SHA-256 of every file in the version folder except itself. |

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

## The save

- It starts only on the learner's request: the frame's button, or a
  `save` command sent while the course page has a fresh user action, as
  `navigator.userActivation` reports it. Where a browser does not report
  it, the course shows the frame's button.
- It first reads `../status.json` from the network, and refuses unless
  this version is hosted and not withdrawn. So a repair or an update never
  fetches a retired or suspended version.
- It asks for persistent storage, and goes on whatever the answer.
- It stores the manifest, then every file it lists in one cache for the
  version folder. Each file is fetched with `cache: 'no-store'` and the
  `x-runtime-save` header, which the worker leaves to the network. Its
  decoded bytes must have the listed size and SHA-256. Content-Length is
  never used.
- It retries a 503 or a network error, up to 6 tries, and waits at least
  5 seconds on a 429, longer if `Retry-After` says so.
- A file already saved is kept if it still verifies, so a repair fetches
  only missing or damaged files.
- No source file is saved. A page cannot read release files.

## The start

`start` launches the runtime in the frame, so the worker sees every
request. Without a saved copy it starts from the network. With one, and
online, it first reads `status.json`:

- withdrawn for a rights reason: it refuses, with the notice;
- suspended, or retired for another reason: it starts, and returns the
  reason, any correction notice and corrected source link, and the update
  offer, for the course to show;
- retired because a newer version replaced it: it starts, and returns the
  update offer;
- unreadable, as when offline: it starts.

These checks only decide what the project's own page starts. They never
delete or change saved files. Removal is only on the learner's request.
Before a start the frame checks that every file is present. `save` and
`verify` check the bytes.

## Commands

A course page on the same origin sends `{type: 'connect'}` with a
`MessagePort` to the frame window. Then each message `{id, cmd, args}`
gets `{id, ok: true, result}`, or `{id, ok: false, code, error}`, and a
save sends `{id, progress: [done, total]}` as it goes.

| Command | Result |
| --- | --- |
| `hello` | runtime, version, address, and `saved`: `none`, `partial` or `complete` |
| `status` | this version's row of `status.json`, or `reachable: false` |
| `save` | counts of reused, fetched and replaced files, `complete`, errors |
| `verify` | every saved file read back and checked |
| `remove` | deletes this version's saved copy, on the learner's request |
| `start` | `restored`, `saved`, and what `status.json` said |
| `run` | `{script, input}` run in the guest: `status`, `out`, `err` |
| `stop` | stops the runtime |
| `estimate` | storage usage, quota and whether it is persistent |

## Checks

```sh
node --test 'offline/*.test.mjs'
CHROMIUM=$(command -v google-chrome) node offline/check.cjs OUT/site v0.2.0-rc.1
```

`check.cjs` needs a `make.py` output and Playwright from `tools/capture`
(`npm ci` there). It saves through the button, refuses every request,
reloads, and starts the runtime and runs GCC from the saved copy.
