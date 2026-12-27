# SPDX-License-Identifier: MIT
"""Tests for the release tools with small fixtures. The real files are tested in the release workflow."""
import copy
import hashlib
import html.parser
import io
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
from unittest import mock
import urllib.error
import urllib.request

import addon
import archive
import common
import fixtures as fx
import inventory as inv
import make
import notices
import offline_files
import pipeline
import sources

HERE = Path(__file__).resolve().parent


class Temp(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def policy(self):
        return inv.policy(*fx.policy(self.tmp/'policy'))


class Common(unittest.TestCase):
    def test_real_site_setting(self):
        s = common.site()
        self.assertEqual(common.base(s, 'v0.2.0-rc.1'), 'https://snowch-labs.github.io/runtime-linux/v0.2.0-rc.1/')
        self.assertEqual(common.download(s, 'v0.2.0-rc.1', 'a.tar'),
                         'https://github.com/snowch-labs/runtime-linux/releases/download/runtime-linux-v0.2.0-rc.1/a.tar')
        self.assertEqual(common.release_page(s, 'v0.2.0-rc.1'),
                         'https://github.com/snowch-labs/runtime-linux/releases/tag/runtime-linux-v0.2.0-rc.1')

    def test_address_is_one_setting(self):
        s = dict(fx.SITE, origin='https://lab.example.org/', folder='')
        self.assertEqual(common.base(s, 'v1.0.0'), 'https://lab.example.org/v1.0.0/')
        self.assertEqual(common.pages_prefix(s, 'v1.0.0'), 'v1.0.0/')

    def test_versions(self):
        for bad in ('0.2.0', 'v01.0.0', 'v1.0.0-rc.01', 'v1.0.0-beta.1', 'v\u0661.0.0', None):
            with self.assertRaises(ValueError):
                common.version(bad)

    def test_safe_paths(self):
        for bad in ('', '/a', 'a/../b', 'a/./b', 'a//b', 'a/', 'a b', 'a\\b', '\u00e9'):
            with self.assertRaises(ValueError):
                common.safe(bad)
        self.assertEqual(common.safe('licences/c-dev/notices/libstdc++6'), 'licences/c-dev/notices/libstdc++6')

    def test_folder_clash(self):
        with self.assertRaisesRegex(ValueError, 'also a folder'):
            common.no_folder_clash(['a', 'a/b'])
        with self.assertRaisesRegex(ValueError, 'Repeated'):
            common.no_folder_clash(['a', 'a'])


class Patterns(unittest.TestCase):
    def test_globs(self):
        self.assertTrue(inv.pattern('base/*.bin').fullmatch('base/12.bin'))
        self.assertFalse(inv.pattern('base/*.bin').fullmatch('base/x/12.bin'))
        self.assertTrue(inv.pattern('licences/**').fullmatch('licences/a/b/c'))
        self.assertFalse(inv.pattern('licences/**').fullmatch('licences/'))
        self.assertFalse(inv.pattern('a.b').fullmatch('axb'))


def real_names():
    """The files of a real sealed tree, and of the add-ons."""
    names = (HERE/'testdata'/'tree-names.txt').read_text().split()
    for name, spec in addon.read().items():
        names += [*spec['files'], *(f'sources/{name}/{n}' for n in [*addon.names(spec), spec['readme']])]
    return names


class RealPolicy(unittest.TestCase):
    """The committed policy files against the file names of a real sealed tree."""

    def test_policy_covers_the_real_tree(self):
        p, texts = inv.policy()
        names = real_names()
        names = sorted(set(names) | set(sources.IN_TREE.values()) | {'index.html'}, key=common.by_parts)
        rows, kinds = inv.components(p, texts, names)
        runtime = {n for n, k in kinds.items() if k == 'runtime'}
        covered = {f for c in rows for f in c['files']}
        self.assertEqual(runtime - covered, set())
        self.assertTrue(all(t in names for t in texts.values()))
        snapshot = next(c for c in rows if c['name'] == 'snapshot')
        self.assertEqual(snapshot['files'], ['prepared.gz'])
        for name in ('linux-base-source.tar', 'supplement-source.tar', 'runtime-linux-source.tar.gz'):
            self.assertIn(name, snapshot['source'])
        self.assertEqual(p['sources']['linux-base-source.tar']['carried']['sha256'],
                         '9adee73a8263ccd4a6898dcacabeaf1cf3cf38249f4f6fa9d5cb4f4e36b22fa4')

    def test_supplement_rows(self):
        p, texts = inv.policy()
        names = real_names()
        names = sorted(set(names) | set(sources.IN_TREE.values()) | {'index.html'}, key=common.by_parts)
        rows = {c['name']: c for c in inv.components(p, texts, names)[0]}
        self.assertNotIn('compiler-channel.mjs', names)
        for name in ('supplement', 'tinycc-library', 'session-helper'):
            row = rows[name]
            self.assertEqual(row['files'], ['prepared.gz'])
            self.assertTrue(row['requires_base'])
            self.assertEqual(row['source'], ['supplement-source.tar', 'supplement-README.md'])
            for notice in ('notices/supplement/musl-COPYRIGHT', 'notices/supplement/TinyCC-copyright',
                           'notices/supplement/GCC-RUNTIME-NOTICE.txt', 'notices/supplement/GCC-exception-3.1.txt'):
                self.assertIn(notice, row['notices'])
        for name in ('supplement', 'session-helper'):
            self.assertIn('GCC-exception-3.1', rows[name]['licences'])
            self.assertIn('GPL-3.0-or-later', rows[name]['licences'])
            self.assertIn('crtbeginS.o and crtendS.o', rows[name]['statement'])
        library = rows['tinycc-library']['statement']
        for header in ('float.h', 'stdalign.h', 'stdarg.h', 'stdbool.h', 'stddef.h', 'stdnoreturn.h', 'varargs.h',
                       'libtcc1.o', 'alloca86_64.o', 'alloca86_64-bt.o', 'va_list.o', 'dsohandle.o'):
            self.assertIn(header, library)
        self.assertIn('not linked into a combine executable', library)
        self.assertIn('plain GPL-2.0-or-later', library)
        helper = rows['terminal-helper']
        self.assertEqual((helper['files'], helper['licences']), (['prepared.gz'], ['MIT', 'LGPL-2.1-or-later']))
        self.assertIn('runtime-linux-source.tar.gz', helper['source'])
        for name in ('crt1.o', 'crti.o', 'crtn.o'):
            self.assertIn(name, helper['statement'])
        # tools/capture/verify.cjs checks this on the captured bytes.
        self.assertIn('nothing from it is in the helper', helper['statement'])
        self.assertIn('course-and-lab-shared', rows['runtime-modules']['statement'])
        self.assertIn('three-line directions comment', rows['runtime-modules']['statement'])
        self.assertIn('offline-manifest.json, which the build writes', rows['runtime-modules']['statement'])
        # The exception text is the one the supplement ships and the pinned tar holds.
        self.assertEqual(texts['GCC-exception-3.1'], 'notices/supplement/GCC-exception-3.1.txt')
        self.assertEqual(sources.IN_TREE['GCC-exception-3.1.txt'], texts['GCC-exception-3.1'])
        self.assertIn('course-and-lab-shared', rows['session-helper']['statement'])
        snapshot = rows['snapshot']
        self.assertIn('page cache', snapshot['statement'])
        self.assertEqual(set(snapshot['includes']) - set(rows), set())
        self.assertLessEqual({'supplement', 'tinycc-library', 'session-helper'}, set(snapshot['includes']))
        self.assertIn('GCC-exception-3.1', snapshot['licences'])

    def test_later_offline_files_need_no_redesign(self):
        p, texts = inv.policy()
        names = real_names()
        names = sorted(set(names) | set(sources.IN_TREE.values()) | {'index.html', 'sw.js', 'frame.html',
                                                                      'frame.mjs', 'offline-manifest.json'})
        rows, kinds = inv.components(p, texts, names)
        modules = next(c for c in rows if c['name'] == 'runtime-modules')
        for name in ('sw.js', 'frame.html', 'frame.mjs', 'offline-manifest.json'):
            self.assertEqual(kinds[name], 'runtime')
            self.assertIn(name, modules['files'])


class Inventory(Temp):
    def built(self, extra=None):
        tree = fx.tree(self.tmp/'tree')
        fx.write(tree, {'licences/supplement/LGPL-2.1': b'lgpl', 'notices/supplement/tcc': b'tcc'})
        fx.write(tree, extra or {})
        src = fx.sources(self.tmp/'src')
        return tree, src

    def test_build_and_check(self):
        tree, src = self.built()
        data, sums = inv.build(tree, src, fx.VERSION, fx.COMMIT, fx.SITE, self.policy())
        self.assertEqual(data['tag'], 'runtime-linux-v0.2.0-rc.1')
        kinds = {r.get('path', r.get('url')).rsplit('/', 1)[1]: r['kind'] for r in data['files']}
        self.assertEqual(kinds['linux.bin'], 'runtime')
        self.assertEqual(kinds['GPL-2'], 'licence')
        self.assertEqual(kinds['libc6'], 'notice')
        self.assertEqual(kinds['supplement-source.tar'], 'source')
        self.assertIn('  runtime-linux/v0.2.0-rc.1/linux.bin\n', sums)
        self.assertIn('  supplement-source.tar\n', sums)
        self.assertEqual(len(sums.splitlines()), len(data['files']))
        inv.check(data, sums, tree, src, fx.SITE)
        snap = next(c for c in data['components'] if c['name'] == 'snapshot')
        self.assertEqual(snap['includes'], ['linux', 'guest', 'supplement'])
        self.assertEqual(sorted(snap['licences']), ['GPL-2.0-only', 'LGPL-2.1-or-later', 'MIT'])
        self.assertEqual(len(snap['source']), 4)
        self.assertEqual(set(data['licences']), {'GPL-2.0-only', 'MIT', 'LGPL-2.1-or-later'})
        # The same inputs give the same bytes.
        again = inv.build(tree, src, fx.VERSION, fx.COMMIT, fx.SITE, self.policy())
        self.assertEqual(common.dumps(again[0]), common.dumps(data))

    def test_optional_files_join_their_component(self):
        tree, src = self.built({'sw.js': b'sw', 'frame.html': b'<p>'})
        data, _ = inv.build(tree, src, fx.VERSION, fx.COMMIT, fx.SITE, self.policy())
        modules = next(c for c in data['components'] if c['name'] == 'modules')
        self.assertIn('runtime-linux/v0.2.0-rc.1/sw.js', modules['files'])

    def test_rule_4_loose_runtime_file(self):
        tree, src = self.built({'stray.wasm': b'x'})
        with self.assertRaisesRegex(ValueError, 'Rule 4'):
            inv.build(tree, src, fx.VERSION, fx.COMMIT, fx.SITE, self.policy())

    def test_missing_licence_text(self):
        tree, src = self.built()
        (tree/'LICENSE').unlink()
        with self.assertRaises(ValueError):
            inv.build(tree, src, fx.VERSION, fx.COMMIT, fx.SITE, self.policy())

    def test_unknown_licence_identifier(self):
        tree, src = self.built()
        files = fx.policy(self.tmp/'p2')
        data = json.loads(files[0].read_text())
        data['components'][0]['licences'] = ['WTFPL']
        files[0].write_text(json.dumps(data))
        with self.assertRaisesRegex(ValueError, 'No licence text for WTFPL'):
            inv.build(tree, src, fx.VERSION, fx.COMMIT, fx.SITE, inv.policy(*files))

    def test_source_folder_must_match(self):
        tree, src = self.built()
        (src/'extra.tar').write_bytes(b'x')
        with self.assertRaisesRegex(ValueError, 'Source files differ'):
            inv.build(tree, src, fx.VERSION, fx.COMMIT, fx.SITE, self.policy())

    def test_carried_pin(self):
        tree, src = self.built()
        (src/'linux-base-source.tar').write_bytes(b'other')
        with self.assertRaisesRegex(ValueError, 'carried pin'):
            inv.build(tree, src, fx.VERSION, fx.COMMIT, fx.SITE, self.policy())

    def test_component_may_not_claim_a_notice(self):
        tree, src = self.built()
        files = fx.policy(self.tmp/'p2')
        data = json.loads(files[0].read_text())
        data['components'][0]['files'] = ['LICENSE']
        files[0].write_text(json.dumps(data))
        with self.assertRaisesRegex(ValueError, 'not runtime files'):
            inv.build(tree, src, fx.VERSION, fx.COMMIT, fx.SITE, inv.policy(*files))

    def test_pattern_must_match(self):
        tree, src = self.built()
        (tree/'linux.bin').unlink()
        with self.assertRaisesRegex(ValueError, 'matches no file'):
            inv.build(tree, src, fx.VERSION, fx.COMMIT, fx.SITE, self.policy())

    def test_check_refuses_tampering(self):
        tree, src = self.built()
        data, sums = inv.build(tree, src, fx.VERSION, fx.COMMIT, fx.SITE, self.policy())
        cases = []
        d = copy.deepcopy(data)
        d['files'][-1]['url'] = d['files'][-1]['url'].replace('runtime-linux-v0.2.0-rc.1', 'runtime-linux-v0.2.0-rc.2')
        cases.append((d, 'Rule 2'))
        d = copy.deepcopy(data)
        d['files'].append(dict(d['files'][0]))
        cases.append((d, 'Rule 1'))
        d = copy.deepcopy(data)
        d['files'][0]['path'] = 'other/v0.2.0-rc.1/x'
        cases.append((d, 'Rule 1'))
        d = copy.deepcopy(data)
        d['components'][0]['source'] = []
        cases.append((d, 'Rule 5'))
        d = copy.deepcopy(data)
        d['licences'].pop('MIT')
        cases.append((d, 'Rule 6'))
        d = copy.deepcopy(data)
        d['components'] = [c for c in d['components'] if c['name'] != 'modules']
        cases.append((d, 'Rule 4'))
        for d, rule in cases:
            with self.assertRaisesRegex(ValueError, rule):
                inv.check(d, s=fx.SITE)
        with self.assertRaisesRegex(ValueError, 'Rule 8'):
            inv.check(data, sums.replace('\n', '\n', 1)[:-2] + '\n', s=fx.SITE)
        (tree/'base/0.bin').write_bytes(b'blockX')
        with self.assertRaisesRegex(ValueError, 'Changed file'):
            inv.check(data, sums, tree, src, fx.SITE)

    def test_rule_7(self):
        tree, src = self.built()
        earlier, _ = inv.build(tree, src, fx.VERSION, fx.COMMIT, fx.SITE, self.policy())
        # A new snapshot and new modules: the base source is still carried.
        (tree/'loader.mjs').write_bytes(b'// new loader\n')
        (src/'runtime-linux-source.tar.gz').write_bytes(b'repo tar at the new commit')
        later, _ = inv.build(tree, src, 'v0.2.0-rc.2', '2' * 40, fx.SITE, self.policy())
        self.assertIn('linux-base-source.tar', inv.carried(later, earlier, fx.SITE))
        # A changed base binary with the same base source is refused.
        (tree/'base/1.bin').write_bytes(b'changed')
        later, _ = inv.build(tree, src, 'v0.2.0-rc.2', '2' * 40, fx.SITE, self.policy())
        with self.assertRaisesRegex(ValueError, 'Rule 7'):
            inv.carried(later, earlier, fx.SITE)

    def test_rule_7_for_programs_that_only_the_snapshot_holds(self):
        tree, src = self.built()
        earlier, _ = inv.build(tree, src, fx.VERSION, fx.COMMIT, fx.SITE, self.policy())
        (tree/'prepared.gz').write_bytes(b'another capture')
        later, _ = inv.build(tree, src, 'v0.2.0-rc.2', '2' * 40, fx.SITE, self.policy())
        with self.assertRaisesRegex(ValueError, 'programs of supplement inside the snapshot were not compared'):
            inv.carried(later, earlier, fx.SITE)
        self.assertIn('supplement-source.tar', inv.carried(later, earlier, fx.SITE, programs=True))
        # That says nothing about the guest's own files.
        (tree/'base/1.bin').write_bytes(b'changed')
        later, _ = inv.build(tree, src, 'v0.2.0-rc.2', '2' * 40, fx.SITE, self.policy())
        with self.assertRaisesRegex(ValueError, 'linux-base-source.tar is carried forward but base/1.bin'):
            inv.carried(later, earlier, fx.SITE, programs=True)


class Visible(html.parser.HTMLParser):
    """Text and links outside script, style, template and hidden elements, as shared's pipeline.py reads them."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.stack, self.text, self.links, self.scripts = [], [], [], 0

    def handle_starttag(self, tag, attrs):
        hidden = tag in ('script', 'style', 'template') or any(n == 'hidden' for n, _ in attrs)
        self.scripts += tag == 'script'
        if tag == 'a' and not any(h for _, h in self.stack) and not hidden:
            self.links += [v for n, v in attrs if n == 'href']
        if tag not in ('meta', 'br', 'link', 'img', 'hr'):
            self.stack.append((tag, hidden))

    def handle_endtag(self, tag):
        for i in range(len(self.stack) - 1, -1, -1):
            if self.stack[i][0] == tag:
                del self.stack[i:]
                return

    def handle_data(self, data):
        if not any(h for _, h in self.stack):
            self.text.append(' '.join(data.split()))


class Notices(Temp):
    def render(self):
        p, texts = self.policy()
        names = ['index.html', 'LICENSE', 'licences/common-licenses/GPL-2', 'licences/notices/linux',
                 'notices/supplement/tcc',
                 'licences/supplement/LGPL-2.1', 'linux.bin', 'base.json', 'base/0.bin', 'loader.mjs',
                 'runtime.mjs', 'profile-data.mjs', 'prepared.gz']
        rows, _ = inv.components(p, texts, names)
        built = {n: (1000 + i, str(i) * 64) for i, n in enumerate(p['sources'])}
        return notices.page(fx.SITE, fx.VERSION, fx.COMMIT, rows, texts, p['sources'], built), built

    def test_page_shows_what_the_contract_asks(self):
        page, built = self.render()
        v = Visible()
        v.feed(page)
        text = ' '.join(v.text)
        self.assertEqual(v.scripts, 0)
        for sentence in ('Use trusted code only', 'Keep secrets out of the guest', notices.HEADING,
                         'runtime-linux-v0.2.0-rc.1', 'requires base'):
            self.assertIn(sentence, text)
        self.assertIn('https://github.com/snowch-labs/runtime-linux/releases/tag/runtime-linux-v0.2.0-rc.1', v.links)
        self.assertIn(fx.SITE['report'], v.links)
        for name, (size, pin) in built.items():
            url = common.download(fx.SITE, fx.VERSION, name)
            self.assertIn(url, v.links)
            self.assertIn(f'{size:,} bytes', text)
            self.assertIn(pin, text)
        self.assertIn('licences/common-licenses/GPL-2', v.links)
        self.assertNotIn('written offer', text.lower())

    def test_source_links_sit_in_their_component_row(self):
        page, _ = self.render()
        row = re.search(r'<tr id="linux">(.*?)</tr>', page, re.S)[1]
        self.assertIn('linux-base-source.tar', row)
        self.assertIn('linux.bin', row)
        self.assertIn('licences/notices/linux', row)
        supplement = re.search(r'<tr id="supplement">(.*?)</tr>', page, re.S)[1]
        self.assertIn('requires base', supplement)
        self.assertIn('supplement-source.tar', supplement)

    def test_page_escapes_text(self):
        page, _ = self.render()
        self.assertIn('Kernel &lt;b&gt;', page)
        self.assertIn('One patch &amp; more', page)


class Sources(Temp):
    def test_supplement_tar_is_stable_and_complete(self):
        folder = fx.supplement(self.tmp/'supp')
        build = fx.build(self.tmp/'build')
        a = sources.supplement(build, self.tmp/'a', folder)
        b = sources.supplement(build, self.tmp/'b', folder)
        self.assertEqual(a, b)
        with tarfile.open(self.tmp/'a'/sources.SUPPLEMENT_TAR) as t:
            names = t.getnames()
            listing = t.extractfile('supplement/SHA256SUMS').read().decode()
            for item in t:
                self.assertTrue(item.isfile())
                self.assertEqual((item.mtime, item.uid, item.uname), (0, 0, ''))
        self.assertIn('supplement/inputs/tinycc-native.tar.bz2', names)
        self.assertIn('supplement/licences/TinyCC-copyright', names)
        self.assertIn('supplement/scripts/rebuild.sh', names)
        for name in ('licences/GCC-RUNTIME-NOTICE.txt', 'licences/GCC-exception-3.1.txt', 'scripts/linkcheck.py'):
            self.assertIn('supplement/' + name, names)
        self.assertEqual(len(listing.splitlines()), len(names) - 1)
        self.assertEqual((self.tmp/'a'/sources.SUPPLEMENT_README).read_text(), (folder/'README.md').read_text())

    def test_supplement_refuses_another_tar(self):
        folder = fx.supplement(self.tmp/'supp')
        build = fx.build(self.tmp/'build')
        (folder/'linkcheck.py').write_text('changed\n')
        with self.assertRaisesRegex(ValueError, 'differs from its pin'):
            sources.supplement(build, self.tmp/'a', folder)

    def test_the_release_makes_the_pinned_supplement_tar(self):
        # The release and the capture run make the tar with the same code, so a
        # release carries the bytes the reviewed capture uploaded beside the snapshot.
        self.assertEqual(Path(sources.SOURCE.__file__).resolve(), (sources.SUPPLEMENT/'source.py').resolve())
        self.assertEqual(sources.pins('source.sha256'), {
            'supplement-source.tar': '4809c7701eeba802940b56fb32c64a71f289663b6cef13c675ecfa973dafd2d3'})
        for name in sources.SOURCE.NOTICES:
            self.assertIn('notices/supplement/' + name, sources.IN_TREE.values())

    def test_supplement_refuses_unpinned_input(self):
        folder = fx.supplement(self.tmp/'supp')
        build = fx.build(self.tmp/'build')
        (build/'tools/tinycc-native.tar.bz2').write_bytes(b'upstream')
        with self.assertRaisesRegex(ValueError, 'differs from its pin'):
            sources.supplement(build, self.tmp/'a', folder)

    def test_notices_go_into_the_tree_once(self):
        folder = fx.supplement(self.tmp/'supp')
        build = fx.build(self.tmp/'build')
        tree = self.tmp/'tree'
        tree.mkdir()
        added = sources.notices(build, tree, folder)
        self.assertEqual(sorted(added), sorted(sources.IN_TREE.values()))
        self.assertEqual((tree/'notices/supplement/GCC-RUNTIME-NOTICE.txt').read_bytes(),
                         (folder/'GCC-RUNTIME-NOTICE.txt').read_bytes())
        with self.assertRaisesRegex(ValueError, 'Already in the tree'):
            sources.notices(build, tree, folder)

    def test_repository_archive_is_stable(self):
        commit = subprocess.check_output(['git', '-C', str(common.ROOT), 'rev-parse', 'HEAD'], text=True).strip()
        a = sources.repository(commit, self.tmp/'a')
        b = sources.repository(commit, self.tmp/'b')
        self.assertEqual(a, b)
        with tarfile.open(self.tmp/'a'/sources.REPOSITORY_TAR) as t:
            self.assertIn(f'runtime-linux-{commit}/AGENTS.md', t.getnames())


class Addon(Temp):
    """An add-on of files beside the runtime, from another release to the version folder."""

    def archive(self, name, files):
        with tarfile.open(self.tmp/name, 'w:gz' if name.endswith('.gz') else 'w') as tar:
            for path, data in files.items():
                item = tarfile.TarInfo(path)
                item.size = len(data)
                tar.addfile(item, io.BytesIO(data))
        return (self.tmp/name).read_bytes()

    def setUp(self):
        super().setUp()
        self.listed = b'Taken out:\n\n    lib/secret.h\n'
        cut = self.archive('sim-files-removed.tar.gz', {'sim/FILES-REMOVED.txt': self.listed, 'sim/a.c': b'code'})
        self.files = {'linux/lib.so': b'library', 'licences/linux/MIT-0.txt': b'no notice'}
        box = self.archive('other-offline.tar', {'top/' + n: d for n, d in {**self.files, 'worker.mjs': b'x'}.items()})
        self.sources = {'sim-files-removed.tar.gz': cut, 'sim-files-removed.txt': self.listed}

        def pin(data):
            return {'size': len(data), 'sha256': fx.sha(data)}
        self.addons = {'gpu': {
            'from': {'repository': 'snowch-labs/other', 'tag': 'other-v1', 'folder': 'top/',
                     'archive': {'name': 'other-offline.tar', **pin(box)}},
            'files': {'gpu/lib.so': {'from': 'linux/lib.so', **pin(b'library')},
                      'licences/gpu/MIT-0.txt': {'from': 'licences/linux/MIT-0.txt', **pin(b'no notice')}},
            'sources': list(self.sources), 'cut': {}, 'readme': 'gpu-README.md'}}
        policy = copy.deepcopy(fx.POLICY)
        policy['sources'].update({n: {'title': n, 'carried': {'from': 'test', **pin(d)}} for n, d in self.sources.items()})
        policy['sources']['sim-files-removed.tar.gz']['removed'] = 'sim-files-removed.txt'
        policy['sources']['gpu-README.md'] = {'title': 'Steps'}
        policy['components'] += [
            {'name': 'gpu', 'title': 'GPU', 'licences': ['MIT-0'], 'files': ['gpu/lib.so'], 'notices': ['licences/gpu/MIT-0.txt'],
             'source': [*self.sources, 'gpu-README.md']},
            {'name': 'gpu-source', 'title': 'Copies', 'licences': ['MIT-0'], 'files': ['sources/gpu/*'],
             'notices': ['licences/gpu/*'], 'source': [*self.sources, 'gpu-README.md']}]
        self.p = policy, {**fx.TEXTS, 'MIT-0': 'licences/gpu/MIT-0.txt'}
        self.sets = {**fx.SETS, 'sets': {**fx.SETS['sets'], 'gpu': {
            'title': 'GPU', 'to': '/opt/gpu', 'files': ['gpu/lib.so'], 'notices': ['licences/gpu/MIT-0.txt']}}}
        fx.write(self.tmp/'readmes', {'gpu-README.md': b'# Steps\n'})
        self.web = {'other-offline.tar': box, **self.sources}

    def fetched(self, name='fetched'):
        asked = []

        def open_url(url, timeout):
            asked.append(url)
            answer = io.BytesIO(self.web[url.rsplit('/', 1)[1]])
            answer.status = 200
            return answer
        found = addon.fetch(self.tmp/name, self.tmp/('cache-' + name), self.addons, self.p[0]['sources'], open_url)
        self.assertTrue(all(u.startswith('https://github.com/snowch-labs/other/releases/download/other-v1/') for u in asked))
        return found

    def make(self, fetched):
        base = self.tmp/'linux-base-source.tar'
        base.write_bytes(fx.BASE_SOURCE)
        commit = subprocess.check_output(['git', '-C', str(common.ROOT), 'rev-parse', 'HEAD'], text=True).strip()
        with mock.patch.object(addon.place, '__defaults__', (self.tmp/'readmes',)):
            return make.make(fx.tree(self.tmp/'tree'), fx.build(self.tmp/'build'), base, fetched, fx.VERSION, commit,
                             fx.sha(fx.STATE), len(fx.STATE), self.tmp/'out', fx.SITE, self.p, fx.sha(fx.RC4_INDEX),
                             fx.supplement(self.tmp/'supp'), addons=self.sets, beside=self.addons)

    def test_a_release_with_an_add_on(self):
        self.make(self.fetched())
        out = self.tmp/'out'
        folder = out/'site'/'runtime-linux'/fx.VERSION
        data = common.read_json(out/'release'/'inventory.json')
        prefix = common.pages_prefix(fx.SITE, fx.VERSION)
        kinds = {r['path'][len(prefix):]: r['kind'] for r in data['files'] if 'path' in r}
        self.assertEqual((kinds['gpu/lib.so'], kinds['licences/gpu/MIT-0.txt']), ('runtime', 'licence'))
        # Every source file is on the release, and a second copy beside the add-on.
        for name, body in {**self.sources, 'gpu-README.md': b'# Steps\n'}.items():
            self.assertEqual((out/'sources'/name).read_bytes(), body)
            self.assertEqual((folder/'sources/gpu'/name).read_bytes(), body)
        self.assertEqual([r['removed'] for r in data['files'] if 'removed' in r], ['sim-files-removed.txt'])
        # The copies are in no set that a learner chooses: neither core nor the add-on needs them.
        parts = common.read_json(folder/offline_files.MANIFEST)['sets']
        self.assertEqual(parts['gpu'], {'title': 'GPU', 'files': ['gpu/lib.so'], 'notices': ['licences/gpu/MIT-0.txt'], 'to': '/opt/gpu'})
        self.assertLessEqual({f for f in kinds if f.startswith('sources/')}, set(parts['other']['files']))
        page = (folder/'index.html').read_text()
        self.assertIn('<a href="sources/gpu/gpu-README.md">', page)
        self.assertIn('Files taken out: <a href="' + common.download(fx.SITE, fx.VERSION, 'sim-files-removed.txt'), page)
        # Rule 10.
        rows = {r['url'].rsplit('/', 1)[1]: r for r in data['files'] if 'url' in r}
        rows['sim-files-removed.tar.gz']['removed'] = 'nothing.txt'
        with self.assertRaisesRegex(ValueError, 'Rule 10: no list'):
            inv.check(data, s=fx.SITE)
        rows['sim-files-removed.tar.gz']['removed'] = 'sim-files-removed.txt'
        next(c for c in data['components'] if c['name'] == 'gpu')['licences'].append('LGPL-2.1-or-later')
        with self.assertRaisesRegex(ValueError, 'Rule 10: a licence of gpu asks for the full source'):
            inv.check(data, s=fx.SITE)

    def test_only_the_pinned_files(self):
        fetched = self.fetched()
        for name in ('gpu/lib.so', 'licences/gpu/MIT-0.txt', 'sources/gpu/sim-files-removed.txt'):
            kept = (fetched/name).read_bytes()
            (fetched/name).write_bytes(b'other')
            with self.assertRaisesRegex(ValueError, 'Differs from its pin'):
                addon.place(fetched, self.tmp/'a', self.tmp/'b', self.addons, self.p[0]['sources'], self.tmp/'readmes')
            shutil.rmtree(self.tmp/'a', ignore_errors=True)
            shutil.rmtree(self.tmp/'b', ignore_errors=True)
            (fetched/name).write_bytes(kept)
        (fetched/'gpu/more').write_bytes(b'')
        with self.assertRaisesRegex(ValueError, 'differ from addons.json'):
            addon.place(fetched, self.tmp/'a', self.tmp/'b', self.addons, self.p[0]['sources'], self.tmp/'readmes')
        # A right archive that holds another file than the one that was reviewed.
        self.addons['gpu']['files']['gpu/lib.so'].update(sha256='0' * 64)
        with self.assertRaisesRegex(ValueError, 'Differs from its pin'):
            self.fetched('again')
        self.addons['gpu']['files']['gpu/lib.so'].update({'from': 'linux/none.so'})
        with self.assertRaisesRegex(ValueError, 'The archive lacks top/linux/none.so'):
            self.fetched('third')
        self.web['other-offline.tar'] = b'y' * len(self.web['other-offline.tar'])
        with self.assertRaisesRegex(ValueError, 'Public bytes differ'):
            self.fetched('fourth')

    def test_an_archive_with_files_taken_out_holds_none_of_them(self):
        cut, beside = self.tmp/'sim-files-removed.tar.gz', self.tmp/'list'
        beside.write_bytes(self.listed)
        self.assertEqual(addon.taken_out(cut, beside), 1)
        beside.write_bytes(self.listed + b'    b.c\n')
        with self.assertRaisesRegex(ValueError, 'is not the list inside'):
            addon.taken_out(cut, beside)
        beside.write_bytes(self.listed)
        self.archive(cut.name, {'sim/FILES-REMOVED.txt': self.listed, 'sim/lib/secret.h': b'x'})
        with self.assertRaisesRegex(ValueError, 'still holds lib/secret.h'):
            addon.taken_out(cut, beside)

    def test_a_source_archive_is_shortened(self):
        whole = self.archive('z.tar.gz', {'z-1/a.c': b'code', 'z-1/configure': b'#!', 'z-1/contrib/other/x.pas': b'x', 'z-1/doc/y': b'y'})
        self.web['z.tar.gz'] = whole
        cut = {'from': 'z.tar.gz', 'size': len(whole), 'sha256': fx.sha(whole), 'list': 'z-list.txt', 'original': 'https://example.org/z',
               'reason': 'Not used.'}
        made = [self.tmp/'z-files-removed.tar', self.tmp/'z-list.txt']
        addon.cut(self.tmp/'z.tar.gz', *made, cut['original'], cut['reason'])
        with tarfile.open(made[0]) as tar:
            self.assertEqual(tar.getnames(), ['z-1/FILES-REMOVED.txt', 'z-1/a.c', 'z-1/configure'])
            self.assertEqual({(m.mtime, m.uid, m.uname) for m in tar}, {(0, 0, '')})
        self.assertEqual(addon.taken_out(*made), 2)
        self.assertIn('    contrib/other/x.pas\n    doc/y\n', made[1].read_text())
        # The release gets the shortened one, against its pin, and never the whole one.
        self.addons['gpu']['cut'] = {made[0].name: cut}
        for path in made:
            data = path.read_bytes()
            self.p[0]['sources'][path.name] = {'title': 'z', 'carried': {'from': 'test', 'size': len(data), 'sha256': fx.sha(data)}}
        names = [p.name for p in (self.fetched()/'sources/gpu').iterdir()]
        self.assertEqual(sorted(names), sorted([*self.sources, *(p.name for p in made)]))
        self.p[0]['sources']['z-list.txt']['carried']['sha256'] = '0' * 64
        with self.assertRaisesRegex(ValueError, 'Differs from its pin'):
            self.fetched('again')

    def test_the_committed_pins(self):
        addons, (p, texts) = addon.read(), inv.policy()
        self.assertEqual(list(addons), ['gpu'])
        spec, chosen = addons['gpu'], offline_files.read_sets()['sets']['gpu']
        self.assertEqual(sorted(chosen['files'] + chosen['notices']), sorted(spec['files']))
        # The library that the reviews read (course-and-lab-shared, docs/licensing/decisions.md).
        self.assertEqual(spec['files']['gpu/libsimulated-gpu.so']['sha256'],
                         '29553c95142142440a4ab4e861be008438e49c09ecb6d7d8827a20958fce9c1e')
        for name in addon.names(spec):
            self.assertIn('carried', p['sources'][name])
        self.assertTrue((addon.READMES/spec['readme']).is_file())
        rows = {c['name']: c for c in inv.components(p, texts, sorted({*real_names(), *sources.IN_TREE.values(), 'index.html'}))[0]}
        library = [c for c in rows.values() if 'gpu/libsimulated-gpu.so' in c['files']]
        self.assertEqual({c['name'] for c in library}, {'gpu-driver-layer', 'gpu-simulator', 'gpu-parsers', 'gpu-zlib', 'gpu-gcc', 'gpu-glibc'})
        # GCC and glibc: their whole source is in the base source (decision 57).
        for name in ('gpu-gcc', 'gpu-glibc'):
            self.assertIn('linux-base-source.tar', rows[name]['source'])
        self.assertIn('NVIDIA did not make, approve or support it', rows['gpu-programs']['statement'])
        # Nothing of it is in the snapshot.
        self.assertFalse([n for n in rows['snapshot']['includes'] if n.startswith('gpu')])


class Release(Temp):
    """make.py end to end on fixtures, then the archive and the preview."""

    def run_make(self, **kw):
        tree = fx.tree(self.tmp/'tree', **kw)
        base = self.tmp/'linux-base-source.tar'
        base.write_bytes(fx.BASE_SOURCE)
        commit = subprocess.check_output(['git', '-C', str(common.ROOT), 'rev-parse', 'HEAD'], text=True).strip()
        out = self.tmp/'out'
        report = make.make(tree, fx.build(self.tmp/'build'), base, None, fx.VERSION, commit,
                           fx.sha(fx.STATE), len(fx.STATE), out, fx.SITE, self.policy(),
                           fx.sha(fx.RC4_INDEX), fx.supplement(self.tmp/'supp'), addons=fx.SETS, beside={})
        return out, report

    def test_make_writes_every_release_file(self):
        out, report = self.run_make()
        release, srcs = out/'release', out/'sources'
        folder = out/'site'/'runtime-linux'/fx.VERSION
        self.assertEqual(sorted(x.name for x in release.iterdir()),
                         ['SHA256SUMS', 'inventory.json', 'runtime-linux-v0.2.0-rc.1-offline.tar'])
        self.assertEqual(sorted(x.name for x in srcs.iterdir()), sorted(fx.POLICY['sources']))
        data = common.read_json(release/'inventory.json')
        inv.check(data, (release/'SHA256SUMS').read_text(), folder, srcs, fx.SITE)
        self.assertIn(notices.HEADING, (folder/'index.html').read_text())
        self.assertNotEqual((folder/'index.html').read_bytes(), fx.RC4_INDEX)
        sums = common.read_sums((folder/'SHA256SUMS').read_text())
        self.assertIn('index.html', sums)
        self.assertIn('notices/supplement/TinyCC-copyright', sums)
        self.assertEqual(report['inventory_sha256'], common.sha256_file(release/'inventory.json'))
        archive.check(release/'runtime-linux-v0.2.0-rc.1-offline.tar', srcs, release, fx.SITE)

    def test_make_adds_the_offline_files_last(self):
        out, report = self.run_make()
        release = out/'release'
        folder = out/'site'/'runtime-linux'/fx.VERSION
        data = common.read_json(release/'inventory.json')
        for name in offline_files.NAMES:
            self.assertTrue((folder/name).is_file(), name)
        self.assertEqual((folder/'sw.js').read_bytes(), (offline_files.HERE/'sw.js').read_bytes())
        self.assertEqual((folder/'frame.mjs').read_bytes(),
                         fx.DIRECTIONS + (offline_files.HERE/'frame.mjs').read_bytes())
        # Section 2, "Directions for third parties": every module that starts the runtime.
        for name in offline_files.DIRECTED:
            self.assertTrue((folder/name).read_bytes().startswith(fx.DIRECTIONS), name)
        # The manifest lists every Pages row but its own, notices and licences included.
        manifest = json.loads((folder/offline_files.MANIFEST).read_bytes())
        listed = {r['path'] for r in manifest['files']}
        prefix = 'runtime-linux/' + fx.VERSION + '/'
        pages = {r['path'][len(prefix):]: r for r in data['files'] if 'path' in r}
        self.assertEqual(listed, set(pages) - {offline_files.MANIFEST})
        self.assertLessEqual({n for n, r in pages.items() if r['kind'] in ('notice', 'licence')}, listed)
        self.assertIn('SHA256SUMS', listed)
        self.assertNotIn('status.json', ' '.join(listed))
        # Each row carries its inventory kind, so the worker can find the notice and licence rows.
        self.assertEqual({r['path']: r['kind'] for r in manifest['files']},
                         {n: r['kind'] for n, r in pages.items() if n != offline_files.MANIFEST})
        self.assertIn('notice', {r['kind'] for r in manifest['files']})
        # The sets: core is every file in no add-on; packs go with other.
        self.assertEqual(manifest['sets'], {'core': {'title': 'Core'}, 'gdb': {'title': 'GDB', 'files': ['c-dev/1.bin']},
                                            'other': {'title': 'Other', 'files': ['c-dev/2.bin', 'packs/p.gz']}})
        # SHA256SUMS was written before the manifest, so only the manifest lists both.
        self.assertNotIn(offline_files.MANIFEST, common.read_sums((folder/'SHA256SUMS').read_text()))
        self.assertEqual(offline_files.check(folder, data, fx.SITE, fx.SETS), len(pages) - 1)
        # The frame shows the version, links the notices page, and offers the source files and archive.
        page = (folder/offline_files.FRAME).read_text()
        self.assertIn('runtime-linux v0.2.0-rc.1', page)
        self.assertIn('href="index.html"', page)
        for name, (size, pin) in report['release'].items():
            if name in fx.POLICY['sources']:
                self.assertIn(common.download(fx.SITE, fx.VERSION, name), page)
                self.assertIn(f'{size:,} bytes, SHA-256 <code>{pin}</code>', page)
        self.assertIn(common.download(fx.SITE, fx.VERSION, 'runtime-linux-v0.2.0-rc.1-offline.tar'), page)
        self.assertNotIn('{{', page)
        notices_page = (folder/'index.html').read_text()
        self.assertIn('Saved for offline use', notices_page)
        self.assertIn("It removes one only by the owner's recorded decision in an incident, and then publishes a "
                      'corrected file beside it.', notices_page)
        self.assertNotIn('never deletes', notices_page)
        self.assertIn('the release page lists them', page)
        modules = next(c for c in data['components'] if c['name'] == 'modules')
        for name in offline_files.NAMES:
            self.assertIn(prefix + name, modules['files'])

    def test_offline_check_fails_closed(self):
        out, _ = self.run_make()
        folder = out/'site'/'runtime-linux'/fx.VERSION
        data = common.read_json(out/'release'/'inventory.json')
        path = folder/offline_files.MANIFEST
        good = json.loads(path.read_bytes())
        for change in ('set', 'no-sets'):
            m = json.loads(json.dumps(good))
            if change == 'set':
                m['sets']['gdb']['files'].append('LICENSE')
            else:
                del m['sets']
            path.write_text(json.dumps(m))
            with self.assertRaisesRegex(ValueError, 'sets of sets.json|Unexpected offline-manifest'):
                offline_files.check(folder, data, fx.SITE, fx.SETS)

        def policy(**change):
            return {**fx.SETS, 'sets': {**fx.SETS['sets'], **change}}
        for bad, message in ((policy(gdb={'title': 'GDB', 'blocks': '0-1'}), 'repeats a core block'),
                             (policy(other={'title': 'Other', 'blocks': '1'}), 'in no set'),
                             (policy(other={'title': 'Other', 'blocks': '2,9'}), 'the disk lacks'),
                             ({**fx.SETS, 'profile': {'path': 'c-dev.json', 'sha256': '0' * 64}}, 'differs'),
                             ({**fx.SETS, 'blocks': 5}, 'block count'),
                             (policy(core={'title': 'Core', 'blocks': '0'}, other={'title': 'Other', 'blocks': '2-3'}),
                              'pack holds a block outside core: c-dev/3')):
            with self.assertRaisesRegex(ValueError, message):
                offline_files.sets(folder, bad)
        for change in ('drop-licence', 'drop-notice', 'size', 'kind'):
            m = json.loads(json.dumps(good))
            if change == 'drop-licence':
                m['files'] = [r for r in m['files'] if r['path'] != 'licences/supplement/LGPL-2.1']
            elif change == 'drop-notice':
                m['files'] = [r for r in m['files'] if r['path'] != 'notices/supplement/TinyCC-copyright']
            elif change == 'kind':
                next(r for r in m['files'] if r['kind'] == 'licence')['kind'] = 'runtime'
            else:
                m['files'][0]['size'] += 1
            path.write_text(json.dumps(m))
            with self.assertRaisesRegex(ValueError, 'differs from the inventory'):
                offline_files.check(folder, data, fx.SITE, fx.SETS)
        # A notice or licence file in an add-on. sets() cannot give one today, so a stand-in does.
        moved = {**good['sets'], 'gdb': {'title': 'GDB', 'files': ['c-dev/1.bin', 'licences/common-licenses/GPL-2']}}
        with mock.patch.object(offline_files, 'sets', return_value=moved):
            path.write_text(json.dumps({**good, 'sets': moved}))
            with self.assertRaisesRegex(ValueError, 'outside core: licences/common-licenses/GPL-2'):
                offline_files.check(folder, data, fx.SITE, fx.SETS)
        path.write_text(json.dumps(good))
        offline_files.check(folder, data, fx.SITE, fx.SETS)
        # A module that starts the runtime without the directions comment first.
        for name in offline_files.DIRECTED:
            module = folder/name
            kept = module.read_bytes()
            module.write_bytes(kept[len(fx.DIRECTIONS):])
            with self.assertRaisesRegex(ValueError, 'no directions comment first in ' + name):
                offline_files.check(folder, data, fx.SITE, fx.SETS)
            # The comment present, but not at the start of the module.
            module.write_bytes(b'// first\n' + kept)
            with self.assertRaisesRegex(ValueError, 'no directions comment first in ' + name):
                offline_files.check(folder, data, fx.SITE, fx.SETS)
            module.write_bytes(kept)
        offline_files.check(folder, data, fx.SITE, fx.SETS)

    def test_the_committed_sets_cover_the_disk(self):
        p = offline_files.read_sets()
        blocks = {n: offline_files.expand(spec['blocks']) for n, spec in p['sets'].items() if 'blocks' in spec}
        self.assertEqual(set().union(*blocks.values()), set(range(p['blocks'])))
        for name, b in blocks.items():
            if name != 'core':
                self.assertFalse(b & blocks['core'], name)
        self.assertEqual(list(p['sets']), ['core', 'gdb', 'clang', 'gcc-extras', 'other', 'gpu'])
        self.assertEqual(offline_files.expand('0-2,5'), {0, 1, 2, 5})
        for bad in ('', '2-1', '01', '1,,2', 'a'):
            with self.assertRaises(ValueError):
                offline_files.expand(bad)

    def test_offline_files_are_outside_every_capture_path(self):
        names = [n for n in common.tree_files(offline_files.HERE)]
        self.assertLessEqual(set(offline_files.NAMES) - {offline_files.MANIFEST}, set(names))
        for name in ['offline/' + n for n in names] + ['tools/release/offline_files.py', 'release/reasons.json',
                                                      'release/sets.json', 'tools/release/sets_from_disk.py']:
            self.assertFalse(pipeline.affects(name), name)

    def test_make_refuses_another_snapshot(self):
        tree = fx.tree(self.tmp/'tree')
        with self.assertRaisesRegex(ValueError, 'not the reviewed snapshot'):
            make.snapshot(tree, fx.SITE, fx.VERSION, '0' * 64, len(fx.STATE))
        with self.assertRaisesRegex(ValueError, 'not the reviewed snapshot'):
            make.snapshot(tree, fx.SITE, fx.VERSION, fx.sha(fx.STATE), len(fx.STATE) + 1)

    def test_make_refuses_a_binding_to_another_address(self):
        tree = fx.tree(self.tmp/'tree', address='https://snowch-labs.github.io/elsewhere/v0.2.0-rc.1/')
        with self.assertRaisesRegex(ValueError, 'bound to'):
            make.snapshot(tree, fx.SITE, fx.VERSION, fx.sha(fx.STATE), len(fx.STATE))

    def test_make_refuses_a_changed_tree(self):
        tree = fx.tree(self.tmp/'tree')
        (tree/'linux.bin').write_bytes(b'other')
        base = self.tmp/'base.tar.gz'
        base.write_bytes(fx.BASE_SOURCE)
        with self.assertRaisesRegex(ValueError, 'Changed file'):
            make.make(tree, self.tmp, base, None, fx.VERSION, fx.COMMIT, fx.sha(fx.STATE), len(fx.STATE),
                      self.tmp/'out', fx.SITE, self.policy(), fx.sha(fx.RC4_INDEX))

    def test_archive_check_finds_changes(self):
        out, _ = self.run_make()
        release, srcs = out/'release', out/'sources'
        tar = release/'runtime-linux-v0.2.0-rc.1-offline.tar'
        # Same bytes again.
        again = self.tmp/'again.tar'
        archive.build(out/'site'/'runtime-linux'/fx.VERSION, srcs, release, again, fx.SITE)
        self.assertEqual(common.sha256_file(again), common.sha256_file(tar))
        # A changed standalone source no longer matches.
        readme = (srcs/'supplement-README.md').read_bytes()
        (srcs/'supplement-README.md').write_bytes(b'changed')
        with self.assertRaisesRegex(ValueError, 'Standalone source differs'):
            archive.check(tar, srcs, release, fx.SITE)
        # An extra member is refused.
        extra = self.tmp/'extra.tar'
        shutil.copyfile(tar, extra)
        with tarfile.open(extra, 'a') as t:
            item = tarfile.TarInfo('runtime-linux-v0.2.0-rc.1/extra')
            item.size = 1
            t.addfile(item, io.BytesIO(b'x'))
        (srcs/'supplement-README.md').write_bytes(readme)
        with self.assertRaisesRegex(ValueError, 'Unexpected member'):
            archive.check(extra, srcs, release, fx.SITE)

    def test_offline_files(self):
        out, _ = self.run_make()
        with tarfile.open(out/'release'/'runtime-linux-v0.2.0-rc.1-offline.tar') as t:
            names = t.getnames()
            start = t.extractfile('runtime-linux-v0.2.0-rc.1/start.html').read().decode()
            offline = t.extractfile('runtime-linux-v0.2.0-rc.1/OFFLINE.md').read().decode()
        top = 'runtime-linux-v0.2.0-rc.1/'
        for name in ('OFFLINE.md', 'preview.py', 'start.html', 'inventory.json', 'SHA256SUMS',
                     'supplement-source.tar', 'runtime-linux/v0.2.0-rc.1/index.html'):
            self.assertIn(top + name, names)
        self.assertIn("import('/runtime-linux/v0.2.0-rc.1/runtime.mjs')", start)
        self.assertNotIn('{{', start + offline)
        self.assertIn('supplement-source.tar', offline)

    def test_preview_serves_only_the_checked_archive_on_loopback(self):
        out, _ = self.run_make()
        unpack = self.tmp/'unpack'
        unpack.mkdir()
        with tarfile.open(out/'release'/'runtime-linux-v0.2.0-rc.1-offline.tar') as t:
            t.extractall(unpack, filter='data')
        root = unpack/'runtime-linux-v0.2.0-rc.1'
        pin = common.sha256_file(root/'inventory.json')
        bad = subprocess.run([sys.executable, '-I', str(root/'preview.py'), '0' * 64], capture_output=True, text=True)
        self.assertNotEqual(bad.returncode, 0)
        self.assertIn('Nothing is served', bad.stderr)
        proc = subprocess.Popen([sys.executable, '-I', str(root/'preview.py'), pin], stdout=subprocess.PIPE, text=True)
        try:
            line = proc.stdout.readline()
            url = re.search(r'http://127\.0\.0\.1:\d+/', line)[0]
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect)

            def get(path, headers=None):
                try:
                    with opener.open(urllib.request.Request(url + path, headers=headers or {}), timeout=10) as r:
                        return r.status, r.read(), r.headers
                except urllib.error.HTTPError as error:
                    return error.code, b'', error.headers
            status, body, headers = get('')
            self.assertEqual(status, 200)
            self.assertIn(b'Complete corresponding source for exactly this version', body)
            self.assertEqual(get('runtime-linux/v0.2.0-rc.1/')[0], 200)
            self.assertEqual(get('runtime-linux/v0.2.0-rc.1/linux.bin')[1], b'kernel')
            status, _, headers = get('runtime-linux/v0.2.0-rc.1')
            self.assertEqual((status, headers['Location']), (301, '/runtime-linux/v0.2.0-rc.1/'))
            self.assertEqual(get('supplement-source.tar')[0], 200)
            self.assertEqual(get('preview.py')[0], 404)
            self.assertEqual(get('runtime-linux/v0.2.0-rc.1/../preview.py')[0], 404)
            self.assertEqual(get('', {'Host': 'example.org'})[0], 403)
            self.assertEqual(get('', {'Sec-Fetch-Site': 'cross-site'})[0], 403)
        finally:
            proc.terminate()
            proc.wait(10)
            proc.stdout.close()
        (root/'runtime-linux/v0.2.0-rc.1/linux.bin').write_bytes(b'kerneX')
        bad = subprocess.run([sys.executable, '-I', str(root/'preview.py')], capture_output=True, text=True)
        self.assertIn('differs from the inventory', bad.stderr)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


if __name__ == '__main__':
    unittest.main()
