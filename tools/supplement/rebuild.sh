#!/usr/bin/env bash
# Standalone rebuild using the four authenticated inputs and shared session.c.
set -euo pipefail
umask 077
export LC_ALL=C
export SOURCE_DATE_EPOCH=0
here=$(cd "$(dirname "$0")" && pwd)
inputs=${1:?source inputs}
out=${2:?new absolute output directory}
helper=${3:?absolute session.c path}
[[ $out == /* && $helper == /* && $inputs == /* ]]
mkdir "$out"
cd "$out"
orig=tcc_0.9.27+git20200814.62c30a4a.orig.tar.bz2
if [[ -f "$inputs/tinycc-native.tar.bz2" ]]; then
  (cd "$inputs"; sha256sum --strict -c "$here/repacked.sha256")
  cp "$inputs/tinycc-native.tar.bz2" .
else
  (cd "$inputs"; sha256sum --strict -c "$here/inputs.sha256")
  python3 "$here/repack.py" "$inputs/$orig" tinycc-native.tar.bz2
fi
grep '  tinycc-native.tar.bz2$' "$here/repacked.sha256" | sha256sum --strict -c -
tar xzf "$inputs/musl.tar.gz"
(cd musl-1.2.3
 ./configure --prefix="$out/musl" --disable-shared
 make -j4
 make install)
export PATH="$out/musl/bin:$PATH"
musl-gcc -static -Wall -Wextra -Werror -Os -s -Wl,--build-id=none "$helper" -o session
# The original descriptor records provenance. The filtered tar has a separate pin.
mkdir src
cd src
tar xjf ../tinycc-native.tar.bz2
tar xJf "$inputs/tcc_0.9.27+git20200814.62c30a4a-1.debian.tar.xz"
while IFS= read -r file; do patch --fuzz=0 -p1 < "debian/patches/$file"; done < debian/patches/series
test ! -e tests/tests2/46_grep.c
printf '%s\n' '#!/bin/sh' 'exec musl-gcc -static "$@"' >cc-static
chmod 700 cc-static
./configure --prefix=/usr --cpu=x86_64 --triplet=x86_64-linux-gnu --cc=./cc-static
make -j4 tcc
# Check the documented relink operation independently of the make target.
./cc-static -o ../relinked tcc.o libtcc.a -lm -lpthread -ldl -s
cmp tcc ../relinked
cd ..
sha256sum session src/tcc
