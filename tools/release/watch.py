# SPDX-License-Identifier: MIT
"""Act on the weekly hosting check (contract sections 4 and 6).

The check runs weekly. While its issue is open, it runs hourly. On a
definite failure of a hosted version, it asks Pages for a removal-only
deploy at once. On transient failures of a hosted version that last 24
hours, counted from when the issue was opened, it does the same. A
failure of a version that is not hosted, such as a missing source file,
only opens or updates the issue: the owner follows the incident procedure.
It never deletes a release file.

Commands:
  gate     decide whether this hourly run checks: on dispatch, in the weekly slot, or while the issue is open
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
# Wednesday 10:23 UTC. weekly.yml runs at minute 23 of every hour.
WEEKDAY, HOUR = 2, 10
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


def gate(event, issue, at):
    if event == 'workflow_dispatch' or issue is not None:
        return True
    return at.weekday() == WEEKDAY and at.hour == HOUR


def failing(verdict):
    return {v: r for v, r in verdict.items() if r['definite'] or r['transient']}


def decide(verdict, issue, at):
    """Return (action, versions to suspend). action: none, open, comment or close."""
    bad = failing(verdict)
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
        run = gate(env['GITHUB_EVENT_NAME'], open_issue(lambda p: pipeline.api(p)), now())
        pipeline.emit(env, dict(run=str(run).lower()))
        print('Run the check:', run)
    elif a[:1] == ['report'] and len(a) == 2:
        verdict = common.read_json(a[1]) if os.path.isfile(a[1]) else missing()
        report(verdict, env)
    else:
        sys.exit(__doc__)
