# SPDX-License-Identifier: MIT
"""Update Debian packages on the RC.4 C development disk, and make the base source that goes with it.

The RC.4 disk is one squashfs image cut into blocks. This rebuilds it from its
own files with a few of them replaced:

- PACKAGE, a security update of a package already on the disk. Its two
  library files take the place of the old ones. Nothing else of the package
  is on the disk but its copyright file, which must be the same;
- SOURCE.txt, which says where the notices and the source are (section 2 of
  the runtime release contract, "Directions for third parties").

The image is written as shared's platform/guest/build.py (write_squashfs)
wrote it, at commit e1382c1: the files in name order through sqfstar of
squashfs-tools 4.6.1, with fixed owners and times. From unchanged files this
gives the RC.4 image byte for byte, so the new image differs only by the new
files and by where the others lie. Everything is pinned: the package, the old
files, the new image, and the loader file that names every new block and pack.
A difference is a failure. Never change a pin to match another result without
finding out why it differs.

It then writes what depends on the image: the blocks, c-dev.json, the packs
that boot reads, the pins in profiles.mjs and the package's row in
packages.json. The base disk, the kernel and the boot archive stay as they are.

To put a library of your own on the disk of a released version, see
SOURCE-README.md: `disk.py RUNTIME ROOT` writes the changed files into it.

The base source of RC.4 has the old package's source. So source() makes one new
file, linux-base-source.tar, with that file unchanged and the new package's
source beside it.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import zlib

import fetch

HERE = Path(__file__).resolve().parent
# Debian removes a package from its pool when a newer one replaces it. Its
# archive of all versions keeps it at the same path under a date.
POOLS = ('https://security.debian.org/debian-security/pool/updates/main/e/expat/',
         'https://snapshot.debian.org/archive/debian-security/20261226T000000Z/pool/updates/main/e/expat/')
# name: (size, SHA-256), from the Packages and Sources lists that Debian signs.
DEB = 'libexpat1_2.5.0-1+deb12u6_amd64.deb'
SOURCES = {
    'expat_2.5.0-1+deb12u6.dsc':
        (2032, 'd2e94b02e0b74273163249eb9e9baff0addef2b40def864f9f11e2ec1543fd46'),
    'expat_2.5.0-1+deb12u6.debian.tar.xz':
        (83092, '665dd69d4259d7fd7c0bc4bf4caff586eeb47315c1fbc65137b5998dc3880468'),
    'expat_2.5.0.orig.tar.gz':
        (8320988, 'ab00ee05c7067fd10a35c5d2a4922ebba746ddd50ff83b79c828da17bbdf1757'),
}
PACKAGE = {
    'name': 'libexpat1', 'version': '2.5.0-1+deb12u6', 'descriptor': 'expat_2.5.0-1+deb12u6.dsc',
    'size': 110832, 'sha256': 'ab185e13e7c2d81f727424f3d9df1437ddf514ecff897783f02d736d98979ee6',
}
# path on the disk: (SHA-256 of the RC.4 file, of the new file)
FILES = {
    'lib/x86_64-linux-gnu/libexpat.so.1.8.10': (
        'b342d94f6a71df596f19b1b0d4d3af9b883f0333027de6c3fc0dbc9ff8c45057',
        'a0fbb882d2b454a933291f94f42be760f9f4e116898c58a12747423bcd3ebe5f'),
    'usr/lib/x86_64-linux-gnu/libexpatw.so.1.8.10': (
        '6f7215c077f0d1808e667c7bafeb17aa8512b0b69798bd394f5ad945e78a1515',
        '3728d48720eecff112d4cd67bceb76083f17b3b2aa7afd021569fe0d5e68f8cf'),
}
COPYRIGHT = 'usr/share/doc/libexpat1/copyright'
# The first runtime version with this disk. A later version that keeps the disk keeps this text.
DIRECTIONS = 'usr/share/doc/runtime-linux/SOURCE.txt'
FIRST = 'v0.2.0-rc.4'
TEXT = f'''This Linux is part of runtime-linux.
Its notices and licences, and links to its source:
https://snowch-labs.github.io/runtime-linux/{FIRST}/index.html
The release page, with every source file:
https://github.com/snowch-labs/runtime-linux/releases/tag/runtime-linux-{FIRST}
'''.encode()
OLD_IMAGE = (215617536, '2d95495d536a699b957ffe9eb4751b0b824c540ae334b529d6680f4af5b93b59')
IMAGE = (215625728, '46fa2f5e330be63fac2687085301b4cd72e9e315c085a2f79d82596a91e9af28')
# profiles.mjs names c-dev.json and every pack by SHA-256, and c-dev.json every block. tools/capture/stage.cjs
# pins this file as well.
PROFILES = '6199111f2d85e750cbf7447883ec7ca03f2aff7e1d71612b0fcad92db7298468'
SOURCE_NAME = 'linux-base-source.tar'
SOURCE = (798720000, '9adee73a8263ccd4a6898dcacabeaf1cf3cf38249f4f6fa9d5cb4f4e36b22fa4')
README = 'SOURCE-README.md'


def require(condition, message):
    if not condition:
        raise ValueError(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def inputs(cache, open_url=None):
    """The package and its source files in cache, each checked against its pin."""
    got = {}
    for name, (size, pin) in {DEB: (PACKAGE['size'], PACKAGE['sha256']), **SOURCES}.items():
        for pool in POOLS:
            try:
                got[name] = fetch.fetch(pool + name, size, pin, cache/name, open_url)
                break
            except OSError:
                if pool == POOLS[-1]:
                    raise
    return got


def tree_entries(root):
    """(name, path) of everything under root, in the order of the names."""
    found = []
    for folder, folders, files in os.walk(root):
        found += [os.path.join(folder, name) for name in folders + files]
    return sorted((os.path.relpath(path, root), path) for path in found)


def write_image(root, image):
    """Write root as RC.4 was written. See the note at the top."""
    version = subprocess.run(['sqfstar', '-version'], capture_output=True, text=True).stdout.split('\n')[0]
    require('version 4.6.1' in version, 'squashfs-tools 4.6.1 is needed, not ' + repr(version))
    command = ['sqfstar', '-quiet', '-no-progress', '-reproducible', '-mkfs-time', '0', '-all-time', '0',
               '-force-uid', '0', '-force-gid', '0', '-no-xattrs', '-b', '131072', '-comp', 'lz4', '-Xhc', str(image)]
    with subprocess.Popen(command, stdin=subprocess.PIPE) as proc:
        with tarfile.open(fileobj=proc.stdin, mode='w|', format=tarfile.GNU_FORMAT) as out:
            for name, path in tree_entries(root):
                info = tarfile.TarInfo(name)
                mode = os.lstat(path).st_mode
                info.mode = stat.S_IMODE(mode)
                if stat.S_ISDIR(mode):
                    info.type = tarfile.DIRTYPE
                    out.addfile(info)
                elif stat.S_ISLNK(mode):
                    info.type, info.linkname = tarfile.SYMTYPE, os.readlink(path)
                    out.addfile(info)
                else:
                    require(stat.S_ISREG(mode), 'Special file on the disk: ' + name)
                    info.size = os.lstat(path).st_size
                    with open(path, 'rb') as stream:
                        out.addfile(info, stream)
        proc.stdin.close()
        require(proc.wait() == 0, 'sqfstar failed')


def replace(root, package):
    """Put the package's libraries and SOURCE.txt in root. Everything else of the package must be known."""
    text = (package/COPYRIGHT).read_bytes()
    require((root/COPYRIGHT).read_bytes() == text, 'The copyright file of the package changed')
    for name, (old, new) in FILES.items():
        target, data = root/name, (package/name).read_bytes()
        require(target.is_file() and not target.is_symlink() and target.stat().st_nlink == 1
                and sha(target.read_bytes()) == old, 'Unexpected file on the disk: ' + name)
        require(sha(data) == new, 'Unexpected file in the package: ' + name)
        target.write_bytes(data)
    directions = root/DIRECTIONS
    require(not directions.parent.exists(), 'Already on the disk: ' + DIRECTIONS)
    directions.parent.mkdir()
    directions.parent.chmod(0o755)
    directions.write_bytes(TEXT)
    directions.chmod(0o644)


def check_image(image, pin, what):
    require((image.stat().st_size, file_sha(image)) == pin, what)


def file_sha(path):
    with open(path, 'rb') as stream:
        return fetch.digest(stream)


def pack(data):
    """gzip with no name and no time."""
    z = zlib.compressobj(9, zlib.DEFLATED, 31)
    return z.compress(data) + z.flush()


def constant(text, name):
    row = re.search(fr'^const {name} = (.*);$', text, re.M)
    require(row, 'profiles.mjs has no ' + name)
    return row[1], json.loads(row[1])


def write_blocks(runtime, image):
    """Cut image into blocks and write what names them: c-dev.json, the packs and profiles.mjs."""
    manifest = json.loads((runtime/'c-dev.json').read_text())
    chunk, parts = manifest['chunk'], []
    for path in (runtime/'c-dev').iterdir():
        path.unlink()
    with image.open('rb') as stream:
        while block := stream.read(chunk):
            (runtime/'c-dev'/f'{len(parts)}.bin').write_bytes(block)
            parts.append(sha(block))
    manifest['c-dev'] = {'parts': parts, 'size': image.stat().st_size}
    (runtime/'c-dev.json').write_text(json.dumps(manifest, indent=2) + '\n')

    text = (runtime/'profiles.mjs').read_text()
    old_inventory, inventory = constant(text, 'inventory')
    old_packs, packs = constant(text, 'packs')

    def entry(data):
        return {'bytes': len(data), 'sha256': sha(data)}
    inventory['/c-dev.json'] = entry((runtime/'c-dev.json').read_bytes())
    for spec in packs['boot'] + packs['gcc']:
        raw = b''.join((runtime/(key + '.bin')).read_bytes() for key in spec['keys'])
        data = pack(raw)
        (runtime/spec['path']).unlink()
        del inventory['/' + spec['path']]
        spec.update(path=f'packs/{sha(data)}.gz', sha256=sha(data), bytes=len(data), raw=len(raw))
        (runtime/spec['path']).write_bytes(data)
        inventory['/' + spec['path']] = entry(data)
    for old, new in ((old_inventory, json.dumps(inventory, sort_keys=True)),
                     (old_packs, json.dumps(packs, separators=(',', ':')))):
        require(text.count(old) == 1, 'Unexpected profiles.mjs')
        text = text.replace(old, new)
    (runtime/'profiles.mjs').write_text(text)


def write_data(runtime):
    """profile-data.mjs from profiles.mjs, as overlay() in tools/capture/stage.cjs writes it. loader.mjs reads it.

    A snapshot belongs to the disk that it was made with. So this leaves out the row that names one, and Linux boots
    without it."""
    text = (runtime/'profiles.mjs').read_text()
    inventory, packs = constant(text, 'inventory')[1], constant(text, 'packs')[1]
    inventory['/loader.mjs'] = {'sha256': file_sha(runtime/'loader.mjs')}
    (runtime/'profile-data.mjs').write_text(f'export const inventory={json.dumps(inventory)},packs={json.dumps(packs)};')


def put(runtime, root):
    """Write the files under root as the C disk of a released version folder. For a disk of your own."""
    require(all((runtime/name).is_file() for name in ('c-dev.json', 'profiles.mjs', 'loader.mjs')) and (root/'usr').is_dir(),
            'RUNTIME is a version folder with loader.mjs, and ROOT the unpacked disk')
    with tempfile.TemporaryDirectory(dir=runtime.parent) as tmp:
        write_image(root, Path(tmp)/'image')
        write_blocks(runtime, Path(tmp)/'image')
    write_data(runtime)


def write_packages(runtime):
    """The package's row in packages.json."""
    rows = json.loads((runtime/'packages.json').read_text())
    found = [row for row in rows if row['package'] == PACKAGE['name']]
    require(len(found) == 1 and found[0]['disk'] == 'c-dev', 'Unexpected packages.json')
    found[0].update(version=PACKAGE['version'], sha256=PACKAGE['sha256'],
                    descriptor=f"{SOURCE_NAME}: {PACKAGE['descriptor']}")
    (runtime/'packages.json').write_text(json.dumps(rows, indent=2, sort_keys=True) + '\n')


def update(runtime, got):
    """Rebuild the C disk in the unpacked RC.4 tree, whose blocks are all there as files."""
    size = json.loads((runtime/'c-dev.json').read_text())['c-dev']['size']
    with tempfile.TemporaryDirectory(dir=runtime.parent) as tmp:
        work = Path(tmp)
        with (work/'old').open('wb') as out:
            for i in range(len(list((runtime/'c-dev').iterdir()))):
                out.write((runtime/'c-dev'/f'{i}.bin').read_bytes())
        require(size == OLD_IMAGE[0], 'Unexpected RC.4 disk')
        check_image(work/'old', OLD_IMAGE, 'Unexpected RC.4 disk')
        subprocess.run(['unsquashfs', '-quiet', '-no-progress', '-no-xattrs', '-d', work/'root', work/'old'],
                       check=True, stdout=subprocess.DEVNULL)
        (work/'old').unlink()
        subprocess.run(['dpkg-deb', '-x', got[DEB], work/'package'], check=True)
        replace(work/'root', work/'package')
        write_image(work/'root', work/'new')
        found = (work/'new').stat().st_size, file_sha(work/'new')
        require(found == IMAGE, f'The new disk differs from its pin: {found}')
        write_blocks(runtime, work/'new')
    write_packages(runtime)
    found = file_sha(runtime/'profiles.mjs')
    require(found == PROFILES, 'The new profiles.mjs differs from its pin: ' + found)
    return {'package': f"{PACKAGE['name']} {PACKAGE['version']}", 'size': IMAGE[0], 'sha256': IMAGE[1]}


def source(base, got, target):
    """linux-base-source.tar: the RC.4 base source unchanged, the new package's source and a README."""
    members = {'README.md': HERE/README, base.name: base, **{'expat/' + name: got[name] for name in SOURCES}}
    part = target.with_name(target.name + '.part')
    with tarfile.open(part, 'x', format=tarfile.GNU_FORMAT) as out:
        for name, path in sorted(members.items()):
            info = tarfile.TarInfo('linux-base-source/' + name)
            info.size, info.mode = path.stat().st_size, 0o644
            with path.open('rb') as stream:
                out.addfile(info, stream)
    found = part.stat().st_size, file_sha(part)
    if found != SOURCE:
        part.unlink()
        raise ValueError(f'{target.name} differs from its pin: {found}')
    part.rename(target)
    return {'name': target.name, 'bytes': found[0], 'sha256': found[1]}


def listed():
    """The new package's source files, as the capture report names them."""
    return [{'name': name, 'bytes': size, 'sha256': pin} for name, (size, pin) in SOURCES.items()]


def copy_sources(got, folder):
    folder.mkdir(parents=True)
    for name in SOURCES:
        shutil.copyfile(got[name], folder/name)


if __name__ == '__main__':
    if len(sys.argv) != 3:
        raise SystemExit('Usage: disk.py RUNTIME ROOT. See SOURCE-README.md.')
    put(Path(sys.argv[1]), Path(sys.argv[2]))
