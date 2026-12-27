# SPDX-License-Identifier: MIT
"""Small fixtures for the update of the C development disk. The Base assembly workflow makes the real one."""
import gzip
import hashlib
import io
import json
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import unittest
from unittest import mock
import urllib.error

import disk

ROOT = Path(__file__).resolve().parents[2]


def sha(data):
    return hashlib.sha256(data).hexdigest()


class Temp(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)


class Replace(Temp):
    def setUp(self):
        super().setUp()
        self.disk, self.package = self.root/'disk', self.root/'package'
        self.pins = {}
        for name in disk.FILES:
            old, new = b'old ' + name.encode(), b'new ' + name.encode()
            self.pins[name] = (sha(old), sha(new))
            for folder, data in ((self.disk, old), (self.package, new)):
                (folder/name).parent.mkdir(parents=True)
                (folder/name).write_bytes(data)
        for folder in (self.disk, self.package):
            (folder/disk.COPYRIGHT).parent.mkdir(parents=True)
            (folder/disk.COPYRIGHT).write_bytes(b'terms')

    def replace(self):
        with mock.patch.object(disk, 'FILES', self.pins):
            disk.replace(self.disk, self.package)

    def test_both_libraries_and_the_directions(self):
        self.replace()
        for name in self.pins:
            self.assertEqual((self.disk/name).read_bytes(), b'new ' + name.encode())
        self.assertEqual((self.disk/disk.DIRECTIONS).read_bytes(), disk.TEXT)
        with self.assertRaisesRegex(ValueError, 'Unexpected file on the disk'):
            self.replace()

    def test_refuses_what_it_does_not_know(self):
        name = next(iter(self.pins))
        for folder, path, message in ((self.disk, name, 'on the disk'), (self.package, name, 'in the package'),
                                      (self.package, disk.COPYRIGHT, 'copyright file')):
            with self.subTest(message=message):
                kept = (folder/path).read_bytes()
                (folder/path).write_bytes(b'something else')
                with self.assertRaisesRegex(ValueError, message):
                    self.replace()
                (folder/path).write_bytes(kept)
                for lib in self.pins:
                    (self.disk/lib).write_bytes(b'old ' + lib.encode())


class Blocks(Temp):
    def test_everything_that_names_a_block_follows(self):
        site = self.root/'site'
        for folder in ('base', 'c-dev', 'packs'):
            (site/folder).mkdir(parents=True)
        (site/'base/0.bin').write_bytes(b'boot')
        for i in range(3):
            (site/f'c-dev/{i}.bin').write_bytes(b'old!')
        (site/'packs/old.gz').write_bytes(b'')
        (site/'c-dev.json').write_text(json.dumps({'chunk': 4, 'base': {'size': 4, 'parts': [sha(b'boot')]},
                                                   'c-dev': {'size': 12, 'parts': []}, 'version': '1'}))
        packs = {'boot': [{'path': 'packs/old.gz', 'keys': ['base/0', 'c-dev/1'], 'sha256': '', 'bytes': 0, 'raw': 8}],
                 'gcc': []}
        inventory = {'/c-dev.json': {}, '/packs/old.gz': {}, '/v86.wasm': {'bytes': 1, 'sha256': 'kept'}}
        (site/'profiles.mjs').write_text('// loader\nconst inventory = ' + json.dumps(inventory) + ';\nconst packs = '
                                         + json.dumps(packs, separators=(',', ':')) + ';\nexport {};\n')
        (self.root/'image').write_bytes(b'aaaabbbbcc')
        disk.write_blocks(site, self.root/'image')
        self.assertEqual([(site/f'c-dev/{i}.bin').read_bytes() for i in range(3)], [b'aaaa', b'bbbb', b'cc'])
        manifest = json.loads((site/'c-dev.json').read_text())
        self.assertEqual(manifest['c-dev'], {'size': 10, 'parts': [sha(b'aaaa'), sha(b'bbbb'), sha(b'cc')]})
        self.assertEqual(manifest['base'], {'size': 4, 'parts': [sha(b'boot')]})
        text = (site/'profiles.mjs').read_text()
        self.assertTrue(text.startswith('// loader\n') and text.endswith('export {};\n'))
        spec = disk.constant(text, 'packs')[1]['boot'][0]
        data = (site/spec['path']).read_bytes()
        self.assertEqual([p.name for p in (site/'packs').iterdir()], [sha(data) + '.gz'])
        self.assertEqual(gzip.decompress(data), b'bootbbbb')
        self.assertEqual(spec, {'path': f'packs/{sha(data)}.gz', 'keys': ['base/0', 'c-dev/1'], 'sha256': sha(data),
                                'bytes': len(data), 'raw': 8})
        listed = disk.constant(text, 'inventory')[1]
        self.assertEqual(listed, {'/v86.wasm': {'bytes': 1, 'sha256': 'kept'},
                                  '/packs/' + sha(data) + '.gz': {'bytes': len(data), 'sha256': sha(data)},
                                  '/c-dev.json': {'bytes': (site/'c-dev.json').stat().st_size,
                                                  'sha256': sha((site/'c-dev.json').read_bytes())}})

    def test_a_disk_of_your_own_and_the_file_that_the_loader_reads(self):
        """SOURCE-README.md, "Put in a library of your own": every checksum follows, and no snapshot is named."""
        runtime, root = self.root/'runtime', self.root/'root'
        (runtime/'c-dev').mkdir(parents=True)
        (root/'usr').mkdir(parents=True)
        (runtime/'c-dev/0.bin').write_bytes(b'old')
        (runtime/'c-dev.json').write_text(json.dumps({'chunk': 4, 'c-dev': {}}))
        (runtime/'loader.mjs').write_bytes(b'loader')
        (runtime/'profile-data.mjs').write_text('export const inventory={},packs={};\nexport const hosted="snapshot";\n')
        with self.assertRaisesRegex(ValueError, 'RUNTIME is a version folder'):
            disk.put(runtime, root)
        (runtime/'profiles.mjs').write_text('const inventory = {"/v86.wasm": {"sha256": "kept"}};\n'
                                            'const packs = {"boot":[],"gcc":[]};\n')
        with mock.patch.object(disk, 'write_image', lambda folder, image: image.write_bytes(b'my disk')):
            disk.put(runtime, root)
        self.assertEqual([(runtime/f'c-dev/{i}.bin').read_bytes() for i in range(2)], [b'my d', b'isk'])
        text = (runtime/'profile-data.mjs').read_text()
        self.assertNotIn('hosted', text)
        inventory, packs = text.removeprefix('export const inventory=').removesuffix(';').split(',packs=')
        self.assertEqual(json.loads(packs), {'boot': [], 'gcc': []})
        profile = (runtime/'c-dev.json').read_bytes()
        self.assertEqual(json.loads(inventory), {
            '/v86.wasm': {'sha256': 'kept'}, '/loader.mjs': {'sha256': sha(b'loader')},
            '/c-dev.json': {'bytes': len(profile), 'sha256': sha(profile)}})

    def test_only_the_row_of_the_package_changes(self):
        other = {'package': 'libc6', 'disk': 'base', 'version': '2'}
        row = {'package': 'libexpat1', 'disk': 'c-dev', 'version': '1', 'sha256': 'x', 'descriptor': 'y', 'notice': 'n'}
        (self.root/'packages.json').write_text(json.dumps([other, row]))
        disk.write_packages(self.root)
        self.assertEqual(json.loads((self.root/'packages.json').read_text()), [other, {
            'package': 'libexpat1', 'disk': 'c-dev', 'version': '2.5.0-1+deb12u6', 'notice': 'n',
            'sha256': disk.PACKAGE['sha256'], 'descriptor': 'linux-base-source.tar: expat_2.5.0-1+deb12u6.dsc'}])
        (self.root/'packages.json').write_text(json.dumps([other]))
        with self.assertRaisesRegex(ValueError, 'packages.json'):
            disk.write_packages(self.root)


class Image(Temp):
    @unittest.skipUnless(shutil.which('sqfstar') and shutil.which('unsquashfs'), 'needs squashfs-tools')
    def test_the_same_files_give_the_same_image(self):
        folder = self.root/'files'
        (folder/'usr/lib').mkdir(parents=True)
        (folder/'usr/lib/b.so.1').write_bytes(b'library' * 40000)
        (folder/'usr/lib/a.so').symlink_to('b.so.1')
        disk.write_image(folder, self.root/'1')
        subprocess.run(['unsquashfs', '-quiet', '-no-progress', '-d', self.root/'again', self.root/'1'],
                       check=True, stdout=subprocess.DEVNULL)
        disk.write_image(self.root/'again', self.root/'2')
        self.assertEqual((self.root/'1').read_bytes(), (self.root/'2').read_bytes())

    def test_refuses_another_version_of_the_tool(self):
        answer = subprocess.CompletedProcess([], 0, 'sqfstar version 4.7 (2026/01/01)\n', '')
        with mock.patch.object(disk.subprocess, 'run', return_value=answer):
            with self.assertRaisesRegex(ValueError, '4.6.1 is needed'):
                disk.write_image(self.root, self.root/'image')


class Inputs(Temp):
    def test_the_dated_archive_when_the_pool_has_moved_on(self):
        data = {name: name.encode() for name in (disk.DEB, *disk.SOURCES)}
        asked = []

        def open_url(url, timeout):
            asked.append(url)
            if url.startswith(disk.POOLS[0]):
                raise urllib.error.HTTPError(url, 404, 'gone', {}, None)
            response = io.BytesIO(data[url.rsplit('/', 1)[1]])
            response.status = 200
            return response
        pins = {n: (len(d), sha(d)) for n, d in data.items()}
        size, pin = pins.pop(disk.DEB)
        with mock.patch.dict(disk.PACKAGE, size=size, sha256=pin), mock.patch.object(disk, 'SOURCES', pins), \
                mock.patch.object(disk.fetch.time, 'sleep'):
            got = disk.inputs(self.root, open_url)
        self.assertEqual({n: p.read_bytes() for n, p in got.items()}, data)
        self.assertTrue(any(url.startswith(disk.POOLS[1]) for url in asked))


class Source(Temp):
    def test_the_old_source_unchanged_and_the_new_beside_it(self):
        base = self.root/'complete-corresponding-source.tar.gz'
        base.write_bytes(b'the RC.4 source')
        got = {}
        for name in disk.SOURCES:
            got[name] = self.root/name
            got[name].write_bytes(name.encode())
        target = self.root/'out.tar'
        with self.assertRaisesRegex(ValueError, 'differs from its pin') as failed:
            disk.source(base, got, target)
        self.assertFalse(target.exists() or any(self.root.glob('*.part')))
        size, pin = str(failed.exception).split('(')[1].rstrip(')').split(', ')
        with mock.patch.object(disk, 'SOURCE', (int(size), pin.strip("'"))):
            disk.source(base, got, target)
        with tarfile.open(target) as archive:
            found = {m.name.removeprefix('linux-base-source/'): archive.extractfile(m).read() for m in archive}
        self.assertEqual(found, {'README.md': (disk.HERE/disk.README).read_bytes(), base.name: b'the RC.4 source',
                                 **{'expat/' + name: name.encode() for name in disk.SOURCES}})


class Pins(unittest.TestCase):
    def test_the_other_files_that_name_the_disk(self):
        self.assertIn(f"const PROFILES = '{disk.PROFILES}';", (ROOT/'tools/capture/stage.cjs').read_text())
        row = json.loads((ROOT/'release/components.json').read_text())['sources'][disk.SOURCE_NAME]['carried']
        self.assertEqual((row['size'], row['sha256']), disk.SOURCE)

    def test_the_directions_give_this_runtimes_addresses(self):
        site = json.loads((ROOT/'release/site.json').read_text())
        text = disk.TEXT.decode()
        self.assertIn(f"\n{site['origin']}{site['folder']}{disk.FIRST}/index.html\n", text)
        self.assertIn(f"\nhttps://github.com/{site['repository']}/releases/tag/{site['runtime']}-{disk.FIRST}\n", text)

    def test_downloads(self):
        for pool in disk.POOLS:
            self.assertTrue(disk.fetch.trusted(pool + disk.DEB))
        self.assertIn(disk.PACKAGE['descriptor'], disk.SOURCES)


if __name__ == '__main__':
    unittest.main()
