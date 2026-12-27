# SPDX-License-Identifier: MIT
"""Add the runtime's offline files to a version folder (contract section 3, "Offline copies").

The files live in offline/ at the repository root, outside every capture
path, so adding or changing them never touches the reviewed snapshot.
make.py calls add() after the sealed tree is copied and before the notices
page is written, and manifest() last, over the final folder:

- sw.js, copied byte for byte, and frame.mjs, with the directions comment
  of contract section 2, "Directions for third parties", put first;
- frame.html, with the runtime name and version, a link to the notices
  page, and the source files, the offline archive, the release page and the
  reporting route as plain links beside the save control;
- offline-manifest.json: path, size, SHA-256 and inventory kind of every
  file in the folder except itself. The kind lets the worker find the
  notice and licence rows, which it keeps before any other file (contract
  section 3, save rule 9). It cannot read inventory.json. And `sets`, the
  parts a learner can save on their own, from release/sets.json (save rule
  10): core first, then add-ons such as GDB. An add-on lists its files.
  core is every file in no add-on, so every notice and licence row is in
  core, and every saved set travels with them.

The folder's SHA256SUMS is written before the manifest, so it lists every
file except itself and the manifest. The manifest lists SHA256SUMS. The
inventory has a row for both. The site's status.json is not in any version
folder, so neither list holds it.
"""
import hashlib
import html
import json
from pathlib import Path
import re

import common
from common import require

HERE = common.ROOT/'offline'
COPIED = ('sw.js', 'frame.mjs')
FRAME = 'frame.html'
MANIFEST = 'offline-manifest.json'
NAMES = (*COPIED, FRAME, MANIFEST)
# The modules a page or the frame loads to start the runtime. Each starts with
# directions() (contract section 2, "Directions for third parties", decision
# 29). tools/capture/stage.cjs puts them on runtime.mjs and loader.mjs.
DIRECTED = ('runtime.mjs', 'loader.mjs', 'frame.mjs')
PLACEHOLDERS = ('runtime', 'version', 'sources', 'archive', 'release', 'report')
SETS = common.ROOT/'release'/'sets.json'
SET_NAME = re.compile('[a-z][a-z0-9-]{0,31}')
RANGES = re.compile(r'(?:0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*))?(?:,(?:0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*))?)*')
PACKS = 'packs/'
COPIES = 'sources/'
DATA = 'profile-data.mjs'



def e(text):
    return html.escape(str(text), quote=True)


def frame(template, s, v, built, policy_sources, archive_name):
    """Fill frame.html. built: source name -> (size, SHA-256)."""
    require(set(built) == set(policy_sources), 'Source files differ from components.json')
    rows = []
    for name in policy_sources:
        size, pin = built[name]
        needs = ' It needs <code>linux-base-source.tar</code> as well.' \
            if policy_sources[name].get('requires') else ''
        rows.append(f'<li><a href="{e(common.download(s, v, name))}" target="_blank" rel="noopener">{e(name)}</a>: '
                    f'{size:,} bytes, SHA-256 <code>{e(pin)}</code>.{needs}</li>')
    values = dict(runtime=e(s['runtime']), version=e(v), sources='\n'.join(rows),
                  archive=e(common.download(s, v, archive_name)), release=e(common.release_page(s, v)),
                  report=e(s['report']))
    out = template
    for key in PLACEHOLDERS:
        require(out.count('{{' + key + '}}') >= 1, 'frame.html lacks {{' + key + '}}')
        out = out.replace('{{' + key + '}}', values[key])
    require('{{' not in out and '}}' not in out, 'Unknown placeholder in frame.html')
    return out


def directions(s, v):
    """The comment that starts each module in DIRECTED: the notices page and the release page."""
    return (f"// {s['runtime']} {v}\n"
            f"// Notices and source: {common.base(s, v)}index.html\n"
            f"// Release page: https://github.com/{s['repository']}/releases/tag/{common.tag(s, v)}\n")


def add(folder, s, v, built, policy_sources, archive_name, here=HERE):
    """Copy sw.js and frame.mjs into the version folder and write frame.html. Return name -> SHA-256.

    frame.mjs gets the directions comment first."""
    folder = Path(folder)
    for name in NAMES:
        require(not (folder/name).exists(), 'The sealed tree already has ' + name)
    for name in COPIED:
        head = directions(s, v).encode() if name in DIRECTED else b''
        (folder/name).write_bytes(head + (here/name).read_bytes())
    template = (here/FRAME).read_text()
    (folder/FRAME).write_text(frame(template, s, v, built, policy_sources, archive_name))
    return {n: common.sha256_file(folder/n) for n in (*COPIED, FRAME)}


def rows(folder, kinds):
    folder = Path(folder)
    names = [n for n in common.tree_files(folder) if n != MANIFEST]
    require(all(n in kinds for n in names), 'A file has no inventory kind')
    return [dict(path=n, size=(folder/n).stat().st_size, sha256=common.sha256_file(folder/n), kind=kinds[n])
            for n in names]


def expand(text):
    """'0-2,5' -> {0, 1, 2, 5}."""
    require(isinstance(text, str) and RANGES.fullmatch(text), 'Unexpected block list')
    out = set()
    for part in text.split(','):
        a, _, z = part.partition('-')
        require(int(z or a) >= int(a), 'Unexpected block range ' + part)
        out |= set(range(int(a), int(z or a) + 1))
    return out


def read_sets(path=SETS):
    """release/sets.json, checked for shape."""
    p = common.read_json(path)
    require(isinstance(p, dict) and set(p) == {'about', 'disk', 'profile', 'blocks', 'sets'}, 'Unexpected sets.json')
    require(p['disk'] == 'c-dev' and isinstance(p['profile'], dict) and set(p['profile']) == {'path', 'sha256'}
            and p['profile']['path'] == 'c-dev.json' and common.DIGEST.fullmatch(p['profile']['sha256']),
            'Unexpected sets.json disk')
    require(type(p['blocks']) is int and p['blocks'] > 0, 'Unexpected sets.json block count')
    names = list(p['sets'])
    require(names[:1] == ['core'] and 'other' in names and all(SET_NAME.fullmatch(n) for n in names),
            'sets.json must start with core and have other')
    for n, spec in p['sets'].items():
        files = isinstance(spec, dict) and 'files' in spec
        require(isinstance(spec, dict) and set(spec) == ({'title', 'to', 'files', 'notices'} if files else {'title', 'blocks'})
                and isinstance(spec['title'], str) and spec['title'], 'Unexpected set ' + n)
        if files:
            # Files beside the runtime, for a folder in Linux. They stand in a folder with the set's name, so
            # that release/off.json can switch the set off in a deploy.
            require(n not in ('core', 'other') and spec['to'] == '/opt/' + n, 'Unexpected folder of set ' + n)
            for key in ('files', 'notices'):
                rows_ = spec[key]
                require(isinstance(rows_, list) and rows_ and all(isinstance(f, str) for f in rows_)
                        and len(set(rows_)) == len(rows_), f'Unexpected {key} of set {n}')
            require(all(f.startswith(n + '/') and f.count('/') == 1 for f in spec['files']), f'Files of set {n} must be in {n}/')
    return p


def pack_blocks(folder):
    """Every disk block the packs hold, as 'disk/index', from the packs value in profile-data.mjs."""
    text = (Path(folder)/DATA).read_text()
    found = re.search(r'\bpacks=', text)
    require(found, DATA + ' has no packs')
    packs, _ = json.JSONDecoder().raw_decode(text, found.end())
    require(isinstance(packs, dict), DATA + ': unexpected packs')
    return {key for specs in packs.values() for spec in specs for key in spec['keys']}


def sets(folder, policy):
    """The manifest's sets: {name: {title}} for core, {name: {title, files}} for the others.

    The packs go with other, as only a normal boot reads them. A normal boot without them reads
    the same blocks one by one, so each must be in core or on the base disk. So do the served copies
    of an add-on's source files: a save of core or of the add-on does not need them."""
    folder = Path(folder)
    profile = folder/policy['profile']['path']
    require(profile.is_file() and common.sha256_file(profile) == policy['profile']['sha256'],
            'The disk differs from the one release/sets.json was made from')
    parts = json.loads(profile.read_bytes())[policy['disk']]['parts']
    require(len(parts) == policy['blocks'], 'sets.json has the wrong block count')
    blocks = {n: expand(spec['blocks']) for n, spec in policy['sets'].items() if 'blocks' in spec}
    every = set(range(len(parts)))
    require(all(b <= every for b in blocks.values()), 'sets.json names a block the disk lacks')
    require(set().union(*blocks.values()) == every, 'A block is in no set')
    require(not any(blocks[n] & blocks['core'] for n in blocks if n != 'core'), 'An add-on repeats a core block')
    outside = sorted(k for k in pack_blocks(folder) if not k.startswith('base/')
                     and not (k.startswith(policy['disk'] + '/') and int(k.split('/')[1]) in blocks['core']))
    require(not outside, 'A pack holds a block outside core: ' + ', '.join(outside[:5]))
    out = {}
    for n, spec in policy['sets'].items():
        out[n] = {'title': spec['title']}
        if 'files' in spec:
            require(all((folder/f).is_file() for f in spec['files'] + spec['notices']), 'A file of set ' + n + ' is missing')
            out[n].update(files=list(spec['files']), notices=list(spec['notices']), to=spec['to'])
            continue
        if n == 'core':
            continue
        files = [f"{policy['disk']}/{i}.bin" for i in sorted(blocks[n])]
        if n == 'other':
            files += [f for f in common.tree_files(folder) if f.startswith((PACKS, COPIES))]
        require(all((folder/f).is_file() for f in files), 'A file of set ' + n + ' is missing')
        out[n]['files'] = files
    return out


def papers(parts, kinds):
    """A set of files beside the runtime names every text in licences/<set>/, and each is a notice or licence
    row. So core holds them, a save stores them first, and they go into Linux with the files."""
    for n, spec in parts.items():
        if 'to' not in spec:
            continue
        texts = {f for f in kinds if f.startswith(f'licences/{n}/')}
        require(set(spec['notices']) == texts, f'The notices of set {n} are not the files of licences/{n}/')
        require(all(kinds[f] in ('notice', 'licence') for f in texts), f'A notice of set {n} is not a notice row')
        files = {f for f in kinds if f.startswith(n + '/')}
        require(set(spec['files']) == files and all(kinds[f] == 'runtime' for f in files),
                f'The files of set {n} are not the runtime files of {n}/')


def manifest(folder, s, v, kinds, addons=None):
    """Write offline-manifest.json over the final folder. Return its SHA-256.

    kinds: name -> inventory kind, as inventory.components() gives it. addons: sets.json, read from
    release/ when None."""
    folder = Path(folder)
    require(not (folder/MANIFEST).exists(), MANIFEST + ' exists')
    parts = sets(folder, addons or read_sets())
    papers(parts, kinds)
    data = common.dumps(dict(runtime=s['runtime'], version=v, files=rows(folder, kinds), sets=parts))
    (folder/MANIFEST).write_bytes(data)
    return hashlib.sha256(data).hexdigest()


def check(folder, inventory, s, addons=None):
    """Rule 8 and the manifest's rows: every Pages row but its own, every notice and licence row among them.

    Also the sets: exactly sets() of the folder, with every notice and licence row in core."""
    folder = Path(folder)
    v = inventory['version']
    prefix = common.pages_prefix(s, v)
    data = json.loads((folder/MANIFEST).read_bytes())
    require(set(data) == {'runtime', 'version', 'files', 'sets'} and data['runtime'] == s['runtime']
            and data['version'] == v, 'Unexpected ' + MANIFEST)
    require(data['sets'] == sets(folder, addons or read_sets()), MANIFEST + ' does not hold the sets of sets.json')
    listed = {r['path']: (r['size'], r['sha256'], r['kind']) for r in data['files']}
    papers(data['sets'], {path: row[2] for path, row in listed.items()})
    require(len(listed) == len(data['files']), 'Repeated row in ' + MANIFEST)
    pages = {r['path'][len(prefix):]: r for r in inventory['files'] if 'path' in r}
    require(MANIFEST in pages, 'The inventory has no row for ' + MANIFEST)
    want = {n: (r['size'], r['sha256'], r['kind']) for n, r in pages.items() if n != MANIFEST}
    require(listed == want, MANIFEST + ' differs from the inventory\'s Pages rows')
    missing = [n for n, r in pages.items() if r['kind'] in ('notice', 'licence') and n not in listed]
    require(not missing, 'Rule 8: ' + MANIFEST + ' lacks notice or licence files: ' + ', '.join(missing[:5]))
    added = {f for spec in data['sets'].values() for f in spec.get('files', [])}
    outside = [n for n, r in pages.items() if r['kind'] in ('notice', 'licence') and n in added]
    require(not outside, 'A notice or licence file is outside core: ' + ', '.join(outside[:5]))
    require(added <= set(listed) and not added & {MANIFEST, *NAMES, 'index.html'}, 'Unexpected file in an add-on set')
    require(all(n in pages for n in NAMES), 'The version folder lacks an offline file')
    lacking = [n for n in DIRECTED if not (folder/n).read_bytes().startswith(directions(s, v).encode())]
    require(not lacking, 'Section 2, "Directions for third parties": no directions comment first in '
            + ', '.join(lacking))
    return len(listed)
