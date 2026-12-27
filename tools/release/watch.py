# SPDX-License-Identifier: MIT
"""Act on the weekly hosting check (contract sections 4 and 6).

The check runs weekly. While its issue is open, it runs as often as GitHub
starts it: asked for each hour, seen every 4 to 8 hours. On a
definite failure of a hosted version, it asks Pages for a removal-only
deploy at once. On transient failures of a hosted version that last 24
hours, it does the same. The hours count for each version by itself, from the
first of its failed checks in a row, never from the age of the issue: an
issue can stay open for days for another reason. The issue's body keeps
these times in a last, hidden line. A
failure of a version that is not hosted, such as a missing source file,
only opens or updates the issue: the owner follows the incident procedure.
It never deletes a release file.

A second issue asks for the pull request that records a suspension. It is open
while the site shows one that is not recorded. A third is open while the site
and release/off.json do not switch off the same add-ons. It takes nothing down.

Commands:
  gate     decide whether this run checks: on dispatch, while the issue is open, or when no check
           has been done since the last weekly time. A check is done when its report has ended
  report VERDICT  open, update or close the issue, and dispatch the removal-only deploy when needed
"""
import datetime
import json
import os
import re
import sys
import time

import common
import hosting
import pipeline

TITLE = 'Hosting check failed'
RECORD = 'Record a suspension'
SWITCH = 'An add-on is not switched as off.json says'
# Wednesday 10:00 UTC. weekly.yml is due at minute 23 of every hour. GitHub starts
# scheduled runs late, or leaves one out, so the time of a run decides nothing by itself.
WEEKDAY, HOUR = 2, 10
RESULT = 'verdict'  # the artifact with the result of a check, for its report
DONE = 'checked'    # the artifact of a check whose report has ended too
WAITS = 5, 15, 45   # seconds before each new try when GitHub refuses a read or a write
TRANSIENT_LIMIT = datetime.timedelta(hours=24)
# After a longer pause than this between two checks, nobody knows what was in between. weekly.yml asks for
# a run each hour, but GitHub leaves most of them out: the gaps seen are 4 to 8 hours. So it must be well
# above those, or a version that keeps failing never comes down, and below TRANSIENT_LIMIT.
PAUSE = datetime.timedelta(hours=12)
PAGES = 'pages.yml'
LIMIT = 60000
SINCE = re.compile(r'\n*<!-- failing since: (.*) -->\s*\Z')


def now():
    return datetime.datetime.now(datetime.timezone.utc)


def parse_time(value):
    return datetime.datetime.fromisoformat(value.replace('Z', '+00:00'))


def again(call):
    """The same call, tried again when it fails. A write that did arrive can then be there twice, which does no harm."""
    def tried(*args):
        for wait in WAITS:
            try:
                return call(*args)
            except Exception as error:
                print(f'::warning::Trying again in {wait} seconds: {error}')
                time.sleep(wait)
        return call(*args)
    return tried


def open_issues(read, title=TITLE):
    """The open issues with this title that the check opened, the oldest first.

    The check goes on with the oldest. A second one, for example one that somebody opened again, must
    not stop it. When all is well, all of them close.
    """
    rows = read('issues?state=open&creator=' + pipeline.BOT.replace('[bot]', '%5Bbot%5D') + '&per_page=100')
    found = [r for r in rows if r['title'] == title and 'pull_request' not in r]
    if len(found) > 1:
        print(f'::warning::More than one open issue called {title}. Close all but the oldest.')
    return sorted(found, key=lambda r: r['number'])


def last_done(read):
    """When the last check on main was done, or None when none is known."""
    rows = read(f'actions/artifacts?name={DONE}&per_page=100')['artifacts']
    # A fork's pull request can make a file of any name, and its branch can be called main too.
    ours = {'head_branch': 'main', 'repository_id': int(pipeline.REPOSITORY_ID),
            'head_repository_id': int(pipeline.REPOSITORY_ID)}
    times = [parse_time(r['created_at']) for r in rows
             if r['name'] == DONE and ours.items() <= (r.get('workflow_run') or {}).items()]
    return max(times, default=None)


def due(at):
    """The latest weekly time that is not after at."""
    slot = at.replace(hour=HOUR, minute=0, second=0, microsecond=0) - datetime.timedelta(days=(at.weekday() - WEEKDAY) % 7)
    return slot if slot <= at else slot - datetime.timedelta(days=7)


def gate(event, issues, last, at):
    """last: when the last check was done."""
    if event == 'workflow_dispatch' or issues:
        return True
    return last is None or last < due(at)


def failing(verdict):
    return {v: r for v, r in verdict.items() if r['definite'] or r['transient']}


def unrecorded(verdict):
    """Versions that the site shows as suspended and no pull request has recorded. None when the site did not say."""
    if any(r.get('unrecorded') is None for r in verdict.values()):
        return None
    return [v for v, r in verdict.items() if r['unrecorded']]


def switched(verdict):
    """Where the site and off.json do not switch off the same add-ons. None when the site did not say."""
    if any(r.get('switched') is None for r in verdict.values()):
        return None
    return [f'{v}, {line}' for v, r in verdict.items() for line in r['switched']]


def failing_since(verdict, issue, at):
    """Hosted versions that fail now, and since when: {version: time}.

    The times come from the hidden line in the issue's body. A version that passed has none there.
    A line that is missing or cannot be read counts as from now: that can only make the wait longer.
    A check that could not read the live status.json does not know what is hosted. It keeps the times
    that are there and adds none. After a pause in the checks the hours start again.
    """
    found = SINCE.search((issue or {}).get('body') or '')
    try:
        old = {v: parse_time(t) for v, t in json.loads(found[1]).items()} if found else {}
        recent = at - old.pop('checked', at - 2 * PAUSE) <= PAUSE
        past = {v: min(t, at) for v, t in old.items()} if recent else {}
    except (TypeError, ValueError, AttributeError):
        past = {}
    return {v: past.get(v, at) for v, r in failing(verdict).items()
            if r['hosted'] or (r.get('unrecorded') is None and v in past)}


def with_since(body, since, at):
    """The body with these times, and the time of this check, as its last, hidden line."""
    times = json.dumps({v: t.isoformat(timespec='seconds') for v, t in {**since, 'checked': at}.items()}, sort_keys=True)
    return SINCE.sub('', body) + f'\n\n<!-- failing since: {times} -->'


def decide(verdict, issue, at):
    """Return (action, versions to suspend). action: none, open, comment or close."""
    bad = failing(verdict)
    if not bad:
        return ('close' if issue else 'none'), []
    since = failing_since(verdict, issue, at)
    suspend = sorted((v for v in since if bad[v]['hosted']
                      and (bad[v]['definite'] or at - since[v] >= TRANSIENT_LIMIT)), key=hosting.order)
    return ('comment' if issue else 'open'), suspend


def decide_other(left, issues):
    """What to do with the issue for what is left to do, None when unknown: none, open or close."""
    if left is None or bool(left) == bool(issues):
        return 'none'
    return 'open' if left else 'close'


def text(verdict, suspend, run_url, failed=False):
    lines = [f'The hosting check in {run_url} found problems.', '']
    for v, r in failing(verdict).items():
        lines.append(f"### {v} ({'hosted' if r['hosted'] else 'not hosted'})")
        lines += [f'- Definite: {x}' for x in r['definite'][:20]]
        lines += [f'- Transient: {x}' for x in r['transient'][:20]]
        extra = len(r['definite']) + len(r['transient']) - min(20, len(r['definite'])) - min(20, len(r['transient']))
        if extra > 0:
            lines.append(f'- {extra} more in the run log')
        lines.append('')
    if suspend and failed:
        lines.append('**Perhaps still served.** The request to take down ' + ', '.join(suspend) + ' failed. The next '
                     'check asks again. To do it now, run the workflow Pages by hand with these versions.')
    elif suspend:
        lines.append('Asked Pages for a removal-only deploy of ' + ', '.join(suspend) + '. Source files stay on '
                     'their releases. Record the suspension in release/suspended.json by pull request.')
    lines.append('Follow the incident procedure in the licence compliance document. '
                 'The check runs every few hours while this issue is open.')
    body = '\n'.join(lines)
    return body if len(body) <= LIMIT else body[:LIMIT] + '\n\n(cut short)'


def record_text(verdict, run_url):
    return ('\n'.join(f'- {v}' for v in unrecorded(verdict)) + f'\n\nThe site shows this as suspended, and '
            f'release/suspended.json does not ({run_url}). Record it there by pull request. Until then every deploy '
            'leaves it out.\n\nThe first check after that closes this issue. The check runs weekly, and you can start it by hand.')


def switch_text(verdict, run_url):
    return ('\n'.join('- ' + line for line in switched(verdict)) + f'\n\nThe site and release/off.json on main differ '
            f'({run_url}). No deploy came for the last change of that file. Run the Release workflow run of the newest '
            'commit on main again. Pages then deploys what main says. If a deploy was under way during this check, '
            'there is nothing to do.\n\nThe first check after that closes this issue. The check runs weekly, and you '
            'can start it by hand.')


def close(write, issues, words):
    """Close them all, each without the hidden line: somebody may open it again by hand. The comment
    comes last, so that a refused comment cannot leave the old times there."""
    for issue in issues:
        write(f"issues/{issue['number']}", 'PATCH', dict(state='closed', state_reason='completed',
                                                         body=SINCE.sub('', issue.get('body') or '')))
        write(f"issues/{issue['number']}/comments", 'POST', dict(body=words))


def report(verdict, env, read=None, write=None):
    read, write = again(read or pipeline.api), again(write or pipeline.api)
    # Without the issue nobody knows how long a version has failed. A definite failure needs no such time.
    issues, unread = [], None
    try:
        issues = open_issues(read)
    except Exception as error:
        unread = error
    issue = issues[0] if issues else None
    at = now()
    action, suspend = decide(verdict, issue, at)
    since = failing_since(verdict, issue, at)
    run_url = f"https://github.com/{pipeline.REPO}/actions/runs/{env['GITHUB_RUN_ID']}"
    # The takedown comes first: nothing below may stop or delay it. When asking fails, the issue must
    # still say what is wrong, and then the run fails.
    failed = None
    if suspend:
        try:
            write(f'actions/workflows/{PAGES}/dispatches', 'POST', dict(ref='main', inputs=dict(suspend=' '.join(suspend))))
        except Exception as error:
            failed = error
    if unread:
        # Perhaps there is an issue already, so do not open another.
        raise failed or unread
    body = text(verdict, suspend, run_url, failed is not None)
    if action == 'open':
        write('issues', 'POST', dict(title=TITLE, body=with_since(body, since, at)))
    elif action == 'comment':
        write(f"issues/{issue['number']}", 'PATCH', dict(body=with_since(issue.get('body') or '', since, at)))
        write(f"issues/{issue['number']}/comments", 'POST', dict(body=body))
    elif action == 'close':
        close(write, issues, f'The hosting check in {run_url} passed. Closed. The weekly schedule resumes.')
    if failed:
        raise failed
    for title, left, words, done in (
            (RECORD, unrecorded(verdict), record_text, 'every suspension recorded'),
            (SWITCH, switched(verdict), switch_text, 'the add-ons switched as release/off.json says')):
        issues = open_issues(read, title)
        other = decide_other(left, issues)
        if other == 'open':
            write('issues', 'POST', dict(title=title, body=words(verdict, run_url)))
        elif other == 'close':
            close(write, issues, f'The hosting check in {run_url} found {done}. Closed.')
    print('Issue action', action, '. Suspend', suspend or 'nothing')
    return action, suspend


def missing():
    """No verdict at all, for example when the check job failed: a transient failure of every hosted version."""
    hosted, suspended, _, _ = hosting.read_state()
    return {v: dict(hosted=True, definite=[], transient=['The check job did not finish'])
            for v in hosted if v not in suspended}


if __name__ == '__main__':
    a = sys.argv[1:]
    env = os.environ
    if a == ['gate']:
        read = again(pipeline.api)
        run = gate(env['GITHUB_EVENT_NAME'], open_issues(read), last_done(read), now())
        pipeline.emit(env, dict(run=str(run).lower()))
        print('Run the check:', run)
    elif a[:1] == ['report'] and len(a) == 2:
        verdict = common.read_json(a[1]) if os.path.isfile(a[1]) else missing()
        report(verdict, env)
    else:
        sys.exit(__doc__)
