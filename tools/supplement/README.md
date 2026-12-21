# TinyCC and session helper supplement

RC.7 and RC.8 added two tools to the RC.4 guest: a TinyCC compiler and a
small session helper. Both link musl statically. This runtime also ships
TinyCC's own headers and its runtime helper library `libtcc1.a`, as the
owner decided on 2026-12-20. This folder rebuilds all of them from
pinned inputs. It does not put them in a guest.
[tools/capture](../capture/README.md) does that when it captures the
snapshot.

## Where the files come from

`copies.txt` names the repository, commit and path of every copied file.
CI compares each copy with its source. Do not edit a copy here. Change it
at its source first, then move the pin.

- `rebuild.sh`, `repack.py`, `inputs.sha256` and `repacked.sha256` are
  C Foundry's `experiments/rc6/static/` files.
- `BUILD-LICENSE.txt` is C Foundry's MIT grant for its build scripts. It
  covers copies of `rebuild.sh` and `repack.py`, so it travels with them.
- `session.c` is shared's `platform/experiments/rc5-profile/session.c`,
  under shared's MIT licence.

`GCC-exception-3.1.txt` is `COPYING.RUNTIME` from the GCC 14.2.0
source, byte for byte: the full text of the GCC Runtime Library
Exception 3.1. The notice gives its SHA-256, and a test checks it.

These files are this repository's own:

- `build.sh` is ported from shared's `platform/release/build.sh`. It
  downloads the four inputs from Debian, checks each size and SHA-256,
  and runs `rebuild.sh` offline in the Debian image RC.7 was built with.
  In the same container, still offline, it then builds `libtcc1.a` with
  the TinyCC just built, from the same source, with that source's
  `lib/Makefile` (`make -C lib ../libtcc1.a`). `rebuild.sh` is a copy,
  so this step is in `build.sh`.
- `GCC-RUNTIME-NOTICE.txt` is the notice for the GCC start-up code in
  the static tools, and `linkcheck.py` keeps it true. See
  [GCC start-up code](#gcc-start-up-code).
- `outputs.sha256` pins what the rebuild must produce. The `session` and
  `src/tcc` digests are the ones RC.7's capture checked, in shared's
  `platform/experiments/rc6/fixture.cjs` and C Foundry's
  `experiments/rc6/compiler.cjs`. The notice and licence digests are
  those of the RC.7 source supplement. `src/libtcc1.a` and the seven
  headers in `src/include/` are new in this runtime. The headers are
  files of the pinned source as they are. `libtcc1.a` holds
  `libtcc1.o`, `alloca86_64.o`, `alloca86_64-bt.o`, `va_list.o` and
  `dsohandle.o`. TinyCC's archiver writes no dates, so the build is
  repeatable.

## Source file

`source.py` writes the supplement's source file, `supplement-source.tar`,
from the folder `build.sh` wrote: the four pinned inputs (with the
repacked TinyCC tar), the licence and copyright texts, the GCC notice and
exception text, and this folder's scripts, with a `SHA256SUMS` of every
member. It checks each member
against its pin, and the whole tar against `source.sha256`. The tar is
the same bytes on every run. A change to a file it carries changes the
tar, so that change must also set the new pin. The
[Snapshot capture](../../.github/workflows/capture.yml) workflow uploads
the tar beside each snapshot, and a release carries it. A copy of this
README travels beside it as `supplement-README.md`, so the two sections
below are the steps for anyone who has only the tar.

## Rebuild from this file

`supplement-source.tar` is enough to rebuild every tool the runtime puts
in the guest, offline, given Docker. `scripts/build.sh` is for this
repository: it downloads the inputs, which the tar already holds.

1. Unpack the tar into an empty folder and check it:

   ```sh
   mkdir work && tar -xf supplement-source.tar -C work && cd work/supplement
   sha256sum --strict -c SHA256SUMS
   ```

2. Build the image the tools were built with. This is the only step that
   needs the network. It fetches the pinned Debian image and Debian 13's
   GCC 14.2.0-19:

   ```sh
   docker build -t runtime-linux-supplement - <<'DOCKER'
   FROM debian@sha256:110eb7328fd5fe79e6ffe98b9049db1d444f645f6978f5b3575aefdf998d4dea
   RUN apt-get update -qq && apt-get install --no-install-recommends -qy gcc-14=14.2.0-19 gcc libc6-dev make patch python3 bzip2 xz-utils
   DOCKER
   ```

3. Rebuild musl, TinyCC, `libtcc1.a` and the session helper offline, and
   compare them with their pins:

   ```sh
   docker run --rm --network none --user "$(id -u):$(id -g)" -e HOME=/tmp \
     -v "$PWD:/w" -w /w runtime-linux-supplement bash -euc '
       bash scripts/rebuild.sh "$PWD/inputs" "$PWD/out" "$PWD/scripts/session.c"
       (cd out/src && LC_ALL=C SOURCE_DATE_EPOCH=0 make -C lib ../libtcc1.a)
       grep -v "  licences/" scripts/outputs.sha256 | (cd out && sha256sum --strict -c -)'
   ```

   `rebuild.sh` checks the inputs against `scripts/repacked.sha256`,
   builds musl 1.2.3, links the session helper, applies Debian's patches
   with zero fuzz, builds TinyCC, and relinks it to show that relinking
   gives the same compiler. The second line builds `libtcc1.a` with that
   TinyCC from the same source. The last line checks `out/session`,
   `out/src/tcc`, `out/src/libtcc1.a` and the seven headers in
   `out/src/include/` against the digests in `scripts/outputs.sha256`.
   The licence texts it skips are in `licences/`.

In the guest, the runtime has TinyCC at `/tmp/tiny/tcc`, `libtcc1.a` at
`/tmp/tiny/libtcc1.a`, the headers in `/tmp/tiny/include/` and the
session helper at `/tmp/session`.

## Relink TinyCC

TinyCC is under the LGPL and is linked statically with musl, so each
release carries what you need to relink it with a changed library. After
step 3 above:

1. Open a shell in the same image, in the same folder, and put the musl
   that step 3 built first on the path:

   ```sh
   docker run --rm -it --network none --user "$(id -u):$(id -g)" -e HOME=/tmp \
     -v "$PWD:/w" -w /w runtime-linux-supplement bash
   export PATH="$PWD/out/musl/bin:$PATH"
   cd out/src
   ```

2. Change the library sources, then run `make libtcc.a`.
3. Link the compiler again with the changed library:

   ```sh
   ./cc-static -o tcc tcc.o libtcc.a -lm -lpthread -ldl -s
   ```

4. To change `libtcc1.a`, change the files in `lib/` and run
   `make -C lib ../libtcc1.a` again.

`rebuild.sh` runs step 3 with the unchanged library and checks that the
result is the same compiler. To use your compiler in the runtime, copy it
into the guest in place of `/tmp/tiny/tcc`, and your `libtcc1.a` in place
of `/tmp/tiny/libtcc1.a`. You may also reverse engineer the combined work
to debug your changes, as the LGPL allows.

## Rebuild

On Linux with Docker and Python 3:

```sh
bash tools/supplement/build.sh "$PWD/.work/supplement"
```

The output folder must not exist. `build.sh` fails if an input or output
differs from its pin. `rebuild.sh` itself checks the inputs, applies
Debian's patches with zero fuzz, links both tools statically with musl,
and relinks `tcc.o` with `libtcc.a` to show that relinking gives the same
compiler.

## Licences

TinyCC's headers fall under Debian's `Files: *` stanza, LGPL-2.1+,
except `include/varargs.h`, which is public domain. In `libtcc1.a`,
`libtcc1.o` is built from `lib/libtcc1.c`, which Debian lists as GPL-2+.
Its header adds the runtime exception: "In addition to the permissions
in the GNU General Public License, the Free Software Foundation gives
you unlimited permission to link the compiled version of this file into
combinations with other programs, and to distribute those combinations
without any restriction coming from the use of this file." The other
members come from files without a licence header, under `Files: *`,
LGPL-2.1+. A program that TinyCC links with `libtcc1.a` gets copies of
these members. The licensing review must confirm this reading.

TinyCC is LGPL-2.1. musl is MIT. The session helper is MIT. The Debian
copyright file for TinyCC, musl's COPYRIGHT and the GPL-2, LGPL-2 and
LGPL-2.1 texts come out of the build and are pinned in `outputs.sha256`.
They must ship with any release that carries these tools, and so must
`GCC-RUNTIME-NOTICE.txt` and `GCC-exception-3.1.txt`. The tar carries
all of them under `licences/`. `repack.py`
leaves out one unused test, `tests/tests2/46_grep.c` and its expected
output. C Foundry's `experiments/rc6/static/README.md` explains why.

### GCC start-up code

GCC 14 linked the static `tcc` and `session` with musl. From GCC, only
two start-up objects are linked into each: `crtbeginS.o` and
`crtendS.o`, from GCC's `libgcc/crtstuff.c`, in Debian's
`libgcc-14-dev` 14.2.0-19. GCC's `libgcc.a` and `libgcc_eh.a` are
searched, but no member of either is linked in. musl supplies the rest
of the start-up code and the C library.

The owner decided on 2026-12-21 to rely on the GCC Runtime Library
Exception 3.1 for these two objects, and not to ship GCC's source.
`GCC-RUNTIME-NOTICE.txt` records this. It names the toolchain, says what
is linked in, quotes the exception, and says where that GCC source is
published: the Debian source package `gcc-14` 14.2.0-19.

`build.sh` keeps the notice true. It checks that `gcc-14` and
`libgcc-14-dev` are 14.2.0-19 and `binutils` is 2.44-3, and that
`crtbeginS.o` and `crtendS.o` have the SHA-256 the notice gives, read
from the notice. It relinks both tools with a link map, checks that the
results are the shipped bytes, and runs `linkcheck.py` on the maps. The
build fails on any difference, and if any other GCC file, any member of
a GCC archive, or any other file under `/usr/` is linked in. If that ever
happens, the notice and this decision must be looked at again before the
pins move.
