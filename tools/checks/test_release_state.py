# SPDX-License-Identifier: MIT
import json
from pathlib import Path
import tempfile
import unittest

import release_state as state


def write(root, manifest=b'null\n', hosted=b'{"hosted": []}\n', suspended=b'{"suspended": []}\n',
          rights=b'{"withdrawn": {}}\n', reasons=b'{"reasons": {}}\n',
          consumers=b'{"consumers": []}\n', off=b'{"off": {}}\n'):
    release = root/'release'
    release.mkdir()
    (release/'manifest.json').write_bytes(manifest)
    (release/'hosted.json').write_bytes(hosted)
    (release/'suspended.json').write_bytes(suspended)
    (release/'rights.json').write_bytes(rights)
    (release/'reasons.json').write_bytes(reasons)
    (release/'consumers.json').write_bytes(consumers)
    (release/'off.json').write_bytes(off)
    return release


class Off(unittest.TestCase):
    def test_add_ons_of_hosted_versions_only(self):
        v = 'v0.2.0-rc.4'
        self.assertEqual(state.off(json.dumps({'off': {v: ['gpu']}}).encode(), [v]), {v: ['gpu']})
        for names in ([], ['gpu', 'gpu'], ['../x'], ['base'], ['licences'], ['c-dev'], 'gpu', [1]):
            with self.assertRaises(ValueError, msg=str(names)):
                state.off(json.dumps({'off': {v: names}}).encode(), [v])
        with self.assertRaisesRegex(ValueError, 'not hosted'):
            state.off(json.dumps({'off': {v: ['gpu']}}).encode(), [])


class Versions(unittest.TestCase):
    def test_accepts_contract_forms(self):
        for value in ('v0.2.0-rc.1', 'v0.2.0', 'v10.0.0-rc.0', 'v1.2.3'):
            self.assertEqual(state.version(value), value)

    def test_rejects_other_forms(self):
        for value in ('0.2.0', 'v0.2', 'v01.2.0', 'v0.2.0-rc.01', 'v0.2.0-beta.1', 'v0.2.0-rc',
                      'runtime-linux-v0.2.0', ' v0.2.0', 'v0.2.0\n', 'v\u0661.0.0', 1, None):
            with self.assertRaisesRegex(ValueError, 'Unexpected version'):
                state.version(value)

    def test_tag_length(self):
        # runtime-linux- is 14 characters, so a version may have 50.
        fits = 'v1.0.0-rc.' + '1' * 40
        self.assertEqual(len(fits), 50)
        state.version(fits)
        with self.assertRaisesRegex(ValueError, 'Unexpected version'):
            state.version(fits + '1')


class Repository(unittest.TestCase):
    def test_committed_files_release_v0_2_0_rc_4(self):
        # The licensing review passed this capture (tools/release/README.md,
        # "The reviewed capture"). At most two versions are hosted, so
        # v0.2.0-rc.2 is retired once no known page uses it.
        m, serve, held = state.check()
        self.assertEqual(m['version'], 'v0.2.0-rc.4')
        self.assertEqual(m['notes'], 'notes/v0.2.0-rc.4.md')
        self.assertEqual(m['expect']['snapshot'], {
            'run': 52115486926, 'size': 26060723,
            'sha256': '5691aed3aa96eb3c809b6013f9ea41523833baaac31597e4428304217e9d3044'})
        self.assertEqual(serve, ['v0.2.0-rc.3', 'v0.2.0-rc.4'])
        self.assertEqual(held, [])


class Manifest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.release = write(Path(self.tmp.name))
        (self.release/'notes').mkdir()
        (self.release/'notes/rc1.md').write_text('notes\n')

    def load(self, value):
        return state.manifest(json.dumps(value).encode(), self.release)

    def good(self):
        return {'version': 'v0.2.0-rc.1', 'title': 'Browser Linux runtime v0.2.0-rc.1',
                'notes': 'notes/rc1.md'}

    def test_null_is_idle(self):
        self.assertIsNone(state.manifest(b'null\n', self.release))

    def test_release(self):
        self.assertEqual(self.load(self.good())['version'], 'v0.2.0-rc.1')
        self.assertEqual(self.load({**self.good(), 'expect': {}})['version'], 'v0.2.0-rc.1')

    def test_fields(self):
        for value in ([], 'v0.2.0-rc.1', {'title': 't', 'notes': 'notes/rc1.md'},
                      {**self.good(), 'tag': 'v0.2.0-rc.1'},
                      {**self.good(), 'course': {}}, {**self.good(), 'assets': {}}):
            with self.assertRaisesRegex(ValueError, 'Unexpected manifest fields'):
                self.load(value)

    def test_title_notes_and_pins(self):
        for change, message in (({'title': ''}, 'title'), ({'title': ' t'}, 'title'),
                                ({'title': 'a\nb'}, 'title'), ({'notes': 'notes/missing.md'}, 'notes'),
                                ({'notes': '../manifest.json'}, 'notes'), ({'notes': 'rc1.md'}, 'notes'),
                                ({'expect': {'profile_sha256': '0' * 64}}, 'pins'),
                                ({'expect': []}, 'pins'), ({'version': 'v0.2.0-rc.01'}, 'version')):
            with self.assertRaisesRegex(ValueError, message):
                self.load({**self.good(), **change})

    def test_raw_input(self):
        with self.assertRaisesRegex(ValueError, 'over'):
            state.manifest(b' ' * (state.MANIFEST_LIMIT + 1), self.release)
        with self.assertRaisesRegex(ValueError, 'not valid JSON'):
            state.manifest(b'{', self.release)
        with self.assertRaisesRegex(ValueError, 'Repeated'):
            state.manifest(b'{"version": "v0.2.0-rc.1", "version": "v0.2.0-rc.2"}', self.release)


class HostedAndSuspended(unittest.TestCase):
    def test_contract_example(self):
        self.assertEqual(state.hosted(b'{"hosted": ["v0.2.0-rc.1"]}'), ['v0.2.0-rc.1'])
        self.assertEqual(state.hosted(b'{"hosted": ["v0.2.0-rc.1", "v0.2.0-rc.2"]}'),
                         ['v0.2.0-rc.1', 'v0.2.0-rc.2'])
        self.assertEqual(state.suspended(b'{"suspended": ["v0.2.0-rc.1"]}'), ['v0.2.0-rc.1'])

    def test_at_most_two_hosted(self):
        with self.assertRaisesRegex(ValueError, 'At most 2'):
            state.hosted(b'{"hosted": ["v0.2.0-rc.1", "v0.2.0-rc.2", "v0.2.0-rc.3"]}')
        state.suspended(b'{"suspended": ["v0.2.0-rc.1", "v0.2.0-rc.2", "v0.2.0-rc.3"]}')

    def test_shape(self):
        for read, key in ((state.hosted, 'hosted'), (state.suspended, 'suspended')):
            for raw in (b'null', b'[]', b'{}', f'{{"{key}": "v0.2.0-rc.1"}}'.encode(),
                        f'{{"{key}": [], "extra": 1}}'.encode()):
                with self.assertRaisesRegex(ValueError, 'Expected'):
                    read(raw)
            with self.assertRaisesRegex(ValueError, 'twice'):
                read(f'{{"{key}": ["v0.2.0-rc.1", "v0.2.0-rc.1"]}}'.encode())
            with self.assertRaisesRegex(ValueError, 'Unexpected version'):
                read(f'{{"{key}": ["0.2.0"]}}'.encode())
            with self.assertRaisesRegex(ValueError, 'Repeated'):
                read(f'{{"{key}": [], "{key}": []}}'.encode())

    def test_check_reads_all_three(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(Path(tmp), hosted=b'{"hosted": ["v0.2.0-rc.1"]}')
            self.assertEqual(state.check(Path(tmp)), (None, ['v0.2.0-rc.1'], []))
        with tempfile.TemporaryDirectory() as tmp:
            write(Path(tmp), suspended=b'{"suspended": [1]}')
            with self.assertRaisesRegex(ValueError, 'Unexpected version'):
                state.check(Path(tmp))


class Snapshot(unittest.TestCase):
    PIN = {'run': 123, 'sha256': 'a' * 64, 'size': 12498161}

    def load(self, expect):
        with tempfile.TemporaryDirectory() as tmp:
            release = Path(tmp)
            (release/'notes').mkdir()
            (release/'notes'/'r.md').write_text('notes')
            raw = json.dumps({'version': 'v0.2.0-rc.1', 'title': 'T', 'notes': 'notes/r.md', 'expect': expect})
            return state.manifest(raw.encode(), release)

    def test_snapshot_pin(self):
        self.assertEqual(self.load({'snapshot': self.PIN})['expect']['snapshot'], self.PIN)

    def test_snapshot_pin_shape(self):
        for bad in ({**self.PIN, 'run': 0}, {**self.PIN, 'run': '1'}, {**self.PIN, 'sha256': 'A' * 64},
                    {**self.PIN, 'size': True}, {'run': 1, 'sha256': 'a' * 64}, {**self.PIN, 'extra': 1}, []):
            with self.assertRaisesRegex(ValueError, 'snapshot'):
                self.load({'snapshot': bad})


class Rights(unittest.TestCase):
    def test_rights(self):
        self.assertEqual(state.rights(b'{"withdrawn": {}}', [], []), {})
        self.assertEqual(state.rights(b'{"withdrawn": {"v0.2.0-rc.1": "Withdrawn."}}', ['v0.2.0-rc.1'],
                                      ['v0.2.0-rc.1']), {'v0.2.0-rc.1': 'Withdrawn.'})
        with self.assertRaisesRegex(ValueError, 'still hosted'):
            state.rights(b'{"withdrawn": {"v0.2.0-rc.1": "Withdrawn."}}', ['v0.2.0-rc.1'], [])
        for raw in (b'{}', b'{"withdrawn": []}', b'{"withdrawn": {"v0.2.0-rc.1": ""}}',
                    b'{"withdrawn": {"v0.2.0-rc.1": "a\\nb"}}', b'{"withdrawn": {"0.2.0": "x"}}'):
            with self.assertRaises(ValueError):
                state.rights(raw, [], [])


class Reasons(unittest.TestCase):
    def test_reasons(self):
        self.assertEqual(state.reasons(b'{"reasons": {}}', [], []), {})
        row = {'reason': 'Its source check failed.', 'correction': 'The link was wrong.',
               'source': 'https://example.org/fixed'}
        self.assertEqual(state.reasons(json.dumps({'reasons': {'v0.2.0-rc.1': row}}).encode(), [], []),
                         {'v0.2.0-rc.1': row})
        with self.assertRaisesRegex(ValueError, 'is hosted'):
            state.reasons(b'{"reasons": {"v0.2.0-rc.1": {"reason": "x"}}}', ['v0.2.0-rc.1'], [])
        state.reasons(b'{"reasons": {"v0.2.0-rc.1": {"reason": "x"}}}', ['v0.2.0-rc.1'], ['v0.2.0-rc.1'])
        for raw in (b'{}', b'{"reasons": []}', b'{"reasons": {"v0.2.0-rc.1": {}}}',
                    b'{"reasons": {"v0.2.0-rc.1": {"reason": ""}}}',
                    b'{"reasons": {"v0.2.0-rc.1": {"reason": "a", "other": "b"}}}',
                    b'{"reasons": {"v0.2.0-rc.1": {"reason": "a", "source": "http://x"}}}',
                    b'{"reasons": {"0.2.0": {"reason": "a"}}}'):
            with self.assertRaises(ValueError):
                state.reasons(raw, [], [])

    def test_consumers(self):
        row = {'name': 'C', 'repository': 'a/c', 'site': 'https://a.github.io/c/'}
        self.assertEqual(state.consumers(json.dumps({'consumers': [row]}).encode()), [row])
        for change in ({'name': ''}, {'repository': 'a'}, {'repository': 'a/b/c'}, {'site': 'http://a.github.io/c/'},
                       {'site': 'https://a.github.io/c'}, {'site': 'https://a.github.io/c/?x=/'}, {'site': 1},
                       {'more': 'x'}):
            with self.assertRaises(ValueError, msg=change):
                state.consumers(json.dumps({'consumers': [{**row, **change}]}).encode())
        with self.assertRaisesRegex(ValueError, 'listed twice'):
            state.consumers(json.dumps({'consumers': [row, row]}).encode())
        with tempfile.TemporaryDirectory() as tmp:
            write(Path(tmp), consumers=b'{"consumers": {}}')
            with self.assertRaisesRegex(ValueError, 'consumers'):
                state.check(Path(tmp))

    def test_check_reads_reasons(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(Path(tmp), reasons=b'{"reasons": {"x": {}}}')
            with self.assertRaisesRegex(ValueError, 'Unexpected version'):
                state.check(Path(tmp))


if __name__ == '__main__':
    unittest.main()
