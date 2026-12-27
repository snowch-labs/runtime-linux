# SPDX-License-Identifier: MIT
"""Tests for pipeline.py and hosting.py with a fake GitHub API, small fixtures and a local server."""
import base64
import contextlib
import datetime
import gzip
import hashlib
import http.server
import inspect
import io
import json
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile
import threading
import unittest
from unittest import mock
import urllib.error
import zipfile

import archive
import common
import fixtures as fx
import hosting
import inventory as inv
import make
import pipeline
import watch

SHA = 'a' * 40
TAG = common.tag(fx.SITE, fx.VERSION)
CAPTURE_SHA = 'b' * 40
PIN = {'run': 77, 'sha256': fx.sha(fx.STATE), 'size': len(fx.STATE)}
CREATED, EXPIRES = '2026-12-21T05:34:13Z', '2027-03-20T05:37:04Z'
NOW = pipeline.when('2027-01-10T00:00:00Z')
NOTES = ('# {{title}}\n\nUse trusted code only. Keep secrets out of the guest.\n\n'
         'Commit {{commit}}. Notices: {{notices}}\n\n{{files}}\n')


def env(**kw):
    e = dict(GITHUB_ACTIONS='true', GITHUB_REPOSITORY=pipeline.REPO, GITHUB_REPOSITORY_ID=pipeline.REPOSITORY_ID,
             GITHUB_REF='refs/heads/main', GITHUB_REF_PROTECTED='true',
             GITHUB_WORKFLOW_REF=f'{pipeline.REPO}/{pipeline.WORKFLOW}@refs/heads/main',
             GITHUB_EVENT_NAME='workflow_run', GITHUB_SHA=SHA)
    e.update(kw)
    return e


AT = datetime.datetime(2027, 1, 6, 12, 0, tzinfo=datetime.timezone.utc)


def takedown(*versions, status='completed', ended='2027-01-06T11:45:00Z', **change):
    """A run of pages.yml by hand, as GitHub lists it."""
    return {'event': 'workflow_dispatch', 'head_branch': 'main', 'status': status, 'conclusion': 'success',
            'updated_at': ended, 'display_title': 'Take down ' + ' '.join(versions), **change}


class Api:
    """A fake of the REST reads the pipeline makes."""

    def __init__(self, releases=(), tags=(), run=None, compare_files=(), artifacts=None, head=SHA):
        self.releases, self.tags, self.head = list(releases), list(tags), head
        self.run = run or dict(id=77, path=pipeline.CAPTURE, head_branch='main', status='completed',
                               conclusion='success', event='workflow_dispatch', head_sha=CAPTURE_SHA,
                               created_at=CREATED,
                               repository={'full_name': pipeline.REPO}, head_repository={'full_name': pipeline.REPO})
        self.compare_files = list(compare_files)
        self.artifacts = artifacts if artifacts is not None else [
            dict(id=9, name='snapshot', expired=False, expires_at=EXPIRES, workflow_run={'id': 77})]

    def __call__(self, path):
        if path.startswith('compare/'):
            return {'status': 'ahead', 'files': [{'filename': f} for f in self.compare_files]}
        if path == 'commits/main':
            return {'sha': self.head}
        if path.startswith('actions/workflows/checks.yml/runs'):
            return {'workflow_runs': [dict(head_sha=SHA, head_branch='main', event='push', path=pipeline.CHECKS,
                                           status='completed', conclusion='success',
                                           head_repository={'full_name': pipeline.REPO})]}
        if path.startswith('releases?'):
            return self.releases if 'page=1' in path else []
        if path.startswith('git/matching-refs/tags/'):
            return [{'ref': 'refs/tags/' + t} for t in self.tags]
        if path == 'actions/runs/77':
            return self.run
        if path.startswith('actions/runs/77/artifacts'):
            return {'artifacts': self.artifacts}
        raise AssertionError('Unexpected read ' + path)


CONSUMERS = [{'name': 'A course', 'repository': 'example/course', 'site': 'https://example.test/course/'}]
SITE_PIN = 'https://example.test/course/runtime.json'
MAIN_PIN = 'https://raw.githubusercontent.com/example/course/main/runtime.json'


def pin_of(*versions):
    return json.dumps({'runtimes': [{'repository': 'snowch-labs/runtime-linux', 'tag': 'runtime-linux-' + v}
                                    for v in versions]}).encode()


class Root:
    """A repository root with release state files."""

    def __init__(self, tmp, manifest=None, hosted=(), suspended=(), withdrawn=None):
        self.root = Path(tmp)
        release = self.root/'release'
        (release/'notes').mkdir(parents=True, exist_ok=True)
        (release/'notes'/'rc1.md').write_text(NOTES)
        (release/'manifest.json').write_text(json.dumps(manifest))
        (release/'hosted.json').write_text(json.dumps({'hosted': list(hosted)}))
        (release/'suspended.json').write_text(json.dumps({'suspended': list(suspended)}))
        (release/'rights.json').write_text(json.dumps({'withdrawn': withdrawn or {}}))
        (release/'reasons.json').write_text(json.dumps({'reasons': {}}))
        (release/'off.json').write_text(json.dumps({'off': {}}))
        (release/'consumers.json').write_text(json.dumps({'consumers': CONSUMERS}))


def good_manifest():
    return {'version': fx.VERSION, 'title': 'runtime-linux v0.2.0-rc.1', 'notes': 'notes/rc1.md',
            'expect': {'snapshot': PIN}}


class Temp(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.out = self.tmp/'github_output'
        self.out.write_text('')

    def tearDown(self):
        self._tmp.cleanup()

    def outputs(self):
        return dict(line.split('=', 1) for line in self.out.read_text().splitlines())


class Identity(unittest.TestCase):
    def test_accepts_only_this_workflow_on_main(self):
        self.assertEqual(pipeline.identity(env()), SHA)
        for key, value in (('GITHUB_REPOSITORY', 'snowch-labs/other'), ('GITHUB_REF', 'refs/heads/x'),
                           ('GITHUB_REF_PROTECTED', 'false'), ('GITHUB_EVENT_NAME', 'push'),
                           ('GITHUB_WORKFLOW_REF', pipeline.REPO + '/.github/workflows/x.yml@refs/heads/main'),
                           ('GITHUB_REPOSITORY_ID', '1'), ('GITHUB_SHA', 'x')):
            with self.assertRaises(ValueError):
                pipeline.identity(env(**{key: value}))


class Plan(Temp):
    def run_plan(self, api, manifest=None):
        root = Root(self.tmp/'r', manifest if manifest is not None else good_manifest()).root
        return pipeline.plan(env(GITHUB_OUTPUT=str(self.out)), api, root, NOW)

    def test_idle(self):
        root = Root(self.tmp/'r', None).root
        self.assertEqual(pipeline.plan(env(GITHUB_OUTPUT=str(self.out)), Api(), root), 'none')
        self.assertEqual(self.outputs(), {'action': 'none'})

    def test_build_finds_the_reviewed_artifact(self):
        self.assertEqual(self.run_plan(Api(compare_files=['README.md', 'tools/release/make.py', 'AGENTS.md',
                                                          'release/manifest.json', 'release/notes/x.md'])), 'build')

    # digest.source.objects of the reviewed v0.2.0-rc.5 capture, run 52177616998 on main at 286d7cd
    # (tools/release/README.md, "The reviewed capture").
    # A change under a capture path fails here: it needs a new capture and review, then new values.
    REVIEWED = {'runtime': 'ca042940a8abead2b1173f4143f82846d5ba9422',
                'tools/base': 'd7acdf0a59799f5015b90f02da3977d12613b619',
                'tools/capture': '52e355a1fb3c0b7609012bee7677738598dcd348',
                'tools/supplement': 'e7d683d43378bb741725aa5d59c7959e0c55282f',
                'release/site.json': '34df25ab6b134f9e5856b2e6ca76973c4326a344',
                '.github/workflows/capture.yml': '0790792a58434639ec6d9c9e872e2110d6783adc'}

    def test_this_commit_holds_the_reviewed_capture_files(self):
        pipeline.unchanged(self.REVIEWED, common.ROOT)

    def test_offline_files_keep_the_reviewed_capture(self):
        files = ['offline/' + n for n in common.tree_files(common.ROOT/'offline')]
        files += ['tools/release/offline_files.py', 'tools/release/make.py', 'release/reasons.json',
                  'tools/release/notices.py', 'tools/release/hosting.py']
        self.assertIn('offline/sw.js', files)
        self.assertEqual(self.run_plan(Api(compare_files=files)), 'build')
        o = self.outputs()
        self.assertEqual((o['action'], o['run'], o['artifact'], o['sha256'], o['size']),
                         ('build', '77', '9', PIN['sha256'], str(PIN['size'])))

    def test_verify_when_published(self):
        api = Api(releases=[{'tag_name': 'runtime-linux-v0.2.0-rc.1', 'draft': False}])
        self.assertEqual(self.run_plan(api), 'verify')

    def test_refuses_without_snapshot_pin(self):
        m = good_manifest()
        m.pop('expect')
        with self.assertRaisesRegex(ValueError, 'expect.snapshot'):
            self.run_plan(Api(), m)

    def test_refuses_a_moved_main_or_an_existing_tag(self):
        with self.assertRaisesRegex(ValueError, 'moved on'):
            self.run_plan(Api(head='c' * 40))
        with self.assertRaisesRegex(ValueError, 'exists'):
            self.run_plan(Api(tags=['runtime-linux-v0.2.0-rc.1']))

    def test_refuses_an_unexpected_capture_run(self):
        for change in ({'path': '.github/workflows/other.yml'}, {'head_branch': 'feature'},
                       {'conclusion': 'failure'}, {'event': 'pull_request'},
                       {'head_repository': {'full_name': 'someone/fork'}}):
            api = Api()
            api.run = {**api.run, **change}
            with self.assertRaisesRegex(ValueError, 'not a passed capture.yml run'):
                self.run_plan(api)

    def test_refuses_capture_files_changed_since(self):
        for name in ('runtime/loader.mjs', 'tools/capture/stage.cjs', 'tools/supplement/build.sh',
                     '.github/workflows/capture.yml', 'release/site.json', 'tools/capture/README.md',
                     'tools/supplement/README.md', 'tools/base/README.md'):
            with self.assertRaisesRegex(ValueError, 'changed since the capture'):
                self.run_plan(Api(compare_files=[name]))

    def test_refuses_a_missing_or_expired_artifact(self):
        with self.assertRaisesRegex(ValueError, 'Expected one artifact'):
            self.run_plan(Api(artifacts=[]))
        with self.assertRaisesRegex(ValueError, 'expired'):
            self.run_plan(Api(artifacts=[dict(id=9, name='snapshot', expired=True, expires_at=EXPIRES,
                                              workflow_run={'id': 77})]))

    def test_refuses_an_artifact_that_expires_within_6_hours(self):
        api = Api(artifacts=[dict(id=9, name='snapshot', expired=False, expires_at='2027-01-10T05:59:00Z',
                                  workflow_run={'id': 77})])
        with self.assertRaisesRegex(ValueError, 'at least 6 hours'):
            self.run_plan(api)


def report(descriptor=None, objects=None):
    """A capture report as capture.cjs writes it, with only the fields the pipeline reads."""
    sup = (pipeline.SUPPLEMENT_PIN).read_text().split()
    return {
        'stage': {'descriptor': descriptor or {'sha256': PIN['sha256'], 'bytes': PIN['size'], 'machine': 'm'}},
        'scan': {'clean': True, 'found': []},
        'digest': {
            'artifact': 'snapshot', 'method': 'warm-gcc',
            'prepared.gz': {'bytes': PIN['size'], 'sha256': PIN['sha256']},
            'source': {'commit': CAPTURE_SHA, 'clean': True,
                       'objects': objects or {n: 'c' * 40 for n in pipeline.SOURCE_PATHS}},
            'run': {'repository': pipeline.REPO, 'id': 77, 'retention_days': 89, 'source_retention_days': 90},
            'sources': {
                'supplement': {'artifact': 'supplement-source', 'file': sup[1], 'bytes': 1, 'sha256': sup[0],
                               'readme': 'supplement-README.md',
                               'url': f'https://github.com/{pipeline.REPO}/actions/runs/77/artifacts/5'},
                'base': pipeline.assemble.rc4()['source'],
                'base_release_file': {'name': pipeline.assemble.disk.SOURCE_NAME,
                                      'bytes': pipeline.assemble.disk.SOURCE[0],
                                      'sha256': pipeline.assemble.disk.SOURCE[1]},
                'disk': pipeline.assemble.disk.listed(),
                'repository': {'commit': CAPTURE_SHA},
                'notices': pipeline.assemble.rc4()['notices'], 'licences': pipeline.assemble.rc4()['licences'],
            },
        },
    }


def objects_here():
    git = lambda name: subprocess.run(['git', '-C', str(common.ROOT), 'rev-parse', 'HEAD:' + name],  # noqa: E731
                                      capture_output=True, text=True, check=True).stdout.strip()
    return {n: git(n) for n in pipeline.SOURCE_PATHS}


class Snapshot(Temp):
    def artifact(self, state=fx.STATE, descriptor=None, data=None):
        folder = self.tmp/'art'
        folder.mkdir()
        (folder/'prepared.gz').write_bytes(state)
        (folder/'capture.json').write_text(json.dumps(data or report(descriptor)))
        return folder

    def test_paths_match_the_capture_source_list(self):
        listed = (common.ROOT/'tools'/'capture'/'capture.cjs').read_text()
        line = listed[listed.index('const SOURCE = ['):].split('];', 1)[0]
        self.assertEqual(sorted(re.findall(r"'([^']+)'", line)), sorted(pipeline.SOURCE_PATHS))

    def test_reads_the_digest(self):
        good = report()
        pipeline.reviewed(good, PIN, Api().run, NOW)

        def broken(path, value):
            r = json.loads(json.dumps(good))
            *keys, last = path
            node = r
            for k in keys:
                node = node[k]
            node[last] = value
            return r
        for path, value, message in (
                (('scan', 'clean'), False, 'clean state scan'),
                (('digest', 'prepared.gz', 'bytes'), 1, 'another snapshot'),
                (('digest', 'run', 'id'), 78, 'another run'),
                (('digest', 'run', 'retention_days'), 90, 'longer than the snapshot'),
                (('digest', 'run', 'source_retention_days'), 91, 'longer than the snapshot'),
                (('digest', 'run', 'retention_days'), None, 'longer than the snapshot'),
                (('digest', 'source', 'clean'), False, 'files that made'),
                (('digest', 'source', 'objects'), {'runtime': 'c' * 40}, 'files that made'),
                (('digest', 'source', 'commit'), 'd' * 40, 'another commit'),
                (('digest', 'sources', 'supplement', 'sha256'), '0' * 64, 'pinned supplement'),
                (('digest', 'sources', 'supplement', 'url'), None, 'pinned supplement'),
                (('digest', 'sources', 'supplement', 'url'),
                 f'https://github.com/{pipeline.REPO}/actions/runs/78/artifacts/5', 'pinned supplement'),
                (('digest', 'sources', 'base_release_file', 'sha256'), '0' * 64, 'another base'),
                (('digest', 'sources', 'base', 'url'), 'https://example.org/x', 'another base'),
                (('digest', 'sources', 'disk'), None, 'another base'),
                (('digest', 'sources', 'repository', 'commit'), 'd' * 40, 'lacks the repository'),
                (('digest', 'sources', 'licences'), None, 'other rc.4 notices'),
                (('digest', 'sources', 'notices', 'page'), 'https://example.org/', 'other rc.4 notices'),
                (('digest', 'sources', 'licences', 'bundle', 'url'), 'https://example.org/', 'other rc.4 notices')):
            with self.subTest(path=path, value=value):
                with self.assertRaisesRegex(ValueError, message):
                    pipeline.reviewed(broken(path, value), PIN, Api().run, NOW)

    def test_release_within_the_snapshot_retention(self):
        # Kept 89 days from 2026-12-21T05:34:13Z: until 2027-03-20T05:34:13Z.
        pipeline.reviewed(report(), PIN, Api().run, pipeline.when('2027-03-19T23:34:12Z'))
        with self.assertRaisesRegex(ValueError, 'kept 89 days'):
            pipeline.reviewed(report(), PIN, Api().run, pipeline.when('2027-03-19T23:34:14Z'))

    def test_this_checkout_must_hold_the_capture_files(self):
        here = objects_here()
        pipeline.snapshot(self.artifact(data=report(objects=here)), PIN, root=common.ROOT)
        for name in pipeline.SOURCE_PATHS:
            with self.subTest(name=name):
                shutil.rmtree(self.tmp/'art')
                folder = self.artifact(data=report(objects={**here, name: 'c' * 40}))
                with self.assertRaisesRegex(ValueError, 'differs from the capture commit'):
                    pipeline.snapshot(folder, PIN, root=common.ROOT)

    def test_good(self):
        self.assertEqual(pipeline.snapshot(self.artifact(), PIN)['machine'], 'm')

    def test_bad(self):
        with self.assertRaisesRegex(ValueError, 'not the reviewed'):
            pipeline.snapshot(self.artifact(state=b'other'), PIN)

    def test_unpack_takes_only_the_two_files(self):
        folder = self.artifact()
        good = self.tmp/'good.zip'
        with zipfile.ZipFile(good, 'w') as z:
            for name in pipeline.ARTIFACT_FILES:
                z.write(folder/name, name)
        self.assertEqual(pipeline.snapshot(pipeline.unpack(good, self.tmp/'u'), PIN)['machine'], 'm')
        for names in (('capture.json',), ('capture.json', 'prepared.gz', 'x'), ('capture.json', '../prepared.gz')):
            bad = self.tmp/'bad.zip'
            with zipfile.ZipFile(bad, 'w') as z:
                for name in names:
                    z.writestr(name, b'x')
            with self.assertRaisesRegex(ValueError, 'Unexpected artifact files'):
                pipeline.unpack(bad, self.tmp/'v')

    def test_artifact_must_be_the_planned_one(self):
        row = dict(id=9, name='snapshot', expired=False, expires_at=EXPIRES, workflow_run={'id': 77})
        for change in ({'id': 8}, {'name': 'other'}, {'expired': True}, {'workflow_run': {'id': 78}}):
            with self.assertRaisesRegex(ValueError, 'not the planned one'):
                pipeline.artifact(lambda p, c=change: {**row, **c}, 77, 9, self.tmp/'d', PIN, {}, NOW)
        with self.assertRaisesRegex(ValueError, 'at least 6 hours'):
            pipeline.artifact(lambda p: {**row, 'expires_at': '2027-01-10T01:00:00Z'}, 77, 9, self.tmp/'d', PIN,
                              {}, NOW)

    def test_report_for_another_snapshot(self):
        with self.assertRaisesRegex(ValueError, 'another snapshot'):
            pipeline.snapshot(self.artifact(descriptor={'sha256': '0' * 64, 'bytes': 1}), PIN)


def made(tmp):
    """Run make.py on the fixture, at the commit of this checkout. Return the output folder and the commit."""
    base = tmp/'linux-base-source.tar'
    base.write_bytes(fx.BASE_SOURCE)
    commit = subprocess.check_output(['git', '-C', str(common.ROOT), 'rev-parse', 'HEAD'], text=True).strip()
    make.make(fx.tree(tmp/'tree'), fx.build(tmp/'build'), base, None, fx.VERSION, commit, fx.sha(fx.STATE), len(fx.STATE),
              tmp/'out', pipeline.SITE, inv.policy(*fx.policy(tmp/'policy')), fx.sha(fx.RC4_INDEX),
              fx.supplement(tmp/'supp'), addons=fx.SETS, beside={})
    return tmp/'out', commit


class Built(Temp):
    """A make.py output on fixtures, as the build job leaves it."""

    def setUp(self):
        super().setUp()
        self.build, self.commit = made(self.tmp)
        self.m = good_manifest()

    def test_examine_and_render(self):
        built = pipeline.examine(self.build, self.m, self.commit, fx.SETS)
        self.assertIn('runtime-linux-v0.2.0-rc.1-offline.tar', built)
        self.assertIn('supplement-source.tar', built)
        notes = pipeline.render(self.m, built, self.commit, NOTES)
        self.assertIn('https://github.com/snowch-labs/runtime-linux/releases/download/runtime-linux-v0.2.0-rc.1/'
                      'supplement-source.tar', notes)
        self.assertIn(built['inventory.json'][1], notes)
        with self.assertRaisesRegex(ValueError, 'warnings'):
            pipeline.render(self.m, built, self.commit, '{{files}}')
        with self.assertRaisesRegex(ValueError, 'placeholder'):
            pipeline.render(self.m, built, self.commit, NOTES + '{{nope}}')
        self.assertEqual(len(pipeline.subjects(built).splitlines()), len(built))

    def test_examine_refuses_another_commit_or_snapshot(self):
        with self.assertRaisesRegex(ValueError, 'another version or commit'):
            pipeline.examine(self.build, self.m, 'c' * 40, fx.SETS)
        m = good_manifest()
        m['expect']['snapshot'] = {**PIN, 'sha256': '0' * 64}
        with self.assertRaisesRegex(ValueError, 'not the reviewed one'):
            pipeline.examine(self.build, m, self.commit, fx.SETS)

    def test_validate(self):
        built = pipeline.examine(self.build, self.m, self.commit, fx.SETS)
        row = dict(tag_name='runtime-linux-v0.2.0-rc.1', target_commitish=self.commit, draft=False, prerelease=True,
                   name=self.m['title'], author={'login': pipeline.BOT}, body='b',
                   assets=[dict(name=n, state='uploaded', size=s, digest='sha256:' + p,
                                browser_download_url=common.download(pipeline.SITE, fx.VERSION, n))
                           for n, (s, p) in built.items()])
        pipeline.validate(row, self.m, built, self.commit, 'b', draft=False)
        row['assets'] = row['assets'][1:]
        with self.assertRaisesRegex(ValueError, 'Incomplete'):
            pipeline.validate(row, self.m, built, self.commit, 'b', draft=False)
        with self.assertRaisesRegex(ValueError, 'metadata'):
            pipeline.validate({**row, 'prerelease': False}, self.m, built, self.commit, 'b', draft=False)

    def test_published_notes_match_what_was_sent(self):
        # The first release failed here: the real notes end with {{files}}, whose
        # rows end in a newline. GitHub keeps the body as sent, and validate()
        # compared it stripped with the unstripped notes.
        built = pipeline.examine(self.build, self.m, self.commit, fx.SETS)
        m = {**self.m, 'notes': 'notes/v0.2.0-rc.1.md'}
        template = pipeline.notes_template(m)
        self.assertTrue(template.rstrip().endswith('{{files}}'))
        for t in (template, NOTES, template.replace('\n', '\r\n')):
            notes = pipeline.render(m, built, self.commit, t)
            self.assertEqual(notes, notes.strip())
            row = dict(tag_name='runtime-linux-v0.2.0-rc.1', target_commitish=self.commit, draft=False,
                       prerelease=True, name=m['title'], author={'login': pipeline.BOT},
                       assets=[dict(name=n, state='uploaded', size=s, digest='sha256:' + p,
                                    browser_download_url=common.download(pipeline.SITE, fx.VERSION, n))
                               for n, (s, p) in built.items()])
            for body in (notes, notes + '\n', notes.replace('\n', '\r\n') + '\r\n'):
                pipeline.validate({**row, 'body': body}, m, built, self.commit, notes, draft=False)
                pipeline.validate({**row, 'body': body}, m, built, self.commit, notes + '\n', draft=False)
            with self.assertRaisesRegex(ValueError, 'metadata'):
                pipeline.validate({**row, 'body': notes + 'x'}, m, built, self.commit, notes, draft=False)

    def test_hosting_build_from_local_output(self):
        p = dict(served=[fx.VERSION], removed=[], removal_only=False,
                 status={'runtime': 'runtime-linux', 'versions': {fx.VERSION: {'state': 'hosted'}}})
        site = self.tmp/'site'
        hosting.build(None, site, p, local={fx.VERSION: self.build})
        root = site/'runtime-linux'
        data = common.read_json(self.build/'release'/'inventory.json')
        inv.check(data, (self.build/'release'/'SHA256SUMS').read_text(), root/fx.VERSION, self.build/'sources',
                  pipeline.SITE)
        self.assertEqual(json.loads((root/'status.json').read_text()), p['status'])
        self.assertIn('v0.2.0-rc.1/index.html', (root/'index.html').read_text())

    def test_an_add_on_that_is_off_is_left_out_and_its_notices_stay(self):
        data = common.read_json(self.build/'release'/'inventory.json')
        prefix = common.pages_prefix(pipeline.SITE, fx.VERSION)
        rows = {r['path'][len(prefix):]: r for r in data['files'] if 'path' in r}
        # The disk's folder stands for an add-on's here.
        tar = self.build/'release'/archive.name(pipeline.SITE, fx.VERSION)
        hosting.extract_pages(tar, data, self.tmp/'off', ('c-dev',))
        folder = self.tmp/'off'/prefix
        self.assertFalse((folder/'c-dev').exists())
        self.assertTrue((folder/'c-dev.json').is_file() and (folder/'prepared.gz').is_file())
        p = dict(served=[fx.VERSION], removed=[], status={'runtime': 'runtime-linux', 'versions': {
            fx.VERSION: {'state': 'hosted', 'off': ['c-dev']}}})
        want = hosting.expectations(p, {fx.VERSION: data})
        base = common.base(pipeline.SITE, fx.VERSION)
        self.assertIsNone(want[base + 'c-dev/0.bin'])
        self.assertEqual(want[base + 'prepared.gz'], (rows['prepared.gz']['size'], rows['prepared.gz']['sha256']))
        with self.assertRaisesRegex(ValueError, 'no add-on gup'):
            hosting.extract_pages(tar, data, self.tmp/'typo', ('gup',))
        # An urgent takedown does not stop for it.
        hosting.extract_pages(tar, data, self.tmp/'urgent', ('gup', 'c-dev'), strict=False)
        self.assertFalse((self.tmp/'urgent'/prefix/'c-dev').exists())
        # A set of disk blocks is not such an add-on.
        q = {**p, 'removal_only': True}
        with self.assertRaisesRegex(ValueError, 'only a set of files'):
            hosting.build(None, self.tmp/'disk', q, local={fx.VERSION: self.build})
        notice = {'path': prefix + 'c-dev/NOTICE', 'kind': 'notice'}
        self.assertFalse(hosting.left_out(notice, fx.VERSION, ('c-dev',)))

    def test_extract_pages_checks_every_row(self):
        data = common.read_json(self.build/'release'/'inventory.json')
        tar = self.build/'release'/archive.name(pipeline.SITE, fx.VERSION)
        hosting.extract_pages(tar, data, self.tmp/'dest')
        self.assertTrue((self.tmp/'dest'/'runtime-linux'/fx.VERSION/'prepared.gz').is_file())
        row = next(r for r in data['files'] if 'path' in r)
        row['sha256'] = '0' * 64
        with self.assertRaisesRegex(ValueError, 'differs'):
            hosting.extract_pages(tar, data, self.tmp/'dest2')


class Hub:
    """A stand-in for GitHub: releases, tags, attestations and downloads. Every change is in changes."""

    def __init__(self, commit):
        self.commit = self.head = commit
        self.releases, self.tags, self.proven, self.changes = {}, {}, set(), []
        self.passed, self.repository, self.fail = 'success', pipeline.REPO, {}
        self.takedowns, self.main = [], {'hosted': [fx.VERSION], 'suspended': [], 'off': {}}

    def api(self, path, method='GET', fields=None):
        if method != 'GET':
            self.changes.append((method, path))
        rid = int(path.split('/')[1]) if path.startswith('releases/') and path.split('/')[1].isdigit() else None
        if method == 'POST' and path == 'releases':
            rid = 100 + len(self.changes)
            self.releases[rid] = dict(id=rid, author={'login': pipeline.BOT}, assets=[], **fields)
            return self.releases[rid]
        if method == 'DELETE' and path.startswith('releases/assets/'):
            for row in self.releases.values():
                row['assets'] = [a for a in row['assets'] if str(a['id']) != path.split('/')[-1]]
            return None
        if method == 'DELETE':
            return self.releases.pop(rid) and None
        if method == 'PATCH':
            how = self.fail.get('publish')
            if how != 'nothing':
                self.releases[rid].update({k: v for k, v in fields.items() if k != 'make_latest'})
                self.tags[self.releases[rid]['tag_name']] = self.fail.get('tag', self.commit)
                self.releases[rid].update(self.fail.get('changed', {}))
            if how:
                raise OSError('no answer')
            return self.releases[rid]
        if path.startswith('releases?'):
            return [json.loads(json.dumps(r)) for r in self.releases.values()] if 'page=1' in path else []
        if rid:
            return json.loads(json.dumps(self.releases[rid]))
        if path.startswith('compare/'):
            return {'status': 'ahead'}
        if path == 'commits/main':
            return {'sha': self.head}
        if path.startswith('actions/workflows/checks.yml/runs'):
            return {'workflow_runs': [dict(head_sha=self.commit, head_branch='main', event='push', path=pipeline.CHECKS,
                                           status='completed', conclusion=self.passed,
                                           head_repository={'full_name': self.repository})]}
        if path.startswith('contents/release/') and path.endswith('.json?ref=main'):
            key = path.split('/')[-1].split('.')[0]
            return {'type': 'file', 'encoding': 'base64',
                    'content': base64.encodebytes(json.dumps({key: self.main[key]}).encode()).decode()}
        if path.startswith('actions/workflows/pages.yml/runs?event=workflow_dispatch&branch=main&'):
            return {'workflow_runs': self.takedowns}
        if path.startswith('git/matching-refs/tags/'):
            return [{'ref': 'refs/tags/' + t} for t in self.tags]
        if path.startswith('git/ref/tags/'):
            return {'object': {'type': 'commit', 'sha': self.tags[path.split('/')[-1]]}}
        raise AssertionError('Unexpected read ' + path)

    def upload(self, rid, path, env):
        self.changes.append(('UPLOAD', path.name))
        if self.fail.get('upload') == path.name:
            raise OSError('broke off')
        if self.fail.get('meanwhile'):
            self.fail.pop('meanwhile')()
        data = path.read_bytes() if self.fail.get('damage') != path.name else b'other'
        self.releases[rid]['assets'].append(dict(
            id=1000 + len(self.changes), name=path.name, state='uploaded', size=len(data), digest='sha256:' + fx.sha(data),
            data=data.hex(), browser_download_url=common.download(pipeline.SITE, fx.VERSION, path.name)))

    def attested(self, path, commit):
        if commit != self.commit or common.sha256_file(path) not in self.proven:
            raise pipeline.Unproven('No attestation for ' + Path(path).name)

    def fetch(self, url, size, pin, target):
        """As fetch.fetch: only a published release, and only the right bytes."""
        name = url.rsplit('/', 1)[1]
        answer = self.fail.get('download', {}).get(name)
        found = [a for r in self.releases.values() if not r['draft'] for a in r['assets'] if a['name'] == name]
        if answer or not found:
            raise urllib.error.HTTPError(url, answer or 404, 'x', {}, None)
        data = bytes.fromhex(found[0]['data'])
        common.require(len(data) == size and fx.sha(data) == pin, 'Public bytes differ')
        Path(target).write_bytes(data)

    def public(self):
        return [r for r in self.releases.values() if not r['draft']]

    def names(self):
        return sorted(a['name'] for a in self.public()[0]['assets'])


class Publish(Temp):
    """The publish job from start to end, with what can go wrong at each point."""

    def setUp(self):
        super().setUp()
        self.build, self.commit = made(self.tmp)
        self.root = Root(self.tmp/'repo', good_manifest()).root
        self.hub = Hub(self.commit)
        # The fixture's disk has its own add-on sets.
        examine = pipeline.examine
        sets = mock.patch.object(pipeline, 'examine', lambda out, m, sha: examine(out, m, sha, fx.SETS))
        sets.start()
        self.addCleanup(sets.stop)
        self.built = pipeline.examine(self.build, good_manifest(), self.commit)
        self.hub.proven = {pin for _, pin in self.built.values()}
        self.offline = archive.name(pipeline.SITE, fx.VERSION)
        for patch in (mock.patch.object(pipeline, 'api', self.hub.api), mock.patch.object(pipeline, 'upload', self.hub.upload),
                      mock.patch.object(pipeline, 'attested', self.hub.attested), mock.patch.object(pipeline.fetch, 'fetch', self.hub.fetch),
                      mock.patch.object(pipeline.time, 'sleep')):
            patch.start()
            self.addCleanup(patch.stop)

    def job(self, action='build'):
        """One run of the publish job: stage, then publish."""
        named = self.tmp/'subjects'
        named.unlink(missing_ok=True)
        e = env(GITHUB_SHA=self.commit, GITHUB_OUTPUT=str(self.out), GITHUB_RUN_ID='7', ACTION=action, SUBJECTS=str(named),
                GITHUB_STEP_SUMMARY=str(self.tmp/'summary'), CANDIDATE=json.dumps(self.built))
        pipeline.stage(e, self.hub.api, self.build, named, self.root)
        self.named = named.read_text()
        pipeline.publish(e, self.hub.api, self.build, self.root)

    def stops(self, error, action='build'):
        self.hub.changes.clear()
        with self.assertRaises(error):
            self.job(action)
        return self.hub.changes

    def test_publishes_everything_together_then_only_checks(self):
        self.job()
        files = sorted(self.built)
        self.assertEqual(self.named, pipeline.subjects(self.built))
        self.assertEqual([c[0] for c in self.hub.changes], ['POST', *['UPLOAD'] * len(files), 'PATCH'])
        self.assertEqual(self.hub.names(), files)
        row = self.hub.public()[0]
        self.assertEqual((row['prerelease'], row['target_commitish'], row['draft']), (True, self.commit, False))
        self.assertIn(TAG, (self.tmp/'summary').read_text())
        self.hub.changes.clear()
        for action in ('verify', 'build'):
            self.job(action)
            self.assertEqual((self.hub.changes, self.named), ([], ''))

    def test_nothing_changes_without_every_attestation(self):
        for name in self.built:
            self.hub.proven = {pin for n, (_, pin) in self.built.items() if n != name}
            self.assertEqual(self.stops(pipeline.Unproven), [], name)
        self.assertEqual(self.hub.releases, {})

    def test_nothing_changes_when_main_or_the_release_is_not_as_expected(self):
        def reset():
            self.hub.head, self.hub.passed, self.hub.repository, self.hub.tags = self.commit, 'success', pipeline.REPO, {}
            self.hub.releases.clear()
        draft = dict(id=5, tag_name=TAG, draft=True, body='By hand', assets=[])
        for change in (lambda: setattr(self.hub, 'head', 'c' * 40), lambda: setattr(self.hub, 'passed', 'failure'),
                       lambda: setattr(self.hub, 'repository', 'somebody/fork'),
                       lambda: self.hub.tags.update({TAG: 'c' * 40}), lambda: self.hub.releases.update({5: draft})):
            reset()
            change()
            self.assertEqual(self.stops((ValueError, SystemExit)), [])
        reset()
        self.job()

    def test_a_release_that_appears_after_the_attestation_stops(self):
        named = self.tmp/'subjects'
        named.write_text(pipeline.subjects(self.built))
        e = env(GITHUB_SHA=self.commit, GITHUB_RUN_ID='7', ACTION='build', SUBJECTS=str(named), CANDIDATE=json.dumps(self.built))
        self.hub.releases[5] = dict(id=5, tag_name=TAG, draft=False, body='', assets=[])
        with self.assertRaises(SystemExit):
            pipeline.publish(e, self.hub.api, self.build, self.root)
        self.hub.releases.clear()
        # And when the attested files are not these files, or none was attested.
        for text in (pipeline.subjects({**self.built, 'more': [1, '0' * 64]}), ''):
            named.write_text(text)
            with self.assertRaises(ValueError):
                pipeline.publish(e, self.hub.api, self.build, self.root)
        self.assertEqual(self.hub.changes, [])

    def test_nothing_changes_when_the_files_are_not_those_of_the_build_job(self):
        self.built = {**self.built, 'supplement-source.tar': [self.built['supplement-source.tar'][0], '0' * 64]}
        self.hub.changes.clear()
        with self.assertRaisesRegex(ValueError, 'differ from what the build job made'):
            self.job()
        self.assertEqual(self.hub.changes, [])

    def test_a_public_release_that_is_not_as_sent_is_not_confirmed(self):
        for fail, what in (({'tag': 'c' * 40}, 'tag ' + TAG), ({'changed': {'body': 'Other notes'}}, 'the published release'),
                           ({'changed': {'prerelease': False}}, 'the published release'),
                           ({'changed': {'target_commitish': 'c' * 40}}, 'the published release')):
            self.hub.fail = fail
            self.hub.changes.clear()
            with self.assertRaisesRegex(pipeline.Unsure, 'did not show ' + what):
                self.job()
            self.assertEqual([c for c in self.hub.changes if c[0] == 'DELETE'], [], 'no definite answer removes nothing')
            self.assertFalse((self.tmp/'summary').exists(), 'the run does not say that it published')
            self.hub.releases.clear()
            self.hub.tags.clear()

    def test_an_upload_that_breaks_off_leaves_a_draft_that_the_next_run_replaces(self):
        self.hub.fail = {'upload': 'supplement-source.tar'}
        self.stops(OSError)
        self.assertEqual((self.hub.public(), len(self.hub.releases)), ([], 1))
        self.hub.fail = {}
        self.job()
        self.assertEqual((len(self.hub.releases), self.hub.names()), (1, sorted(self.built)))

    def test_nothing_is_public_when_the_draft_is_not_right_or_somebody_else_was_faster(self):
        for fail in ({'damage': 'supplement-source.tar'}, {'meanwhile': lambda: self.hub.tags.update({TAG: 'c' * 40})}):
            self.hub.fail = fail
            changes = self.stops((ValueError, SystemExit))
            self.assertNotIn('PATCH', [c[0] for c in changes])
            self.assertEqual(self.hub.public(), [])
            self.hub.releases.clear()

    def test_the_last_step_without_an_answer(self):
        self.hub.fail = {'publish': 'nothing'}          # GitHub did nothing: still a draft
        changes = self.stops(pipeline.Unsure)
        self.assertEqual((self.hub.public(), [c for c in changes if c[0] == 'DELETE']), ([], []))
        self.hub.fail = {'publish': 'done'}             # GitHub did publish
        self.job()
        self.assertEqual(self.hub.names(), sorted(self.built))

    def test_a_download_without_an_answer_removes_nothing(self):
        self.hub.fail = {'download': {'supplement-source.tar': 503}}
        changes = self.stops(pipeline.Unsure)
        self.assertEqual([c for c in changes if c[0] == 'DELETE'], [])
        self.assertEqual(self.hub.names(), sorted(self.built))
        self.hub.fail = {}
        self.assertIsNone(self.job('verify'))

    def test_a_wrong_download_removes_only_the_offline_archive(self):
        self.hub.fail = {'download': {'supplement-source.tar': 404}}
        changes = self.stops(SystemExit)
        self.assertEqual([c[0] for c in changes if c[0] == 'DELETE'], ['DELETE'])
        self.assertEqual(self.hub.names(), sorted(set(self.built) - {self.offline}))
        # The next run changes nothing, and says that the release is incomplete.
        self.assertEqual(self.stops(ValueError), [])

    def test_withdraw_leaves_a_draft_alone_and_says_when_it_failed(self):
        self.job()
        rid = next(iter(self.hub.releases))
        self.hub.releases[rid]['draft'] = True
        self.hub.changes.clear()
        pipeline.withdraw(self.hub.api, fx.VERSION, rid)
        self.assertEqual(self.hub.changes, [])
        self.hub.releases[rid]['draft'] = False
        with mock.patch.object(pipeline, 'api', lambda *a: None), self.assertRaisesRegex(ValueError, 'Could not confirm'):
            pipeline.withdraw(self.hub.api, fx.VERSION, rid)

    def test_a_later_check_notices_changed_and_added_files(self):
        self.job()
        assets = next(iter(self.hub.releases.values()))['assets']
        assets.append({**assets[0], 'id': 1, 'name': 'extra.txt',
                       'browser_download_url': common.download(pipeline.SITE, fx.VERSION, 'extra.txt')})
        with contextlib.redirect_stdout(io.StringIO()) as said:
            self.job('verify')
        self.assertIn('::warning::' + TAG + ' holds files that its build did not make: extra.txt', said.getvalue())
        assets.pop()
        proven, self.hub.proven = self.hub.proven, set()
        self.assertEqual(self.stops(pipeline.Unproven, 'verify'), [])
        self.hub.proven = proven
        row = next(a for a in assets if a['name'] == 'supplement-source.tar')
        row.update(data=b'other'.hex(), size=5, digest='sha256:' + fx.sha(b'other'))
        self.assertEqual(self.stops(ValueError, 'verify'), [])

    def test_source_kept_from_the_version_before_is_compared(self):
        current = common.read_json(self.build/'release'/'inventory.json')
        older = json.loads(json.dumps(current).replace(fx.VERSION, 'v0.2.0-rc.0'))
        found = {'v0.2.0-rc.0': {}, 'v0.1.0': {}, 'v0.3.0': {}}
        asked = []

        def fetched(read, v, tmp):
            asked.append(v)
            return older, {}
        with mock.patch.object(hosting, 'published', lambda read: found), mock.patch.object(hosting, 'fetched_inventory', fetched):
            self.assertIn('supplement-source.tar', pipeline.kept(None, self.build, good_manifest()))
            self.assertEqual(asked, ['v0.2.0-rc.0'], 'the newest one before this version')
            named = self.tmp/'named'
            e = env(GITHUB_SHA=self.commit, GITHUB_OUTPUT=str(self.out), ACTION='build', CANDIDATE=json.dumps(self.built))
            # Another kernel then, with the same base source now.
            next(r for r in older['files'] if r.get('path', '').endswith('/linux.bin'))['sha256'] = '1' * 64
            with self.assertRaisesRegex(ValueError, 'Rule 7'):
                pipeline.stage(e, self.hub.api, self.build, named, self.root)
            self.assertFalse(named.exists(), 'nothing is named for the attest step')
            found.clear()
            self.assertEqual(pipeline.kept(None, self.build, good_manifest()), [])

    def test_the_programs_in_the_snapshot_are_those_of_the_supplement_source(self):
        pins = {'session': '1' * 64, 'src/tcc': '2' * 64, 'src/libtcc1.a': '3' * 64}
        text = ''.join(f'{pin}  {n}\n' for n, pin in {**pins, 'src/include/float.h': '4' * 64}.items()).encode()
        with tarfile.open(self.tmp/'s.tar', 'w') as tar:
            item = tarfile.TarInfo('supplement/scripts/outputs.sha256')
            item.size = len(text)
            tar.addfile(item, io.BytesIO(text))
        pipeline.programs({'digest': {'supplement': pins}}, self.tmp/'s.tar')
        for other in ({**pins, 'src/tcc': '5' * 64}, {'session': '1' * 64}, {}):
            with self.assertRaisesRegex(ValueError, 'not those of the supplement source'):
                pipeline.programs({'digest': {'supplement': other}}, self.tmp/'s.tar')

    def test_the_weekly_check(self):
        self.job()
        live = {'versions': {fx.VERSION: {'state': 'hosted'}}}
        looks = []

        def weekly(live, wrong=None, off=None):
            def look(want):
                looks.append(want)
                return wrong or {}
            with mock.patch.object(hosting, 'read_state', lambda: ([fx.VERSION], [], {}, {})), \
                    mock.patch.object(pipeline.release_state, 'off', lambda raw, hosted: off or {}):
                return hosting.weekly(self.hub.api, self.tmp/'verdict', live, look)[fx.VERSION]
        self.assertEqual(weekly(live), dict(hosted=True, unrecorded=False, switched=[], definite=[], transient=[]))
        self.assertTrue(all(u.startswith('https://snowch-labs.github.io/runtime-linux/') for u in looks[0]))
        self.assertEqual(len(weekly(live, off={fx.VERSION: ['gpu']})['switched']), 1)
        for status in (200, 404, 410):                  # 200: other bytes
            self.assertIn(f'u: status {status}', weekly(live, {'u': status})['definite'])
        self.assertIn('u: status 503', weekly(live, {'u': 503})['transient'])
        down = {'versions': {fx.VERSION: {'state': 'suspended', 'recorded': False}}}
        looks.clear()
        self.assertEqual(weekly(down), dict(hosted=False, unrecorded=True, switched=[], definite=[], transient=[]))
        self.assertEqual(looks, [], 'a version that is down is not looked for on the site')
        down['versions'][fx.VERSION]['recorded'] = True
        self.assertIs(weekly(down)['unrecorded'], False)
        self.assertIsNone(weekly(None)['unrecorded'], 'the site did not say')
        self.assertIsNone(weekly(None)['switched'], 'the site did not say')
        self.hub.fail = {'download': {'supplement-source.tar': 404}}
        self.assertTrue(weekly(down)['definite'])
        self.hub.fail = {}
        next(a for a in self.hub.public()[0]['assets'] if a['name'] == 'supplement-source.tar')['digest'] = 'sha256:' + '0' * 64
        self.assertIn('supplement-source.tar: the release asset differs from the inventory', weekly(down)['definite'])

    def test_the_site_is_built_only_from_a_whole_release(self):
        self.job()
        live = {'versions': {}}
        p = hosting.plan(self.hub.api, live=live, root=Root(self.tmp/'state', None, hosted=[fx.VERSION]).root)
        turns = iter(range(100))

        def site(live=live, event='workflow_run', attempt='1', **change):
            out = self.tmp/f'site{next(turns)}'

            def last():
                self.assertTrue((out/'runtime-linux'/'index.html').is_file(), 'the last look comes after the build')
                return live
            hosting.site(env(GITHUB_SHA=self.commit, GITHUB_EVENT_NAME=event, GITHUB_RUN_ATTEMPT=attempt), self.hub.api, out,
                         {**p, **change}, last)
            return out
        self.assertEqual((site()/'runtime-linux'/fx.VERSION/'prepared.gz').read_bytes(), fx.STATE)
        with self.assertRaisesRegex(ValueError, 'Taken down since'):
            site({'versions': {fx.VERSION: {'state': 'suspended', 'recorded': False}}})
        # The live site can be old. The takedown's own run tells it, while it still waits too.
        self.hub.takedowns = [takedown(fx.VERSION, status='queued')]
        with self.assertRaisesRegex(ValueError, 'Taken down since'):
            site()
        self.hub.takedowns = []
        # An older commit does not know what main recorded since: neither do old runs that somebody runs again.
        self.hub.head = 'c' * 40
        for again in ({}, {'attempt': '2'}, {'event': 'workflow_dispatch', 'attempt': '2'}):
            with self.assertRaisesRegex(ValueError, 'main has moved on'):
                site(**again)
        up = p['status']
        site(up, event='workflow_dispatch')             # main may move while a takedown runs
        # But not when a pull request changed meanwhile what else is to be served.
        for change in ({'suspended': [fx.VERSION]}, {'hosted': [fx.VERSION, 'v0.2.0-rc.2']}, {'hosted': []}):
            self.hub.main = {'hosted': [fx.VERSION], 'suspended': [], 'off': {}, **change}
            with self.assertRaisesRegex(ValueError, 'main changed since this takedown was planned: v0.2.0-rc.[12]. '):
                site(up, event='workflow_dispatch')
        # Nor when main switched an add-on off meanwhile. The live site can still be old. It shows no trace of it here.
        self.hub.main = {'hosted': [fx.VERSION], 'suspended': [], 'off': {fx.VERSION: ['gpu']}}
        with self.assertRaisesRegex(ValueError, 'v0.2.0-rc.1 were switched off since this deploy was planned: gpu. '):
            site(up, event='workflow_dispatch')
        # A plan that leaves it out goes on. So does one that takes the whole version down.
        off = json.loads(json.dumps(p['status']))
        off['versions'][fx.VERSION]['off'] = ['gpu']
        site(up, event='workflow_dispatch', status=off, takedown=True)
        state = Root(self.tmp/'state', None, hosted=[fx.VERSION]).root
        site(up, event='workflow_dispatch', **hosting.plan(self.hub.api, [fx.VERSION], up, state))
        self.hub.main = {'hosted': [fx.VERSION], 'suspended': [], 'off': {}}
        # Its own version is out, also when GitHub's list does not show this run yet.
        state = Root(self.tmp/'state', None, hosted=[fx.VERSION]).root
        site(up, event='workflow_dispatch', **hosting.plan(self.hub.api, [fx.VERSION], up, state))
        # Another deploy ended while the takedown ran: the site is not what the plan was made from.
        more = {'versions': {**up['versions'], 'v0.2.0-rc.9': {'state': 'hosted'}}}
        with self.assertRaisesRegex(ValueError, 'The site changed since this takedown was planned: v0.2.0-rc.9. '):
            site(more, event='workflow_dispatch', **hosting.plan(self.hub.api, [fx.VERSION], up, state))
        e, state = env(GITHUB_SHA=self.commit), Root(self.tmp/'state', None, hosted=[fx.VERSION]).root
        with self.assertRaisesRegex(ValueError, 'main has moved on'):
            hosting.planned(e, self.hub.api, (), lambda: live, state)
        self.hub.head = self.commit
        self.assertEqual(hosting.planned(e, self.hub.api, (), lambda: live, state)['served'], [fx.VERSION])
        self.hub.takedowns = [takedown(fx.VERSION, status='in_progress')]
        self.assertEqual(hosting.planned(e, self.hub.api, (), lambda: live, state)['served'], [])
        self.hub.takedowns = []
        with mock.patch.object(common, 'SITE_LIMIT', 10), self.assertRaisesRegex(ValueError, 'exceeds'):
            site()
        self.hub.fail = {'download': {'supplement-source.tar': 404}}
        with self.assertRaises(SystemExit):
            site()
        site(removal_only=True)                         # a takedown of another version does not wait for that
        self.hub.fail = {}
        proven, self.hub.proven = self.hub.proven, set()
        with self.assertRaises(pipeline.Unproven):
            site()
        self.hub.proven = proven
        row = self.hub.public()[0]
        row['assets'] = [a for a in row['assets'] if a['name'] != self.offline]
        with self.assertRaisesRegex(ValueError, 'is withdrawn'):
            site()

    def test_what_an_attestation_must_say(self):
        self.assertEqual(pipeline.proof('f', SHA), [
            'gh', 'attestation', 'verify', 'f', '--repo', 'snowch-labs/runtime-linux', '--cert-identity',
            'https://github.com/snowch-labs/runtime-linux/.github/workflows/release.yml@refs/heads/main',
            '--source-ref', 'refs/heads/main', '--source-digest', SHA, '--deny-self-hosted-runners'])


class Definite(unittest.TestCase):
    def test_classification(self):
        self.assertTrue(pipeline.definite(ValueError('Public bytes differ')))
        self.assertTrue(pipeline.definite(urllib.error.HTTPError('u', 404, 'x', {}, None)))
        self.assertTrue(pipeline.definite(urllib.error.HTTPError('u', 410, 'x', {}, None)))
        self.assertFalse(pipeline.definite(urllib.error.HTTPError('u', 503, 'x', {}, None)))
        self.assertFalse(pipeline.definite(OSError('reset')))
        with self.assertRaises(SystemExit):
            pipeline.verdict({'definite': ['x'], 'transient': []})
        with self.assertRaises(pipeline.Unsure):
            pipeline.verdict({'definite': [], 'transient': ['x']})
        pipeline.verdict({'definite': [], 'transient': []})


class Decide(unittest.TestCase):
    V1, V2, V3 = 'v0.2.0-rc.1', 'v0.2.0-rc.2', 'v0.2.0'

    def test_the_status_names_the_add_ons_that_are_off(self):
        rows = hosting.decide([self.V1, self.V2], [], {}, {self.V1: '1' * 64, self.V2: '2' * 64},
                              off={self.V2: ['gpu']})[1]['versions']
        self.assertEqual(rows[self.V2], {'state': 'hosted', 'inventory_sha256': '2' * 64, 'off': ['gpu']})
        self.assertNotIn('off', rows[self.V1])

    def test_switching_off_only_takes_away(self):
        row = {'state': 'hosted', 'inventory_sha256': '1' * 64}
        for now, then, less in [(row, row, True), (row, {**row, 'off': ['gpu']}, True), ({**row, 'off': ['gpu']}, row, False),
                                ({**row, 'off': ['a']}, {**row, 'off': ['b']}, False), (None, row, False),
                                (row, {**row, 'inventory_sha256': '2' * 64, 'off': ['gpu']}, False)]:
            self.assertEqual(hosting.only_less(now, then), less, (now, then))

    def test_the_notices_of_a_set_are_all_its_texts_and_notice_rows(self):
        import offline_files
        spec = {'title': 'GPU', 'to': '/opt/gpu', 'files': ['gpu/lib.so'], 'notices': ['licences/gpu/a']}
        kinds = {'gpu/lib.so': 'runtime', 'licences/gpu/a': 'notice', 'x': 'runtime'}
        offline_files.papers({'core': {'title': 'Core'}, 'gpu': spec}, kinds)
        for wrong in ({**kinds, 'licences/gpu/a': 'runtime'}, {**kinds, 'licences/gpu/b': 'notice'},
                      {**kinds, 'gpu/more': 'runtime'}, {**kinds, 'gpu/lib.so': 'notice'}):
            with self.assertRaises(ValueError):
                offline_files.papers({'gpu': spec}, wrong)

    def test_states(self):
        versions = {self.V1: '1' * 64, self.V2: '2' * 64, self.V3: '3' * 64}
        served, status = hosting.decide([self.V2, self.V3], [self.V3], {self.V3: 'Withdrawn for a rights reason.'},
                                        versions)
        self.assertEqual(served, [self.V2])
        s = status['versions']
        self.assertEqual(list(s), [self.V1, self.V2, self.V3])
        self.assertEqual(s[self.V1], {'state': 'retired', 'superseded': True, 'reason': hosting.RETIRED})
        self.assertEqual(s[self.V2], {'state': 'hosted', 'inventory_sha256': '2' * 64})
        self.assertEqual(s[self.V3], {'state': 'suspended', 'recorded': True, 'withdrawn': True,
                                      'reason': hosting.SUSPENDED,
                                      'notice': 'Withdrawn for a rights reason.'})

    def test_a_version_that_is_not_hosted_yet(self):
        def row(v, hosted, published, live=None, **more):
            return hosting.decide(hosted, [], {}, {p: '1' * 64 for p in published}, live, **more)[1]['versions'][v]
        waiting = {'state': 'retired', 'superseded': False, 'pending': True, 'reason': hosting.WAITING}
        old = {'state': 'retired', 'superseded': True, 'reason': hosting.RETIRED}
        def site(v, r):
            return {'versions': {v: r}}
        V1, V2, V3 = self.V1, self.V2, self.V3
        # The first release, and a newer one beside a hosted one. The next deploy says the same.
        self.assertEqual(row(V1, [], [V1]), waiting)
        self.assertEqual(row(V2, [V1], [V1, V2]), waiting)
        self.assertEqual(row(V2, [V1], [V1, V2], site(V2, waiting)), waiting)
        self.assertEqual(row(V2, [V2], [V1, V2], site(V2, waiting))['state'], 'hosted')
        # Passed over: a newer one is hosted.
        self.assertEqual(row(V2, [V3], [V2, V3], site(V2, waiting)), old)
        # It was on the site before, also when no newer one is hosted.
        for before in ({'state': 'hosted'}, old, {'state': 'suspended', 'recorded': True}):
            self.assertEqual(row(V2, [V1], [V1, V2], site(V2, before)), old)
        # A recorded reason goes first.
        self.assertEqual(row(V1, [], [V1], reasons={V1: {'reason': 'It has a fault.'}}),
                         {'state': 'retired', 'superseded': False, 'reason': 'It has a fault.'})

    def test_removal_only_suspension_and_its_record(self):
        versions = {self.V1: '1' * 64}
        served, status = hosting.decide([self.V1], [], {}, versions, suspend=[self.V1])
        self.assertEqual(served, [])
        self.assertEqual(status['versions'][self.V1], {'state': 'suspended', 'recorded': False,
                                                       'reason': hosting.EMERGENCY})
        # A later normal deploy does not bring it back before a reviewed pull request records it.
        served, again = hosting.decide([self.V1], [], {}, versions, live=status)
        self.assertEqual(served, [])
        # Recorded, then cleared by a reviewed pull request: served again.
        served, recorded = hosting.decide([self.V1], [self.V1], {}, versions, live=status)
        self.assertEqual(recorded['versions'][self.V1]['recorded'], True)
        served, _ = hosting.decide([self.V1], [], {}, versions, live=recorded)
        self.assertEqual(served, [self.V1])

    def test_a_takedown_after_the_plan_is_not_undone(self):
        p = {'served': [self.V1, self.V2]}
        hosting.still_right(p, None)
        hosting.still_right(p, {'versions': {self.V1: {'state': 'hosted'}, self.V3: {'state': 'suspended', 'recorded': False}}})
        # A reviewed pull request may bring back a suspension that was recorded.
        hosting.still_right(p, {'versions': {self.V1: {'state': 'suspended', 'recorded': True}}})
        with self.assertRaisesRegex(ValueError, 'Taken down since this deploy was planned: v0.2.0-rc.2'):
            hosting.still_right(p, {'versions': {self.V2: {'state': 'suspended', 'recorded': False}}})

        with self.assertRaisesRegex(ValueError, 'Taken down since this deploy was planned: v0.2.0-rc.1'):
            hosting.still_right(p, {'versions': {self.V1: {'state': 'hosted'}}}, {self.V1, self.V3})

    def test_a_takedown_undoes_nothing_that_main_or_the_site_changed_meanwhile(self):
        def live(*up):
            return {'versions': {v: {'state': 'hosted'} for v in up}}
        p = {'served': [self.V2], 'removed': [self.V1], 'wanted': [self.V1, self.V2]}   # takes down V1, leaves V2
        both, out = live(self.V1, self.V2), {self.V1}
        hosting.takedown_fits(p, {self.V1, self.V2}, both, out)
        hosting.takedown_fits(p, {self.V2}, both, out)                      # its record is merged already
        hosting.takedown_fits(p, {self.V2}, live(self.V2), out)             # another run took it down already
        hosting.takedown_fits(p, {self.V1, self.V2}, None, out)
        with self.assertRaisesRegex(ValueError, 'main changed since this takedown was planned: v0.2.0-rc.2. '):
            hosting.takedown_fits(p, {self.V1}, both, out)                  # V2 suspended meanwhile
        with self.assertRaisesRegex(ValueError, 'main changed since this takedown was planned: v0.2.0. '):
            hosting.takedown_fits(p, {self.V1, self.V2, self.V3}, both, out)    # V3 hosted meanwhile
        with self.assertRaisesRegex(ValueError, 'The site changed since this takedown was planned: v0.2.0. '):
            hosting.takedown_fits(p, {self.V1, self.V2}, live(self.V1, self.V2, self.V3), out)
        with self.assertRaisesRegex(ValueError, 'The site changed since this takedown was planned: v0.2.0-rc.2. '):
            hosting.takedown_fits(p, {self.V1, self.V2}, live(self.V1), out)

    def test_a_takedown_never_brings_an_add_on_back(self):
        rows = [{'tag_name': 'runtime-linux-' + v, 'draft': False,
                 'assets': [{'name': 'inventory.json', 'digest': 'sha256:' + n * 64}]} for v, n in ((self.V1, '1'), (self.V2, '2'))]

        def plan(live, down=(), off=None):
            with tempfile.TemporaryDirectory() as tmp:
                root = Root(tmp, None, hosted=(self.V1, self.V2)).root
                (root/'release'/'off.json').write_text(json.dumps({'off': off or {}}))
                return hosting.plan(Api(releases=rows), down, live, root, fetch=lambda url: (404, None))
        on = plan(None)['status']
        switched = plan(on, off={self.V1: ['gpu']})
        self.assertEqual((switched['removal_only'], switched['takedown']), (True, False))
        for live, off, want in ((switched['status'], None, ['gpu']),       # the live site says it
                                (on, {self.V1: ['gpu']}, ['gpu']),         # main says it, and its deploy is still to come
                                (None, {self.V1: ['gpu']}, ['gpu']),       # the live site says nothing
                                (switched['status'], {self.V1: ['x']}, ['gpu', 'x'])):
            p = plan(live, [self.V2], off)
            self.assertEqual((p['takedown'], p['status']['versions'][self.V1]['off']), (True, want))
        # Planned first, switched off by another deploy meanwhile: neither a takedown nor a deploy goes on.
        for p in (plan(on, [self.V2]), plan(on)):
            with self.assertRaisesRegex(ValueError, 'v0.2.0-rc.1 were switched off since this deploy was planned: gpu'):
                hosting.still_right(p, switched['status'])
        # Switching it on again is a deploy of its own, with every source file checked.
        again = plan(switched['status'])
        hosting.still_right(again, switched['status'])
        self.assertEqual((again['removal_only'], 'off' in again['status']['versions'][self.V1]), (False, False))

    def test_the_site_and_off_json_are_compared(self):
        self.assertEqual(hosting.switched_wrong(['gpu'], {'off': ['gpu']}), [])
        self.assertEqual(hosting.switched_wrong((), {}), [])
        self.assertEqual(hosting.switched_wrong(['gpu'], {}), ['gpu: off.json switches it off, and the site still serves it'])
        self.assertEqual(hosting.switched_wrong(['a'], {'off': ['a', 'gpu']}),
                         ['gpu: the site leaves it out, and off.json does not switch it off'])

    def test_a_takedown_only_takes_down(self):
        # main swapped V1 for V3, and no deploy has served that yet. A course still pins V1.
        rows = [{'tag_name': 'runtime-linux-' + v, 'draft': False,
                 'assets': [{'name': 'inventory.json', 'digest': 'sha256:' + n * 64}]}
                for v, n in ((self.V1, '1'), (self.V2, '2'), (self.V3, '3'))]

        def plan(live, down=(), hosted=(self.V2, self.V3), suspended=(), **more):
            with tempfile.TemporaryDirectory() as tmp:
                return hosting.plan(Api(releases=rows), down, live, Root(tmp, None, hosted=hosted, suspended=suspended, **more).root,
                                    fetch=lambda url: (404, None))
        before = plan(None, hosted=[self.V1, self.V2])['status']
        self.assertEqual(before['versions'][self.V3]['pending'], True)
        p = plan(before, [self.V2])
        self.assertEqual((p['served'], p['removed'], p['removal_only']), ([self.V1], [self.V2], True))
        self.assertEqual(p['status']['versions'][self.V3], before['versions'][self.V3], 'still to be hosted')
        p = plan(before, [self.V1])
        self.assertEqual((p['served'], p['removed']), ([self.V2], [self.V1]))
        # So the swap's own deploy still checks the source files of V3.
        swap = plan(p['status'])
        self.assertEqual((swap['served'], swap['removal_only']), ([self.V2, self.V3], False))
        # A version that was named before it was ever served stays away from it.
        p = plan(before, [self.V3])
        self.assertEqual((p['served'], plan(p['status'])['served']), ([self.V1, self.V2], [self.V2]))
        # A recorded suspension counts at once, a cleared one only after its own deploy.
        self.assertEqual(plan(before, [self.V1], hosted=[self.V1, self.V2], suspended=[self.V2])['served'], [])
        held = plan(before, hosted=[self.V1, self.V2], suspended=[self.V1])['status']
        p = plan(held, [self.V2], hosted=[self.V1, self.V2])
        self.assertEqual((p['served'], p['status']['versions'][self.V1]), ([], held['versions'][self.V1]))
        self.assertEqual(plan(p['status'], hosted=[self.V1, self.V2])['served'], [self.V1])
        # A version withdrawn for a rights reason is never served again.
        p = plan(before, [self.V2], withdrawn={self.V1: 'Withdrawn for a rights reason.'})
        self.assertEqual((p['served'], p['status']['versions'][self.V1]['withdrawn']), ([], True))

    def test_a_version_that_only_the_site_still_serves_can_be_taken_down(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Root(tmp, None, hosted=[self.V2]).root
            api = Api(releases=[{'tag_name': 'runtime-linux-' + v, 'draft': False,
                                 'assets': [{'name': 'inventory.json', 'digest': 'sha256:' + '1' * 64}]}
                                for v in (self.V1, self.V2)])
            live = {'versions': {self.V1: {'state': 'hosted'}, self.V2: {'state': 'hosted'}}}
            p = hosting.plan(api, [self.V1], live, root)
            self.assertEqual((p['served'], p['removed']), ([self.V2], [self.V1]))
            self.assertEqual(p['status']['versions'][self.V1]['state'], 'suspended')
            # The next plan keeps it, while the site can still show the old state.
            p = hosting.plan(api, [self.V2], live, root, down={self.V1})
            self.assertEqual((p['served'], p['status']['versions'][self.V1]['state']), ([], 'suspended'))
            live['versions'][self.V1]['state'] = 'retired'
            with self.assertRaisesRegex(ValueError, 'not hosted'):
                hosting.plan(api, [self.V1], live, root)

    def test_what_the_runs_say_was_taken_down(self):
        def found(*rows):
            return hosting.takedowns(lambda path: {'workflow_runs': list(rows)}, AT)
        self.assertEqual(found(), set())
        self.assertEqual(found(takedown(self.V1, self.V2), takedown(self.V3, ended='2027-01-06T11:31:00Z')),
                         {self.V1, self.V2, self.V3})
        # The site's own status.json is right again after so long. A run that has not ended counts however old it is.
        old = '2027-01-06T11:29:00Z'
        self.assertEqual(found(takedown(self.V1, ended=old)), set())
        for status in ('queued', 'waiting', 'in_progress'):
            self.assertEqual(found(takedown(self.V1, ended=old, status=status)), {self.V1})
        for conclusion in ('failure', 'cancelled'):
            self.assertEqual(found(takedown(self.V1, conclusion=conclusion)), {self.V1})
        self.assertEqual(found(takedown(self.V1, event='workflow_run'), takedown(self.V1, head_branch='other'),
                               takedown('everything')), set())

    def test_a_plan_keeps_down_what_an_old_status_still_shows(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Root(tmp, None, hosted=[self.V1, self.V2]).root
            api = Api(releases=[{'tag_name': 'runtime-linux-' + v, 'draft': False,
                                 'assets': [{'name': 'inventory.json', 'digest': 'sha256:' + '1' * 64}]}
                                for v in (self.V1, self.V2)])
            before = hosting.plan(api, root=root)['status']
            p = hosting.plan(api, live=before, root=root, down={self.V1, 'v9.0.0'})
            self.assertEqual((p['served'], p['removed'], p['changed']), ([self.V2], [self.V1], True))
            self.assertEqual(p['status']['versions'][self.V1]['recorded'], False)
            self.assertNotIn('v9.0.0', p['status']['versions'], 'a name that is not hosted')
            # A second takedown does not bring back the first one's version.
            p = hosting.plan(api, [self.V2], before, root, down={self.V1, self.V2})
            self.assertEqual(p['served'], [])

    def test_recorded_reasons(self):
        versions = {self.V1: '1' * 64, self.V2: '2' * 64, self.V3: '3' * 64}
        why = {self.V1: {'reason': 'Its source check failed.', 'correction': 'The base source link was wrong.',
                         'source': 'https://example.org/fixed'},
               self.V3: {'reason': 'A licence question is open.'}}
        _, status = hosting.decide([self.V2, self.V3], [self.V3], {}, versions, reasons=why)
        s = status['versions']
        self.assertEqual(s[self.V1], {'state': 'retired', 'superseded': False, **why[self.V1]})
        self.assertEqual(s[self.V3], {'state': 'suspended', 'recorded': True, 'reason': 'A licence question is open.'})
        self.assertEqual(s[self.V2], {'state': 'hosted', 'inventory_sha256': '2' * 64})

    def test_unpublished_hosted_version(self):
        with self.assertRaisesRegex(ValueError, 'Not published yet'):
            hosting.decide([self.V1], [], {}, {})

    def test_order(self):
        self.assertEqual(sorted(['v0.2.0', 'v0.2.0-rc.10', 'v0.2.0-rc.2', 'v0.10.0'], key=hosting.order),
                         ['v0.2.0-rc.2', 'v0.2.0-rc.10', 'v0.2.0', 'v0.10.0'])

    def test_plan_reads_state_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Root(tmp, None, hosted=[self.V1]).root
            row = {'tag_name': 'runtime-linux-' + self.V1, 'draft': False,
                   'assets': [{'name': 'inventory.json', 'digest': 'sha256:' + '1' * 64}]}
            api = Api(releases=[row])
            p = hosting.plan(api, root=root)
            self.assertEqual((p['served'], p['removal_only'], p['changed']), ([self.V1], False, True))
            p2 = hosting.plan(api, live=p['status'], root=root)
            self.assertEqual((p2['removal_only'], p2['changed']), (True, False))
            p3 = hosting.plan(api, suspend=[self.V1], live=p['status'], root=root)
            self.assertEqual((p3['served'], p3['removed'], p3['removal_only']), ([], [self.V1], True))
            with self.assertRaisesRegex(ValueError, 'not hosted'):
                hosting.plan(api, suspend=['v9.0.0'], root=root)

    def test_a_version_in_use_is_not_retired(self):
        rows = [{'tag_name': 'runtime-linux-' + v, 'draft': False,
                 'assets': [{'name': 'inventory.json', 'digest': 'sha256:' + n * 64}]}
                for v, n in ((self.V1, '1'), (self.V2, '2'))]
        old, new, gone = (200, pin_of(self.V1)), (200, pin_of(self.V2)), (404, None)
        with tempfile.TemporaryDirectory() as tmp:
            both = hosting.plan(Api(releases=rows), root=Root(Path(tmp)/'a', None, hosted=[self.V1, self.V2]).root)
            root = Root(Path(tmp)/'b', None, hosted=[self.V2]).root
            waits = []

            def plan(site, main, **more):
                answers = {SITE_PIN: site, MAIN_PIN: main}
                return hosting.plan(Api(releases=rows), live=both['status'], root=root, fetch=answers.__getitem__,
                                    sleep=waits.append, **more)

            self.assertEqual(plan(new, new)['removed'], [self.V1])
            self.assertEqual(plan(gone, gone)['removed'], [self.V1], 'no pin anywhere: nothing depends on it')
            for site, main in ((old, new), (new, old), (old, old)):
                with self.assertRaisesRegex(ValueError, 'A course .* pins v0.2.0-rc.1'):
                    plan(site, main)
            for site, main in ((gone, new), (new, gone), ((200, b'<html>'), new), (new, (200, b'{}'))):
                with self.assertRaisesRegex(ValueError, 'one place only|Could not understand'):
                    plan(site, main)
            self.assertEqual(waits, [])
            with self.assertRaisesRegex(ValueError, 'Retirement waits'):
                plan((None, None), new)
            self.assertEqual(waits, [1, 2, 4], 'an unreadable site is asked again first')
            # An urgent removal, and a recorded suspension, never wait for a consumer.
            self.assertEqual(plan((None, None), old, suspend=[self.V2])['served'], [self.V1])
            held = Root(Path(tmp)/'c', None, hosted=[self.V2], suspended=[self.V1]).root
            p = hosting.plan(Api(releases=rows), live=both['status'], root=held, fetch=lambda u: (None, None),
                             sleep=waits.append)
            self.assertEqual((p['served'], p['removed']), ([self.V2], [self.V1]))

    def test_index_page(self):
        _, status = hosting.decide([self.V1], [], {}, {self.V1: '1' * 64, self.V2: '2' * 64})
        page = hosting.index_page(status)
        self.assertIn('href="v0.2.0-rc.1/index.html"', page)
        self.assertIn('Use trusted code only', page)
        self.assertIn('v0.2.0-rc.2: not hosted yet<', page)
        _, status = hosting.decide([self.V2], [], {}, {self.V1: '1' * 64, self.V2: '2' * 64})
        self.assertIn('v0.2.0-rc.1: retired<', hosting.index_page(status))


class Pages(http.server.BaseHTTPRequestHandler):
    """Answers as Pages does: gzip for .bin and .wasm, 301 for a folder without its slash."""
    files = {}

    def log_message(self, *args):
        pass

    def do_GET(self):
        body = self.files.get(self.path)
        if body is None:
            self.send_response(404)
            self.send_header('Content-Length', '0')
            self.end_headers()
            return
        self.send_response(200)
        if self.path.endswith(('.bin', '.wasm')):
            body = gzip.compress(body)
            self.send_header('Content-Encoding', 'gzip')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class Check(unittest.TestCase):
    def setUp(self):
        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Pages)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base = f'http://127.0.0.1:{self.server.server_address[1]}'
        Pages.files = {'/r/v1/a.bin': b'block', '/r/v1/index.html': b'<p>', '/r/old/index.html': b'old'}

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def want(self):
        return {self.base + '/r/v1/a.bin': (5, hashlib.sha256(b'block').hexdigest()),
                self.base + '/r/v1/index.html': (3, hashlib.sha256(b'<p>').hexdigest()),
                self.base + '/r/old/index.html': None}

    def test_decoded_bytes_and_removal(self):
        now = [0]

        def sleep(seconds):
            now[0] += seconds
            # The cached copy of the removed version expires after a while.
            if now[0] > 100:
                Pages.files.pop('/r/old/index.html', None)
        wrong = hosting.check(self.want(), window=900, wait=20, clock=lambda: now[0], sleep=sleep)
        self.assertEqual(wrong, {})
        self.assertGreater(now[0], 100)

    def test_gives_a_verdict_after_the_window(self):
        Pages.files['/r/v1/a.bin'] = b'other'
        now = [0]
        wrong = hosting.check(self.want(), window=60, wait=20, clock=lambda: now[0],
                              sleep=lambda s: now.__setitem__(0, now[0] + s))
        self.assertIn(self.base + '/r/v1/a.bin', wrong)

    def test_a_version_that_was_just_deployed_gets_its_time(self):
        self.assertIs(inspect.signature(hosting.weekly).parameters['look'].default, hosting.check)
        self.assertEqual(inspect.signature(hosting.check).parameters['window'].default, 15 * 60)
        # What the hosting check uses: right at once is one look, a late file is not wrong yet.
        want = {k: v for k, v in self.want().items() if v}
        body = Pages.files.pop('/r/v1/a.bin')
        now = [0]

        def sleep(seconds):
            now[0] += seconds
            if now[0] >= 600:
                Pages.files['/r/v1/a.bin'] = body
        self.assertEqual(hosting.check(want, clock=lambda: now[0], sleep=sleep), {})
        self.assertGreaterEqual(now[0], 600)
        now[0] = 0
        self.assertEqual((hosting.check(want, clock=lambda: now[0], sleep=sleep), now[0]), ({}, 0))

    def test_get_refuses_redirects(self):
        class Redirect(Pages):
            def do_GET(self):
                self.send_response(301)
                self.send_header('Location', '/elsewhere')
                self.send_header('Content-Length', '0')
                self.end_headers()
        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Redirect)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            self.assertEqual(hosting.get(f'http://127.0.0.1:{server.server_address[1]}/x'), (301, None))
        finally:
            server.shutdown()
            server.server_close()


class Watch(unittest.TestCase):
    AT = watch.parse_time('2027-01-06T10:23:00Z')  # a Wednesday

    def setUp(self):
        self.slept = []
        patch = mock.patch('time.sleep', self.slept.append)
        patch.start()
        self.addCleanup(patch.stop)

    def test_gate(self):
        hour = watch.datetime.timedelta(hours=1)
        last_week, now = self.AT - 168 * hour, self.AT
        self.assertTrue(watch.gate('schedule', [], last_week, now))
        # The run at 10:23 came late, or was left out. The next one checks.
        for late in (1, 5, 40):
            self.assertTrue(watch.gate('schedule', [], last_week, now + late * hour))
        self.assertTrue(watch.gate('schedule', [], None, now + 40 * hour), 'no result is known')
        # Checked since Wednesday 10:00: nothing until the next one.
        for later in (1, 40, 167):
            self.assertFalse(watch.gate('schedule', [], now, now + later * hour))
        self.assertFalse(watch.gate('schedule', [], last_week, now - hour), 'not yet due')
        self.assertTrue(watch.gate('schedule', [], now, now + 168 * hour))
        self.assertTrue(watch.gate('schedule', [{'number': 1}], now, now + hour))
        self.assertTrue(watch.gate('workflow_dispatch', [], now, now + hour))

    def test_the_last_check_that_was_done(self):
        def row(at, branch='main', name='checked', source=1504450567):
            return {'name': name, 'created_at': at, 'workflow_run': {
                'head_branch': branch, 'repository_id': 1504450567, 'head_repository_id': source}}
        asked = []

        def read(rows):
            return lambda path: asked.append(path) or {'artifacts': rows}
        self.assertIsNone(watch.last_done(read([])))
        self.assertEqual(watch.last_done(read([row('2027-01-06T10:40:00Z'), row('2026-12-30T10:40:00Z'),
                                                 row('2027-01-07T10:40:00Z', 'other'),
                                                 row('2027-01-08T10:40:00Z', name='verdict'),  # its report failed
                                                 row('2027-01-09T10:40:00Z', source=5),     # main of a fork
                                                 {**row('2027-01-10T10:40:00Z'), 'workflow_run': None}])),
                         watch.parse_time('2027-01-06T10:40:00Z'))
        self.assertEqual(asked[0], 'actions/artifacts?name=checked&per_page=100')

    def test_a_takedown_that_is_not_recorded_has_its_own_issue(self):
        down = self.verdict(v0_2_0_rc_1=dict(hosted=False, unrecorded=True))
        failure = {'number': 3, 'title': watch.TITLE, 'created_at': '2027-01-01T00:00:00Z'}
        record = {'number': 4, 'title': watch.RECORD, 'created_at': '2027-01-01T00:00:00Z'}

        def writes(verdict, *issues):
            calls = []
            watch.report(verdict, {'GITHUB_RUN_ID': '6'}, read=lambda p: list(issues), write=lambda *a: calls.append(a))
            return calls
        # The failure issue closes as before.
        calls = writes(down, failure)
        self.assertEqual([c[:2] for c in calls], [('issues/3', 'PATCH'), ('issues/3/comments', 'POST'), ('issues', 'POST')])
        self.assertEqual(calls[2][2]['title'], watch.RECORD)
        self.assertIn('v0.2.0-rc.1', calls[2][2]['body'])
        self.assertIn('Record it there by pull request', calls[2][2]['body'])
        self.assertEqual(writes(down, record), [], 'it waits, without a comment each time')
        # One short fault of the other version, days after the takedown, only opens the failure issue.
        fault = {**down, 'v0.2.0-rc.2': dict(hosted=True, unrecorded=False, definite=[], transient=['503'])}
        calls = writes(fault, record)
        self.assertEqual([(c[0], c[2]['title']) for c in calls], [('issues', watch.TITLE)])
        # So does a check that did not finish. It says nothing about the record.
        lost = {'v0.2.0-rc.2': dict(hosted=True, definite=[], transient=['The check job did not finish'])}
        self.assertEqual([(c[0], c[2]['title']) for c in writes(lost, record)], [('issues', watch.TITLE)])
        silent = {v: {**r, 'unrecorded': None} for v, r in self.verdict().items()}
        self.assertEqual(writes(silent, record), [], 'the site did not say')
        # Recorded: closed.
        self.assertEqual([c[:2] for c in writes(self.verdict(), record)], [('issues/4', 'PATCH'), ('issues/4/comments', 'POST')])
        # Only the failure issue asks for a check each hour.
        read = (lambda p: [record])
        self.assertEqual(watch.open_issues(read), [])
        self.assertEqual(watch.open_issues(read, watch.RECORD), [record])

    def test_an_add_on_that_is_switched_otherwise_has_its_own_issue(self):
        line = 'gpu: off.json switches it off, and the site still serves it'
        wrong = {v: {**r, 'switched': [line] if r['hosted'] else []} for v, r in self.verdict().items()}
        right = {v: {**r, 'switched': []} for v, r in wrong.items()}
        issue = {'number': 8, 'title': watch.SWITCH, 'body': 'x'}

        def writes(verdict, *issues):
            calls = []
            watch.report(verdict, {'GITHUB_RUN_ID': '6'}, read=lambda p: list(issues), write=lambda *a: calls.append(a))
            return calls
        # It opens one issue, and asks for no takedown.
        calls = writes(wrong)
        self.assertEqual([(c[0], c[2]['title']) for c in calls], [('issues', watch.SWITCH)])
        self.assertIn('- v0.2.0-rc.1, ' + line, calls[0][2]['body'])
        self.assertIn('Run the Release workflow run of the newest commit on main again', calls[0][2]['body'])
        self.assertEqual(writes(wrong, issue), [], 'it waits, without a comment each time')
        self.assertEqual(writes({v: {**r, 'switched': None} for v, r in wrong.items()}, issue), [], 'the site did not say')
        self.assertEqual([c[:2] for c in writes(right, issue)], [('issues/8', 'PATCH'), ('issues/8/comments', 'POST')])
        # A takedown for another reason goes first.
        both = {**wrong, 'v0.2.0-rc.1': {**wrong['v0.2.0-rc.1'], 'definite': ['wrong bytes']}}
        self.assertEqual([c[0] for c in writes(both)], ['actions/workflows/pages.yml/dispatches', 'issues', 'issues'])

    def verdict(self, **rows):
        base = {'v0.2.0-rc.1': dict(hosted=True, unrecorded=False, definite=[], transient=[]),
                'v0.1.0': dict(hosted=False, unrecorded=False, definite=[], transient=[])}
        for v, change in rows.items():
            v = v.replace('_rc', '-rc').replace('_', '.')
            base[v] = {**base[v], **change}
        return base

    def test_decide(self):
        ok = self.verdict()
        self.assertEqual(watch.decide(ok, None, self.AT), ('none', []))
        self.assertEqual(watch.decide(ok, {'created_at': '2027-01-06T00:00:00Z'}, self.AT), ('close', []))
        # A missing source file of a version no longer hosted opens the issue but suspends nothing.
        gone = {'v0.1.0': dict(hosted=False, definite=['x: 404'], transient=[])}
        self.assertEqual(watch.decide({**ok, **gone}, None, self.AT), ('open', []))
        # Definite failure of a hosted version: suspend at once.
        wrong = {'v0.2.0-rc.1': dict(hosted=True, definite=['wrong bytes'], transient=[])}
        self.assertEqual(watch.decide({**ok, **wrong}, None, self.AT), ('open', ['v0.2.0-rc.1']))
        # Transient: only after 24 hours of failed checks of this version.
        slow = {'v0.2.0-rc.1': dict(hosted=True, definite=[], transient=['503'])}
        self.assertEqual(watch.decide({**ok, **slow}, None, self.AT), ('open', []))

        def issue(text, checked='2027-01-06T09:23:00Z'):
            text = text.replace('}', (', ' if ':' in text else '') + '"checked": "' + checked + '"}')
            return {'created_at': '2026-12-01T00:00:00Z', 'body': 'Problems.\n\n<!-- failing since: ' + text + ' -->'}
        self.assertEqual(watch.decide({**ok, **slow}, issue('{"v0.2.0-rc.1": "2027-01-05T10:23:01Z"}'), self.AT), ('comment', []))
        self.assertEqual(watch.decide({**ok, **slow}, issue('{"v0.2.0-rc.1": "2027-01-05T10:23:00Z"}'), self.AT),
                         ('comment', ['v0.2.0-rc.1']))
        # Twelve hours without a check: nobody knows what was in between.
        long = '{"v0.2.0-rc.1": "2027-01-05T10:00:00Z"}'
        self.assertEqual(watch.decide({**ok, **slow}, issue(long, '2027-01-05T22:23:00Z'), self.AT), ('comment', ['v0.2.0-rc.1']))
        self.assertEqual(watch.decide({**ok, **slow}, issue(long, '2027-01-05T22:22:59Z'), self.AT), ('comment', []))
        self.assertEqual(watch.decide({**ok, **slow}, {'body': '<!-- failing since: ' + long + ' -->'}, self.AT), ('comment', []))
        # An old issue says nothing by itself, nor does the time of another version, nor a line that cannot be read.
        for other in (issue('{"v0.1.0": "2026-12-01T00:00:00Z"}'), issue('{}'), issue('{'), issue('[]'), issue('{"v0.2.0-rc.1": 5}'),
                      issue('{"v0.2.0-rc.1": "yesterday"}'), issue('{"v0.2.0-rc.1": "2026-12-01T00:00:00"}'),
                      issue('{"v0.2.0-rc.1": "2027-02-01T00:00:00Z"}'), {'body': None}, {'body': 'No line.'}):
            self.assertEqual(watch.decide({**ok, **slow, **gone}, other, self.AT), ('comment', []), other)

    def test_a_check_that_did_not_learn_what_is_hosted_keeps_the_hours(self):
        day = watch.datetime.timedelta(hours=24)
        issue = {'body': watch.with_since('Problems.', {'v0.2.0-rc.1': self.AT - day}, self.AT)}
        slow = dict(hosted=True, unrecorded=False, definite=[], transient=['503'])
        lost = {v: dict(hosted=False, unrecorded=None, definite=[], transient=['status.json'])
                for v in ('v0.2.0-rc.1', 'v0.2.0-rc.2')}
        self.assertEqual(watch.failing_since(lost, issue, self.AT), {'v0.2.0-rc.1': self.AT - day}, 'kept, and none added')
        self.assertEqual(watch.decide(lost, issue, self.AT), ('comment', []), 'it takes nothing down itself')
        issue = {'body': watch.with_since(issue['body'], watch.failing_since(lost, issue, self.AT), self.AT)}
        self.assertEqual(watch.decide({'v0.2.0-rc.1': slow}, issue, self.AT), ('comment', ['v0.2.0-rc.1']))
        # The site says that the version is down: its hours end.
        down = {'v0.2.0-rc.1': {**slow, 'hosted': False}}
        self.assertEqual(watch.failing_since(down, issue, self.AT), {})

    def test_the_hours_of_each_version_are_kept_in_the_issue(self):
        issue, hour = None, watch.datetime.timedelta(hours=1)

        def run(at, *failing):
            nonlocal issue
            rows = {v: dict(hosted=v != 'v0.1.0', unrecorded=False, definite=['gone'] if v == 'v0.1.0' else [],
                            transient=['503'] if v != 'v0.1.0' else []) for v in failing}
            calls = []

            def write(path, method, fields):
                nonlocal issue
                calls.append(path)
                if path == 'issues':
                    issue = {'number': 3, 'title': fields['title'], 'body': fields['body']}
                elif path == 'issues/3':
                    issue = None if fields.get('state') == 'closed' else {**issue, **fields}
            with mock.patch.object(watch, 'now', lambda: at):
                return watch.report({**self.verdict(), **rows}, {'GITHUB_RUN_ID': '7'}, read=lambda p: [issue] if issue else [],
                                    write=write)[1]
        # The issue is open for days, for a version that is not hosted.
        for n in range(48):
            self.assertEqual(run(self.AT + n * hour, 'v0.1.0'), [])
        later = self.AT + 48 * hour
        self.assertEqual(run(later, 'v0.1.0', 'v0.2.0-rc.1'), [], 'one short fault')
        self.assertEqual(run(later + hour, 'v0.1.0'), [])
        # It counts anew after a check that passed, and by itself for each version.
        for n in range(2, 26):
            self.assertEqual(run(later + n * hour, 'v0.1.0', 'v0.2.0-rc.1', *(['v0.2.0-rc.2'] if n > 9 else [])), [], n)
        self.assertEqual(run(later + 26 * hour, 'v0.1.0', 'v0.2.0-rc.1', 'v0.2.0-rc.2'), ['v0.2.0-rc.1'])
        self.assertEqual(issue['body'].count('failing since'), 1)
        self.assertIn('v0.1.0 (not hosted)', issue['body'], 'what was written first stays')
        self.assertEqual(run(later + 27 * hour), [])
        self.assertIsNone(issue, 'closed')

    def test_a_version_that_keeps_failing_comes_down_with_the_gaps_that_github_leaves(self):
        # Between the scheduled runs, 21 to 23 December 2026.
        seen = (6.4, 7.6, 7.8, 5.2, 4.4)
        slow = {'v0.2.0-rc.1': dict(hosted=True, unrecorded=False, definite=[], transient=['503'])}

        def down(gaps):
            at, issue, hours = self.AT, None, 0
            for gap in gaps:
                if watch.decide(slow, issue, at)[1]:
                    return hours
                issue = {'body': watch.with_since('Problems.', watch.failing_since(slow, issue, at), at)}
                at, hours = at + watch.datetime.timedelta(hours=gap), hours + gap
        for first in range(5):
            hours = down((seen[first:] + seen[:first]) * 3)
            self.assertTrue(hours and 24 <= hours < 32, (first, hours))
        self.assertGreaterEqual(watch.PAUSE, 1.5 * watch.datetime.timedelta(hours=max(seen)))
        self.assertLess(watch.PAUSE, watch.TRANSIENT_LIMIT)
        self.assertIsNone(down([13] * 20), 'after such pauses nobody knows')

    def test_report_writes(self):
        calls = []
        verdict = {'v0.2.0-rc.1': dict(hosted=True, definite=['wrong bytes'], transient=[])}
        action, suspend = watch.report(verdict, {'GITHUB_RUN_ID': '5'}, read=lambda p: [],
                                       write=lambda *a: calls.append(a))
        self.assertEqual((action, suspend), ('open', ['v0.2.0-rc.1']))
        self.assertEqual(calls[0], ('actions/workflows/pages.yml/dispatches', 'POST',
                                    {'ref': 'main', 'inputs': {'suspend': 'v0.2.0-rc.1'}}), 'first of all')
        self.assertEqual(calls[1][:2], ('issues', 'POST'))
        self.assertIn('Asked Pages for a removal-only deploy of v0.2.0-rc.1', calls[1][2]['body'])
        calls.clear()
        issue = {'number': 3, 'title': watch.TITLE, 'created_at': '2027-01-01T00:00:00Z'}
        verdict['v0.2.0-rc.1']['definite'] = []
        watch.report(verdict, {'GITHUB_RUN_ID': '6'}, read=lambda p: [issue], write=lambda *a: calls.append(a))
        self.assertEqual([c[:2] for c in calls], [('issues/3', 'PATCH'), ('issues/3/comments', 'POST')])

    def test_a_closed_issue_that_is_opened_again_starts_the_hours_again(self):
        calls = []
        issue = {'number': 3, 'title': watch.TITLE, 'body': watch.with_since('Problems.', {'v0.2.0-rc.1': self.AT}, self.AT)}
        watch.report(self.verdict(), {'GITHUB_RUN_ID': '6'}, read=lambda p: [issue], write=lambda *a: calls.append(a))
        self.assertEqual(calls[0], ('issues/3', 'PATCH', {'state': 'closed', 'state_reason': 'completed', 'body': 'Problems.'}))

    def test_a_fault_with_the_record_does_not_stop_a_takedown(self):
        calls = []
        verdict = self.verdict(v0_2_0_rc_1=dict(definite=['wrong bytes']))
        answers = [[]]

        def read(path):
            if not answers:
                raise OSError('no answer')
            return answers.pop()
        with self.assertRaisesRegex(OSError, 'no answer'):
            watch.report(verdict, {'GITHUB_RUN_ID': '6'}, read=read, write=lambda *a: calls.append(a))
        self.assertEqual(calls[0][0], 'actions/workflows/pages.yml/dispatches')

    def test_issues_that_cannot_be_read_do_not_stop_a_takedown(self):
        def unread(path):
            raise OSError('no answer')
        for fault, asked in ('definite', ['v0.2.0-rc.1']), ('transient', []):
            for refused in (False, True):
                calls = []

                def write(path, method, fields):
                    calls.append((path, fields['inputs']['suspend']))
                    if refused:
                        raise OSError('refused')
                verdict = self.verdict(v0_2_0_rc_1={fault: ['wrong bytes']})
                with self.assertRaisesRegex(OSError, 'refused' if refused and asked else 'no answer'):
                    watch.report(verdict, {'GITHUB_RUN_ID': '6'}, read=unread, write=write)
                # Nothing else is written: an issue may be open already.
                self.assertEqual(calls, [('actions/workflows/pages.yml/dispatches', v) for v in asked] * (4 if refused else 1))

    def test_two_open_issues_do_not_stop_a_takedown(self):
        day = watch.datetime.timedelta(hours=24)
        old = {'number': 3, 'title': watch.TITLE, 'body': watch.with_since('Problems.', {'v0.2.0-rc.1': self.AT - day}, self.AT)}
        both = [{'number': 5, 'title': watch.TITLE, 'body': 'Opened again.'}, old]
        calls, said = [], io.StringIO()
        slow = self.verdict(v0_2_0_rc_1=dict(transient=['503']))
        with mock.patch.object(watch, 'now', lambda: self.AT), contextlib.redirect_stdout(said):
            watch.report(slow, {'GITHUB_RUN_ID': '6'}, read=lambda p: both, write=lambda *a: calls.append(a))
        self.assertEqual([c[0] for c in calls], ['actions/workflows/pages.yml/dispatches', 'issues/3', 'issues/3/comments'])
        self.assertIn('::warning::More than one open issue called Hosting check failed. Close all but the oldest.', said.getvalue())

    def test_a_pass_closes_every_open_issue_of_the_check(self):
        hour = watch.datetime.timedelta(hours=1)
        issues = {n: {'number': n, 'title': watch.TITLE, 'state': 'open',
                      'body': watch.with_since('Problems.', {'v0.2.0-rc.1': self.AT - 30 * hour}, self.AT - hour)} for n in (3, 5)}

        def write(path, method, fields):
            if method == 'PATCH':
                issues[int(path.split('/')[1])].update(fields)

        def run(at, verdict):
            with mock.patch.object(watch, 'now', lambda: at):
                return watch.report(verdict, {'GITHUB_RUN_ID': '7'}, write=write,
                                    read=lambda p: [i for i in issues.values() if i['state'] == 'open'])
        run(self.AT, self.verdict())
        self.assertEqual([(i['state'], i['body']) for i in issues.values()], [('closed', 'Problems.')] * 2)
        # One short fault, an hour later.
        self.assertEqual(run(self.AT + hour, self.verdict(v0_2_0_rc_1=dict(transient=['503'])))[1], [])

    def test_a_refused_read_or_write_is_tried_again(self):
        issue = {'number': 3, 'title': watch.TITLE, 'body': 'Problems.'}
        for refusals in (1, 3):
            calls, left = [], {}

            def slow(call, answer=None):
                left[call] = left.get(call, refusals + 1) - 1
                if left[call]:
                    raise OSError('refused')
                del left[call]
                calls.append(call)
                return answer
            self.slept.clear()
            watch.report(self.verdict(), {'GITHUB_RUN_ID': '7'}, read=lambda p: slow('read', [issue] if 'read' not in calls else []),
                         write=lambda path, method, fields: slow(path))
            self.assertEqual(calls[:3], ['read', 'issues/3', 'issues/3/comments'])
            self.assertEqual(self.slept[:refusals], [5, 15, 45][:refusals])

    def test_a_refused_comment_does_not_keep_the_old_times(self):
        body = watch.with_since('Problems.', {'v0.2.0-rc.1': self.AT}, self.AT)
        issue = {'number': 3, 'title': watch.TITLE, 'body': body}

        def write(path, method, fields):
            if path.endswith('/comments'):
                raise OSError('refused')
            issue.update(fields)
        with self.assertRaisesRegex(OSError, 'refused'):
            watch.report(self.verdict(), {'GITHUB_RUN_ID': '7'}, read=lambda p: [issue], write=write)
        self.assertEqual((issue['state'], issue['body']), ('closed', 'Problems.'))

    def test_a_refused_write_does_not_stop_a_takedown_nor_the_report_of_it(self):
        verdict = self.verdict(v0_2_0_rc_1=dict(definite=['wrong bytes']))
        issue = {'number': 3, 'title': watch.TITLE, 'body': 'Problems.'}
        for issues in ([], [issue]):
            for refuse in ('actions/', 'issues'):
                calls = []

                def write(path, method, fields):
                    calls.append((path, fields))
                    if path.startswith(refuse):
                        raise OSError('refused')
                with self.assertRaisesRegex(OSError, 'refused'):
                    watch.report(verdict, {'GITHUB_RUN_ID': '6'}, read=lambda p: issues, write=write)
                self.assertEqual(calls[0][0], 'actions/workflows/pages.yml/dispatches')
                if refuse == 'actions/':       # after four tries the issue says so
                    self.assertEqual([c[0] for c in calls[4:]], ['issues/3', 'issues/3/comments'] if issues else ['issues'])
                    self.assertIn('**Perhaps still served.** The request to take down v0.2.0-rc.1 failed.', calls[-1][1]['body'])
                    self.assertNotIn('Asked Pages', calls[-1][1]['body'])


class Workflows(unittest.TestCase):
    """What hosting.py and watch.py need from the workflow files."""

    def text(self, name):
        return (common.ROOT/'.github'/'workflows'/name).read_text()

    def test_a_takedown_names_its_versions_and_has_its_own_queue(self):
        pages = self.text('pages.yml')
        # takedowns() reads the versions from the names of the runs.
        self.assertIn("\nrun-name: ${{ github.event_name == 'workflow_dispatch' && "
                      "format('Take down {0}', inputs.suspend) || 'Pages' }}\n", pages)
        self.assertIn('\n      group: pages-site-${{ github.event_name }}\n      cancel-in-progress: false\n', pages)
        self.assertEqual(hosting.WORKFLOW, watch.PAGES)

    def test_the_last_look_is_right_before_the_deploy(self):
        pages = self.text('pages.yml')
        deploy = pages[pages.index('\n  deploy:\n'):pages.index('\n  check:\n')]
        self.assertRegex(deploy, r'hosting\.py look "\$RUNNER_TEMP/plan\.json"\n        env:\n(?:          .*\n)+'
                                 r'      - id: deploy\n        uses: actions/deploy-pages@')
        self.assertIn('\n    needs: [plan, site]\n', deploy)
        self.assertNotIn('continue-on-error', pages)

    def test_jobs_may_read_the_runs_and_results_they_look_at(self):
        pages, weekly = self.text('pages.yml'), self.text('weekly.yml')
        for text, start, end in ((pages, 'plan', 'site'), (pages, 'site', 'deploy'), (pages, 'deploy', 'check'),
                                 (weekly, 'gate', 'check')):
            job = text[text.index(f'\n  {start}:\n'):text.index(f'\n  {end}:\n')]
            self.assertIn('\n      actions: read\n', job, start)
            self.assertIn('\n      contents: read\n', job, start)
        # The report finds the result only when both steps give it this name.
        self.assertEqual(re.findall(r'uses: actions/(up|down)load-artifact@.*\n(?:        .*\n)*?          name: (.*)\n', weekly),
                         [('up', watch.RESULT), ('down', watch.RESULT), ('up', watch.DONE)])

    def test_a_check_is_done_only_after_its_report(self):
        job = self.text('weekly.yml').partition('\n  report:\n')[2]
        done = job.partition('watch.py report ')[2]
        # It is the last step, and GitHub leaves it out when the report failed.
        self.assertEqual(done.count('\n      - '), 1)
        self.assertRegex(done, r'      - uses: actions/upload-artifact@.*\n        with:\n          name: ' + watch.DONE + '\n')
        self.assertNotIn('if:', done)
        self.assertNotIn('continue-on-error', done)


if __name__ == '__main__':
    unittest.main()
