# SPDX-License-Identifier: MIT
"""Make the release's own source files, byte for byte the same on every run.

- supplement-source.tar: everything needed to rebuild TinyCC and the session
  helper and to relink TinyCC, and nothing of any course. It holds the
  pinned inputs (with the repacked TinyCC tar, never the upstream one, as
  RC.7 did), the licence and copyright texts the build produced, and this
  repository's supplement scripts. Its own SHA256SUMS lists every member.
  Ported in idea from C Foundry's experiments/rc6/static/source.py, which
  also put course files in it. This one carries none (contract section 9,
  gap 13).
- supplement-README.md: the supplement's build and relinking instructions
  as a plain file, readable without unpacking (section 2).
- runtime-linux-source.tar.gz: this repository at the release commit, from
  git archive. It is the source of the runtime modules and of the snapshot's
  capture scripts and configuration (section 2, "Snapshot").
- the supplement's notices and licence texts, added to the version folder.

Every check fails closed. Usage:
  sources.py supplement BUILD OUTPUT     BUILD is the folder build.sh wrote
  sources.py repository COMMIT OUTPUT
  sources.py notices BUILD TREE
"""
import gzip
import hashlib
import io
from pathlib import Path
import subprocess
import sys
import tarfile

import common
from common import require

SUPPLEMENT = common.ROOT/'tools'/'supplement'
SCRIPTS = ('README.md', 'BUILD-LICENSE.txt', 'build.sh', 'rebuild.sh', 'repack.py', 'session.c',
           'inputs.sha256', 'outputs.sha256', 'repacked.sha256', 'copies.txt')
# Licence and copyright texts from the build, by their path in tools/, with the name they get.
TEXTS = {
    'licences/GPL-2': 'GPL-2', 'licences/LGPL-2': 'LGPL-2', 'licences/LGPL-2.1': 'LGPL-2.1',
    'src/debian/copyright': 'TinyCC-copyright', 'musl-1.2.3/COPYRIGHT': 'musl-COPYRIGHT',
}
# Where each text goes in the version folder. components.json lists these folders.
IN_TREE = {
    'GPL-2': 'licences/supplement/GPL-2', 'LGPL-2': 'licences/supplement/LGPL-2',
    'LGPL-2.1': 'licences/supplement/LGPL-2.1', 'TinyCC-copyright': 'notices/supplement/TinyCC-copyright',
    'musl-COPYRIGHT': 'notices/supplement/musl-COPYRIGHT',
}
SUPPLEMENT_TAR = 'supplement-source.tar'
SUPPLEMENT_README = 'supplement-README.md'
REPOSITORY_TAR = 'runtime-linux-source.tar.gz'


def pins(name, folder=None):
    folder = folder or SUPPLEMENT
    return {path: pin for path, pin in common.read_sums((folder/name).read_text()).items()}


def checked(path, pin, what):
    require(path.is_file() and not path.is_symlink(), 'Missing ' + what)
    require(common.sha256_file(path) == pin, what + ' differs from its pin')
    return path.read_bytes()


def write_tar(members, out):
    """A plain USTAR tar of name -> bytes, sorted, with fixed owner, mode and time."""
    with tarfile.open(out, 'x', format=tarfile.USTAR_FORMAT) as archive:
        for name in sorted(members, key=common.by_parts):
            item = tarfile.TarInfo(name)
            item.size = len(members[name])
            item.mode = 0o755 if name.endswith('.sh') else 0o644
            item.mtime = 0
            item.uid = item.gid = 0
            item.uname = item.gname = ''
            archive.addfile(item, io.BytesIO(members[name]))


def supplement_members(build, folder=None):
    """The files of supplement-source.tar, checked against the pins in tools/supplement."""
    folder = folder or SUPPLEMENT
    build = Path(build)
    files = {}
    for name, pin in pins('repacked.sha256', folder).items():
        # The repacked TinyCC tar is made by rebuild.sh in tools/. The rest are downloads.
        where = build/'tools'/name if name == 'tinycc-native.tar.bz2' else build/'inputs'/name
        files['inputs/' + name] = checked(where, pin, 'input ' + name)
    outputs = pins('outputs.sha256', folder)
    for path, name in TEXTS.items():
        require(path in outputs, 'No pin for ' + path)
        files['licences/' + name] = checked(build/'tools'/path, outputs[path], path)
    for name in SCRIPTS:
        files['scripts/' + name] = (folder/name).read_bytes()
    listing = ''.join(f'{hashlib.sha256(data).hexdigest()}  {name}\n'
                      for name, data in sorted(files.items(), key=lambda kv: common.by_parts(kv[0])))
    files['SHA256SUMS'] = listing.encode()
    return {'supplement/' + name: data for name, data in files.items()}


def supplement(build, output, folder=None):
    """Write supplement-source.tar and supplement-README.md into output."""
    folder = folder or SUPPLEMENT
    output = Path(output)
    output.mkdir(parents=True, exist_ok=True)
    write_tar(supplement_members(build, folder), output/SUPPLEMENT_TAR)
    (output/SUPPLEMENT_README).write_bytes((folder/'README.md').read_bytes())
    return {name: common.sha256_file(output/name) for name in (SUPPLEMENT_TAR, SUPPLEMENT_README)}


def repository(commit, output, root=common.ROOT):
    """git archive of this repository at commit, gzip with no name or time."""
    require(isinstance(commit, str) and common.COMMIT.fullmatch(commit), 'Unexpected commit')
    data = subprocess.run(['git', '-C', str(root), 'archive', '--format=tar',
                           '--prefix=runtime-linux-' + commit + '/', commit],
                          check=True, capture_output=True).stdout
    require(data, 'Empty archive')
    output = Path(output)
    output.mkdir(parents=True, exist_ok=True)
    target = output/REPOSITORY_TAR
    with open(target, 'xb') as raw, gzip.GzipFile(filename='', mode='wb', fileobj=raw, mtime=0, compresslevel=9) as out:
        out.write(data)
    return common.sha256_file(target)


def notices(build, tree, folder=None):
    """Add the supplement's notices and licence texts to the version folder. They must not exist yet."""
    build, tree = Path(build), Path(tree)
    outputs = pins('outputs.sha256', folder)
    added = {}
    for path, name in TEXTS.items():
        data = checked(build/'tools'/path, outputs[path], path)
        target = tree/IN_TREE[name]
        require(not target.exists(), 'Already in the tree: ' + IN_TREE[name])
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        added[IN_TREE[name]] = hashlib.sha256(data).hexdigest()
    return added


if __name__ == '__main__':
    args = sys.argv[1:]
    if len(args) == 3 and args[0] == 'supplement':
        print(supplement(args[1], args[2]))
    elif len(args) == 3 and args[0] == 'repository':
        print(repository(args[1], args[2]))
    elif len(args) == 3 and args[0] == 'notices':
        print(notices(args[1], args[2]))
    else:
        sys.exit(__doc__)
