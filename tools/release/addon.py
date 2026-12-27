# SPDX-License-Identifier: MIT
"""Put the add-ons of files beside the runtime into a release (contract decision 56).

Such an add-on is built elsewhere and published there. release/addons.json names that release, and
each file by size and SHA-256. Nothing is built here, and nothing of it is committed.

- fetch() takes the files and their notices from the offline archive on that release, which keeps them
  after its site moves on, and the source files from the release itself;
- place() puts the files into <add-on>/ of the version folder, the notices into licences/<add-on>/, the
  source files among this release's source files, and a second copy of them into sources/<add-on>/,
  so that they are also served beside the add-on. The README is this repository's own.

The pins of the source files are the `carried` rows of release/components.json. The source of GCC and
glibc is in the base source, so it has no second copy here.

Usage: addon.py OUTPUT [CACHE]    download everything, checked, into the new folder OUTPUT
"""
from pathlib import Path
import shutil
import sys
import tarfile
import tempfile

import common
from common import require

sys.path.insert(0, str(common.ROOT/'tools'/'base'))
import fetch as net  # noqa: E402

PINS = common.ROOT/'release'/'addons.json'
READMES = Path(__file__).resolve().parent/'addons'
SOURCES = 'sources/'
LIST = 'FILES-REMOVED.txt'
FROM = {'repository', 'tag', 'archive', 'folder'}


def pin(row, what):
    require(type(row['size']) is int and row['size'] > 0 and isinstance(row['sha256'], str)
            and common.DIGEST.fullmatch(row['sha256']), 'Unexpected pin of ' + what)


def read(path=PINS):
    """release/addons.json, checked for shape: {name: {from, files, sources, readme}}."""
    data = common.read_json(path)
    require(isinstance(data, dict) and set(data) == {'about', 'addons'}, 'Unexpected addons.json')
    for name, spec in data['addons'].items():
        require(set(spec) == {'from', 'files', 'sources', 'readme'} and set(spec['from']) == FROM, 'Unexpected add-on ' + name)
        require(set(spec['from']['archive']) == {'name', 'size', 'sha256'}, 'Unexpected archive of ' + name)
        pin(spec['from']['archive'], 'the archive of ' + name)
        for path, row in spec['files'].items():
            require(common.safe(path).startswith((name + '/', f'licences/{name}/')) and set(row) == {'from', 'size', 'sha256'},
                    'Unexpected file ' + path)
            common.safe(row['from'])
            pin(row, path)
        require(all(common.ASSET.fullmatch(n) for n in [*spec['sources'], spec['readme']]), 'Unexpected source of ' + name)
    return data['addons']


def checked(path, row):
    require(path.is_file() and not path.is_symlink() and path.stat().st_size == row['size']
            and common.sha256_file(path) == row['sha256'], 'Differs from its pin: ' + path.name)
    return path


def fetch(output, cache, addons, policy_sources, open_url=None):
    """Download every add-on into output/<path in the version folder> and output/sources/<add-on>/."""
    output, cache = Path(output), Path(cache)
    require(not output.exists(), 'Output exists: ' + str(output))
    cache.mkdir(parents=True, exist_ok=True)
    output.mkdir(parents=True)
    for name, spec in addons.items():
        origin, box = spec['from'], spec['from']['archive']
        base = f"https://github.com/{origin['repository']}/releases/download/{origin['tag']}/"
        tar = net.fetch(base + box['name'], box['size'], box['sha256'], cache/box['name'], open_url)
        want = {origin['folder'] + row['from']: (path, row) for path, row in spec['files'].items()}
        with tarfile.open(tar, 'r:') as archive:
            for item in archive:
                if item.name not in want:
                    continue
                path, row = want.pop(item.name)
                require(item.isfile() and item.size == row['size'], 'Unexpected member ' + item.name)
                target = output/path
                target.parent.mkdir(parents=True, exist_ok=True)
                with archive.extractfile(item) as stream, target.open('xb') as out:
                    shutil.copyfileobj(stream, out)
                checked(target, row)
        require(not want, 'The archive lacks ' + ', '.join(want))
        folder = output/SOURCES/name
        folder.mkdir(parents=True)
        for file in spec['sources']:
            row = policy_sources[file]['carried']
            net.fetch(base + file, row['size'], row['sha256'], folder/file, open_url)
    return output


def place(fetched, folder, out_sources, addons, policy_sources, readmes=READMES):
    """Put fetched add-ons into the version folder and the release's source files. Return name -> SHA-256."""
    if not addons:
        return {}
    fetched, folder, out_sources = Path(fetched), Path(folder), Path(out_sources)
    rows = {}
    for name, spec in addons.items():
        rows.update(spec['files'])
        rows.update({f'{SOURCES}{name}/{file}': policy_sources[file]['carried'] for file in spec['sources']})
    require(set(common.tree_files(fetched)) == set(rows), 'The fetched add-ons differ from addons.json')
    added = {}

    def put(source, target, key=None):
        require(not target.exists(), 'Already there: ' + target.name)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
        if key:
            added[key] = common.sha256_file(target)
    for path, row in rows.items():
        put(checked(fetched/path, row), folder/path, path)
        if path.startswith(SOURCES):
            put(fetched/path, out_sources/Path(path).name)
    for name, spec in addons.items():
        put(readmes/spec['readme'], folder/SOURCES/name/spec['readme'], f"{SOURCES}{name}/{spec['readme']}")
        put(readmes/spec['readme'], out_sources/spec['readme'])
    return added


def taken_out(archive, beside):
    """An archive with files taken out holds its list, the same as the one beside it, and none of the files
    that the list names. Return how many those are."""
    with tarfile.open(archive, 'r:gz') as tar:
        names = tar.getnames()
        tops = {n.split('/', 1)[0] for n in names}
        require(len(tops) == 1 and len(names) == len(set(names)), 'One folder and no repeated names are expected')
        top = tops.pop() + '/'
        require(top + LIST in names, f'{Path(archive).name}: {LIST} is missing')
        text = tar.extractfile(top + LIST).read()
    require(Path(beside).read_bytes() == text, f'{Path(beside).name} is not the list inside {Path(archive).name}')
    gone = [line.strip() for line in text.decode().splitlines() if line.startswith('    ')]
    inside = {n.removeprefix(top) for n in names}
    require(gone, f'{Path(beside).name} names no file')
    # A list may name a folder.
    still = [g for g in gone if g in inside or any(n.startswith(g.rstrip('/') + '/') for n in inside)]
    require(not still, f'{Path(archive).name} still holds ' + ', '.join(still[:5]))
    return len(gone)


if __name__ == '__main__':
    if len(sys.argv) not in (2, 3):
        sys.exit(__doc__)
    import inventory
    with tempfile.TemporaryDirectory() as tmp:
        found = fetch(sys.argv[1], sys.argv[2] if len(sys.argv) == 3 else tmp, read(), inventory.policy()[0]['sources'])
    for file in common.tree_files(found):
        print(common.sha256_file(found/file), file)
