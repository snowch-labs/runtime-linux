#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Rebuild the TinyCC compiler, its runtime helper library and the session
# helper from pinned inputs and compare them with their pins. TinyCC and the
# helper have the digests RC.7 used. Ported from shared's
# platform/release/build.sh at e1382c1: the input downloads, the pinned
# Debian image and the offline rebuild. The capture is left out.
# Needs Docker, network access to deb.debian.org and Docker Hub, and Python 3.
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd)
out=${1:?new absolute output directory}
[[ $out == /* && ! -e $out ]]
mkdir "$out" "$out/inputs"
# Debian's pool holds all four inputs. Sizes are from the signed descriptor
# and the RC.7 supplement. fetch.py checks size and SHA-256 and fails closed.
while read -r pin name; do
  case "$name" in
    musl.tar.gz) file=m/musl/musl_1.2.3.orig.tar.gz size=1058642 ;;
    tcc.dsc) file=t/tcc/tcc_0.9.27+git20200814.62c30a4a-1.dsc size=2274 ;;
    tcc_0.9.27+git20200814.62c30a4a.orig.tar.bz2) file=t/tcc/$name size=708943 ;;
    tcc_0.9.27+git20200814.62c30a4a-1.debian.tar.xz) file=t/tcc/$name size=15044 ;;
    *) echo "Unexpected input $name" >&2; exit 1 ;;
  esac
  python3 -B "$here/../base/fetch.py" "https://deb.debian.org/debian/pool/main/$file" \
    "$size" "$pin" "$out/inputs/$name"
done < "$here/inputs.sha256"
# The image and compiler RC.7 was built with. Compile offline.
docker build -q -t runtime-linux-supplement - <<'DOCKER'
FROM debian@sha256:110eb7328fd5fe79e6ffe98b9049db1d444f645f6978f5b3575aefdf998d4dea
RUN apt-get update -qq && apt-get install --no-install-recommends -qy gcc-14=14.2.0-19 gcc libc6-dev make patch python3 bzip2 xz-utils
DOCKER
docker run --rm --network none --user "$(id -u):$(id -g)" \
  -v "$here:$here:ro" -v "$out:$out" -w "$out" -e HOME=/tmp -e here="$here" -e out="$out" \
  runtime-linux-supplement bash -euc '
    umask 077
    gcc --version | head -1
    if ! bash "$here/rebuild.sh" "$out/inputs" "$out/tools" "$here/session.c" >"$out/rebuild.log" 2>&1; then
      tail -40 "$out/rebuild.log" >&2
      exit 1
    fi
    tail -2 "$out/rebuild.log"
    # The TinyCC runtime helper library libtcc1.a, built by the TinyCC just
    # built, from the same source, with the lib/Makefile of that source.
    # rebuild.sh is a copy, so this step lives here. The TinyCC headers are
    # already in src/include, from the source.
    if ! (cd "$out/tools/src" && LC_ALL=C SOURCE_DATE_EPOCH=0 make -C lib ../libtcc1.a) \
        >>"$out/rebuild.log" 2>&1; then
      tail -40 "$out/rebuild.log" >&2
      exit 1
    fi
    (cd "$out/tools" && sha256sum src/libtcc1.a src/include/*.h)
    # GCC-RUNTIME-NOTICE.txt names this GCC and says that only its start-up
    # objects crtbeginS.o and crtendS.o are linked into tcc and session, and
    # no member of libgcc.a or libgcc_eh.a. Check the package versions and
    # the SHA-256 of both objects against the notice, relink both tools with a
    # link map, check that the results are the shipped bytes, and check the
    # maps with linkcheck.py. Any difference fails the build.
    for package in gcc-14 libgcc-14-dev; do
      test "$(dpkg-query -W -f="\${Version}" "$package")" = 14.2.0-19
    done
    test "$(dpkg-query -W -f="\${Version}" binutils)" = 2.44-3
    dpkg-query -W -f="\${Package} \${Version}\n" gcc-14 libgcc-14-dev binutils
    gccdir=$(dirname "$(gcc -print-libgcc-file-name)")
    maps=$(mktemp -d)
    grep -E "^  [0-9a-f]{64}  crt(begin|end)S\.o$" "$here/GCC-RUNTIME-NOTICE.txt" | sed "s/^  //" >"$maps/crt.sha256"
    test "$(wc -l <"$maps/crt.sha256")" = 2
    (cd "$gccdir" && sha256sum --strict -c "$maps/crt.sha256")
    (export PATH="$out/tools/musl/bin:$PATH"
     musl-gcc -static -Wall -Wextra -Werror -Os -s -Wl,--build-id=none "$here/session.c" \
       -o "$maps/session" -Wl,-Map="$maps/session.map"
     cd "$out/tools/src"
     ./cc-static -o "$maps/tcc" tcc.o libtcc.a -lm -lpthread -ldl -s -Wl,-Map="$maps/tcc.map")
    cmp "$maps/session" "$out/tools/session"
    cmp "$maps/tcc" "$out/tools/src/tcc"
    python3 -I -B "$here/linkcheck.py" "$gccdir" "$maps/session.map" "$maps/tcc.map"
    # The licence texts that travel with the supplement, from the same image.
    mkdir "$out/tools/licences"
    cp /usr/share/common-licenses/GPL-2 /usr/share/common-licenses/LGPL-2 \
      /usr/share/common-licenses/LGPL-2.1 "$out/tools/licences/"
  '
(cd "$out/tools" && sha256sum --strict -c "$here/outputs.sha256")
