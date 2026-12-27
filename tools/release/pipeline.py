# SPDX-License-Identifier: MIT
"""Plan, check, publish and verify the release that release/manifest.json names.

Ported from shared's platform/release/pipeline.py at commit e1382c1 (plan,
checked, untouched, validate, guarded, withdraw, anonymous, attested,
recheck), for one runtime release in place of the course pair. Changed:
the release files are the runtime's own (section 2 of the runtime release
contract); the snapshot is not captured here but taken by its reviewed
SHA-256 from the capture workflow's artifact; uploads use curl with this
repository's token; there is no course and no shared Pages row.

Merging a reviewed change to protected main is the approval. The workflow
runs once the push checks for that commit pass.

Commands, each run by one job of release.yml:
  plan     decide: none, build or verify; find the reviewed snapshot artifact
  artifact RUN ID DEST  download that artifact with the job's token, unpack it and check it
  snapshot DIR  check an unpacked capture artifact against the manifest pin, and
           that this commit holds the capture files the report names
  record OUT DIR  after the build: record what was built, for the publish job. DIR is the unpacked
           capture artifact: its programs must be those that the supplement source pins
  stage    before anything changes: check the built files, compare the source files that are kept from
           the version before (rule 7), name the attest subjects
  publish  publish every file as a prerelease and verify anonymous downloads, or verify again
"""
from datetime import datetime
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import zipfile

import archive
import common
from common import require
import inventory as inv
import offline_files

ROOT = common.ROOT
sys.path.insert(0, str(ROOT/'tools'/'checks'))
sys.path.insert(0, str(ROOT/'tools'/'base'))
import assemble  # noqa: E402
import fetch  # noqa: E402
import release_state  # noqa: E402

SITE = common.site()
REPO = SITE['repository']
REPOSITORY_ID = '1504450567'
WORKFLOW = '.github/workflows/release.yml'
CHECKS = '.github/workflows/checks.yml'
CAPTURE = '.github/workflows/capture.yml'
ARTIFACT = 'snapshot'
ARTIFACT_FILES = ('capture.json', 'prepared.gz')
# The programs of the supplement that only the snapshot holds, as outputs.sha256 and capture.json name them.
PROGRAMS = ('session', 'src/tcc', 'src/libtcc1.a')
# The exact certificate identity a consumer pins (contract section 1).
SIGNER = f'https://github.com/{REPO}/{WORKFLOW}@refs/heads/main'
BOT = 'github-actions[bot]'
MARK = 'Do not publish. Release pipeline draft'
WARNINGS = ('Use trusted code only', 'Keep secrets out of the guest')
# Files whose change after the capture means the release commit no longer holds the
# capture scripts that made the snapshot. .md files count: the supplement README is
# inside the pinned source tar. The same paths as SOURCE in tools/capture/capture.cjs.
CAPTURE_PATHS = ('runtime/', 'tools/base/', 'tools/capture/', 'tools/supplement/', 'release/site.json', CAPTURE)
SOURCE_PATHS = tuple(p.rstrip('/') for p in CAPTURE_PATHS)
SUPPLEMENT_PIN = ROOT/'tools'/'supplement'/'source.sha256'
# GitHub keeps a public repository's artifacts at most 90 days. The capture keeps
# the snapshot fewer days than its source.
MAX_RETENTION = 90
# Plan, build and publish take at most 20 + 90 + 120 minutes. The snapshot
# artifact must outlive them, so a release starts at least 6 hours before it expires.
MARGIN = 6 * 3600
DAY = 24 * 3600
MAX_ASSET = 2 * 1024**3
READS, READ_WAIT = 7, 10
PROOF_TRIES, PROOF_WAIT = 3, 10


class Unsure(Exception):
    """GitHub gave no definite answer in time. Nothing is withdrawn on this."""


class Unproven(SystemExit):
    """gh attestation verify did not pass."""


def api(path, method='GET', fields=None):
    """This repository's REST API through gh, with the job's own token."""
    args = ['gh', 'api', '-X', method, f'repos/{REPO}/{path}']
    data = None
    if fields is not None:
        args += ['--input', '-']
        data = json.dumps(fields).encode()
    out = subprocess.run(args, input=data, capture_output=True, check=True).stdout
    return json.loads(out) if out.strip() else None


def emit(env, values):
    with open(env['GITHUB_OUTPUT'], 'a') as out:
        for name, value in values.items():
            value = str(value)
            require('\n' not in value, 'Unexpected output')
            out.write(f'{name}={value}\n')


def manifest(root=ROOT):
    return release_state.manifest((root/'release'/'manifest.json').read_bytes(), root/'release')


def identity(env):
    """Accept only this workflow, on protected main of this repository."""
    expected = dict(GITHUB_ACTIONS='true', GITHUB_REPOSITORY=REPO, GITHUB_REPOSITORY_ID=REPOSITORY_ID,
                    GITHUB_REF='refs/heads/main', GITHUB_REF_PROTECTED='true',
                    GITHUB_WORKFLOW_REF=f'{REPO}/{WORKFLOW}@refs/heads/main')
    for key, value in expected.items():
        require(env.get(key) == value, 'Unexpected ' + key)
    require(env.get('GITHUB_EVENT_NAME') in ('workflow_run', 'workflow_dispatch'), 'Unexpected event')
    sha = env.get('GITHUB_SHA', '')
    require(common.COMMIT.fullmatch(sha), 'Unexpected commit')
    return sha


def merged(read, commit):
    return read(f'compare/{commit}...main')['status'] in ('ahead', 'identical')


def checked(env, read, head=True):
    """Run only for a commit on main whose push checks passed. Building needs the head of main."""
    sha = identity(env)
    if head:
        require(read('commits/main')['sha'] == sha,
                'main has moved on. The run for the new head of main will release it.')
    else:
        require(merged(read, sha), 'The commit is not on main')
    rows = read(f'actions/workflows/checks.yml/runs?branch=main&event=push&head_sha={sha}')['workflow_runs']
    expected = dict(head_sha=sha, head_branch='main', event='push', path=CHECKS, status='completed',
                    conclusion='success')
    require(rows and all(rows[0].get(k) == v for k, v in expected.items())
            and rows[0]['head_repository']['full_name'] == REPO,
            'The latest Checks push run for this commit did not pass')
    return sha


def releases(read, tag):
    rows, page = [], 1
    while True:
        batch = read(f'releases?per_page=100&page={page}')
        rows += [r for r in batch if r['tag_name'] == tag]
        if len(batch) < 100:
            return rows
        page += 1


def tagged(read, tag):
    return [r for r in read('git/matching-refs/tags/' + tag) if r['ref'] == 'refs/tags/' + tag]


def affects(name):
    return name.startswith(CAPTURE_PATHS)


def when(value):
    """A GitHub timestamp, such as 2026-12-21T05:34:13Z, in seconds."""
    require(isinstance(value, str) and value.endswith('Z'), 'Unexpected time ' + repr(value))
    return datetime.fromisoformat(value[:-1] + '+00:00').timestamp()


def in_time(expires, now):
    require(now + MARGIN < when(expires),
            f'The snapshot artifact expires at {expires}. A release must start at least 6 hours before. '
            'Capture again, and the licensing review must check the new snapshot.')


def located(read, snap, sha, now=None):
    """Find the reviewed capture artifact. Fail closed on anything unexpected.

    The capture run must be capture.yml on main of this repository, by hand or
    on push, and have passed. Its commit must be an ancestor of the release
    commit, and no file that makes the snapshot may have changed since, so the
    release commit holds the capture scripts that made it (section 2,
    "Snapshot"). The run must have exactly one unexpired artifact named
    snapshot, and it must not expire within 6 hours. Its bytes are checked
    after download by `snapshot`.
    """
    now = time.time() if now is None else now
    run = read(f"actions/runs/{snap['run']}")
    expected = dict(id=snap['run'], path=CAPTURE, head_branch='main', status='completed', conclusion='success')
    require(all(run.get(k) == v for k, v in expected.items())
            and run.get('event') in ('workflow_dispatch', 'push')
            and run['repository']['full_name'] == REPO and run['head_repository']['full_name'] == REPO,
            f"Run {snap['run']} is not a passed capture.yml run on main of {REPO}")
    head = run['head_sha']
    require(common.COMMIT.fullmatch(head), 'Unexpected capture commit')
    cmp = read(f'compare/{head}...{sha}')
    require(cmp['status'] in ('ahead', 'identical'), 'The capture commit is not an ancestor of the release commit')
    files = cmp.get('files', [])
    require(len(files) < 300, 'Too many changes since the capture to check them. Capture again.')
    changed = sorted({n for f in files for n in (f['filename'], f.get('previous_filename', '')) if affects(n)})
    require(not changed, 'Files that make the snapshot changed since the capture: ' + ', '.join(changed))
    found = [a for a in read(f"actions/runs/{snap['run']}/artifacts?per_page=100")['artifacts']
             if a['name'] == ARTIFACT]
    require(len(found) == 1, f"Expected one artifact named {ARTIFACT} on run {snap['run']}")
    art = found[0]
    require(art['expired'] is False and art['workflow_run']['id'] == snap['run'],
            'The snapshot artifact has expired. The licensing review must check a new capture.')
    in_time(art['expires_at'], now)
    return dict(run=snap['run'], artifact=art['id'], head=head)


def reviewed(report, snap, run=None, now=None, pin=SUPPLEMENT_PIN):
    """Check the capture report's digest: the snapshot, the run that kept it, how long
    it keeps the snapshot and its source, the state scan and the source list.

    With run, the capture run as the API gives it: the digest must name its commit,
    and the release must start at least 6 hours before the snapshot's retention ends.
    """
    d = report.get('digest')
    require(isinstance(d, dict), 'The capture report has no digest')
    require(d.get('artifact') == ARTIFACT and d.get('prepared.gz') == {'bytes': snap['size'], 'sha256': snap['sha256']},
            'The capture digest names another snapshot')
    scan = report.get('scan')
    require(isinstance(scan, dict) and scan.get('clean') is True, 'The capture report has no clean state scan')
    r = d.get('run')
    require(isinstance(r, dict) and r.get('id') == snap['run'] and r.get('repository') == REPO,
            'The capture digest is from another run')
    keep, source_keep = r.get('retention_days'), r.get('source_retention_days')
    require(type(keep) is int and type(source_keep) is int and 1 <= keep < source_keep <= MAX_RETENTION,
            f'The capture run must keep the source longer than the snapshot, at most {MAX_RETENTION} days')
    s = d.get('source')
    require(isinstance(s, dict) and s.get('clean') is True and isinstance(s.get('commit'), str)
            and common.COMMIT.fullmatch(s['commit']) and isinstance(s.get('objects'), dict)
            and sorted(s['objects']) == sorted(SOURCE_PATHS),
            'The capture digest does not name the files that made the snapshot')
    if run is not None:
        require(s['commit'] == run['head_sha'], 'The capture digest names another commit than its run')
        now = time.time() if now is None else now
        require(now + MARGIN < when(run['created_at']) + keep * DAY,
                f'The snapshot is kept {keep} days from {run["created_at"]}. A release must start at least '
                '6 hours before that ends. Capture again, and the licensing review must check the new snapshot.')
    sources = d.get('sources')
    require(isinstance(sources, dict), 'The capture digest has no source list')
    tar = pin.read_text().split()
    sup = sources.get('supplement')
    require(len(tar) == 2 and tar[1] == 'supplement-source.tar' and isinstance(sup, dict)
            and sup.get('artifact') == 'supplement-source' and sup.get('file') == tar[1]
            and sup.get('sha256') == tar[0] and type(sup.get('bytes')) is int and isinstance(sup.get('url'), str)
            and f"/{REPO}/actions/runs/{snap['run']}/artifacts/" in sup['url'],
            'The capture source list does not name the pinned supplement source of its run')
    rc4 = assemble.rc4()
    require(sources.get('base') == rc4['source']
            and sources.get('base_release_file') == {'name': assemble.disk.SOURCE_NAME,
                                                     'bytes': assemble.disk.SOURCE[0],
                                                     'sha256': assemble.disk.SOURCE[1]}
            and sources.get('disk') == assemble.disk.listed(),
            'The capture source list names another base source')
    require(sources.get('notices') == rc4['notices'] and sources.get('licences') == rc4['licences'],
            'The capture source list names other rc.4 notices or licence texts')
    require(isinstance(sources.get('repository'), dict) and sources['repository'].get('commit') == s['commit'],
            'The capture source list lacks the repository at the capture commit')
    return d


def unchanged(objects, root=ROOT):
    """This commit holds the capture files the report names, git object by git object."""
    for name in SOURCE_PATHS:
        here = subprocess.run(['git', '-C', str(root), 'rev-parse', '--verify', 'HEAD:' + name],
                              capture_output=True, text=True, check=True).stdout.strip()
        require(here == objects[name], f'{name} differs from the capture commit. Capture again.')


def snapshot(folder, snap, run=None, now=None, root=None):
    """The downloaded artifact holds the reviewed prepared.gz and the report that sealed it.

    run and now: see reviewed. With root, that checkout must hold the capture files.
    """
    folder = Path(folder)
    require(sorted(p.name for p in folder.iterdir()) == sorted(ARTIFACT_FILES), 'Unexpected artifact files')
    state = folder/'prepared.gz'
    require(not state.is_symlink() and state.stat().st_size == snap['size']
            and common.sha256_file(state) == snap['sha256'], 'prepared.gz is not the reviewed snapshot')
    report = json.loads((folder/'capture.json').read_bytes())
    descriptor = report['stage']['descriptor']
    require(descriptor['sha256'] == snap['sha256'] and descriptor['bytes'] == snap['size'],
            'The capture report names another snapshot')
    digest = reviewed(report, snap, run, now)
    if root is not None:
        unchanged(digest['source']['objects'], root)
    return descriptor


def unpack(path, dest):
    """Unpack exactly the two artifact files from the artifact zip, and nothing else."""
    dest = Path(dest)
    with zipfile.ZipFile(path) as z:
        items = z.infolist()
        require(sorted(i.filename for i in items) == sorted(ARTIFACT_FILES) and not any(i.is_dir() for i in items),
                'Unexpected artifact files')
        dest.mkdir(parents=True)
        for i in items:
            require(i.file_size <= MAX_ASSET, 'Artifact file too large')
            with z.open(i) as src, open(dest/i.filename, 'xb') as out:
                while chunk := src.read(1 << 20):
                    out.write(chunk)
    return dest


def artifact(read, run, art, dest, snap, env, now=None):
    """Download the capture artifact by id, after checking it belongs to the planned run."""
    now = time.time() if now is None else now
    row = read(f'actions/artifacts/{art}')
    require(row['id'] == art and row['name'] == ARTIFACT and row['expired'] is False
            and row['workflow_run']['id'] == run == snap['run'], 'The artifact is not the planned one')
    in_time(row['expires_at'], now)
    captured = read(f'actions/runs/{run}')
    with tempfile.TemporaryDirectory(dir=env.get('RUNNER_TEMP') or None) as tmp:
        zipped = Path(tmp)/'snapshot.zip'
        with open(zipped, 'xb') as out:
            subprocess.run(['gh', 'api', f'repos/{REPO}/actions/artifacts/{art}/zip'], stdout=out, check=True)
        unpack(zipped, dest)
    return snapshot(dest, snap, captured, now)


def notes_template(m, root=ROOT):
    return (root/'release'/m['notes']).read_text()


def tidy(text):
    """Release notes as compared: Unix line ends, no leading or trailing blank space."""
    return text.replace('\r\n', '\n').strip()


def render(m, built, sha, template):
    """Fill the reviewed notes with what was built. built: name -> [size, SHA-256]."""
    v = m['version']
    rows = ''.join(f'| [{n}]({common.download(SITE, v, n)}) | {s:,} | `{p}` |\n' for n, (s, p) in sorted(built.items()))
    values = dict(tag=common.tag(SITE, v), version=v, title=m['title'], commit=sha,
                  inventory_sha256=built['inventory.json'][1], notices=common.base(SITE, v) + 'index.html',
                  base=common.base(SITE, v), files='| File | Bytes | SHA-256 |\n|---|---|---|\n' + rows,
                  signer=SIGNER, snapshot_run=str(m['expect']['snapshot']['run']),
                  snapshot_sha256=m['expect']['snapshot']['sha256'],
                  snapshot_url=f"https://github.com/{REPO}/actions/runs/{m['expect']['snapshot']['run']}")
    notes = template
    for key, value in values.items():
        notes = notes.replace('{{' + key + '}}', value)
    # The same form validate() compares: {{files}} ends in a newline, and
    # GitHub keeps the body as sent.
    notes = tidy(notes)
    require('{{' not in notes and '}}' not in notes, 'Unknown placeholder in the release notes')
    require(all(w in notes for w in WARNINGS), 'The release notes must keep both warnings')
    require(all(p in notes for _, p in built.values()), 'The release notes must state every file digest')
    return notes


def plan(env, read, root=ROOT, now=None):
    """Decide what this run does: nothing, build and publish, or verify a published release."""
    identity(env)
    m = manifest(root)
    if m is None:
        emit(env, dict(action='none'))
        print('manifest.json is null. Nothing to release.')
        return 'none'
    v = m['version']
    tag = common.tag(SITE, v)
    snap = m.get('expect', {}).get('snapshot')
    require(snap, 'The manifest must pin the reviewed snapshot in expect.snapshot')
    checked(env, read, head=False)
    out = dict(version=v, tag=tag, sha256=snap['sha256'], size=snap['size'], run='', artifact='')
    if any(not r['draft'] for r in releases(read, tag)):
        action = 'verify'
    else:
        sha = checked(env, read)
        require(not tagged(read, tag), f'Tag {tag} exists but has no published release')
        sample = {n: [1, str(i % 10) * 64] for i, n in enumerate(('inventory.json', 'SHA256SUMS', 'x'))}
        render(m, sample, sha, notes_template(m, root))
        found = located(read, snap, sha, now)
        out.update(run=found['run'], artifact=found['artifact'])
        action = 'build'
    emit(env, dict(action=action, **out))
    print('Action', action, 'for', tag)
    return action


def assets(out):
    """Every release file the build made: name -> path."""
    out = Path(out)
    files = {p.name: p for p in sorted((out/'sources').iterdir())}
    for p in sorted((out/'release').iterdir()):
        require(p.name not in files, 'Repeated release file ' + p.name)
        files[p.name] = p
    for name, path in files.items():
        require(common.ASSET.fullmatch(name) and path.is_file() and not path.is_symlink()
                and 0 < path.stat().st_size <= MAX_ASSET, 'Unexpected release file ' + name)
    return files


def examine(out, m, sha, addons=None):
    """Check the built files agree with themselves and the manifest. Return name -> [size, SHA-256].

    addons: sets.json; tests pass their fixture's."""
    out = Path(out)
    v = m['version']
    folder = out/'site'/common.pages_prefix(SITE, v)
    release = out/'release'
    data = common.read_json(release/'inventory.json')
    inv.check(data, (release/'SHA256SUMS').read_text(), folder, out/'sources', SITE)
    require(data['version'] == v and data['commit'] == sha, 'The inventory is for another version or commit')
    state = [r for r in data['files'] if r.get('path') == common.pages_prefix(SITE, v) + 'prepared.gz']
    snap = m['expect']['snapshot']
    require(len(state) == 1 and state[0]['sha256'] == snap['sha256'] and state[0]['size'] == snap['size'],
            'The built snapshot is not the reviewed one')
    files = assets(out)
    require(set(files) == {r['url'].rsplit('/', 1)[1] for r in data['files'] if 'url' in r}
            | {'inventory.json', 'SHA256SUMS', archive.name(SITE, v)}, 'Unexpected set of release files')
    archive.check(release/archive.name(SITE, v), out/'sources', release, SITE)
    offline_files.check(folder, data, SITE, addons)
    return {n: [p.stat().st_size, common.sha256_file(p)] for n, p in files.items()}


def programs(report, tar):
    """The programs that the capture put into the snapshot are those that the supplement source pins.

    So a supplement source with the same bytes as an earlier version's stands for the same programs."""
    with tarfile.open(tar) as source:
        pins = common.read_sums(source.extractfile('supplement/scripts/outputs.sha256').read().decode())
    inside = report['digest']['supplement']
    require(set(inside) == set(PROGRAMS) and all(pins.get(n) == inside[n] for n in PROGRAMS),
            'The programs in the snapshot are not those of the supplement source')


def kept(read, out, m):
    """Rule 7, against the version published before this one. Return the names of the source files kept."""
    import hosting
    earlier = [v for v in hosting.published(read) if hosting.order(v) < hosting.order(m['version'])]
    if not earlier:
        return []
    v = max(earlier, key=hosting.order)
    with tempfile.TemporaryDirectory() as tmp:
        before, _ = hosting.fetched_inventory(read, v, tmp)
    # record() compared the programs inside the snapshot, in the build job.
    names = inv.carried(common.read_json(Path(out)/'release'/'inventory.json'), before, SITE, programs=True)
    print('Source files kept from', v + ':', ', '.join(names) or 'none')
    return names


def record(env, out, folder, root=ROOT):
    """After the build: what was made, for the publish job to compare with."""
    m = manifest(root)
    require(m is not None, 'Nothing to release')
    built = examine(out, m, env['GITHUB_SHA'])
    programs(json.loads((Path(folder)/'capture.json').read_bytes()), Path(out)/'sources'/'supplement-source.tar')
    emit(env, dict(candidate=json.dumps(built, sort_keys=True, separators=(',', ':'))))
    print('Built', json.dumps(built, sort_keys=True))
    return built


def candidate(value, m):
    require(isinstance(value, str) and value, 'No build result. Check the build job.')
    c = json.loads(value)
    require(isinstance(c, dict) and 'inventory.json' in c
            and all(common.ASSET.fullmatch(n) and isinstance(v, list) and len(v) == 2 and type(v[0]) is int
                    and v[0] > 0 and common.DIGEST.fullmatch(v[1]) for n, v in c.items()), 'Unexpected build result')
    return c


def incident(tag, what):
    print(f'::error::{tag} {what}. This run changed nothing. Find out who did it.', flush=True)
    raise SystemExit(f'{tag} {what}. Not publishing.')


def untouched(read, tag):
    """The tag and every published release for it must still be absent. Return the drafts."""
    rows = releases(read, tag)
    if any(not r['draft'] for r in rows):
        incident(tag, 'has a published release')
    if tagged(read, tag):
        incident(tag, 'exists as a tag')
    for row in rows:
        require(row['body'].startswith(MARK), f"Unexpected draft {row['id']} for {tag}. Remove it by hand.")
    return rows


def prepare(env, read, out, root=ROOT):
    """Every check on the build path before anything changes. Read only."""
    sha = checked(env, read)
    m = manifest(root)
    tag = common.tag(SITE, m['version'])
    drafts = untouched(read, tag)
    c = candidate(env.get('CANDIDATE'), m)
    found = examine(out, m, sha)
    require(found == c, 'The downloaded files differ from what the build job made')
    return sha, m, tag, drafts, c, render(m, c, sha, notes_template(m, root))


def subjects(c):
    return ''.join(f'{pin}  {name}\n' for name, (_, pin) in sorted(c.items()))


def stage(env, read, out, named, root=ROOT):
    """Check the built files and name them for the attestation step. Changes nothing on GitHub."""
    identity(env)
    m = manifest(root)
    require(m is not None, 'Nothing to release')
    tag = common.tag(SITE, m['version'])
    lines = ''
    if env.get('ACTION') == 'verify':
        print('Nothing was built. The publish step verifies', tag, 'again.')
    elif any(not r['draft'] for r in releases(read, tag)):
        print(tag, 'is published already. Nothing is attested. The publish step checks that release.')
    else:
        require(env.get('ACTION') == 'build', 'Unexpected action')
        ready = prepare(env, read, out, root)
        kept(read, out, ready[1])
        lines = subjects(ready[4])
    with open(named, 'x') as f:
        f.write(lines)
    emit(env, dict(attest='true' if lines else 'false'))


def proof(path, commit):
    """The consumer's check: this workflow on main at the commit made the file (contract section 5)."""
    return ['gh', 'attestation', 'verify', str(path), '--repo', REPO, '--cert-identity', SIGNER,
            '--source-ref', 'refs/heads/main', '--source-digest', commit, '--deny-self-hosted-runners']


def attested(path, commit):
    for attempt in range(1, PROOF_TRIES + 1):
        result = subprocess.run(proof(path, commit), capture_output=True, text=True)
        if result.returncode == 0:
            print('Attestation verified for', Path(path).name, flush=True)
            return
        print(f'Attestation check {attempt} of {Path(path).name} failed: {result.stderr.strip()}', flush=True)
        if attempt < PROOF_TRIES:
            time.sleep(PROOF_WAIT)
    raise Unproven(f'No attestation from {WORKFLOW} on main at {commit} for {Path(path).name}')


def validate(row, m, c, sha, body, draft):
    """One release against the expected metadata and files. body None skips the notes."""
    v = m['version']
    require(row['tag_name'] == common.tag(SITE, v) and row['target_commitish'] == sha and row['draft'] is draft
            and row['prerelease'] is True and row['name'] == m['title'] and row['author']['login'] == BOT
            and (body is None or tidy(row['body']) == tidy(body)), 'Release metadata changed')
    seen = set()
    for a in row['assets']:
        n = a['name']
        require(n in c and n not in seen and a['state'] == 'uploaded' and a['size'] == c[n][0]
                and a['digest'] == 'sha256:' + c[n][1]
                and (draft or a['browser_download_url'] == common.download(SITE, v, n)), 'Unexpected release asset ' + n)
        seen.add(n)
    require(seen == set(c), 'Incomplete release')


def definite(error):
    """A wrong answer: wrong bytes, or a 404 or 410 (contract section 6)."""
    return isinstance(error, ValueError) or (isinstance(error, urllib.error.HTTPError) and error.code in (404, 410))


def anonymous(v, c, keep=None, only=None):
    """Download release files without credentials and compare every byte. Return the failures by kind."""
    failures = {'definite': [], 'transient': []}
    with tempfile.TemporaryDirectory(dir=os.environ.get('RUNNER_TEMP') or None) as tmp:
        for name, (size, pin) in sorted(c.items()):
            if only is not None and name not in only:
                continue
            target = (Path(keep) if keep else Path(tmp))/name
            try:
                fetch.fetch(common.download(SITE, v, name), size, pin, target)
                print('Verified anonymous download', name, pin, flush=True)
            except Exception as error:  # noqa: BLE001 - every failure is classified and reported
                failures['definite' if definite(error) else 'transient'].append(f'{name}: {error!r}')
            finally:
                if not keep:
                    target.unlink(missing_ok=True)
    return failures


def settled(look, what):
    for attempt in range(1, READS + 1):
        try:
            found = look()
        except (OSError, subprocess.CalledProcessError, ValueError) as error:
            found = None
            print(f'Read {attempt} of {what} failed: {error!r}', flush=True)
        if found is not None:
            return found
        if attempt < READS:
            time.sleep(READ_WAIT)
    raise Unsure(f'GitHub did not show {what} after {READS} reads')


def upload(rid, path, env):
    """Upload one asset with curl. The token goes in a header file, never on the command line."""
    url = f'https://uploads.github.com/repos/{REPO}/releases/{rid}/assets?name={path.name}'
    with tempfile.NamedTemporaryFile('w', dir=env.get('RUNNER_TEMP') or None, delete=True) as headers:
        os.chmod(headers.name, 0o600)
        headers.write(f"Authorization: Bearer {env['GH_TOKEN']}\nContent-Type: application/octet-stream\n"
                      'Accept: application/vnd.github+json\n')
        headers.flush()
        result = subprocess.run(['curl', '-q', '--proto', '=https', '-fsS', '--retry', '0', '--max-time', '3600',
                                 '-H', '@' + headers.name, '-X', 'POST', '--upload-file', str(path), url],
                                capture_output=True, check=True)
    row = json.loads(result.stdout)
    require(row['name'] == path.name and row['size'] == path.stat().st_size, 'Unexpected upload ' + path.name)


def withdraw(read, v, rid):
    """Delete only the offline archive. Every source file stays public (contract section 6)."""
    row = read(f'releases/{rid}')
    if row['draft']:
        return
    for a in row['assets']:
        if a['name'] == archive.name(SITE, v):
            api(f"releases/assets/{a['id']}", 'DELETE')
    row = read(f'releases/{rid}')
    require(archive.name(SITE, v) not in [a['name'] for a in row['assets']], 'Could not confirm the withdrawal')
    print('::error::Offline archive withdrawn. Every source file kept. The owner decides what happens next.')


def guarded(read, v, rid, step):
    """Run a step on a public release. Withdraw the offline archive only on a definite failure."""
    try:
        step()
    except SystemExit:
        try:
            withdraw(read, v, rid)
        except BaseException:
            print('::error::Owner action needed now. Check the archive is withdrawn and the source is public.')
            raise
        raise
    except BaseException:
        print('::error::Publication not confirmed and nothing withdrawn. Re-run the workflow to verify it.')
        raise


def verdict(failures):
    if failures['definite']:
        raise SystemExit('Definite failure: ' + '; '.join(failures['definite']))
    if failures['transient']:
        raise Unsure('No definite answer: ' + '; '.join(failures['transient']))


def recheck(env, read, m, row, root=ROOT):
    """Verify an earlier publication again. Never change its files."""
    v = m['version']
    tag = common.tag(SITE, v)
    c = {a['name']: [a['size'], a['digest'].removeprefix('sha256:')] for a in row['assets']
         if isinstance(a.get('digest'), str)}
    require('inventory.json' in c and archive.name(SITE, v) in c,
            f'{tag} is published but incomplete. The owner must decide what happens next.')
    target = read('git/ref/tags/' + tag)['object']
    require(target['type'] == 'commit', 'Unexpected tag object')
    validate(row, m, c, target['sha'], None, draft=False)
    with tempfile.TemporaryDirectory(dir=env.get('RUNNER_TEMP') or None) as tmp:
        verdict(anonymous(v, c, tmp, only={'inventory.json', 'SHA256SUMS'}))
        attested(Path(tmp)/'inventory.json', target['sha'])
        data = common.read_json(Path(tmp)/'inventory.json')
        inv.check(data, (Path(tmp)/'SHA256SUMS').read_text(), s=SITE)
        rows = {r['url'].rsplit('/', 1)[1]: [r['size'], r['sha256']] for r in data['files'] if 'url' in r}
        require(all(c.get(n) == p for n, p in rows.items()), 'A source file on the release differs from the inventory')
        # Allowed, because a corrected source file is published beside a wrong one. But somebody should look.
        more = sorted(set(c) - set(rows) - {'inventory.json', 'SHA256SUMS', archive.name(SITE, v)})
        if more:
            print(f'::warning::{tag} holds files that its build did not make: {", ".join(more)}', flush=True)
    verdict(anonymous(v, c))
    print('Verified', tag, 'again', flush=True)


def publish(env, read, out, root=ROOT):
    """Publish every built file together, or verify an earlier publication of the same tag."""
    identity(env)
    m = manifest(root)
    require(m is not None, 'Nothing to release')
    v = m['version']
    tag = common.tag(SITE, v)
    public = [r for r in releases(read, tag) if not r['draft']]
    named = Path(env['SUBJECTS']).read_text()
    if env.get('ACTION') == 'verify' or public:
        if named:
            incident(tag, 'was published while this run attested its own files')
        checked(env, read, head=False)
        require(len(public) == 1, f'Expected one published release for {tag}, found {len(public)}')
        return recheck(env, read, m, public[0], root)
    require(named, f'stage attested nothing because {tag} was published, and now it is not. Find out who removed it.')
    sha, m, tag, drafts, c, notes = prepare(env, read, out, root)
    require(named == subjects(c), 'The attested files differ from these files')
    files = assets(out)
    for name in sorted(files):
        attested(files[name], sha)
    for row in drafts:
        api(f"releases/{row['id']}", 'DELETE')
        print('Deleted draft', row['id'], 'from an earlier attempt', flush=True)
    body = f"{MARK}. Run {env['GITHUB_RUN_ID']}. Inventory SHA-256 {c['inventory.json'][1]}"
    rid = api('releases', 'POST', dict(tag_name=tag, target_commitish=sha, draft=True, prerelease=True,
                                       name=m['title'], body=body))['id']
    require(type(rid) is int and rid > 0, 'Unexpected draft')
    for name in sorted(files):
        upload(rid, files[name], env)
    validate(read(f'releases/{rid}'), m, c, sha, body, draft=True)
    untouched(read, tag)

    def published():
        row = read(f'releases/{rid}')
        if row['draft']:
            return None
        validate(row, m, c, sha, notes, draft=False)
        return row

    def tag_ref():
        found = read('git/ref/tags/' + tag)['object']
        require(found['sha'] == sha, 'Wrong public tag')
        return found

    def release():
        try:
            api(f'releases/{rid}', 'PATCH', dict(draft=False, prerelease=True, body=notes, make_latest='false'))
        except (OSError, subprocess.CalledProcessError, ValueError) as error:
            print(f'Publishing returned {error!r}. Reading what GitHub did.', flush=True)
        settled(published, 'the published release')
        settled(tag_ref, 'tag ' + tag)
        verdict(anonymous(v, c))

    guarded(read, v, rid, release)
    with open(env['GITHUB_STEP_SUMMARY'], 'a') as summary:
        summary.write(f'## Published {tag}\n\n' + render(m, c, sha, notes_template(m, root)) + '\n')


if __name__ == '__main__':
    command = sys.argv[1:]
    env = os.environ
    if command == ['plan']:
        plan(env, lambda p: api(p))
    elif command[:1] == ['artifact'] and len(command) == 4:
        snap = manifest()['expect']['snapshot']
        print(json.dumps(artifact(lambda p: api(p), int(command[1]), int(command[2]), command[3], snap, env)))
    elif command[:1] == ['snapshot'] and len(command) == 2:
        m = manifest()
        print(json.dumps(snapshot(command[1], m['expect']['snapshot'], root=ROOT)))
    elif command[:1] == ['record'] and len(command) == 3:
        record(env, command[1], command[2])
    elif command[:1] == ['stage'] and len(command) == 2:
        stage(env, lambda p: api(p), command[1], env['SUBJECTS'])
    elif command[:1] == ['publish'] and len(command) == 2:
        publish(env, lambda p: api(p), command[1])
    else:
        sys.exit(__doc__)
