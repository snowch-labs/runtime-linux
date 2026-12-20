# SPDX-License-Identifier: MIT
"""Shared helpers for the release tools: the address setting, versions, paths and digests.

The runtime's address is one setting, release/site.json (section 3 of the
runtime release contract, "The runtime's address"). Every tool here builds
Pages and release addresses from it and from nothing else.
"""
import hashlib
import json
from pathlib import Path, PurePosixPath
import re

ROOT = Path(__file__).resolve().parents[2]
SITE = ROOT/'release'/'site.json'
NUMBER = '(?:0|[1-9][0-9]*)'
VERSION = re.compile(fr'v{NUMBER}\.{NUMBER}\.{NUMBER}(?:-rc\.{NUMBER})?')
TAG_LIMIT = 64
DIGEST = re.compile('[0-9a-f]{64}')
COMMIT = re.compile('[0-9a-f]{40}')
# A plain file name on a release: no folder, no leading dot.
ASSET = re.compile(r'[A-Za-z0-9_][A-Za-z0-9._+-]*')
CHUNK = 1024 * 1024
# The project's own limit for one Pages site (section 3).
SITE_LIMIT = 1_000_000_000


def require(condition, message):
    if not condition:
        raise ValueError(message)


def unique_keys(pairs):
    keys = [key for key, _ in pairs]
    require(len(keys) == len(set(keys)), 'Repeated JSON key')
    return dict(pairs)


def read_json(path):
    return json.loads(Path(path).read_bytes(), object_pairs_hook=unique_keys)


def dumps(value):
    """The one JSON form the tools write: sorted keys, two-space indent, final newline."""
    return (json.dumps(value, indent=2, sort_keys=True, ensure_ascii=False) + '\n').encode()


def site(path=SITE):
    """Read and check the address setting."""
    s = read_json(path)
    require(isinstance(s, dict) and set(s) == {'runtime', 'repository', 'origin', 'folder', 'report'},
            'Unexpected site.json fields')
    require(isinstance(s['runtime'], str) and re.fullmatch(r'[a-z][a-z0-9-]*', s['runtime']), 'Unexpected runtime')
    require(isinstance(s['repository'], str)
            and re.fullmatch(r'[A-Za-z0-9-]+/[A-Za-z0-9._-]+', s['repository']), 'Unexpected repository')
    require(isinstance(s['origin'], str) and re.fullmatch(r'https://[a-z0-9.-]+/', s['origin']),
            'The origin must be https://<host>/')
    require(isinstance(s['folder'], str) and (s['folder'] == '' or re.fullmatch(r'([a-z0-9][a-z0-9._-]*/)+', s['folder'])),
            'The folder must be empty or end with /')
    require(isinstance(s['report'], str) and s['report'].startswith('https://'), 'Unexpected report link')
    return s


def version(value, runtime='runtime-linux'):
    require(isinstance(value, str) and VERSION.fullmatch(value) and len(f'{runtime}-{value}') <= TAG_LIMIT,
            f'Unexpected version {value!r}')
    return value


def tag(s, v):
    return s['runtime'] + '-' + version(v, s['runtime'])


def pages_prefix(s, v):
    """The Pages path of a version folder, relative to the origin, ending in /."""
    return s['folder'] + version(v, s['runtime']) + '/'


def base(s, v):
    """The runtime's address for a version, ending in /."""
    return s['origin'] + pages_prefix(s, v)


def download(s, v, name):
    require(isinstance(name, str) and ASSET.fullmatch(name), 'Unexpected release file name ' + repr(name))
    return f"https://github.com/{s['repository']}/releases/download/{tag(s, v)}/{name}"


def release_page(s, v):
    return f"https://github.com/{s['repository']}/releases/tag/{tag(s, v)}"


def safe(name):
    """Rule 1: relative, no '..', '.' or empty part, no trailing slash."""
    path = PurePosixPath(name)
    require(isinstance(name, str) and name and not path.is_absolute() and path.as_posix() == name
            and not {'..', '.', ''} & set(name.split('/')) and '\\' not in name
            and all(32 < ord(c) < 127 for c in name), 'Unsafe path ' + repr(name))
    return name


def no_folder_clash(names):
    """Rule 1: no repeats, and no path is also the folder of another."""
    names = list(names)
    require(len(names) == len(set(names)), 'Repeated path')
    folders = {str(parent) for name in names for parent in PurePosixPath(name).parents}
    clash = folders & set(names)
    require(not clash, 'A path is also a folder: ' + ', '.join(sorted(clash)))


def by_parts(name):
    """Sort key: part by part, as the capture tools and assemble.py sort."""
    return name.split('/')


def sha256_file(path):
    with open(path, 'rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def tree_files(root):
    """Every file under root, relative, sorted. Links and special files fail."""
    root = Path(root)
    found = []
    for path in root.rglob('*'):
        name = path.relative_to(root).as_posix()
        require(not path.is_symlink(), 'Link in tree ' + name)
        if path.is_dir():
            continue
        require(path.is_file(), 'Special file in tree ' + name)
        found.append(safe(name))
    return sorted(found, key=by_parts)


def write_sums(root):
    """Write root/SHA256SUMS for every other file, as stage.cjs does."""
    root = Path(root)
    rows = ''.join(f'{sha256_file(root/name)}  {name}\n' for name in tree_files(root) if name != 'SHA256SUMS')
    (root/'SHA256SUMS').write_text(rows)
    return hashlib.sha256(rows.encode()).hexdigest()


def read_sums(text):
    """Read sha256sum rows. Every path safe and listed once."""
    rows = {}
    for line in text.splitlines():
        found = re.fullmatch('([0-9a-f]{64})  (.+)', line)
        require(found and found[2] not in rows, 'Malformed row')
        rows[safe(found[2])] = found[1]
    return rows
