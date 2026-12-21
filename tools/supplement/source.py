# SPDX-License-Identifier: MIT
"""Make the supplement's source file, supplement-source.tar, and check it against its pin.

The file holds everything needed to rebuild TinyCC, its helper library and
the session helper, and to relink TinyCC, and nothing of any course: the
pinned inputs (with the repacked TinyCC tar, as RC.7 did), the licence and
copyright texts the build produced, the GCC start-up code notice and the
GCC Runtime Library Exception text, and this folder's scripts. The
README's "Rebuild from this file" and "Relink TinyCC" sections give the
steps from the tar alone, in the pinned image. Its own SHA256SUMS lists
every member. The tar is the same bytes on every run, so
source.sha256 pins it. A change to any file in SCRIPTS or NOTICES changes the tar and
needs a new pin in the same change.

The layout is the one tools/release/sources.py on the release branch writes.
The capture workflow uploads this file beside the snapshot, so the source of
a capture can be had from the same run before any release exists.

Usage: python3 -B tools/supplement/source.py BUILD OUTPUT
  BUILD   the folder build.sh wrote, with inputs/ and tools/
  OUTPUT  a folder for supplement-source.tar and supplement-README.md
Prints a JSON report. Fails closed.
"""
import hashlib
import io
import json
from pathlib import Path
import re
import sys
import tarfile

HERE = Path(__file__).resolve().parent
SCRIPTS = ('README.md', 'BUILD-LICENSE.txt', 'build.sh', 'rebuild.sh', 'repack.py', 'session.c',
           'inputs.sha256', 'outputs.sha256', 'repacked.sha256', 'copies.txt', 'linkcheck.py')
# Notices kept in this folder, with the same name under licences/: the GCC
# start-up code notice and the GCC Runtime Library Exception it relies on.
NOTICES = ('GCC-RUNTIME-NOTICE.txt', 'GCC-exception-3.1.txt')
# Licence and copyright texts from the build, by their path in tools/, with the name they get.
TEXTS = {
    'licences/GPL-2': 'GPL-2', 'licences/LGPL-2': 'LGPL-2', 'licences/LGPL-2.1': 'LGPL-2.1',
    'src/debian/copyright': 'TinyCC-copyright', 'musl-1.2.3/COPYRIGHT': 'musl-COPYRIGHT',
}
TAR = 'supplement-source.tar'
README = 'supplement-README.md'
PIN = 'source.sha256'


def require(condition, message):
    if not condition:
        raise ValueError(message)


def by_parts(name):
    return name.split('/')


def sha(data):
    return hashlib.sha256(data).hexdigest()


def pins(name, folder=HERE):
    rows = {}
    for line in (folder/name).read_text().splitlines():
        found = re.fullmatch('([0-9a-f]{64})  ([A-Za-z0-9._+/-]+)', line)
        require(found and found[2] not in rows and '..' not in found[2].split('/'), 'Malformed row in ' + name)
        rows[found[2]] = found[1]
    return rows


def checked(path, pin, what):
    require(path.is_file() and not path.is_symlink(), 'Missing ' + what)
    data = path.read_bytes()
    require(sha(data) == pin, what + ' differs from its pin')
    return data


def members(build, folder=HERE):
    """The files of supplement-source.tar, each checked against its pin."""
    build = Path(build)
    files = {}
    for name, pin in pins('repacked.sha256', folder).items():
        # rebuild.sh makes the repacked TinyCC tar in tools/. The rest are downloads.
        where = build/'tools'/name if name == 'tinycc-native.tar.bz2' else build/'inputs'/name
        files['inputs/' + name] = checked(where, pin, 'input ' + name)
    outputs = pins('outputs.sha256', folder)
    for path, name in TEXTS.items():
        require(path in outputs, 'No pin for ' + path)
        files['licences/' + name] = checked(build/'tools'/path, outputs[path], path)
    for name in NOTICES:
        files['licences/' + name] = (folder/name).read_bytes()
    for name in SCRIPTS:
        files['scripts/' + name] = (folder/name).read_bytes()
    listing = ''.join(f'{sha(data)}  {name}\n' for name, data in sorted(files.items(), key=lambda kv: by_parts(kv[0])))
    files['SHA256SUMS'] = listing.encode()
    return {'supplement/' + name: data for name, data in files.items()}


def tar_bytes(files):
    """A plain USTAR tar of name -> bytes, sorted, with fixed owner, mode and time."""
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode='w', format=tarfile.USTAR_FORMAT) as archive:
        for name in sorted(files, key=by_parts):
            item = tarfile.TarInfo(name)
            item.size = len(files[name])
            item.mode = 0o755 if name.endswith('.sh') else 0o644
            item.mtime = 0
            item.uid = item.gid = 0
            item.uname = item.gname = ''
            archive.addfile(item, io.BytesIO(files[name]))
    return out.getvalue()


def make(build, output, folder=HERE, pin=None):
    """Write the tar and the README into output. Fail unless the tar matches its pin."""
    data = tar_bytes(members(build, folder))
    expected = pin if pin is not None else pins(PIN, folder).get(TAR)
    require(sha(data) == expected, f'{TAR} differs from its pin: {sha(data)}')
    output = Path(output)
    output.mkdir(parents=True, exist_ok=True)
    (output/TAR).write_bytes(data)
    (output/README).write_bytes((folder/'README.md').read_bytes())
    return {TAR: {'bytes': len(data), 'sha256': sha(data)},
            README: {'bytes': (output/README).stat().st_size, 'sha256': sha((output/README).read_bytes())}}


if __name__ == '__main__':
    args = sys.argv[1:]
    require(len(args) == 2, 'Usage: source.py BUILD OUTPUT')
    print(json.dumps(make(*args), indent=1))
