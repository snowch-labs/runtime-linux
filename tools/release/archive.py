# SPDX-License-Identifier: MIT
"""Build and check the runtime-only offline archive, <runtime>-<version>-offline.tar (contract section 2).

The archive is a plain tar with one top folder, <runtime>-<version>/. It
holds every Pages row of the inventory at its Pages path, every source
file under its own name, inventory.json and SHA256SUMS, so that
`sha256sum -c SHA256SUMS` works in that folder, and three files of its
own: OFFLINE.md, preview.py and start.html. Every member is a regular
file with fixed owner, mode and time, so links in the built tree (the
base tree has hard links) become plain files. The same inputs give the
same bytes.

check() proves the archive equals the standalone files: the same member
list and, for every row, the same bytes as the inventory and the source
files beside it.

Usage:
  archive.py build TREE SOURCES RELEASE OUTPUT
    RELEASE holds inventory.json and SHA256SUMS. OUTPUT is the new tar.
  archive.py check TAR SOURCES RELEASE
"""
import hashlib
import io
import json
from pathlib import Path
import sys
import tarfile

import common
from common import require
import inventory as inv

OFFLINE = Path(__file__).resolve().parent/'offline'
PAYLOAD = ('OFFLINE.md', 'preview.py', 'start.html')


def name(s, v):
    return f'{common.tag(s, v)}-offline.tar'


def payload(s, data):
    """OFFLINE.md, preview.py and start.html for this version."""
    v = data['version']
    values = {
        'runtime': s['runtime'], 'version': v, 'prefix': common.pages_prefix(s, v),
        'base': '/' + common.pages_prefix(s, v), 'release': common.release_page(s, v),
        'repository': s['repository'], 'report': s['report'],
        'sources': '\n'.join(f"- `{r['url'].rsplit('/', 1)[1]}`, {r['size']:,} bytes, SHA-256 `{r['sha256']}`"
                             for r in data['files'] if 'url' in r),
    }
    out = {}
    for item in PAYLOAD:
        text = (OFFLINE/item).read_text()
        if item != 'preview.py':
            for key, value in values.items():
                text = text.replace('{{' + key + '}}', value)
            require('{{' not in text, 'Unknown placeholder in ' + item)
        out[item] = text.encode()
    return out


def members(tree, sources, release, s):
    """Archive name (below the top folder) -> (path on disk or bytes, size, SHA-256 or None)."""
    tree, sources, release = Path(tree), Path(sources), Path(release)
    data = common.read_json(release/'inventory.json')
    sums = (release/'SHA256SUMS').read_text()
    inv.check(data, sums, tree, sources, s)
    prefix = common.pages_prefix(s, data['version'])
    out = {}
    for row in data['files']:
        if 'path' in row:
            out[row['path']] = (tree/row['path'][len(prefix):], row['size'], row['sha256'])
        else:
            file = row['url'].rsplit('/', 1)[1]
            out[file] = (sources/file, row['size'], row['sha256'])
    for file in ('inventory.json', 'SHA256SUMS'):
        out[file] = (release/file, (release/file).stat().st_size, common.sha256_file(release/file))
    for file, data_bytes in payload(s, data).items():
        require(file not in out, 'Archive file name clash ' + file)
        out[file] = (data_bytes, len(data_bytes), hashlib.sha256(data_bytes).hexdigest())
    return data, out


def info(path, size):
    item = tarfile.TarInfo(path)
    item.size = size
    item.mode = 0o755 if path.endswith('/preview.py') else 0o644
    item.mtime = 0
    item.uid = item.gid = 0
    item.uname = item.gname = ''
    return item


def build(tree, sources, release, output, s=None):
    s = s or common.site()
    data, files = members(tree, sources, release, s)
    top = common.tag(s, data['version']) + '/'
    output = Path(output)
    require(not output.exists(), 'Output exists: ' + str(output))
    try:
        with tarfile.open(output, 'x', format=tarfile.USTAR_FORMAT) as archive:
            for path in sorted(files, key=common.by_parts):
                source, size, _ = files[path]
                if isinstance(source, bytes):
                    archive.addfile(info(top + path, size), io.BytesIO(source))
                else:
                    with open(source, 'rb') as stream:
                        archive.addfile(info(top + path, size), stream)
    except BaseException:
        output.unlink(missing_ok=True)
        raise
    return check(output, sources, release, s)


def check(tar, sources, release, s=None):
    """The archive equals the standalone files. Return its size and SHA-256."""
    s = s or common.site()
    release = Path(release)
    data = common.read_json(release/'inventory.json')
    top = common.tag(s, data['version']) + '/'
    expected = {}
    for row in data['files']:
        expected[row['path'] if 'path' in row else row['url'].rsplit('/', 1)[1]] = (row['size'], row['sha256'])
    for file in ('inventory.json', 'SHA256SUMS'):
        expected[file] = ((release/file).stat().st_size, common.sha256_file(release/file))
    for file, data_bytes in payload(s, data).items():
        expected[file] = (len(data_bytes), hashlib.sha256(data_bytes).hexdigest())
    for row in data['files']:
        if 'url' in row:
            file = Path(sources)/row['url'].rsplit('/', 1)[1]
            require((file.stat().st_size, common.sha256_file(file)) == (row['size'], row['sha256']),
                    'Standalone source differs from the inventory: ' + file.name)
    seen = set()
    with tarfile.open(tar, 'r:') as archive:
        for item in archive:
            require(item.isfile() and item.name.startswith(top), 'Unexpected member ' + item.name)
            rel = item.name[len(top):]
            require(rel in expected and rel not in seen, 'Unexpected member ' + item.name)
            seen.add(rel)
            with archive.extractfile(item) as stream:
                pin = hashlib.file_digest(stream, 'sha256').hexdigest()
            require((item.size, pin) == expected[rel], 'Member differs from the standalone file: ' + rel)
    missing = set(expected) - seen
    require(not missing, 'Archive lacks ' + ', '.join(sorted(missing)[:5]))
    return {'name': name(s, data['version']), 'size': Path(tar).stat().st_size, 'sha256': common.sha256_file(tar)}


if __name__ == '__main__':
    a = sys.argv[1:]
    if len(a) == 5 and a[0] == 'build':
        print(json.dumps(build(*a[1:])))
    elif len(a) == 4 and a[0] == 'check':
        print(json.dumps(check(*a[1:])))
    else:
        sys.exit(__doc__)
