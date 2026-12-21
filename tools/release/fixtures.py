# SPDX-License-Identifier: MIT
"""Small fixtures for the release tool tests: a sealed tree, a supplement build, a policy and a site."""
import hashlib
import json
from pathlib import Path

import common

VERSION = 'v0.2.0-rc.1'
COMMIT = '1' * 40
SITE = {'runtime': 'runtime-linux', 'repository': 'snowch-labs/runtime-linux',
        'origin': 'https://snowch-labs.github.io/', 'folder': 'runtime-linux/',
        'report': 'https://example.invalid/report'}
RC4_INDEX = b'<!doctype html><title>RC.4</title>'
BASE_SOURCE = b'base source bytes\n' * 10
STATE = b'\x1f\x8b snapshot bytes'

POLICY = {
    'about': 'test',
    'notices': ['index.html', 'SHA256SUMS', 'LICENSE', 'licences/**', 'notices/**'],
    'sources': {
        'complete-corresponding-source.tar.gz': {
            'title': 'Base', 'carried': {'from': 'test', 'size': len(BASE_SOURCE),
                                         'sha256': hashlib.sha256(BASE_SOURCE).hexdigest()}},
        'supplement-source.tar': {'title': 'Supplement', 'requires': 'complete-corresponding-source.tar.gz'},
        'supplement-README.md': {'title': 'Supplement steps', 'requires': 'complete-corresponding-source.tar.gz'},
        'runtime-linux-source.tar.gz': {'title': 'Repository'},
    },
    'components': [
        {'name': 'linux', 'title': 'Kernel <b>', 'statement': 'One patch & more', 'licences': ['GPL-2.0-only'],
         'files': ['linux.bin'], 'notices': ['licences/notices/linux'],
         'source': ['complete-corresponding-source.tar.gz']},
        {'name': 'guest', 'title': 'Guest', 'licences': ['GPL-2.0-only', 'MIT'],
         'files': ['base/*.bin', 'base.json'], 'optional': ['c-dev/*.bin', 'c-dev.json', 'packs/*.gz'],
         'notices': ['licences/notices/*'],
         'source': ['complete-corresponding-source.tar.gz']},
        {'name': 'modules', 'title': 'Modules', 'licences': ['MIT'],
         'files': ['loader.mjs', 'runtime.mjs', 'profile-data.mjs'], 'optional': ['sw.js', 'frame.html', 'frame.mjs', 'offline-manifest.json'],
         'notices': ['LICENSE'], 'source': ['runtime-linux-source.tar.gz']},
        {'name': 'supplement', 'title': 'TinyCC', 'requires_base': True, 'licences': ['LGPL-2.1-or-later'],
         'files': ['prepared.gz'], 'notices': ['licences/supplement/*', 'notices/supplement/*'],
         'source': ['supplement-source.tar', 'supplement-README.md']},
        {'name': 'snapshot', 'title': 'Snapshot', 'includes': ['linux', 'guest', 'supplement'], 'licences': [],
         'files': ['prepared.gz'], 'notices': [], 'source': ['runtime-linux-source.tar.gz']},
    ],
}
TEXTS = {'GPL-2.0-only': 'licences/common-licenses/GPL-2', 'MIT': 'LICENSE',
         'LGPL-2.1-or-later': 'licences/supplement/LGPL-2.1'}

# A disk of four blocks: core 0 and 3, an add-on with 1, other with 2.
BLOCKS = [b'block %d' % i for i in range(4)]
CDEV = json.dumps({'chunk': 8, 'c-dev': {'size': 32, 'parts': [hashlib.sha256(b).hexdigest() for b in BLOCKS]}},
                  sort_keys=True).encode()
SETS = {'about': 'test', 'disk': 'c-dev', 'profile': {'path': 'c-dev.json', 'sha256': hashlib.sha256(CDEV).hexdigest()},
        'blocks': 4, 'sets': {'core': {'title': 'Core', 'blocks': '0,3'}, 'gdb': {'title': 'GDB', 'blocks': '1'},
                              'other': {'title': 'Other', 'blocks': '2'}}}

# Supplement build outputs: path in BUILD -> bytes.
BUILD = {
    'inputs/musl.tar.gz': b'musl', 'inputs/tcc.dsc': b'dsc', 'inputs/debian.tar.xz': b'debian',
    'tools/tinycc-native.tar.bz2': b'repacked', 'tools/licences/GPL-2': b'gpl2',
    'tools/licences/LGPL-2': b'lgpl2', 'tools/licences/LGPL-2.1': b'lgpl21',
    'tools/src/debian/copyright': b'tcc copyright', 'tools/musl-1.2.3/COPYRIGHT': b'musl copyright',
}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def write(root, files):
    for name, data in files.items():
        path = Path(root)/name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)


def supplement(root):
    """A folder like tools/supplement, with pins for BUILD, and the pin of the tar it makes from BUILD."""
    import sources
    import tempfile
    root = Path(root)
    write(root, {name: f'{name} text\n'.encode() for name in sources.SOURCE.SCRIPTS + sources.SOURCE.NOTICES})
    (root/'README.md').write_text('# Supplement\n\nBuild and relink.\n')
    (root/'inputs.sha256').write_text('')
    repacked = ''.join(f'{sha(BUILD[k])}  {k.split("/")[-1]}\n' for k in
                       ('inputs/musl.tar.gz', 'inputs/tcc.dsc', 'tools/tinycc-native.tar.bz2', 'inputs/debian.tar.xz'))
    (root/'repacked.sha256').write_text(repacked)
    outputs = ''.join(f'{sha(BUILD["tools/" + k])}  {k}\n' for k in
                      ('licences/GPL-2', 'licences/LGPL-2', 'licences/LGPL-2.1', 'src/debian/copyright',
                       'musl-1.2.3/COPYRIGHT'))
    (root/'outputs.sha256').write_text(outputs)
    with tempfile.TemporaryDirectory() as tmp:
        data = sources.SOURCE.tar_bytes(sources.SOURCE.members(build(Path(tmp)/'build'), root))
    (root/'source.sha256').write_text(f'{sha(data)}  {sources.SOURCE.TAR}\n')
    return root


def build(root):
    write(root, BUILD)
    return Path(root)


# As tools/capture/stage.cjs puts it first in loader.mjs and runtime.mjs.
DIRECTIONS = (f"// runtime-linux {VERSION}\n// Notices and source: {common.base(SITE, VERSION)}index.html\n"
              f"// Release page: https://github.com/snowch-labs/runtime-linux/releases/tag/runtime-linux-{VERSION}\n"
              ).encode()


def tree(root, state=STATE, address=None):
    """A sealed version folder, as stage.cjs leaves it."""
    root = Path(root)
    address = address or common.base(SITE, VERSION)
    descriptor = {'machine': 'm', 'bytes': len(state), 'raw': 99, 'sha256': sha(state), 'helper': 'h',
                  'encoding': 'gzip', 'staged': True, 'parallel': True, 'ping': True}
    packs = {'boot': [{'keys': ['base/0', 'c-dev/0']}], 'gcc': [{'keys': ['c-dev/3']}]}
    data = ('export const inventory={},packs=' + json.dumps(packs) + ';\nexport const hosted='
            + json.dumps(json.dumps([address, descriptor])) + ';\n')
    files = {
        'index.html': RC4_INDEX, 'LICENSE': b'MIT licence\n', 'licences/common-licenses/GPL-2': b'GPL-2 text\n',
        'licences/notices/linux': b'linux notice\n', 'licences/notices/libc6': b'libc notice\n',
        'linux.bin': b'kernel', 'base.json': b'{}', 'base/0.bin': b'block0', 'base/1.bin': b'block1',
        'loader.mjs': DIRECTIONS + b'// loader\n', 'runtime.mjs': DIRECTIONS + b'// runtime\n',
        'profile-data.mjs': data.encode(),
        'prepared.gz': state, 'c-dev.json': CDEV, 'packs/p.gz': b'pack',
        **{f'c-dev/{i}.bin': b for i, b in enumerate(BLOCKS)},
    }
    write(root, files)
    common.write_sums(root)
    return root


def sources(root):
    """The four source files, as make.py writes them, without running git."""
    root = Path(root)
    write(root, {'complete-corresponding-source.tar.gz': BASE_SOURCE, 'supplement-source.tar': b'supp tar',
                 'supplement-README.md': b'# steps\n', 'runtime-linux-source.tar.gz': b'repo tar'})
    return root


def policy(root):
    root = Path(root)
    root.mkdir(parents=True, exist_ok=True)
    (root/'components.json').write_text(json.dumps(POLICY))
    (root/'licences.json').write_text(json.dumps({'about': 'test', 'texts': TEXTS}))
    return root/'components.json', root/'licences.json'
