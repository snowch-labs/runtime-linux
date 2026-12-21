# SPDX-License-Identifier: MIT
"""Make the release's own source files, byte for byte the same on every run.

- supplement-source.tar and supplement-README.md, made by
  tools/supplement/source.py, the same bytes the capture run uploads beside
  the snapshot and checked against tools/supplement/source.sha256. The tar
  holds everything needed to rebuild TinyCC, libtcc1.a and the session
  helper and to relink TinyCC, and nothing of any course: the pinned inputs,
  the licence and copyright texts, the GCC start-up code notice and the
  GCC Runtime Library Exception, and the supplement scripts.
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
import importlib.util
from pathlib import Path
import subprocess
import sys

import common
from common import require

SUPPLEMENT = common.ROOT/'tools'/'supplement'


def _load_source():
    """tools/supplement/source.py, which makes the supplement source file."""
    spec = importlib.util.spec_from_file_location('supplement_source', SUPPLEMENT/'source.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


SOURCE = _load_source()
TEXTS = SOURCE.TEXTS
# Where each text goes in the version folder. components.json lists these
# folders. The licence and copyright texts come from the build, the two GCC
# texts from tools/supplement; all of them are also in supplement-source.tar.
IN_TREE = {
    'GPL-2': 'licences/supplement/GPL-2', 'LGPL-2': 'licences/supplement/LGPL-2',
    'LGPL-2.1': 'licences/supplement/LGPL-2.1', 'TinyCC-copyright': 'notices/supplement/TinyCC-copyright',
    'musl-COPYRIGHT': 'notices/supplement/musl-COPYRIGHT',
    'GCC-RUNTIME-NOTICE.txt': 'notices/supplement/GCC-RUNTIME-NOTICE.txt',
    'GCC-exception-3.1.txt': 'notices/supplement/GCC-exception-3.1.txt',
}
SUPPLEMENT_TAR = SOURCE.TAR
SUPPLEMENT_README = SOURCE.README
REPOSITORY_TAR = 'runtime-linux-source.tar.gz'


def pins(name, folder=None):
    folder = folder or SUPPLEMENT
    return {path: pin for path, pin in common.read_sums((folder/name).read_text()).items()}


def checked(path, pin, what):
    require(path.is_file() and not path.is_symlink(), 'Missing ' + what)
    require(common.sha256_file(path) == pin, what + ' differs from its pin')
    return path.read_bytes()


def supplement(build, output, folder=None):
    """Write supplement-source.tar and supplement-README.md into output with
    tools/supplement/source.py. It fails unless the tar matches the pin in
    the folder's source.sha256."""
    folder = Path(folder or SUPPLEMENT)
    SOURCE.make(build, output, folder)
    output = Path(output)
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
    folder = Path(folder or SUPPLEMENT)
    build, tree = Path(build), Path(tree)
    outputs = pins('outputs.sha256', folder)
    texts = {name: checked(build/'tools'/path, outputs[path], path) for path, name in TEXTS.items()}
    for name in SOURCE.NOTICES:
        texts[name] = (folder/name).read_bytes()
    require(set(texts) == set(IN_TREE), 'The supplement texts differ from IN_TREE')
    added = {}
    for name, data in texts.items():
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
