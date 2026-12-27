# SPDX-License-Identifier: MIT
"""Check the shape of the release state files.

The runtime release contract on shared main defines these files:
release/manifest.json, release/hosted.json and release/suspended.json.
release/rights.json records versions withdrawn for a rights reason.
release/consumers.json lists the sites that pin a version. This
check reads only the files. It does not ask GitHub whether a version is
published.
"""
import json
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[2]
RUNTIME = 'runtime-linux'
# As shared's pipeline.py and C Foundry's release.py: ASCII digits, no leading zeros.
NUMBER = '(?:0|[1-9][0-9]*)'
VERSION = re.compile(fr'v{NUMBER}\.{NUMBER}\.{NUMBER}(?:-rc\.{NUMBER})?')
TAG_LIMIT = 64
MANIFEST_LIMIT = 100_000
HOSTED_LIMIT = 2
NOTES = re.compile(r'notes/[A-Za-z0-9_-][A-Za-z0-9._-]*\.md')
# Pins the release build must meet. snapshot is the reviewed capture: the run
# of the capture workflow that keeps it as an artifact, and the SHA-256 and
# size of its prepared.gz (owner decision 5 on pull request #3). The release
# workflow refuses a manifest without it.
EXPECT = frozenset({'snapshot'})
DIGEST = re.compile('[0-9a-f]{64}')
NOTICE_LIMIT = 300
REPOSITORY = re.compile('[A-Za-z0-9-]+/[A-Za-z0-9._-]+')
SITE_ADDRESS = re.compile(r'https://[a-z0-9.-]+/(?:[A-Za-z0-9._-]+/)*')


ADDON = re.compile(r'[a-z][a-z0-9-]{0,31}')
# Folders of the version folder that hold Linux itself or its notices.
NOT_ADDONS = ('base', 'c-dev', 'packs', 'licences', 'notices', 'common-licenses', 'sources')


def require(condition, message):
    if not condition:
        raise ValueError(message)


def unique_keys(pairs):
    keys = [key for key, _ in pairs]
    require(len(keys) == len(set(keys)), 'Repeated JSON key')
    return dict(pairs)


def parse(raw, name):
    try:
        return json.loads(raw, object_pairs_hook=unique_keys)
    except json.JSONDecodeError as error:
        raise ValueError(f'{name} is not valid JSON: {error}') from None


def version(value):
    """Check one version, such as v0.2.0-rc.1. Its tag is runtime-linux-<version>."""
    require(isinstance(value, str) and VERSION.fullmatch(value)
            and len(f'{RUNTIME}-{value}') <= TAG_LIMIT,
            f'Unexpected version {value!r}. Use vX.Y.Z or vX.Y.Z-rc.N with ASCII digits '
            f'and no leading zeros. The tag must be at most {TAG_LIMIT} characters.')
    return value


def versions(data, key, limit=None):
    require(isinstance(data, dict) and set(data) == {key} and isinstance(data[key], list),
            f'Expected {{"{key}": [...]}}')
    listed = [version(v) for v in data[key]]
    require(len(listed) == len(set(listed)), f'A version is listed twice in {key}')
    if limit is not None:
        require(len(listed) <= limit, f'At most {limit} versions may be {key}')
    return listed


def manifest(raw, release):
    """Return the next release, or None when the manifest is null."""
    require(len(raw) <= MANIFEST_LIMIT, f'manifest.json is over {MANIFEST_LIMIT} bytes')
    m = parse(raw, 'manifest.json')
    if m is None:
        return None
    require(isinstance(m, dict) and {'version', 'title', 'notes'} <= set(m)
            <= {'version', 'title', 'notes', 'expect'}, 'Unexpected manifest fields')
    version(m['version'])
    title = m['title']
    require(isinstance(title, str) and title and title.strip() == title and '\n' not in title,
            'Unexpected title')
    notes = m['notes']
    require(isinstance(notes, str) and NOTES.fullmatch(notes) and (release/notes).is_file(),
            'Unexpected notes path. Use notes/<name>.md beside manifest.json.')
    expect = m.get('expect', {})
    require(isinstance(expect, dict) and set(expect) <= EXPECT, 'Unexpected pins in expect')
    if 'snapshot' in expect:
        snap = expect['snapshot']
        require(isinstance(snap, dict) and set(snap) == {'run', 'sha256', 'size'}
                and type(snap['run']) is int and snap['run'] > 0
                and isinstance(snap['sha256'], str) and DIGEST.fullmatch(snap['sha256'])
                and type(snap['size']) is int and snap['size'] > 0,
                'Unexpected pins in expect: snapshot needs run, sha256 and size')
    return m


def hosted(raw):
    return versions(parse(raw, 'hosted.json'), 'hosted', HOSTED_LIMIT)


def suspended(raw):
    return versions(parse(raw, 'suspended.json'), 'suspended')


def rights(raw, serve, held):
    """Versions withdrawn for a rights reason, each with a short notice for status.json.

    Only the owner's recorded decision in an incident sets this mark. Such a
    version is never served: it must be suspended or not hosted.
    """
    data = parse(raw, 'rights.json')
    require(isinstance(data, dict) and set(data) == {'withdrawn'} and isinstance(data['withdrawn'], dict),
            'Expected {"withdrawn": {...}}')
    for v, notice in data['withdrawn'].items():
        version(v)
        require(isinstance(notice, str) and notice.strip() == notice and 0 < len(notice) <= NOTICE_LIMIT
                and '\n' not in notice, f'Unexpected notice for {v}')
        require(v not in serve or v in held, f'{v} is withdrawn for a rights reason but still hosted')
    return data['withdrawn']


def reasons(raw, serve, held):
    """Why a version is suspended or retired, for status.json: {version: {reason, correction?, source?}}.

    A saved offline copy of such a version warns with this text when online
    and keeps running. For a version suspended after a source check failed,
    correction and source give the correction notice and the corrected
    source link. A version with no record here gets a default reason, and a
    retired one counts as replaced by a newer version.
    """
    data = parse(raw, 'reasons.json')
    require(isinstance(data, dict) and set(data) == {'reasons'} and isinstance(data['reasons'], dict),
            'Expected {"reasons": {...}}')
    for v, row in data['reasons'].items():
        version(v)
        require(v not in serve or v in held, f'{v} is hosted, so it has no reason to be suspended or retired')
        require(isinstance(row, dict) and 'reason' in row and set(row) <= {'reason', 'correction', 'source'},
                f'Unexpected reason for {v}')
        for key in ('reason', 'correction'):
            if key in row:
                text = row[key]
                require(isinstance(text, str) and text.strip() == text and 0 < len(text) <= NOTICE_LIMIT
                        and '\n' not in text, f'Unexpected {key} for {v}')
        if 'source' in row:
            require(isinstance(row['source'], str) and row['source'].startswith('https://')
                    and len(row['source']) <= NOTICE_LIMIT and not any(c.isspace() for c in row['source']),
                    f'Unexpected source link for {v}')
    return data['reasons']


def off(raw, serve):
    """Add-ons of files that the next deploy leaves out: {version: [set, ...]}.

    Their files are in a folder of the version folder with the set's name. Their notices, their
    source on the release, Linux and the other sets stay.
    """
    data = parse(raw, 'off.json')
    require(isinstance(data, dict) and set(data) == {'off'} and isinstance(data['off'], dict), 'Expected {"off": {...}}')
    for v, names in data['off'].items():
        version(v)
        require(v in serve, f'{v} is not hosted, so it has no add-on to switch off')
        require(isinstance(names, list) and names and len(names) == len(set(map(str, names)))
                and all(isinstance(n, str) and ADDON.fullmatch(n) and n not in NOT_ADDONS for n in names),
                f'Unexpected add-ons for {v}')
    return data['off']


def consumers(raw):
    """The known courses and demos that pin a version: [{name, repository, site}].

    Each serves its pin, runtime.json, at the root of its site. A version is
    not retired while one of them pins it (tools/release/hosting.py).
    """
    data = parse(raw, 'consumers.json')
    require(isinstance(data, dict) and set(data) == {'consumers'} and isinstance(data['consumers'], list),
            'Expected {"consumers": [...]}')
    for row in data['consumers']:
        require(isinstance(row, dict) and set(row) == {'name', 'repository', 'site'}
                and all(isinstance(value, str) for value in row.values()), 'Unexpected consumer')
        require(row['name'].strip() == row['name'] and 0 < len(row['name']) <= 60 and row['name'].isprintable(),
                'Unexpected consumer name')
        require(REPOSITORY.fullmatch(row['repository']), f'Unexpected repository for {row["name"]}')
        require(SITE_ADDRESS.fullmatch(row['site']), f'Unexpected site for {row["name"]}. Use https:// and end with /')
    for key in ('name', 'repository', 'site'):
        listed = [row[key].lower() for row in data['consumers']]
        require(len(listed) == len(set(listed)), f'A consumer {key} is listed twice')
    return data['consumers']


def check(root=ROOT):
    release = root/'release'
    m = manifest((release/'manifest.json').read_bytes(), release)
    serve = hosted((release/'hosted.json').read_bytes())
    held = suspended((release/'suspended.json').read_bytes())
    rights((release/'rights.json').read_bytes(), serve, held)
    reasons((release/'reasons.json').read_bytes(), serve, held)
    off((release/'off.json').read_bytes(), serve)
    consumers((release/'consumers.json').read_bytes())
    return m, serve, held


if __name__ == '__main__':
    m, serve, held = check()
    print('manifest.json:', 'null, nothing to release' if m is None else m['version'])
    print('hosted.json:', ', '.join(serve) or 'no versions')
    print('suspended.json:', ', '.join(held) or 'no versions')
    sys.exit(0)
