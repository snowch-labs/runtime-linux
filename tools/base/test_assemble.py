# SPDX-License-Identifier: MIT
"""Small fixtures in place of the RC.4 bundle and the RC.7 paired source."""
import gzip
import hashlib
import io
import json
from pathlib import Path
import re
import subprocess
import tarfile
import tempfile
import unittest
from unittest import mock

import assemble
import disk

SOURCE = b'pretend complete corresponding source\n' * 50
BLOCKS = {'base/0': b'boot block\n' * 30, 'c-dev/0': b'compiler block\n' * 20}
KEPT = {'base/1.bin': b'on demand block\n'}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def sums(files):
    return ''.join(f'{sha(data)}  {name}\n' for name, data in sorted(files.items())).encode()


def site(blocks=BLOCKS, pack_extra=b''):
    pack = gzip.compress(b''.join(blocks.values()) + pack_extra, mtime=0)
    packs = {'boot': [{'path': 'packs/p.gz', 'keys': list(blocks)}], 'gcc': []}
    files = {
        'index.html': b'<!doctype html><title>RC.4</title>',
        'LICENSE': b'MIT\n',
        'common-licenses/GPL-2': b'GPL text\n',
        'profiles.mjs': b'// loader\nconst packs = ' + json.dumps(packs).encode() + b';\nexport {};\n',
        'packs/p.gz': pack,
        **{key + '.bin': data for key, data in BLOCKS.items()},
        **KEPT,
    }
    files['terms.sha256'] = sums({k: files[k] for k in ('LICENSE', 'common-licenses/GPL-2')})
    return files


def tar(path, members):
    """members: name -> bytes, or name -> (type, target) for links."""
    with tarfile.open(path, 'w', format=tarfile.GNU_FORMAT) as archive:
        for name, data in members.items():
            item = tarfile.TarInfo(name)
            if isinstance(data, tuple):
                item.type, item.linkname = data
                archive.addfile(item)
            else:
                item.size = len(data)
                archive.addfile(item, io.BytesIO(data))


def bundle(path, files=None, inventory=None, source=SOURCE):
    files = site() if files is None else files
    members = {'site/' + name: data for name, data in files.items()}
    members['site/SHA256SUMS'] = sums(files) if inventory is None else inventory
    members['sources/' + assemble.SOURCE] = source
    tar(path, members)
    return path


class Fixture(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        files = dict(assemble.FILES)
        url, size, _ = files[assemble.SOURCE]
        files[assemble.SOURCE] = (url, size, sha(SOURCE))
        # test_disk.py tests the disk. Here it stays as it is.
        self.updated = {'sha256': 'the new disk'}
        for patch in (mock.patch.object(assemble, 'FILES', files),
                      mock.patch.object(disk, 'update', side_effect=lambda runtime, packages: self.updated)):
            patch.start()
            self.addCleanup(patch.stop)
        self.runtime = self.root/'out/site/v0.2.0-rc.2'


class BaseTree(Fixture):
    def test_tree_matches_rc4_install(self):
        report = assemble.base_tree(bundle(self.root/'b.tar'), self.runtime, {})
        expected = {k: v for k, v in site().items() if not k.endswith('.bin')} | KEPT
        inventory = (self.runtime/'SHA256SUMS').read_bytes()
        self.assertEqual(inventory, sums(expected))
        found = {p.relative_to(self.runtime).as_posix(): p.read_bytes()
                 for p in self.runtime.rglob('*') if p.is_file()}
        self.assertEqual(found, expected | {'SHA256SUMS': inventory})
        self.assertEqual(report, {'files': len(found), 'bytes': sum(map(len, found.values())),
                                  'removed_blocks': 2, 'disk': self.updated, 'SHA256SUMS': sha(inventory)})

    def test_output_must_be_new(self):
        self.runtime.mkdir(parents=True)
        with self.assertRaisesRegex(ValueError, 'Output exists'):
            assemble.base_tree(bundle(self.root/'b.tar'), self.runtime, {})

    def test_inventory_must_cover_every_file(self):
        files = site()
        listed = sums(files)
        files['extra.txt'] = b'not listed'
        with self.assertRaisesRegex(ValueError, 'differs from its SHA256SUMS'):
            assemble.base_tree(bundle(self.root/'b.tar', files, listed), self.runtime, {})

    def test_changed_file_fails(self):
        files = site()
        listed = sums(files)
        files['index.html'] = b'changed'
        with self.assertRaises(subprocess.CalledProcessError):
            assemble.base_tree(bundle(self.root/'b.tar', files, listed), self.runtime, {})

    def test_changed_licence_fails_terms(self):
        files = site()
        files['LICENSE'] = b'changed\n'
        with self.assertRaises(subprocess.CalledProcessError):
            assemble.base_tree(bundle(self.root/'b.tar', files), self.runtime, {})

    def test_unsafe_inventory_rows(self):
        for row in (b'x  index.html\n', b'%s  ../index.html\n' % b'0'*64, b'%s  /etc/x\n' % b'0'*64,
                    b'%s  a//b\n' % b'0'*64, b'%s index.html\n' % b'0'*64):
            with self.subTest(row=row), self.assertRaises(ValueError):
                assemble.listing(row.decode())
        with self.assertRaisesRegex(ValueError, 'Repeated'):
            assemble.listing(f'{"0"*64}  a\n{"1"*64}  a\n')

    def test_links_fail(self):
        for kind in (tarfile.SYMTYPE, tarfile.FIFOTYPE):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as tmp:
                path = Path(tmp)/'b.tar'
                files = site()
                listed = sums(files)
                bundle(path, files, listed)
                with tarfile.open(path, 'a') as archive:
                    item = tarfile.TarInfo('site/odd')
                    item.type, item.linkname = kind, 'LICENSE'
                    archive.addfile(item)
                with self.assertRaisesRegex(ValueError, 'Link|Special'):
                    assemble.base_tree(path, Path(tmp)/'out/v', {})

    def test_wrong_embedded_source(self):
        with self.assertRaisesRegex(ValueError, 'embedded source'):
            assemble.base_tree(bundle(self.root/'b.tar', source=SOURCE + b'x'), self.runtime, {})

    def test_block_must_match_pack(self):
        changed = dict(BLOCKS, **{'c-dev/0': b'other bytes\n' * 20})
        with self.assertRaisesRegex(ValueError, 'Wrong packed block'):
            assemble.base_tree(bundle(self.root/'b.tar', site(blocks=changed)), self.runtime, {})

    def test_pack_trailing_data(self):
        with self.assertRaisesRegex(ValueError, 'trailing'):
            assemble.base_tree(bundle(self.root/'b.tar', site(pack_extra=b'x')), self.runtime, {})

    def test_size_limit(self):
        with mock.patch.object(assemble, 'LIMIT', 100), self.assertRaisesRegex(ValueError, 'limit'):
            assemble.base_tree(bundle(self.root/'b.tar'), self.runtime, {})


class BaseSource(Fixture):
    def setUp(self):
        super().setUp()
        self.gz = gzip.compress(SOURCE, mtime=0)
        patch = mock.patch.object(assemble, 'BASE', (len(self.gz), sha(self.gz)))
        patch.start()
        self.addCleanup(patch.stop)
        self.target = self.root/'out/release'/assemble.BASE_NAME

    def paired(self, members):
        path = self.root/'paired.tar'
        tar(path, {'OFFLINE.md': b'x', **members, 'c-foundry/review/source-supplement.tar': b'y'})
        return path

    def test_copies_the_member_byte_for_byte(self):
        report = assemble.base_source(self.paired({assemble.MEMBER: self.gz}), self.target)
        self.assertEqual(self.target.read_bytes(), self.gz)
        self.assertEqual(report, {'name': assemble.BASE_NAME, 'bytes': len(self.gz), 'sha256': sha(self.gz)})

    def test_wrong_or_missing_member(self):
        other = gzip.compress(SOURCE + b'x', mtime=0)
        cases = {
            'missing': {},
            'link': {assemble.MEMBER: (tarfile.SYMTYPE, 'OFFLINE.md')},
            'other bytes': {assemble.MEMBER: self.gz[:-1] + bytes([self.gz[-1] ^ 1])},
        }
        for case, members in cases.items():
            with self.subTest(case=case), tempfile.TemporaryDirectory() as tmp:
                with self.assertRaises(ValueError):
                    assemble.base_source(self.paired(members), Path(tmp)/'out/x.gz')
                self.assertFalse(any(Path(tmp).rglob('x.gz*')))
        with mock.patch.object(assemble, 'BASE', (len(other), sha(other))):
            with self.assertRaisesRegex(ValueError, 'does not expand'):
                assemble.base_source(self.paired({assemble.MEMBER: other}), self.target)

    def test_repeated_member(self):
        path = self.root/'paired.tar'
        tar(path, {assemble.MEMBER: self.gz})
        with tarfile.open(path, 'a') as archive:
            item = tarfile.TarInfo(assemble.MEMBER)
            item.size = len(self.gz)
            archive.addfile(item, io.BytesIO(self.gz))
        with self.assertRaisesRegex(ValueError, 'Expected one'):
            assemble.base_source(path, self.target)


class Assemble(Fixture):
    """Both downloads go through fetch with a fake server, then both steps run."""

    def setUp(self):
        super().setUp()
        self.bundle = bundle(self.root/'b.tar').read_bytes()
        gz = gzip.compress(SOURCE, mtime=0)
        tar(self.root/'p.tar', {assemble.MEMBER: gz})
        self.paired = (self.root/'p.tar').read_bytes()
        files = dict(assemble.FILES)
        for name, data in ((assemble.BUNDLE, self.bundle), (assemble.PAIRED, self.paired)):
            files[name] = (files[name][0], len(data), sha(data))
        # The new package and its source, made up, and the base source file they give.
        self.package = {name: name.encode() * 3 for name in (disk.DEB, *disk.SOURCES)}
        made = self.root/'made'
        made.mkdir()
        for name, data in {assemble.BASE_NAME: gz, **self.package}.items():
            (made/name).write_bytes(data)
        with mock.patch.object(disk, 'SOURCE', None), self.assertRaises(ValueError) as failed:
            disk.source(made/assemble.BASE_NAME, {n: made/n for n in self.package}, made/'x.tar')
        size, pin = re.search(r"\((\d+), '(\w+)'\)", str(failed.exception)).groups()
        pins = {name: (len(data), sha(data)) for name, data in self.package.items()}
        for patch in (mock.patch.object(assemble, 'FILES', files),
                      mock.patch.dict(disk.PACKAGE, size=pins[disk.DEB][0], sha256=pins.pop(disk.DEB)[1]),
                      mock.patch.object(disk, 'SOURCES', pins),
                      mock.patch.object(disk, 'SOURCE', (int(size), pin)),
                      mock.patch.object(assemble, 'BASE', (len(gz), sha(gz)))):
            patch.start()
            self.addCleanup(patch.stop)
        self.cache = self.root/'cache'
        self.cache.mkdir()

    def serve(self, broken=None):
        answers = {assemble.FILES[assemble.BUNDLE][0]: self.bundle, assemble.FILES[assemble.PAIRED][0]: self.paired,
                   **{disk.POOLS[0] + name: data for name, data in self.package.items()}}

        def open_url(url, timeout):
            data = answers[url]
            if url == broken:
                data = data[:-1] + bytes([data[-1] ^ 1])
            response = io.BytesIO(data)
            response.status = 200
            return response
        return open_url

    def test_end_to_end(self):
        out = self.root/'out'
        report = assemble.assemble(out, self.cache, open_url=self.serve())
        self.assertEqual(sorted(p.name for p in self.cache.iterdir()), sorted([assemble.BUNDLE, assemble.PAIRED, *self.package]))
        self.assertEqual(sorted(p.relative_to(out).as_posix() for p in out.iterdir()), ['disk-source', 'release', 'site'])
        self.assertTrue((out/'site/v0.2.0-rc.4/SHA256SUMS').is_file())
        self.assertEqual(report['source']['name'], disk.SOURCE_NAME)
        self.assertEqual([p.name for p in (out/'release').iterdir()], [disk.SOURCE_NAME])
        self.assertEqual({p.name for p in (out/'disk-source').iterdir()}, set(disk.SOURCES))
        self.assertEqual({row['name'] for row in report['disk_source']}, set(disk.SOURCES))
        self.assertEqual(report['rc4'], assemble.rc4())
        with self.assertRaisesRegex(ValueError, 'Output exists'):
            assemble.assemble(out, self.cache, open_url=self.serve())

    def test_wrong_download_leaves_nothing(self):
        for name in (assemble.BUNDLE, assemble.PAIRED):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as tmp:
                with self.assertRaisesRegex(ValueError, 'differ'):
                    assemble.assemble(Path(tmp)/'out', Path(tmp), open_url=self.serve(assemble.FILES[name][0]))
                self.assertFalse((Path(tmp)/'out').exists())
                self.assertFalse(any(Path(tmp).glob('*.part')))

    def test_failed_step_removes_output(self):
        with mock.patch.object(assemble, 'LIMIT', 100), self.assertRaisesRegex(ValueError, 'limit'):
            assemble.assemble(self.root/'out', self.cache, open_url=self.serve())
        self.assertFalse((self.root/'out').exists())


class Pins(unittest.TestCase):
    def test_rc4_sources(self):
        # The capture's source list names the rc.4 source asset, which can be
        # downloaded on its own, not the gzip that exists only inside RC.7.
        rc4 = assemble.rc4()
        self.assertEqual(rc4['source'], {
            'name': 'complete-corresponding-source.tar', 'bytes': 816824320,
            'sha256': '9979ae93bf509671d94be769a554af8a1d70cc9c28f0adfc15f3e3780a6a7e08',
            'url': assemble.SHARED + 'v0.1.0-rc.4/complete-corresponding-source.tar',
            'release': assemble.RELEASE_PAGE})
        self.assertEqual(rc4['licences']['bundle']['url'], assemble.FILES[assemble.BUNDLE][0])
        for url in (rc4['notices']['page'], rc4['licences']['page'], rc4['notices']['release']):
            # Not a Pages address: that goes with its version.
            self.assertTrue(url.startswith('https://github.com/snowch-labs/course-and-lab-shared/releases/'), url)

    def test_release_files(self):
        for name, (url, size, pin) in assemble.FILES.items():
            self.assertTrue(url.endswith('/' + name))
            self.assertTrue(assemble.fetch.trusted(url))
            self.assertTrue(size > 0 and assemble.fetch.PIN.fullmatch(pin))
        self.assertEqual(assemble.BASE_NAME, assemble.MEMBER.rsplit('/', 1)[1])

    def test_version_form(self):
        with tempfile.TemporaryDirectory() as tmp, self.assertRaisesRegex(ValueError, 'version'):
            assemble.assemble(Path(tmp)/'out', Path(tmp), version='v0.2.0-rc.01')


if __name__ == '__main__':
    unittest.main()
