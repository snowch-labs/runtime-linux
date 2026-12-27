# SPDX-License-Identifier: MIT
"""Turn a sealed runtime tree into the release's files: Pages folder, source files, inventory and offline archive.

Inputs, each checked, failing closed:
- TREE: the sealed version folder from tools/capture (stage.cjs stage()),
  which must match its own SHA256SUMS;
- BUILD: the folder tools/supplement/build.sh wrote;
- BASE: the base source, linux-base-source.tar from tools/base/assemble.py,
  which must match its pin in components.json;
- ADDONS: the add-ons of files beside the runtime, as tools/release/addon.py
  downloaded them, which must match release/addons.json;
- VERSION and COMMIT, the release commit;
- SNAPSHOT: the reviewed SHA-256 and size of prepared.gz. The tree's
  snapshot, and the binding in profile-data.mjs, must have exactly these.
  A new capture changes only this input.

Output, a new folder:
- site/<folder><version>/: the version folder as Pages serves it, with the
  notices page in place of the RC.4 index.html, the supplement's notices
  and licence texts, the add-ons with their notices and a second copy of
  their source files, the offline files from offline/ (sw.js, frame.html,
  frame.mjs), SHA256SUMS written again, and offline-manifest.json written
  last (see offline_files.py);
- sources/: every source file, as release assets;
- release/: inventory.json, SHA256SUMS and the offline archive.

Usage: make.py TREE BUILD BASE ADDONS VERSION COMMIT SNAPSHOT_SHA256 SNAPSHOT_SIZE OUTPUT
"""
import json
from pathlib import Path
import shutil
import sys

import addon
import archive
import common
from common import require
import inventory as inv
import notices
import offline_files
import sources

# The RC.4 notices page in the base tree. It links to a source path that a runtime
# site does not have, so the generated notices page replaces it.
RC4_INDEX = '691b744e7ec8dbfb360844b899d8398de8963f83d32e507749ced588f144a0d4'
STATE = 'prepared.gz'
DATA = 'profile-data.mjs'


def binding(tree):
    """The hosted binding that stage.cjs appends to profile-data.mjs: [address, descriptor]."""
    text = (Path(tree)/DATA).read_text()
    head = '\nexport const hosted='
    require(text.count(head) == 1 and text.endswith(';\n'), 'profile-data.mjs has no single hosted binding')
    value = json.loads(json.loads(text[text.index(head) + len(head):-2]))
    require(isinstance(value, list) and len(value) == 2 and isinstance(value[0], str) and isinstance(value[1], dict),
            'Unexpected hosted binding')
    return value


def snapshot(tree, s, v, pin, size):
    """The tree's snapshot is the reviewed one, bound to this version's address."""
    require(common.DIGEST.fullmatch(pin) and isinstance(size, int) and size > 0, 'Unexpected snapshot pin')
    state = Path(tree)/STATE
    require(state.is_file() and state.stat().st_size == size and common.sha256_file(state) == pin,
            'prepared.gz is not the reviewed snapshot')
    address, descriptor = binding(tree)
    require(address == common.base(s, v), 'The snapshot is bound to ' + address + ', not ' + common.base(s, v))
    require(descriptor.get('sha256') == pin and descriptor.get('bytes') == size,
            'The binding in profile-data.mjs names another snapshot')
    return descriptor


def make(tree, build, base_source, fetched, v, commit, pin, size, output, s=None, p=None, rc4_index=RC4_INDEX,
         supplement=None, offline=None, addons=None, beside=None):
    """s, p, rc4_index, supplement, offline, addons (sets.json) and beside (addons.json) replace the real settings in tests with small fixtures."""
    offline = offline or {}
    s = s or common.site()
    p = p or inv.policy()
    policy, texts = p
    common.version(v, s['runtime'])
    tree, output = Path(tree), Path(output)
    require(not output.exists(), 'Output exists: ' + str(output))
    rows = common.read_sums((tree/'SHA256SUMS').read_text())
    present = [n for n in common.tree_files(tree) if n != 'SHA256SUMS']
    require(sorted(present) == sorted(rows), 'The sealed tree differs from its SHA256SUMS')
    for n, d in rows.items():
        require(common.sha256_file(tree/n) == d, 'Changed file in the sealed tree: ' + n)
    descriptor = snapshot(tree, s, v, pin, size)
    folder = output/'site'/common.pages_prefix(s, v)
    folder.parent.mkdir(parents=True)
    # Copy file by file, so hard links in the input become plain files.
    shutil.copytree(tree, folder, copy_function=shutil.copyfile)
    index = folder/'index.html'
    require(common.sha256_file(index) == rc4_index, 'index.html is not the RC.4 page this replaces')
    index.unlink()
    added = sources.notices(build, folder, supplement)
    out_sources = output/'sources'
    out_sources.mkdir()
    shutil.copyfile(base_source, out_sources/Path(base_source).name)
    sources.supplement(build, out_sources, supplement)
    sources.repository(commit, out_sources)
    added |= addon.place(fetched, folder, out_sources, addon.read() if beside is None else beside, policy['sources'])
    built = {x.name: (x.stat().st_size, common.sha256_file(x)) for x in sorted(out_sources.iterdir())}
    added |= offline_files.add(folder, s, v, built, policy['sources'], archive.name(s, v), **offline)
    names = sorted(common.tree_files(folder) + ['index.html', offline_files.MANIFEST], key=common.by_parts)
    comps, kinds = inv.components(policy, texts, names)
    index.write_text(notices.page(s, v, commit, comps, texts, policy['sources'], built))
    common.write_sums(folder)
    offline_files.manifest(folder, s, v, kinds, addons)
    data, sums = inv.build(folder, out_sources, v, commit, s, p)
    offline_files.check(folder, data, s, addons)
    release = output/'release'
    inventory_sha = inv.write(data, sums, release)
    offline = archive.build(folder, out_sources, release, release/archive.name(s, v), s)
    report = dict(version=v, tag=common.tag(s, v), commit=commit, inventory_sha256=inventory_sha,
                  snapshot=descriptor, added=added,
                  pages=dict(files=sum(1 for r in data['files'] if 'path' in r),
                             bytes=sum(r['size'] for r in data['files'] if 'path' in r)),
                  release={**{n: list(v_) for n, v_ in built.items()},
                           'inventory.json': [(release/'inventory.json').stat().st_size, inventory_sha],
                           'SHA256SUMS': [(release/'SHA256SUMS').stat().st_size,
                                          common.sha256_file(release/'SHA256SUMS')],
                           offline['name']: [offline['size'], offline['sha256']]})
    (output/'report.json').write_bytes(common.dumps(report))
    return report


if __name__ == '__main__':
    a = sys.argv[1:]
    if len(a) != 9:
        sys.exit(__doc__)
    print(json.dumps(make(a[0], a[1], a[2], a[3], a[4], a[5], a[6], int(a[7]), a[8]), indent=1))
