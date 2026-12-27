# SPDX-License-Identifier: MIT
"""Write the versioned notices page, <runtime>/<version>/index.html (contract section 2, "Notices page").

The page is static HTML. It works without scripts, before any boot and
without signing in, and every link is a plain <a href>. It shows the name,
version and tag; what runs, by component; one table row per component with
its files, its licences and notice files and, in the same row, a link to
each of its source files at the exact release-asset URL with size and
SHA-256, under the heading "Complete corresponding source for exactly this
version", with "requires base" beside the supplement; the release page; the
reporting route; and the two warnings. It makes no written offer.

The page replaces the RC.4 index.html, which linked to a source path that
does not exist on a runtime site (contract section 9, gap 9).
"""
import html
from pathlib import PurePosixPath

import common

HEADING = 'Complete corresponding source for exactly this version'
WARNINGS = ('Use trusted code only', 'Keep secrets out of the guest')
REQUIRES = 'requires base'
# A folder with more files than this is listed inside a <details> element.
FOLD = 12

STYLE = '''body{font:16px/1.5 system-ui,sans-serif;margin:0;color:#1b1b1b;background:#fff}
main{max-width:72rem;margin:0 auto;padding:1rem}
table{border-collapse:collapse;width:100%}th,td{border:1px solid #888;padding:.4rem;vertical-align:top;text-align:left}
code{font-size:.85em;overflow-wrap:anywhere}.warn{border:2px solid #8a1c00;padding:.5rem 1rem}
.label{border:1px solid #444;padding:0 .3rem;font-size:.85em;white-space:nowrap}
a{color:#0645ad}a:focus{outline:3px solid #f90}
@media (prefers-color-scheme:dark){body{background:#111;color:#eee}a{color:#8ab4f8}th,td{border-color:#666}}'''


def e(text):
    return html.escape(str(text), quote=True)


def link(href, text):
    return f'<a href="{e(href)}">{e(text)}</a>'


def file_list(names):
    """Names relative to the version folder, grouped by folder. Large folders fold. A copy of a source file is a link."""
    groups = {}
    for name in names:
        groups.setdefault(str(PurePosixPath(name).parent), []).append(name)
    out = []
    for folder, items in groups.items():
        listed = ', '.join(link(n, n) if n.startswith('sources/') else f'<code>{e(n)}</code>' for n in items)
        if len(items) > FOLD:
            out.append(f'<details><summary>{e(folder)}/: {len(items)} files</summary><p>{listed}</p></details>')
        else:
            out.append(f'<p>{listed}</p>')
    return '\n'.join(out)


def link_list(names):
    groups = {}
    for name in names:
        groups.setdefault(str(PurePosixPath(name).parent), []).append(name)
    out = []
    for folder, items in groups.items():
        listed = ', '.join(link(n, n) for n in items)
        if len(items) > FOLD:
            out.append(f'<details><summary>{e(folder)}/: {len(items)} notice files</summary><p>{listed}</p></details>')
        else:
            out.append(f'<p>{listed}</p>')
    return '\n'.join(out)


def source_link(s, v, name, sources, spec):
    size, pin = sources[name]
    label = f' <span class="label">{REQUIRES}</span>' if spec.get('requires') else ''
    return (f'<li>{link(common.download(s, v, name), name)}{label}<br>'
            f'{size:,} bytes, SHA-256 <code>{e(pin)}</code></li>')


def removed_note(s, v, spec):
    """Beside an archive with files taken out, the list of them."""
    if 'removed' not in spec:
        return ''
    return f'<br>Files taken out: {link(common.download(s, v, spec["removed"]), spec["removed"])}'


def page(s, v, commit, rows, texts, policy_sources, sources):
    """Render the notices page.

    rows: components as inventory.components() returns them, with names
    relative to the version folder. texts: licence identifier -> path.
    policy_sources: the sources map of components.json. sources: name ->
    (size, SHA-256) of each source file built for this release.
    """
    common.version(v, s['runtime'])
    require = common.require
    require(common.COMMIT.fullmatch(commit), 'Unexpected commit')
    require(set(sources) == set(policy_sources), 'Source files differ from components.json')
    tag = common.tag(s, v)
    runs = '\n'.join(f'<li><strong>{e(c["name"])}</strong>: {e(c["title"])}</li>' for c in rows)
    body = []
    for c in rows:
        label = f' <span class="label">{REQUIRES}</span>' if c.get('requires_base') else ''
        about = f'<p>{e(c["statement"])}</p>' if c.get('statement') else ''
        holds = (f'<p>Holds: {e(", ".join(c["includes"]))}.</p>' if c.get('includes') else '')
        licences = ', '.join(link(texts[i], i) for i in c['licences'])
        src = '\n'.join(source_link(s, v, n, sources, policy_sources[n]) for n in c['source'])
        body.append(
            f'<tr id="{e(c["name"])}"><th scope="row">{e(c["name"])}{label}<p>{e(c["title"])}</p>{about}{holds}</th>\n'
            f'<td>{file_list(c["files"])}</td>\n'
            f'<td><p>Licences: {licences}</p>\n{link_list(c["notices"])}</td>\n'
            f'<td><ul>{src}</ul></td></tr>')
    files = '\n'.join(
        f'<tr><td>{link(common.download(s, v, n), n)}'
        f'{" <span class=label>" + REQUIRES + "</span>" if policy_sources[n].get("requires") else ""}'
        f'{removed_note(s, v, policy_sources[n])}</td>'
        f'<td>{e(policy_sources[n]["title"])}</td><td>{sources[n][0]:,}</td><td><code>{e(sources[n][1])}</code></td></tr>'
        for n in policy_sources)
    used = sorted({i for c in rows for i in c['licences']})
    licence_list = '\n'.join(f'<li>{link(texts[i], i)}</li>' for i in used)
    return f'''<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{e(s["runtime"])} {e(v)}: notices and source</title>
<style>{STYLE}</style>
</head>
<body>
<main>
<h1>{e(s["runtime"])} {e(v)}</h1>
<p>Notices, licences and source for this version of the browser Linux runtime.</p>
<dl>
<dt>Runtime</dt><dd>{e(s["runtime"])}</dd>
<dt>Version</dt><dd>{e(v)}</dd>
<dt>Tag</dt><dd>{e(tag)}</dd>
<dt>Commit</dt><dd><code>{e(commit)}</code></dd>
</dl>
<div class="warn">
<p><strong>{WARNINGS[0]}.</strong> Linux runs as root inside the guest. It is not a security boundary for hostile code.</p>
<p><strong>{WARNINGS[1]}.</strong> The guest's memory can be saved and shared.</p>
</div>
<p>{link(common.release_page(s, v), "Release page for " + tag)}. It holds every source file below, the offline archive, <code>inventory.json</code> and <code>SHA256SUMS</code>.</p>
<h2>What runs</h2>
<ul>
{runs}
</ul>
<h2 id="source">{HEADING}</h2>
<p>Each row names a component, the files of it that this site serves, its licences and notice files, and its source files. Source files are on the release page and download without signing in. Each link names this exact version. A file marked {REQUIRES} needs the base source as well.</p>
<table>
<thead><tr><th scope="col">Component</th><th scope="col">Files served</th><th scope="col">Licences and notices</th><th scope="col">Source files</th></tr></thead>
<tbody>
{chr(10).join(body)}
</tbody>
</table>
<h2 id="files">Source files on the release</h2>
<table>
<thead><tr><th scope="col">File</th><th scope="col">What it holds</th><th scope="col">Bytes</th><th scope="col">SHA-256</th></tr></thead>
<tbody>
{files}
</tbody>
</table>
<h2 id="licences">Licence texts</h2>
<ul>
{licence_list}
</ul>
<p>{link("terms.html", "All copyright and licence texts in this folder")}.</p>
<h2 id="copies">If you copy these files</h2>
<p>Anyone who serves or passes on copies of these files distributes them and takes on the duties of their licences. Keep these notices, the licence texts and the source files with them. The offline archive on the release page holds all of them.</p>
<h2 id="offline">Saved for offline use</h2>
<p>This page and every notice and licence text it links to are part of this version's saved offline copy, so they open without a connection. When the browser keeps this version's files from visits, without a full save, it keeps this page and every notice and licence text first, each checked, and keeps nothing else until they are all kept. The source links need a connection. The project keeps every source file at the addresses above, on the release page. It removes one only by the owner's recorded decision in an incident, and then publishes a corrected file beside it. The offline archive on the release page holds every source file with this version's files.</p>
<h2 id="report">Report a problem</h2>
<p>If a source file is missing, does not download or does not match its SHA-256, {link(s["report"], "report it")}.</p>
</main>
</body>
</html>
'''
