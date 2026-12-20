# SPDX-License-Identifier: MIT
"""Check the supplement's pins, copies and repack step without downloading anything."""
import io
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys
import tarfile
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
PIN = re.compile(r'[0-9a-f]{64}')
COMMIT = re.compile(r'[0-9a-f]{40}')
SOURCES = {'snowch-labs/c-foundry', 'snowch-labs/course-and-lab-shared'}
OWN = {'README.md', 'build.sh', 'copies.txt', 'outputs.sha256', 'source.py', 'source.sha256',
       'test_supplement.py'}
ORIGINAL = 'tcc_0.9.27+git20200814.62c30a4a.orig.tar.bz2'
REPACKED = 'tinycc-native.tar.bz2'


def pins(name):
    rows = {}
    for row in (HERE/name).read_text().splitlines():
        pin, sep, path = row.partition('  ')
        assert sep and PIN.fullmatch(pin) and path not in rows, row
        rows[path] = pin
    return rows


def copies():
    rows = []
    for line in (HERE/'copies.txt').read_text().splitlines():
        if line.startswith('#'):
            continue
        rows.append(line.split(' '))
    return rows


class Copies(unittest.TestCase):
    def test_rows(self):
        rows = copies()
        self.assertTrue(rows)
        for row in rows:
            with self.subTest(row=row):
                self.assertEqual(len(row), 4)
                repo, commit, there, here = row
                self.assertIn(repo, SOURCES)
                self.assertRegex(commit, COMMIT)
                for path in (there, here):
                    parts = PurePosixPath(path).parts
                    self.assertFalse(PurePosixPath(path).is_absolute())
                    self.assertFalse({'..', '.'} & set(parts))
                    self.assertRegex(path, r'^[A-Za-z0-9._/+-]+$')
                self.assertTrue((ROOT/here).is_file() and not (ROOT/here).is_symlink())

    def test_every_other_file_is_a_listed_copy(self):
        listed = {Path(row[3]).name for row in copies()}
        present = {p.name for p in HERE.iterdir() if p.is_file()} - {'__pycache__'}
        self.assertEqual(present - OWN, listed)
        self.assertEqual(len(listed), len(copies()))

    def test_licence_grant_travels_with_the_scripts(self):
        grant = (HERE/'BUILD-LICENSE.txt').read_text()
        for name in ('rebuild.sh', 'repack.py'):
            self.assertIn('experiments/rc6/static/' + name, grant)
        self.assertIn('MIT License', grant)
        self.assertTrue((HERE/'session.c').read_text().startswith('// SPDX-License-Identifier: MIT\n'))


class Pins(unittest.TestCase):
    def test_inputs_and_repacked_differ_only_in_the_tinycc_tar(self):
        inputs, repacked = pins('inputs.sha256'), pins('repacked.sha256')
        self.assertEqual(set(inputs) - set(repacked), {ORIGINAL})
        self.assertEqual(set(repacked) - set(inputs), {REPACKED})
        for name in set(inputs) & set(repacked):
            self.assertEqual(inputs[name], repacked[name])

    def test_build_fetches_every_input(self):
        script = (HERE/'build.sh').read_text()
        for name in pins('inputs.sha256'):
            self.assertIn(name + ')', script)
        self.assertIn('--network none', script)
        self.assertIn('FROM debian@sha256:', script)

    def test_outputs(self):
        outputs = pins('outputs.sha256')
        for name in ('session', 'src/tcc', 'src/libtcc1.a', 'src/debian/copyright', 'musl-1.2.3/COPYRIGHT'):
            self.assertIn(name, outputs)
        # The seven headers of TinyCC's own include folder, and no others.
        headers = {name for name in outputs if name.startswith('src/include/')}
        self.assertEqual(headers, {'src/include/' + name for name in (
            'float.h', 'stdalign.h', 'stdarg.h', 'stdbool.h', 'stddef.h', 'stdnoreturn.h', 'varargs.h')})

    def test_build_makes_the_helper_library_offline_from_the_same_source(self):
        script = (HERE/'build.sh').read_text()
        self.assertIn('make -C lib ../libtcc1.a', script)
        self.assertLess(script.index('--network none'), script.index('make -C lib ../libtcc1.a'))

    def test_scripts_parse(self):
        for name in ('rebuild.sh', 'build.sh'):
            subprocess.run(['bash', '-n', HERE/name], check=True)

    def test_readme_rebuilds_from_the_tar_as_build_does(self):
        # The README's steps for someone who has only supplement-source.tar use
        # the image build.sh uses, the same helper library step and the pins.
        script, readme = (HERE/'build.sh').read_text(), (HERE/'README.md').read_text()
        image = re.search(r"<<'DOCKER'\n(.*?)\nDOCKER", script, re.S).group(1).splitlines()
        self.assertEqual(len(image), 2)
        for line in image:
            self.assertIn('   ' + line + '\n', readme)
        for step in ('sha256sum --strict -c SHA256SUMS', '--network none',
                     'bash scripts/rebuild.sh "$PWD/inputs" "$PWD/out" "$PWD/scripts/session.c"',
                     'LC_ALL=C SOURCE_DATE_EPOCH=0 make -C lib ../libtcc1.a',
                     'scripts/outputs.sha256', './cc-static -o tcc tcc.o libtcc.a -lm -lpthread -ldl -s'):
            self.assertIn(step, readme)
        self.assertIn('./cc-static -o ../relinked tcc.o libtcc.a -lm -lpthread -ldl -s', (HERE/'rebuild.sh').read_text())


def tar_bz2(path, members):
    with tarfile.open(path, 'w:bz2', format=tarfile.GNU_FORMAT) as archive:
        for name, data in members.items():
            item = tarfile.TarInfo(name)
            if data is None:
                item.type = tarfile.DIRTYPE
                archive.addfile(item)
            elif isinstance(data, tuple):
                item.type, item.linkname = data
                archive.addfile(item)
            else:
                item.size = len(data)
                archive.addfile(item, io.BytesIO(data))


class Repack(unittest.TestCase):
    """repack.py drops the unused DECUS test and refuses anything but files and folders."""

    BASE = {'tcc.c': b'int main;\n', 'tests': None, 'tests/tests2': None,
            'tests/tests2/46_grep.c': b'decus\n', 'tests/tests2/46_grep.expect': b'out\n',
            'tests/tests2/LICENSE': b'licence\n'}

    def repack(self, members):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        source, target = Path(tmp.name)/'in.tar.bz2', Path(tmp.name)/'out.tar.bz2'
        tar_bz2(source, members)
        result = subprocess.run([sys.executable, '-I', '-B', HERE/'repack.py', source, target],
                                capture_output=True)
        return result, target

    def test_drops_only_the_excluded_test(self):
        result, target = self.repack(self.BASE)
        self.assertEqual(result.returncode, 0, result.stderr)
        with tarfile.open(target) as archive:
            names = archive.getnames()
            self.assertEqual(names, [n for n in self.BASE if '46_grep' not in n])
            self.assertEqual(archive.extractfile('tcc.c').read(), b'int main;\n')

    def test_refuses_links_and_missing_exclusions(self):
        cases = {
            'link': dict(self.BASE, **{'link': (tarfile.SYMTYPE, 'tcc.c')}),
            'missing': {k: v for k, v in self.BASE.items() if k != 'tests/tests2/46_grep.expect'},
        }
        for case, members in cases.items():
            with self.subTest(case=case):
                result, _ = self.repack(members)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(b'ValueError', result.stderr)


def load_source():
    import importlib.util
    spec = importlib.util.spec_from_file_location('supplement_source', HERE/'source.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Source(unittest.TestCase):
    """source.py writes the same tar every time and refuses anything off its pins."""

    def fixture(self):
        import hashlib
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        folder, build = root/'supplement', root/'build'
        folder.mkdir()
        source = load_source()
        for name in source.SCRIPTS:
            (folder/name).write_bytes(b'script ' + name.encode() + b'\n')
        sha = lambda data: hashlib.sha256(data).hexdigest()
        rows = {}
        for name in ('musl.tar.gz', 'tcc.dsc', 'tinycc-native.tar.bz2'):
            data = b'input ' + name.encode()
            where = build/'tools'/name if name == 'tinycc-native.tar.bz2' else build/'inputs'/name
            where.parent.mkdir(parents=True, exist_ok=True)
            where.write_bytes(data)
            rows[name] = sha(data)
        (folder/'repacked.sha256').write_text(''.join(f'{pin}  {name}\n' for name, pin in rows.items()))
        outputs = {}
        for path in source.TEXTS:
            data = b'text ' + path.encode()
            (build/'tools'/path).parent.mkdir(parents=True, exist_ok=True)
            (build/'tools'/path).write_bytes(data)
            outputs[path] = sha(data)
        (folder/'outputs.sha256').write_text(''.join(f'{pin}  {name}\n' for name, pin in outputs.items()))
        return source, folder, build, root

    def test_same_bytes_and_layout(self):
        source, folder, build, root = self.fixture()
        data = source.tar_bytes(source.members(build, folder))
        self.assertEqual(data, source.tar_bytes(source.members(build, folder)))
        pin = source.sha(data)
        report = source.make(build, root/'out', folder, pin=pin)
        self.assertEqual(report[source.TAR]['sha256'], pin)
        self.assertEqual((root/'out'/source.README).read_bytes(), (folder/'README.md').read_bytes())
        with tarfile.open(root/'out'/source.TAR) as archive:
            names = archive.getnames()
            self.assertIn('supplement/SHA256SUMS', names)
            self.assertIn('supplement/inputs/tinycc-native.tar.bz2', names)
            self.assertIn('supplement/licences/TinyCC-copyright', names)
            self.assertIn('supplement/scripts/build.sh', names)
            self.assertTrue(all(item.mtime == 0 and item.uid == 0 for item in archive.getmembers()))

    def test_refuses_another_pin_or_member(self):
        source, folder, build, root = self.fixture()
        with self.assertRaisesRegex(ValueError, 'differs from its pin'):
            source.make(build, root/'out', folder, pin='0' * 64)
        (build/'inputs'/'tcc.dsc').write_bytes(b'changed')
        with self.assertRaisesRegex(ValueError, 'input tcc.dsc differs'):
            source.members(build, folder)

    def test_the_repository_pins_the_tar(self):
        rows = pins('source.sha256')
        self.assertEqual(list(rows), ['supplement-source.tar'])


if __name__ == '__main__':
    unittest.main()
