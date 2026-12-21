# SPDX-License-Identifier: MIT
"""Add the runtime's offline files to a version folder (contract section 3, "Offline copies").

The files live in offline/ at the repository root, outside every capture
path, so adding or changing them never touches the reviewed snapshot.
make.py calls add() after the sealed tree is copied and before the notices
page is written, and manifest() last, over the final folder:

- sw.js and frame.mjs, copied byte for byte;
- frame.html, with the runtime name and version, a link to the notices
  page, and the source files, the offline archive, the release page and the
  reporting route as plain links beside the save control;
- offline-manifest.json: path, size and SHA-256 of every file in the
  folder except itself, and `notices`: the files the worker keeps first,
  so that files kept from visits carry their notices (owner decision 13,
  2026-12-21). They are the notices page, terms.html and each licence text
  that licences.json names, once.

The folder's SHA256SUMS is written before the manifest, so it lists every
file except itself and the manifest. The manifest lists SHA256SUMS. The
inventory has a row for both. The site's status.json is not in any version
folder, so neither list holds it.
"""
import hashlib
import html
import json
from pathlib import Path

import common
from common import require

HERE = common.ROOT/'offline'
COPIED = ('sw.js', 'frame.mjs')
FRAME = 'frame.html'
MANIFEST = 'offline-manifest.json'
NAMES = (*COPIED, FRAME, MANIFEST)
PLACEHOLDERS = ('runtime', 'version', 'sources', 'archive', 'release', 'report')
# Kept first, before any licence text. terms.html is the RC.4 page that lists
# the licence texts; a test tree may lack it.
FIRST_NOTICES = ('index.html', 'terms.html')


def e(text):
    return html.escape(str(text), quote=True)


def frame(template, s, v, built, policy_sources, archive_name):
    """Fill frame.html. built: source name -> (size, SHA-256)."""
    require(set(built) == set(policy_sources), 'Source files differ from components.json')
    rows = []
    for name in policy_sources:
        size, pin = built[name]
        needs = ' It needs <code>complete-corresponding-source.tar.gz</code> as well.' \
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


def add(folder, s, v, built, policy_sources, archive_name, here=HERE):
    """Copy sw.js and frame.mjs into the version folder and write frame.html. Return name -> SHA-256."""
    folder = Path(folder)
    for name in NAMES:
        require(not (folder/name).exists(), 'The sealed tree already has ' + name)
    for name in COPIED:
        (folder/name).write_bytes((here/name).read_bytes())
    template = (here/FRAME).read_text()
    (folder/FRAME).write_text(frame(template, s, v, built, policy_sources, archive_name))
    return {n: common.sha256_file(folder/n) for n in (*COPIED, FRAME)}


def rows(folder):
    folder = Path(folder)
    return [dict(path=n, size=(folder/n).stat().st_size, sha256=common.sha256_file(folder/n))
            for n in common.tree_files(folder) if n != MANIFEST]


def notices(folder, texts):
    """The files the worker keeps first: the notices page, terms.html, and each licence text once."""
    folder = Path(folder)
    names = [n for n in FIRST_NOTICES if (folder/n).is_file()]
    require('index.html' in names, 'The version folder has no notices page')
    for text in sorted(set(texts.values())):
        require((folder/text).is_file(), 'No licence text ' + text)
        if text not in names:
            names.append(text)
    return names


def manifest(folder, s, v, texts):
    """Write offline-manifest.json over the final folder. Return its SHA-256. texts: licences.json's texts."""
    folder = Path(folder)
    require(not (folder/MANIFEST).exists(), MANIFEST + ' exists')
    data = common.dumps(dict(runtime=s['runtime'], version=v, files=rows(folder), notices=notices(folder, texts)))
    (folder/MANIFEST).write_bytes(data)
    return hashlib.sha256(data).hexdigest()


def check(folder, inventory, s, texts):
    """Rule 8 and the manifest's rows: every Pages row but its own, every notice and licence row among them.

    Also the notices kept first: exactly notices() of the folder."""
    folder = Path(folder)
    v = inventory['version']
    prefix = common.pages_prefix(s, v)
    data = json.loads((folder/MANIFEST).read_bytes())
    require(set(data) == {'runtime', 'version', 'files', 'notices'} and data['runtime'] == s['runtime']
            and data['version'] == v, 'Unexpected ' + MANIFEST)
    require(data['notices'] == notices(folder, texts), MANIFEST + ' does not name the notices to keep first')
    listed = {r['path']: (r['size'], r['sha256']) for r in data['files']}
    require(len(listed) == len(data['files']), 'Repeated row in ' + MANIFEST)
    pages = {r['path'][len(prefix):]: r for r in inventory['files'] if 'path' in r}
    require(MANIFEST in pages, 'The inventory has no row for ' + MANIFEST)
    want = {n: (r['size'], r['sha256']) for n, r in pages.items() if n != MANIFEST}
    require(listed == want, MANIFEST + ' differs from the inventory\'s Pages rows')
    missing = [n for n, r in pages.items() if r['kind'] in ('notice', 'licence') and n not in listed]
    require(not missing, 'Rule 8: ' + MANIFEST + ' lacks notice or licence files: ' + ', '.join(missing[:5]))
    require(all(n in pages for n in NAMES), 'The version folder lacks an offline file')
    return len(listed)
