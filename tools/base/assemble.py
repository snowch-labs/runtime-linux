# SPDX-License-Identifier: MIT
"""Assemble the runtime's base tree and base source from reviewed release files.

Ported from shared's pages/rc4.py (install) at commit e1382c1, which builds
the RC.4 runtime that shared Pages and C Foundry serve. The base tree is the
`site/` folder of the RC.4 offline bundle with the same checks and the same
duplicate disk blocks removed. Kept from rc4.py:

- both inventories in the bundle, SHA256SUMS and terms.sha256, must pass;
- the source embedded in the bundle must have the pinned SHA-256;
- a disk block is removed only after its bytes match the pack that holds
  it, and a pack may have no trailing data;
- SHA256SUMS is written again in the same form;
- the tree must stay under a size limit.

Changed from rc4.py, because the runtime is not shared's Pages site:

- no source mirror on Pages. The base source is a release file. The RC.4
  part of it is copied byte for byte from the RC.7 paired source, not
  compressed again, as section 3 of the runtime release contract asks;
- one Debian package on the C development disk is newer: disk.py puts it in
  and says how. So the base source on the release is a new file, which holds
  the RC.4 base source unchanged and the new package's source;
- the RC.4 notices pages are not restyled or relinked. They stay as the
  bundle has them, so terms.sha256 still covers them. The runtime's own
  notices page is later work;
- the tree may not hold links or special files, and every file must be
  listed in SHA256SUMS;
- the size limit is the contract's 1,000,000,000 bytes, not 1 GiB.

The output has three folders: site/<version>/ for Pages, release/ for the
base source, and disk-source/ for the new package's source, which a capture
uploads beside its snapshot. Nothing here captures a snapshot or adds a loader.

Usage: assemble.py OUTPUT [CACHE]
CACHE keeps the downloads. Files already in it are checked, not fetched.
"""
import gzip
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile

import disk
import fetch

VERSION = 'v0.2.0-rc.4'
SHARED = 'https://github.com/snowch-labs/course-and-lab-shared/releases/download/'
SOURCE = 'complete-corresponding-source.tar'
BUNDLE = 'complete-offline-release.tar'
PAIRED = 'c-foundry-source.tar'
# name: (url, size, SHA-256). The RC.4 pins are rc4.py's. The RC.7 pin is
# its release notes' and GitHub's asset digest.
FILES = {
    SOURCE: (SHARED + 'v0.1.0-rc.4/' + SOURCE, 816824320,
             '9979ae93bf509671d94be769a554af8a1d70cc9c28f0adfc15f3e3780a6a7e08'),
    BUNDLE: (SHARED + 'v0.1.0-rc.4/' + BUNDLE, 1106135040,
             '0423afb6242fbd0dab8db1ab16158f88d0217785a92cb5745a1cb0ad234e3dca'),
    PAIRED: (SHARED + 'v0.1.0-rc.7/' + PAIRED, 792381440,
             'ba7d605f73ba21cbc1ecf434a991b4da5f57c241178b1fbaf9741b18e8f660c0'),
}
# The RC.4 base source gzip inside the RC.7 paired source. C Foundry's
# build.py pins it as GZIP_SIZE and GZIP_SHA. It expands to the RC.4 source.
MEMBER = 'course-and-lab-shared/linux/' + SOURCE + '.gz'
BASE = (790303732, 'ad14eda8be42ba91b8c35626e9b8aba6dd160884ef2262201fd6e680023a7613')
BASE_NAME = SOURCE + '.gz'
# Where rc.4's notices and licence texts are: its release page, and the
# offline bundle there (pinned above), which holds them as files. This build
# needs that bundle, so it stays. Not shared's Pages copy of the rc.4 runtime:
# it goes away with that version.
RELEASE_PAGE = 'https://github.com/snowch-labs/course-and-lab-shared/releases/tag/v0.1.0-rc.4'
LIMIT = 1_000_000_000
NUMBER = '(?:0|[1-9][0-9]*)'
VERSION_FORM = re.compile(fr'v{NUMBER}\.{NUMBER}\.{NUMBER}(?:-rc\.{NUMBER})?')


def require(condition, message):
    if not condition:
        raise ValueError(message)


digest = fetch.digest


def listing(text):
    """Read sha256sum rows. Paths must be relative, plain and listed once."""
    rows = {}
    for row in text.splitlines():
        pin, sep, name = row.partition('  ')
        path = PurePosixPath(name)
        require(sep and fetch.PIN.fullmatch(pin), 'Bad inventory row')
        require(name and not path.is_absolute() and path.as_posix() == name
                and not {'..', '.', ''} & set(name.split('/')), 'Unsafe inventory path ' + name)
        require(name not in rows, 'Repeated inventory path ' + name)
        rows[name] = pin
    return rows


def files(root):
    """Every file under root. Links and special files fail."""
    found = []
    for path in sorted(root.rglob('*')):
        require(not path.is_symlink(), 'Link in tree ' + path.relative_to(root).as_posix())
        if not path.is_dir():
            require(path.is_file(), 'Special file in tree ' + path.relative_to(root).as_posix())
            found.append(path)
    return found


def sha256sum(root, inventory):
    subprocess.run(['sha256sum', '--strict', '--quiet', '-c', inventory], cwd=root, check=True)


def unpack_packs(runtime):
    # Only C development is launched. Its loader checks packs and each decompressed block.
    loader = (runtime/'profiles.mjs').read_text()
    packs = json.loads(re.search(r'^const packs = (.*);$', loader, re.M)[1])
    removed = 0
    for spec in packs['boot'] + packs['gcc']:
        with gzip.open(runtime/spec['path']) as pack:
            for key in spec['keys']:
                block = runtime/(key+'.bin')
                require(pack.read(block.stat().st_size) == block.read_bytes(), 'Wrong packed block')
                block.unlink()
                removed += 1
            require(not pack.read(1), 'Unexpected trailing data')
    return removed


def base_tree(bundle, runtime, packages):
    """Unpack site/ from the checked bundle into runtime, which must not exist, and update the C disk.

    packages: the new Debian package and its source, from disk.inputs().
    """
    require(not runtime.exists(), 'Output exists: ' + str(runtime))
    runtime.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=runtime.parent) as tmp:
        subprocess.run(['tar', '-xf', bundle, '--no-same-owner', '-C', tmp, 'site'], check=True)
        Path(tmp, 'site').rename(runtime)
    listed = listing((runtime/'SHA256SUMS').read_text())
    present = {p.relative_to(runtime).as_posix() for p in files(runtime)}
    require(present == set(listed) | {'SHA256SUMS'}, 'Bundle site differs from its SHA256SUMS')
    sha256sum(runtime, 'SHA256SUMS')
    listing((runtime/'terms.sha256').read_text())
    sha256sum(runtime, 'terms.sha256')
    with subprocess.Popen(['tar', '-xOf', bundle, 'sources/'+SOURCE], stdout=subprocess.PIPE) as proc:
        require(digest(proc.stdout) == FILES[SOURCE][2] and proc.wait() == 0, 'Wrong embedded source')
    updated = disk.update(runtime, packages)
    removed = unpack_packs(runtime)
    sha256sum(runtime, 'terms.sha256')
    with (runtime/'SHA256SUMS').open('w') as sums:
        for p in files(runtime):
            if p != runtime/'SHA256SUMS':
                sums.write(hashlib.sha256(p.read_bytes()).hexdigest()+'  '+p.relative_to(runtime).as_posix()+'\n')
    total = sum(p.stat().st_size for p in files(runtime))
    require(total < LIMIT, 'Tree exceeds the Pages limit')
    return {'files': len(files(runtime)), 'bytes': total, 'removed_blocks': removed, 'disk': updated,
            'SHA256SUMS': hashlib.sha256((runtime/'SHA256SUMS').read_bytes()).hexdigest()}


def base_source(paired, target):
    """Copy the base source gzip out of the checked RC.7 paired source, byte for byte."""
    require(not (target.exists() or target.is_symlink()), 'Output exists: ' + str(target))
    size, pin = BASE
    with tarfile.open(paired, 'r:') as archive:
        found = [item for item in archive.getmembers() if item.name == MEMBER]
        require(len(found) == 1 and found[0].isfile() and found[0].size == size,
                'Expected one regular member ' + MEMBER)
        target.parent.mkdir(parents=True, exist_ok=True)
        part = target.with_name(target.name + '.part')
        try:
            with archive.extractfile(found[0]) as stream, part.open('xb') as out:
                shutil.copyfileobj(stream, out, fetch.CHUNK)
            fetch.check(part, size, pin)
            with gzip.open(part) as stream:
                require(digest(stream) == FILES[SOURCE][2], 'Base source does not expand to the RC.4 source')
        except BaseException:
            part.unlink(missing_ok=True)
            raise
    part.rename(target)
    return {'name': target.name, 'bytes': size, 'sha256': pin}


def rc4():
    """The rc.4 base source asset, and where rc.4's notices and licence texts are.

    assemble() checks these source bytes twice: the copy inside the bundle and
    the expanded base gzip must both have this SHA-256.
    """
    url, size, pin = FILES[SOURCE]
    bundle_url, bundle_size, bundle_pin = FILES[BUNDLE]
    return {
        'source': {'name': SOURCE, 'url': url, 'bytes': size, 'sha256': pin, 'release': RELEASE_PAGE},
        'notices': {'page': RELEASE_PAGE, 'release': RELEASE_PAGE},
        'licences': {'page': RELEASE_PAGE,
                     'bundle': {'name': BUNDLE, 'url': bundle_url, 'bytes': bundle_size, 'sha256': bundle_pin,
                                'members': ['site/index.html', 'site/terms.html', 'site/licences/']}},
    }


def assemble(output, cache, version=VERSION, open_url=None):
    require(VERSION_FORM.fullmatch(version), 'Unexpected version')
    require(not output.exists(), 'Output exists: ' + str(output))
    cache.mkdir(parents=True, exist_ok=True)
    got = {}
    for name in (BUNDLE, PAIRED):
        url, size, pin = FILES[name]
        got[name] = fetch.fetch(url, size, pin, cache/name, open_url)
    packages = disk.inputs(cache, open_url)
    output.mkdir(parents=True)
    try:
        tree = base_tree(got[BUNDLE], output/'site'/version, packages)
        rc4_source = output/BASE_NAME
        base_source(got[PAIRED], rc4_source)
        (output/'release').mkdir()
        made = disk.source(rc4_source, packages, output/'release'/disk.SOURCE_NAME)
        rc4_source.unlink()
        disk.copy_sources(packages, output/'disk-source')
        report = {'version': version, 'tree': tree, 'source': made, 'disk_source': disk.listed(), 'rc4': rc4()}
    except BaseException:
        # Fail closed: leave no partial output behind.
        shutil.rmtree(output)
        raise
    print(json.dumps(report, indent=1), flush=True)
    return report


if __name__ == '__main__':
    if len(sys.argv) not in (2, 3):
        raise SystemExit(__doc__.rsplit('Usage: ', 1)[1])
    if len(sys.argv) == 3:
        assemble(Path(sys.argv[1]), Path(sys.argv[2]))
    else:
        with tempfile.TemporaryDirectory() as tmp:
            assemble(Path(sys.argv[1]), Path(tmp))
