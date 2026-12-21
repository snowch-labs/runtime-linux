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
       'test_supplement.py', 'linkcheck.py', 'GCC-RUNTIME-NOTICE.txt'}
# COPYING.RUNTIME of the GCC 14.2.0 source, byte for byte. The notice gives its SHA-256.
EXCEPTION = 'GCC-exception-3.1.txt'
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
        self.assertEqual(present - OWN - {EXCEPTION}, listed)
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


def load(name):
    import importlib.util
    spec = importlib.util.spec_from_file_location('supplement_' + name, HERE/(name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


GCC = '/usr/lib/gcc/x86_64-linux-gnu/14'


def link_map(loads, members=()):
    """A GNU ld map with the given LOAD lines and archive members, laid out as ld 2.44 writes it."""
    lines = ['Archive member included to satisfy reference by file (symbol)', '']
    for archive, member in members:
        lines += [f'{archive}({member})', '                              /tmp/cc1.o (sym)']
    lines += ['libtcc.a(tccelf.o)            tcc.o (tcc_new)', '', 'Merging program properties', '',
              'Removed property 0xc0000002 to merge /w/musl/lib/crti.o (0x3) and tcc.o (not found)', '',
              'Discarded input sections', '',
              ' .text          0x0000000000000000        0x0 /w/musl/lib/crti.o', '',
              'Memory Configuration', '', 'Name             Origin             Length             Attributes',
              '*default*        0x0000000000000000 0xffffffffffffffff', '',
              'Linker script and memory map', '']
    lines += ['LOAD ' + path for path in loads]
    lines += ['                [!provide]                        PROVIDE (__executable_start = SEGMENT_START ("text-segment", 0x400000))',
              ' .text          0x00000000004012a0       0xb9 ' + GCC + '/crtbeginS.o']
    return '\n'.join(lines) + '\n'


SHIPPED = ['/w/musl/lib/Scrt1.o', '/w/musl/lib/crti.o', GCC + '/crtbeginS.o', 'tcc.o', 'libtcc.a',
           '/w/musl/lib/libm.a', GCC + '/libgcc.a', GCC + '/libgcc_eh.a', '/w/musl/lib/libc.a',
           GCC + '/libgcc.a', GCC + '/libgcc_eh.a', '/w/musl/lib/libc.a', GCC + '/crtendS.o',
           '/w/musl/lib/crtn.o']


class LinkCheck(unittest.TestCase):
    """linkcheck.py passes the shipped link and refuses any other GCC or system code."""

    def test_the_shipped_link_passes(self):
        check = load('linkcheck').check
        report = check(link_map(SHIPPED, [('/w/musl/lib/libc.a', 'printf.lo')]), GCC)
        self.assertEqual(report['gcc_objects'], ['crtbeginS.o', 'crtendS.o'])
        self.assertEqual(report['gcc_archives_searched'], ['libgcc.a', 'libgcc_eh.a'])
        self.assertEqual(report['archive_members'], 2)
        self.assertEqual(check(link_map(SHIPPED), GCC + '/'), report | {'archive_members': 1})

    def test_refuses_what_the_notice_does_not_name(self):
        linkcheck = load('linkcheck')
        cases = {
            'libgcc member': (link_map(SHIPPED, [(GCC + '/libgcc.a', '_udivti3.o')]), 'Uses _udivti3.o from GCC archive'),
            'libgcc_eh member': (link_map(SHIPPED, [(GCC + '/libgcc_eh.a', 'unwind-dw2.o')]), 'from GCC archive'),
            'another GCC object': (link_map(SHIPPED + [GCC + '/crtfastmath.o']), 'Links GCC file'),
            'a GCC object in a subfolder': (link_map(SHIPPED + [GCC + '/32/crtbeginS.o']), 'Links GCC file'),
            'glibc': (link_map(SHIPPED + ['/usr/lib/x86_64-linux-gnu/crt1.o']), 'Links system file'),
            'a glibc member': (link_map(SHIPPED, [('/usr/lib/x86_64-linux-gnu/libc.a', 'printf.o')]), 'system archive'),
            'no crtendS.o': (link_map([p for p in SHIPPED if not p.endswith('crtendS.o')]), 'Does not link crtendS.o'),
            'crtbeginS.o twice': (link_map(SHIPPED + [GCC + '/crtbeginS.o']), 'Does not link crtbeginS.o'),
            'not a map': ('LOAD ' + GCC + '/crtbeginS.o\n', 'Not a link map'),
            'a strange member line': (link_map(SHIPPED).replace('libtcc.a(tccelf.o)', 'libtcc.a tccelf.o'),
                                      'Unexpected line'),
        }
        for case, (text, message) in cases.items():
            with self.subTest(case=case):
                with self.assertRaisesRegex(ValueError, message):
                    linkcheck.check(text, GCC)
        with self.assertRaisesRegex(ValueError, 'absolute'):
            linkcheck.check(link_map(SHIPPED), 'usr/lib/gcc')

    def test_the_command_fails_closed(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        good, bad = Path(tmp.name)/'tcc.map', Path(tmp.name)/'session.map'
        good.write_text(link_map(SHIPPED))
        bad.write_text(link_map(SHIPPED, [(GCC + '/libgcc.a', '_divti3.o')]))
        run = lambda *maps: subprocess.run([sys.executable, '-I', '-B', HERE/'linkcheck.py', GCC, *maps],
                                           capture_output=True)
        result = run(good)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(b'"tcc.map"', result.stdout)
        result = run(good, bad)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(b'_divti3.o', result.stderr)

    def test_build_checks_both_shipped_tools(self):
        script = (HERE/'build.sh').read_text()
        offline = script.index('--network none')
        check = script.index('linkcheck.py')
        self.assertLess(offline, check)
        for line in ('test "$(dpkg-query -W -f="\\${Version}" "$package")" = 14.2.0-19',
                     'for package in gcc-14 libgcc-14-dev; do',
                     '-o "$maps/session" -Wl,-Map="$maps/session.map"',
                     './cc-static -o "$maps/tcc" tcc.o libtcc.a -lm -lpthread -ldl -s -Wl,-Map="$maps/tcc.map"',
                     'cmp "$maps/session" "$out/tools/session"', 'cmp "$maps/tcc" "$out/tools/src/tcc"',
                     '"$maps/session.map" "$maps/tcc.map"',
                     'test "$(dpkg-query -W -f="\\${Version}" binutils)" = 2.44-3',
                     '"$here/GCC-RUNTIME-NOTICE.txt"', 'test "$(wc -l <"$maps/crt.sha256")" = 2',
                     '(cd "$gccdir" && sha256sum --strict -c "$maps/crt.sha256")'):
            self.assertIn(line, script)
        # The digests checked are the two the notice gives, in the form build.sh reads.
        notice = (HERE/'GCC-RUNTIME-NOTICE.txt').read_text()
        rows = re.findall(r'^  ([0-9a-f]{64})  (crt(?:begin|end)S\.o)$', notice, re.M)
        self.assertEqual([name for _, name in rows], ['crtbeginS.o', 'crtendS.o'])
        self.assertLess(check, script.index("bash -euc '") + script[script.index("bash -euc '"):].index("\n  '"))
        self.assertIn('gcc-14=14.2.0-19', script)


class Notice(unittest.TestCase):
    """The GCC start-up code notice names what build.sh checks and quotes the exception exactly."""

    def test_notice(self):
        import hashlib
        notice = (HERE/'GCC-RUNTIME-NOTICE.txt').read_text()
        exception = (HERE/EXCEPTION).read_bytes()
        self.assertIn(hashlib.sha256(exception).hexdigest(), notice)
        flat = lambda text: ' '.join(text.split())
        text = flat(exception.decode())
        self.assertIn('Version 3.1, 31 March 2009', text)
        quotes = re.findall(r'^  > (.*(?:\n  > .*)*)', notice, re.M)
        self.assertEqual(len(quotes), 2)
        for quote in quotes:
            self.assertIn(flat(quote.replace('\n  > ', ' ')), text)
        self.assertIn('Grant of Additional Permission', quotes[0] + quotes[1] + notice)
        for fact in ('gcc-14 14.2.0-19', 'libgcc-14-dev 14.2.0-19', 'binutils 2.44-3', 'musl 1.2.3',
                     'crtbeginS.o', 'crtendS.o', 'libgcc.a', 'libgcc_eh.a', 'linkcheck.py',
                     'https://www.gnu.org/licenses/gcc-exception-3.1.html',
                     'pool/main/g/gcc-14/gcc-14_14.2.0-19.dsc', 'licences/GCC-exception-3.1.txt',
                     'licences/musl-COPYRIGHT'):
            self.assertIn(fact, notice)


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
        for name in source.SCRIPTS + source.NOTICES:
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
            self.assertIn('supplement/scripts/linkcheck.py', names)
            self.assertIn('supplement/licences/GCC-RUNTIME-NOTICE.txt', names)
            self.assertIn('supplement/licences/GCC-exception-3.1.txt', names)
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
