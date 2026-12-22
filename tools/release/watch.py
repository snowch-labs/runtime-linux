# SPDX-License-Identifier: MIT
"""Act on the weekly hosting check (contract sections 4 and 6).

The check runs weekly. While its issue is open, it runs hourly. The issue
stays open while the site shows a suspension that no pull request has
recorded. On a
definite failure of a hosted version, it asks Pages for a removal-only
deploy at once. On transient failures of a hosted version that last 24
hours, counted from when the issue was opened, it does the same. A
failure of a version that is not hosted, such as a missing source file,
only opens or updates the issue: the owner follows the incident procedure.
It never deletes a release file.

Commands:
  gate     decide whether this hourly run checks: on dispatch, while the issue is open, or when no check
           has given a result since the last weekly time
  report VERDICT  open, update or close the issue, and dispatch the removal-only deploy when needed
"""
import datetime
import json
import os
import sys

import common
from common import require
import hosting
import pipeline

TITLE = 'Hosting check failed'
# Wednesday 10:00 UTC. weekly.yml is due at minute 23 of every hour. GitHub starts
# scheduled runs late, or leaves one out, so the time of a run decides nothing by itself.
WEEKDAY, HOUR = 2, 10
RESULT = 'verdict'  # the artifact of a check that gave a result
TRANSIENT_LIMIT = datetime.timedelta(hours=24)
PAGES = 'pages.yml'
LIMIT = 60000


def now():
    return datetime.datetime.now(datetime.timezone.utc)


def parse_time(value):
    return datetime.datetime.fromisoformat(value.replace('Z', '+00:00'))


def open_issue(read):
    """The open issue this check opened, or None."""
    rows = read('issues?state=open&creator=' + pipeline.BOT.replace('[bot]', '%5Bbot%5D') + '&per_page=100')
    found = [r for r in rows if r['title'] == TITLE and 'pull_request' not in r]
    require(len(found) <= 1, 'More than one open hosting issue. Close all but the oldest.')
    return found[0] if found else None


def last_result(read):
    """When the last check on main gave a result, or None when none is known."""
    rows = read(f'actions/artifacts?name={RESULT}&per_page=100')['artifacts']
    # A fork's pull request can make a file of any name, and its branch can be called main too.
    ours = {'head_branch': 'main', 'repository_id': int(pipeline.REPOSITORY_ID),
            'head_repository_id': int(pipeline.REPOSITORY_ID)}
    times = [parse_time(r['created_at']) for r in rows
             if r['name'] == RESULT and ours.items() <= (r.get('workflow_run') or {}).items()]
    return max(times, default=None)


def due(at):
    """The latest weekly time that is not after at."""
    slot = at.replace(hour=HOUR, minute=0, second=0, microsecond=0) - datetime.timedelta(days=(at.weekday() - WEEKDAY) % 7)
    return slot if slot <= at else slot - datetime.timedelta(days=7)


def gate(event, issue, last, at):
    """last: when the last check gave a result."""
    if event == 'workflow_dispatch' or issue is not None:
        return True
    return last is None or last < due(at)


def failing(verdict):
    return {v: r for v, r in verdict.items() if r['definite'] or r['transient']}


def unrecorded(verdict):
    """Versions that the site shows as suspended, while no pull request has recorded it."""
    return [v for v, r in verdict.items() if r.get('unrecorded')]


def decide(verdict, issue, at):
    """Return (action, versions to suspend). action: none, open, comment or close."""
    bad = failing(verdict)
    if not bad and unrecorded(verdict):
        # Down already. The issue waits for the pull request, without a comment each hour.
        return ('none' if issue else 'open'), []
    if not bad:
        return ('close' if issue else 'none'), []
    since = parse_time(issue['created_at']) if issue else at
    suspend = sorted((v for v, r in bad.items() if r['hosted']
                      and (r['definite'] or at - since >= TRANSIENT_LIMIT)), key=hosting.order)
    return ('comment' if issue else 'open'), suspend


def text(verdict, suspend, run_url):
    lines = [f'The hosting check in {run_url} found problems.', '']
    for v, r in failing(verdict).items():
        lines.append(f"### {v} ({'hosted' if r['hosted'] else 'not hosted'})")
        lines += [f'- Definite: {x}' for x in r['definite'][:20]]
        lines += [f'- Transient: {x}' for x in r['transient'][:20]]
        extra = len(r['definite']) + len(r['transient']) - min(20, len(r['definite'])) - min(20, len(r['transient']))
        if extra > 0:
            lines.append(f'- {extra} more in the run log')
        lines.append('')
    for v in unrecorded(verdict):
        lines.append(f'{v} is suspended on the site. Record it in release/suspended.json by pull request. '
                     'This issue stays open until then.')
    if suspend:
        lines.append('Asked Pages for a removal-only deploy of ' + ', '.join(suspend) + '. Source files stay on '
                     'their releases. Record the suspension in release/suspended.json by pull request.')
    lines.append('Follow the incident procedure in the licence compliance document. '
                 'The check runs hourly while this issue is open.')
    body = '\n'.join(lines)
    return body if len(body) <= LIMIT else body[:LIMIT] + '\n\n(cut short)'


def report(verdict, env, read=None, write=None):
    read = read or (lambda p: pipeline.api(p))
    write = write or pipeline.api
    issue = open_issue(read)
    action, suspend = decide(verdict, issue, now())
    run_url = f"https://github.com/{pipeline.REPO}/actions/runs/{env['GITHUB_RUN_ID']}"
    if action == 'open':
        write('issues', 'POST', dict(title=TITLE, body=text(verdict, suspend, run_url)))
    elif action == 'comment':
        write(f"issues/{issue['number']}/comments", 'POST', dict(body=text(verdict, suspend, run_url)))
    elif action == 'close':
        write(f"issues/{issue['number']}/comments", 'POST',
              dict(body=f'The hosting check in {run_url} passed. Closing. The weekly schedule resumes.'))
        write(f"issues/{issue['number']}", 'PATCH', dict(state='closed', state_reason='completed'))
    if suspend:
        write(f'actions/workflows/{PAGES}/dispatches', 'POST', dict(ref='main', inputs=dict(suspend=' '.join(suspend))))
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
        read = (lambda p: pipeline.api(p))
        run = gate(env['GITHUB_EVENT_NAME'], open_issue(read), last_result(read), now())
        pipeline.emit(env, dict(run=str(run).lower()))
        print('Run the check:', run)
    elif a[:1] == ['report'] and len(a) == 2:
        verdict = common.read_json(a[1]) if os.path.isfile(a[1]) else missing()
        report(verdict, env)
    else:
        sys.exit(__doc__)
