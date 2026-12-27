# SPDX-License-Identifier: MIT
"""Build, check and watch the runtime's Pages site (contract sections 3, 4 and 6).

A Pages deploy replaces the whole site. So each deploy holds every version
that release/hosted.json lists and that is not suspended, read from its own
published release and checked against its attested inventory, plus the
root index.html and status.json. A version's files come from its offline
archive on the release, which holds every Pages row.

Commands:
  plan OUT [SUSPEND]  what to serve, written to OUT and to the job outputs;
                      SUSPEND names hosted versions, space separated, for a removal-only deploy
  build PLAN OUT  write the site into OUT/<folder>, after checking every source file
                  of every served version anonymously (not for a removal-only deploy)
  look PLAN       right before the deploy: refuse when main has moved on, or when the
                  plan would bring back a version that was taken down
  check PLAN      after a deploy: retry for up to 15 minutes until Pages serves
                  every row with its bytes, and removed versions are gone
  consumers V...  whether these versions may be retired: which consumers in
                  release/consumers.json still pin one, on their site or their main
  sources OUT     the weekly check: every source file of every published version,
                  and every Pages row of every hosted version; writes a verdict
"""
import base64
import concurrent.futures
import datetime
import gzip
import hashlib
import html
import http.client
import json
import os
from pathlib import Path
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request

import archive
import common
from common import require
import inventory as inv
import pipeline

SITE = pipeline.SITE
STATUS = 'status.json'
WINDOW = 15 * 60
ROUND_WAIT = 20
WORKERS = 6
# Files of a removed version that must stop being served.
PROBES = ('index.html', 'loader.mjs', 'prepared.gz')
# A consumer's pin, at the root of its site and of its repository.
PIN = 'runtime.json'
RAW = 'https://raw.githubusercontent.com/'
PIN_TRIES = 3
WORKFLOW = 'pages.yml'
# Pages can serve an old status.json for 10 to 15 minutes. So for this long after
# a takedown's run ended, GitHub's list of runs says what it took down.
RECENT = datetime.timedelta(minutes=30)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """Loaders refuse redirects (contract section 3), so a check does too."""

    def redirect_request(self, *args):
        return None


def get(url, timeout=60):
    """GET as a browser would: gzip accepted, bytes decoded, no redirect. Return (status, bytes or None)."""
    request = urllib.request.Request(url, headers={'Accept-Encoding': 'gzip', 'User-Agent': 'runtime-linux-check'})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler(), NoRedirect)
    try:
        with opener.open(request, timeout=timeout) as response:
            body = response.read()
            if response.headers.get('Content-Encoding') == 'gzip':
                body = gzip.decompress(body)
            return response.status, body
    except urllib.error.HTTPError as error:
        return error.code, None
    except (OSError, http.client.HTTPException, EOFError):
        return None, None


def published(read):
    """Every published release of this runtime: version -> release row."""
    found, page = {}, 1
    prefix = SITE['runtime'] + '-'
    while True:
        batch = read(f'releases?per_page=100&page={page}')
        for r in batch:
            if not r['draft'] and r['tag_name'].startswith(prefix):
                v = r['tag_name'][len(prefix):]
                if common.VERSION.fullmatch(v):
                    found[v] = r
        if len(batch) < 100:
            return found
        page += 1


def live_status():
    """status.json as Pages serves it now. None when there is none yet."""
    status, body = get(SITE['origin'] + SITE['folder'] + STATUS)
    if status == 404:
        return None
    require(status == 200 and body is not None, f'Could not read the live status.json (status {status})')
    return json.loads(body)


def order(v):
    """Semantic Versioning precedence for vX.Y.Z and vX.Y.Z-rc.N."""
    core, _, rc = v[1:].partition('-rc.')
    return [int(x) for x in core.split('.')] + ([0, int(rc)] if rc else [1, 0])


# Reasons a status row gets when release/reasons.json has none for it.
RETIRED = 'A newer version replaces this one.'
WAITING = 'Published, but not hosted yet.'
SUSPENDED = 'Suspended while a problem is checked.'
EMERGENCY = 'Suspended by an emergency removal. A reviewed record of the reason follows.'


def unrecorded(live):
    """Versions that the live site shows as suspended by an emergency removal, not recorded yet."""
    return {v for v, s in ((live or {}).get('versions') or {}).items()
            if s.get('state') == 'suspended' and not s.get('recorded')}


def waiting(v, hosted, live):
    """Whether a published version is still to be hosted: newer than every hosted one, and never on the site.

    Never on the site: status.json has no row for it, or one that says pending.
    """
    row = ((live or {}).get('versions') or {}).get(v)
    return (row is None or row.get('pending') is True) and all(order(v) > order(h) for h in hosted)


def now():
    return datetime.datetime.now(datetime.timezone.utc)


def takedowns(read, at=None):
    """Versions named by a takedown that waits, runs or ended a short time ago, from the names of its runs.

    How such a run ended does not matter: somebody asked for the version to be down.
    """
    at = at or now()
    rows = read(f'actions/workflows/{WORKFLOW}/runs?event=workflow_dispatch&branch=main&per_page=100')['workflow_runs']
    return {word for r in rows if r['event'] == 'workflow_dispatch' and r['head_branch'] == 'main'
            and (r['status'] != 'completed'
                 or at - datetime.datetime.fromisoformat(r['updated_at'].replace('Z', '+00:00')) < RECENT)
            for word in r['display_title'].split() if common.VERSION.fullmatch(word)}


def hosted_now(live):
    """Versions that the live status.json shows as hosted."""
    return {v for v, s in ((live or {}).get('versions') or {}).items() if s.get('state') == 'hosted'}


def decide(hosted, suspended, withdrawn, versions, live=None, suspend=(), reasons=None, off=None):
    """Return (served, status). versions: published version -> inventory SHA-256.

    Every row that is not hosted carries a reason, from release/reasons.json
    or a default, so a saved offline copy can say why it warns. A retired
    row with no recorded reason is superseded: replaced by a newer version,
    so a saved copy offers the update and does not warn.

    A version that is published and not hosted yet has pending: true. Its
    state is still retired, because the contract and the frames that are
    already released know only hosted, retired and suspended.

    A version is suspended when release/suspended.json lists it, when this is a
    removal-only deploy for it, or when the live site shows an emergency
    suspension the repository has not recorded yet. Only a reviewed pull
    request brings a suspended version back.
    """
    held = set(suspended) | set(suspend) | unrecorded(live)
    missing = [v for v in hosted if v not in versions and v not in held]
    require(not missing, 'Not published yet: ' + ', '.join(missing))
    status = {}
    for v in sorted(set(versions) | set(hosted) | held, key=order):
        recorded = (reasons or {}).get(v)
        if v in held:
            row = {'state': 'suspended', 'recorded': v in suspended,
                   'reason': SUSPENDED if v in suspended else EMERGENCY}
        elif v in hosted:
            row = {'state': 'hosted', 'inventory_sha256': versions[v]}
            if (off or {}).get(v):
                row['off'] = list(off[v])
        else:
            row = {'state': 'retired', 'superseded': recorded is None, 'reason': RETIRED}
            if recorded is None and waiting(v, hosted, live):
                row = {'state': 'retired', 'superseded': False, 'pending': True, 'reason': WAITING}
        if recorded and row['state'] != 'hosted':
            row.update(recorded)
        if v in withdrawn:
            row.update(withdrawn=True, notice=withdrawn[v])
        status[v] = row
    served = [v for v in hosted if status[v]['state'] == 'hosted']
    return served, {'runtime': SITE['runtime'], 'versions': status}


def left_out(row, v, off):
    """Whether an add-on that is switched off (release/off.json) holds this Pages row. Notices stay."""
    return row['kind'] == 'runtime' and any(row['path'].startswith(common.pages_prefix(SITE, v) + n + '/') for n in off)


def offs(live):
    """The add-ons that the live site leaves out: {version: [set, ...]}."""
    return {v: list(row['off']) for v, row in ((live or {}).get('versions') or {}).items() if row.get('off')}


def only_less(now, then):
    """Whether a deploy changes nothing of a version, or only switches add-ons off."""
    plain = [{k: x for k, x in (row or {}).items() if k != 'off'} for row in (now, then)]
    return now is not None and plain[0] == plain[1] and set(now.get('off', ())) <= set(then.get('off', ()))


def index_page(status):
    rows = ''.join(
        f'<li><a href="{html.escape(v)}/index.html">{html.escape(v)}</a>: notices, licences and source</li>'
        for v, s in status['versions'].items() if s['state'] == 'hosted')
    other = ''.join(f'<li>{html.escape(v)}: {"not hosted yet" if s.get("pending") else html.escape(s["state"])}'
                    f'{". " + html.escape(s["notice"]) if s.get("notice") else ""}</li>'
                    for v, s in status['versions'].items() if s['state'] != 'hosted')
    repo = SITE['repository']
    return (f'<!doctype html>\n<html lang="en">\n<head><meta charset="utf-8">'
            f'<meta name="viewport" content="width=device-width, initial-scale=1">'
            f'<title>{html.escape(SITE["runtime"])}</title></head>\n<body>\n<main>\n'
            f'<h1>{html.escape(SITE["runtime"])}</h1>\n'
            f'<p><strong>Use trusted code only.</strong> <strong>Keep secrets out of the guest.</strong></p>\n'
            f'<h2>Hosted versions</h2>\n<ul>{rows or "<li>None</li>"}</ul>\n'
            + (f'<h2>Other versions</h2>\n<ul>{other}</ul>\n<p>Their source stays on their release pages.</p>\n'
               if other else '')
            + f'<p><a href="https://github.com/{html.escape(repo)}/releases">Releases with every source file</a>. '
            f'<a href="{html.escape(SITE["report"])}">Report a problem</a>.</p>\n</main>\n</body>\n</html>\n')


def pinned(body, where):
    """The versions of this runtime that a consumer's runtime.json names."""
    try:
        rows = json.loads(body)['runtimes']
        rows = [r for r in rows if r['repository'] == SITE['repository']]
        prefix = SITE['runtime'] + '-'
        found = set()
        for r in rows:
            require(r['tag'].startswith(prefix), 'another tag')
            found.add(common.version(r['tag'][len(prefix):], SITE['runtime']))
        return found
    except (ValueError, KeyError, TypeError, AttributeError) as error:
        raise ValueError(f'Could not understand {where}: {error}') from None


def consumer_pins(consumers, fetch=get, sleep=time.sleep):
    """Which versions each consumer pins, on its site and on its main: [(name, where, versions)].

    A consumer with no runtime.json in either place pins nothing yet. Any
    other missing or unreadable file is no answer: ValueError, and
    retirement waits (contract section 4).
    """
    out = []
    for c in consumers:
        bodies = {}
        for where, url in (('site', c['site'] + PIN), ('main', f'{RAW}{c["repository"]}/main/{PIN}')):
            for n in range(PIN_TRIES):
                status, body = fetch(url)
                if status in (200, 404):
                    break
                sleep(2 ** n)
            require(status in (200, 404), f'Could not read {url} (status {status}). Retirement waits.')
            bodies[where] = body if status == 200 else None
        if bodies['site'] is None and bodies['main'] is None:
            out.append((c['name'], 'none', set()))
            continue
        for where, body in bodies.items():
            require(body is not None, f'{c["name"]} has {PIN} in one place only: its {where} has none. '
                    'Retirement waits.')
            out.append((c['name'], where, pinned(body, f'{PIN} of {c["name"]} ({where})')))
    return out


def check_retiring(versions, consumers, fetch=get, sleep=time.sleep):
    """Refuse to retire a version that a known consumer still pins."""
    if not versions:
        return []
    pins = consumer_pins(consumers, fetch, sleep)
    held = [f'{name} ({where}) pins {v}' for name, where, found in pins for v in versions if v in found]
    require(not held, 'Still in use, so not retired: ' + '; '.join(held))
    return pins


def read_state(root=pipeline.ROOT):
    release = root/'release'
    _, hosted, suspended = pipeline.release_state.check(root)
    withdrawn = pipeline.release_state.rights((release/'rights.json').read_bytes(), hosted, suspended)
    reasons = pipeline.release_state.reasons((release/'reasons.json').read_bytes(), hosted, suspended)
    return hosted, suspended, withdrawn, reasons


def plan(read, suspend=(), live=None, root=pipeline.ROOT, fetch=get, sleep=time.sleep, down=()):
    """What the next deploy serves. Read only. live is the parsed live status.json, or None.

    down: what takedowns() found, because live can be old.

    A takedown (suspend) only takes down. It serves what the site serves now, without the
    versions named. What a pull request changed in hosted.json and no deploy has served yet
    waits for its own deploy, which asks the consumers and checks every source file.
    A suspension that a pull request recorded counts at once.

    A version that the live site hosts and this deploy retires must not be
    pinned by a known consumer. A suspension, planned or urgent, never waits
    for that.
    """
    hosted, suspended, withdrawn, reasons = read_state(root)
    off = pipeline.release_state.off((root/'release'/'off.json').read_bytes(), hosted)
    if suspend:
        # A takedown only takes down. An add-on that the live site leaves out stays out, and so does one that a
        # pull request switched off since, or that the site did not tell. build() then lets a wrong name pass.
        for v, names in offs(live).items():
            off = {**off, v: sorted({*names, *off.get(v, [])})}
    for v in suspend:
        common.version(v, SITE['runtime'])
        # A pull request can retire a version, and its deploy then stop. The site still serves it.
        require(v in hosted or v in hosted_now(live), f'{v} is not hosted, so there is nothing to suspend')
    rows = published(read)
    versions = {}
    for v, r in rows.items():
        digests = [a['digest'] for a in r['assets'] if a['name'] == 'inventory.json']
        require(len(digests) == 1 and digests[0].startswith('sha256:'), f'{v} has no inventory.json')
        versions[v] = digests[0].removeprefix('sha256:')
    before = hosted_now(live)
    out = set(suspend) | (set(down) & (set(hosted) | before))
    serve = sorted(before - set(withdrawn), key=order) if suspend and live else hosted
    served, status = decide(serve, suspended, withdrawn, versions, live, out, reasons, off)
    if suspend:
        # Cleared by a pull request, and its deploy is still to come: suspended until then.
        for v, row in ((live or {}).get('versions') or {}).items():
            if row.get('state') == 'suspended' and v in versions and status['versions'][v]['state'] != 'suspended':
                status['versions'][v] = row
    retiring = sorted(v for v in before if status['versions'].get(v, {}).get('state') == 'retired')
    if not suspend:
        consumers = pipeline.release_state.consumers((root/'release'/'consumers.json').read_bytes())
        check_retiring(retiring, consumers, fetch, sleep)
    same = {v for v in served if only_less((live or {}).get('versions', {}).get(v), status['versions'][v])}
    removal_only = bool(suspend) or (set(served) <= before and set(served) == same)
    return dict(served=served, removed=sorted(before - set(served)), status=status, removal_only=removal_only,
                takedown=bool(suspend), was_off=offs(live), changed=status != live, wanted=sorted(set(hosted) - set(suspended), key=order))


def current(env, read):
    """Refuse a deploy of an older main: it does not know what was recorded since.

    A takedown goes on when main moves while it runs. But not when an old one is run again.
    """
    if env['GITHUB_EVENT_NAME'] == 'workflow_dispatch' and env['GITHUB_RUN_ATTEMPT'] == '1':
        return
    require(read('commits/main')['sha'] == env['GITHUB_SHA'], 'main has moved on. Nothing was deployed. The new head of '
            'main is deployed after its Checks and Release runs pass. To take a version down, start a new run in place '
            'of running this one again.')


def still_right(p, live, down=()):
    """Refuse a plan that would bring back a version taken down since the plan was made."""
    back = sorted(set(p['served']) & (unrecorded(live) | set(down)), key=order)
    require(not back, 'Taken down since this deploy was planned: ' + ', '.join(back) + '. Nothing was deployed. '
            'Do not run this again. See that the takedown of ' + ', '.join(back) + ' ends green. It keeps down what '
            'this run was to take down too.')
    # An add-on switched off since the plan was made. One that was off then, and that this deploy switches on again, may.
    was = p.get('was_off', {})
    keeps_off(p, {v: set(names) - set(was.get(v, ())) for v, names in offs(live).items()})


def keeps_off(p, off):
    """Refuse a plan that would serve one of these add-ons: {version: [set, ...]}."""
    for v, names in off.items():
        more = set(names) - set(p['status']['versions'].get(v, {}).get('off', ())) if v in p['served'] else ()
        require(not more, f'Add-ons of {v} were switched off since this deploy was planned: {", ".join(sorted(more))}. '
                'Nothing was deployed. Start a new run.')


def main_state(read):
    """What the head of main says: (versions to be hosted, off).

    The first is hosted.json without suspended.json, the second off.json."""
    def file(name):
        row = read(f'contents/release/{name}?ref=main')
        require(row['type'] == 'file' and row['encoding'] == 'base64', 'Unexpected answer for ' + name)
        return base64.b64decode(row['content'])
    state = pipeline.release_state
    hosted = state.hosted(file('hosted.json'))
    return set(hosted) - set(state.suspended(file('suspended.json'))), state.off(file('off.json'), hosted)


def takedown_fits(p, wanted, live, out):
    """Refuse a takedown when main or the site changed since it was planned.

    A deploy replaces the whole site. If a pull request suspended or hosted another version
    meanwhile, or another deploy ended, this one would undo that.
    wanted: the versions of main_state(). live: the live status.json now. out: what is taken down.
    """
    main = (set(p['wanted']) ^ wanted) - out
    site = (set(p['served']) | set(p['removed'])) ^ hosted_now(live) if live else set()
    for where, differ in (('main', main), ('The site', site - out)):
        require(not differ, where + ' changed since this takedown was planned: ' + ', '.join(sorted(differ, key=order))
                + '. Nothing was deployed. Start a new run to take the version down.')


def assets_of(read, v):
    r = [x for x in pipeline.releases(read, common.tag(SITE, v)) if not x['draft']]
    require(len(r) == 1, f'Expected one published release for {v}')
    return r[0], {a['name']: [a['size'], a['digest'].removeprefix('sha256:')] for a in r[0]['assets']}


def fetched_inventory(read, v, tmp):
    """inventory.json and SHA256SUMS of a version, downloaded anonymously, attested and checked."""
    row, c = assets_of(read, v)
    pipeline.verdict(pipeline.anonymous(v, c, tmp, only={'inventory.json', 'SHA256SUMS'}))
    commit = read('git/ref/tags/' + common.tag(SITE, v))['object']['sha']
    pipeline.attested(Path(tmp)/'inventory.json', commit)
    data = common.read_json(Path(tmp)/'inventory.json')
    inv.check(data, (Path(tmp)/'SHA256SUMS').read_text(), s=SITE)
    require(data['commit'] == commit, f'The inventory of {v} names another commit')
    return data, c


def extract_pages(tar, data, dest, off=(), strict=True):
    """Write every Pages row of the inventory from the offline archive into dest, checked.

    off: the add-ons to leave out. strict: stop at one that the version does not have."""
    prefix = common.pages_prefix(SITE, data['version'])
    top = common.tag(SITE, data['version']) + '/'
    rows = {r['path']: r for r in data['files'] if 'path' in r and not left_out(r, data['version'], off)}
    for n in off if strict else ():
        require(any(left_out(r, data['version'], (n,)) for r in data['files'] if 'path' in r),
                f'{data["version"]} has no add-on {n} to switch off')
    written = set()
    with tarfile.open(tar, 'r:') as t:
        for item in t:
            rel = item.name[len(top):] if item.name.startswith(top) else None
            if rel not in rows:
                continue
            require(item.isfile() and rel not in written, 'Unexpected member ' + item.name)
            target = Path(dest)/rel
            target.parent.mkdir(parents=True, exist_ok=True)
            h = hashlib.sha256()
            with t.extractfile(item) as src, open(target, 'xb') as out:
                while chunk := src.read(1 << 20):
                    h.update(chunk)
                    out.write(chunk)
            require((item.size, h.hexdigest()) == (rows[rel]['size'], rows[rel]['sha256']), 'Archive row differs: ' + rel)
            written.add(rel)
    require(written == set(rows), f'The archive of {data["version"]} lacks Pages rows')
    return prefix, sum(r['size'] for r in rows.values())


def build(read, out, p, local=None):
    """Write the site. local maps a version to a build output folder of this run (tests and dry runs)."""
    out = Path(out)
    require(not out.exists(), 'Output exists: ' + str(out))
    out.mkdir(parents=True)
    total = 0
    for v in p['served']:
        with tempfile.TemporaryDirectory(dir=os.environ.get('RUNNER_TEMP') or None) as tmp:
            if local and v in local:
                release = Path(local[v])/'release'
                data = common.read_json(release/'inventory.json')
                tar = release/archive.name(SITE, v)
                archive.check(tar, Path(local[v])/'sources', release, SITE)
            else:
                data, c = fetched_inventory(read, v, tmp)
                require(common.sha256_file(Path(tmp)/'inventory.json') == p['status']['versions'][v]['inventory_sha256'],
                        f'The inventory of {v} changed since the plan')
                name = archive.name(SITE, v)
                require(name in c, f'The offline archive of {v} is withdrawn, so it cannot be served')
                pipeline.verdict(pipeline.anonymous(v, c, tmp, only={name}))
                tar = Path(tmp)/name
                if not p['removal_only']:
                    # Section 4, "Going live", step 3: every source file of every hosted version first.
                    sources = {r['url'].rsplit('/', 1)[1] for r in data['files'] if 'url' in r}
                    pipeline.verdict(pipeline.anonymous(v, c, only=sources))
            _, size = extract_pages(tar, data, out, p['status']['versions'][v].get('off', ()),
                                    strict=not p.get('takedown'))
            total += size
            names = p['status']['versions'][v].get('off', ())
            if names and not p.get('takedown'):
                parts = common.read_json(out/common.pages_prefix(SITE, v)/'offline-manifest.json')['sets']
                require(all('to' in parts.get(n, {}) for n in names), f'{v}: only a set of files beside the runtime can be off')
    require(total < common.SITE_LIMIT, 'The site exceeds the Pages limit')
    (out/SITE['folder']).mkdir(parents=True, exist_ok=True)
    (out/SITE['folder']/STATUS).write_bytes(common.dumps(p['status']))
    (out/SITE['folder']/'index.html').write_text(index_page(p['status']))
    return total


def planned(env, read, suspend=(), live=live_status, root=pipeline.ROOT):
    """The plan job."""
    current(env, read)
    return plan(read, suspend, live(), root, down=takedowns(read))


def look(env, read, p, live=live_status):
    """The last look: at the end of the site job, and again in the deploy job, whose turn can come much later."""
    current(env, read)
    seen, down = live(), takedowns(read)
    still_right(p, seen, down)
    if env['GITHUB_EVENT_NAME'] == 'workflow_dispatch':
        named = {v for v, s in p['status']['versions'].items() if s['state'] == 'suspended' and not s['recorded']}
        wanted, off = main_state(read)
        takedown_fits(p, wanted, seen, named | unrecorded(seen) | down)
        # The live site can be old, or that deploy still to come. A deploy that is no takedown has main's own off.json.
        keeps_off(p, off)


def site(env, read, out, p, live=live_status):
    """The site job: build, which takes minutes, then look once more as the last thing."""
    total = build(read, out, p)
    look(env, read, p, live)
    return total


def expectations(p, inventories):
    """url -> (size, SHA-256) to be served, or None to be gone."""
    base = SITE['origin']
    want = {}
    for v in p['served']:
        for r in inventories[v]['files']:
            if 'path' in r:
                out = left_out(r, v, p['status']['versions'][v].get('off', ()))
                want[base + r['path']] = None if out else (r['size'], r['sha256'])
    status = common.dumps(p['status'])
    want[base + SITE['folder'] + STATUS] = (len(status), hashlib.sha256(status).hexdigest())
    page = index_page(p['status']).encode()
    want[base + SITE['folder'] + 'index.html'] = (len(page), hashlib.sha256(page).hexdigest())
    for v in p['removed']:
        for name in PROBES:
            want[common.base(SITE, v) + name] = None
    return want


def served_right(url, expected):
    status, body = get(url)
    if expected is None:
        return status == 404, status
    return status == 200 and body is not None and (len(body), hashlib.sha256(body).hexdigest()) == expected, status


def check(want, window=WINDOW, wait=ROUND_WAIT, clock=time.monotonic, sleep=time.sleep):
    """Retry until every URL answers as expected, for up to window seconds.

    A deploy can report success before Pages serves the new files, and a
    removed file can be served from cache for 10 to 15 minutes (contract
    section 4). A wrong answer inside the window is transient. Return the
    URLs still wrong at the end, with their last status.
    """
    pending = dict(want)
    last = {}
    start = clock()
    while True:
        with concurrent.futures.ThreadPoolExecutor(WORKERS) as pool:
            results = dict(zip(pending, pool.map(lambda u: served_right(u, pending[u]), pending)))
        for url, (ok, status) in results.items():
            if ok:
                pending.pop(url)
            last[url] = status
        print(f'{len(want) - len(pending)} of {len(want)} right after {int(clock() - start)} s', flush=True)
        if not pending or clock() - start >= window:
            return {u: last[u] for u in pending}
        sleep(wait * (3 if 429 in last.values() else 1))


def switched_wrong(off, row):
    """How the live site differs from off.json for one version, in words. row: its row in the live status.json."""
    main, site = set(off), set(row.get('off', ()))
    return ([f'{n}: off.json switches it off, and the site still serves it' for n in sorted(main - site)]
            + [f'{n}: the site leaves it out, and off.json does not switch it off' for n in sorted(site - main)])


def weekly(read, out, live=None, look=check):
    """Every source file of every published version, and every Pages row of every hosted version.

    live is the parsed live status.json. A version counts as hosted only when
    hosted.json lists it, suspended.json does not, and the live site serves
    it. Writes out/verdict.json: per version, definite and transient failures,
    whether the site shows a suspension that is not recorded, and how its add-ons differ from
    release/off.json (None for both: the site did not say). Such a difference is no failure of the
    version, so it takes nothing down.
    """
    hosted, suspended, _, _ = read_state()
    off = pipeline.release_state.off((pipeline.ROOT/'release'/'off.json').read_bytes(), hosted)
    live_versions = (live or {}).get('versions', {})
    verdict = {}
    for v in sorted(published(read), key=order):
        failures = {'definite': [], 'transient': []}
        serving = v in hosted and v not in suspended and live_versions.get(v, {}).get('state') == 'hosted'
        if v in hosted and v not in suspended and live is None:
            failures['transient'].append('status.json: the live site did not say which versions it serves')
        with tempfile.TemporaryDirectory(dir=os.environ.get('RUNNER_TEMP') or None) as tmp:
            try:
                data, c = fetched_inventory(read, v, tmp)
            except (pipeline.Unproven, pipeline.Unsure) as error:
                # No definite answer: an attestation outage looks like a missing attestation.
                failures['transient'].append(f'inventory: {error}')
                data = None
            except (SystemExit, ValueError) as error:
                failures['definite'].append(f'inventory: {error}')
                data = None
            except Exception as error:  # noqa: BLE001 - every failure is classified and reported
                failures['transient'].append(f'inventory: {error!r}')
                data = None
            if data:
                rows = {r['url'].rsplit('/', 1)[1]: [r['size'], r['sha256']] for r in data['files'] if 'url' in r}
                for name, pin in rows.items():
                    if c.get(name) != pin:
                        failures['definite'].append(f'{name}: the release asset differs from the inventory')
                found = pipeline.anonymous(v, rows)
                failures['definite'] += found['definite']
                failures['transient'] += found['transient']
                if serving:
                    # A version that was just deployed can need up to 15 minutes. So check() looks again
                    # until then before anything counts as wrong. When all is right it looks once.
                    wrong = look({SITE['origin'] + r['path']: (r['size'], r['sha256'])
                                   for r in data['files'] if 'path' in r
                                   and not left_out(r, v, live_versions[v].get('off', ()))})
                    for url, status in wrong.items():
                        # Wrong bytes, 404 and 410 are definite (contract section 6).
                        kind = 'definite' if status in (200, 404, 410) else 'transient'
                        failures[kind].append(f'{url}: status {status}')
        verdict[v] = dict(hosted=serving, unrecorded=None if live is None else v in unrecorded(live),
                          switched=None if live is None else
                          switched_wrong(off.get(v, ()), live_versions[v]) if serving else [], **failures)
    Path(out).mkdir(parents=True, exist_ok=True)
    (Path(out)/'verdict.json').write_bytes(common.dumps(verdict))
    return verdict


if __name__ == '__main__':
    a = sys.argv[1:]
    env = os.environ
    read = (lambda p: pipeline.api(p))
    if a[:1] == ['plan'] and len(a) in (2, 3):
        result = planned(env, read, a[2].split() if len(a) == 3 else ())
        Path(a[1]).write_bytes(common.dumps(result))
        print(json.dumps(result, indent=1))
        if env.get('GITHUB_OUTPUT'):
            pipeline.emit(env, dict(plan=json.dumps(result, sort_keys=True, separators=(',', ':')),
                                    changed=str(result['changed']).lower(),
                                    removal_only=str(result['removal_only']).lower()))
    elif a[:1] == ['consumers'] and len(a) > 1:
        listed = pipeline.release_state.consumers((pipeline.ROOT/'release'/'consumers.json').read_bytes())
        for name, where, found in check_retiring([common.version(v, SITE['runtime']) for v in a[1:]], listed):
            print(f'{name} ({where}):', ', '.join(sorted(found, key=order)) or 'pins no version')
        print('No known consumer pins', ', '.join(a[1:]))
    elif a[:1] == ['build'] and len(a) == 3:
        # The Pages artifact is OUT/<folder>, served at <origin><folder>.
        print('Site bytes', site(env, read, a[2], common.read_json(a[1])), 'in', Path(a[2])/SITE['folder'])
    elif a[:1] == ['look'] and len(a) == 2:
        look(env, read, common.read_json(a[1]))
        print('The plan still holds.')
    elif a[:1] == ['check'] and len(a) == 2:
        p = common.read_json(a[1])
        inventories = {}
        for v in p['served']:
            with tempfile.TemporaryDirectory(dir=env.get('RUNNER_TEMP') or None) as tmp:
                inventories[v] = fetched_inventory(read, v, tmp)[0]
        wrong = check(expectations(p, inventories))
        require(not wrong, 'Pages does not serve the deploy after 15 minutes: '
                + ', '.join(f'{u} ({s})' for u, s in list(wrong.items())[:10]))
        print('Pages serves every row of every hosted version, and removed versions are gone.')
    elif a[:1] == ['sources'] and len(a) == 2:
        try:
            live = live_status()
        except ValueError as error:
            print('Could not read the live status.json:', error)
            live = None
        print(json.dumps(weekly(read, a[1], live), indent=1))
    else:
        sys.exit(__doc__)
