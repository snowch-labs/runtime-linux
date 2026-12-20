# SPDX-License-Identifier: MIT
"""Serve this offline archive on 127.0.0.1 for a local preview. Python 3.8 or later, no other software.

Run it from anywhere:  python3 -I preview.py [INVENTORY_SHA256]

It reads inventory.json beside it and checks every file the inventory
lists, by size and SHA-256, before it serves anything. With
INVENTORY_SHA256, the SHA-256 shown on the release page, it first checks
inventory.json itself. It then serves only those files, on the loopback
interface only, and refuses requests that name another host or come from
another site. It prints the address to open. Stop it with Ctrl+C.

Written for runtime-linux. The design follows the C Foundry offline
preview: loopback only, inventory checked first, listed files only, and a
folder address serves its index.html.
"""
import hashlib
import html
import http.server
import json
import pathlib
import sys

HERE = pathlib.Path(__file__).resolve().parent
TYPES = {'.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript', '.js': 'text/javascript',
         '.json': 'application/json', '.wasm': 'application/wasm', '.css': 'text/css',
         '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
         '.gz': 'application/gzip', '.tar': 'application/x-tar'}
# Files of the archive that the inventory does not list, served at the root.
LOCAL = ('start.html', 'OFFLINE.md', 'inventory.json', 'SHA256SUMS')


def digest(path):
    h = hashlib.sha256()
    with open(path, 'rb') as stream:
        for chunk in iter(lambda: stream.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def fail(message):
    raise SystemExit('preview.py: ' + message + '. Nothing is served.')


def inside(path):
    real = path.resolve()
    return real == HERE or HERE in real.parents


def load(expected=None):
    """Check the archive against its inventory. Return the address map."""
    inventory = HERE/'inventory.json'
    if expected is not None and digest(inventory) != expected:
        fail('inventory.json does not have the SHA-256 given')
    data = json.loads(inventory.read_bytes())
    sums = ''
    served = {}
    for row in data['files']:
        name = row['path'] if 'path' in row else row['url'].rsplit('/', 1)[1]
        sums += row['sha256'] + '  ' + name + '\n'
        path = HERE/name
        if '..' in name.split('/') or not inside(path) or path.is_symlink() or not path.is_file():
            fail('missing or unsafe file ' + name)
        if path.stat().st_size != row['size'] or digest(path) != row['sha256']:
            fail('file differs from the inventory: ' + name)
        served['/' + name] = (path, row['size'])
    if (HERE/'SHA256SUMS').read_text() != sums:
        fail('SHA256SUMS differs from inventory.json')
    for name in LOCAL:
        path = HERE/name
        if path.is_file() and not path.is_symlink():
            served['/' + name] = (path, path.stat().st_size)
    notices = '/' + data['runtime'] + '/' + data['version'] + '/index.html'
    if notices not in served:
        fail('the inventory has no notices page')
    return data, served, notices


def home(data, served, notices):
    """The root page: what is here, with plain links."""
    e = html.escape
    sources = ''.join(
        '<li><a href="/{0}">{0}</a>, {1:,} bytes, SHA-256 <code>{2}</code></li>'.format(
            e(r['url'].rsplit('/', 1)[1]), r['size'], e(r['sha256']))
        for r in data['files'] if 'url' in r)
    start = '<li><a href="/start.html">Start the runtime</a></li>' if '/start.html' in served else ''
    return ('<!doctype html><html lang="en"><meta charset="utf-8"><title>{0} {1} offline</title>'
            '<h1>{0} {1}, offline copy</h1>'
            '<p><strong>Use trusted code only.</strong> <strong>Keep secrets out of the guest.</strong></p>'
            '<ul>{2}<li><a href="{3}">Notices, licences and source</a></li>'
            '<li><a href="/OFFLINE.md">About this archive</a></li>'
            '<li><a href="/inventory.json">inventory.json</a> and <a href="/SHA256SUMS">SHA256SUMS</a></li></ul>'
            '<h2>Complete corresponding source for exactly this version</h2><ul>{4}</ul></html>'
            ).format(e(data['runtime']), e(data['version']), start, e(notices), sources).encode()


class Handler(http.server.BaseHTTPRequestHandler):
    served = {}
    root = b''
    host = ''

    def log_message(self, *args):
        pass

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        site = self.headers.get('Sec-Fetch-Site')
        if self.headers.get('Host') != self.host or site not in (None, 'same-origin', 'none'):
            return self.send_error(403)
        path = self.path
        if path == '/':
            return self.reply(200, 'text/html; charset=utf-8', self.root)
        found = self.served.get(path)
        if not found and path.endswith('/'):
            found = self.served.get(path + 'index.html')
        if not found:
            if path + '/index.html' in self.served:
                # Add the slash, as Pages does, so relative links resolve inside the folder.
                return self.reply(301, None, b'', location=path + '/')
            return self.send_error(404)
        file, size = found
        if file.stat().st_size != size:
            return self.send_error(500, 'File changed since the check')
        self.reply(200, TYPES.get(file.suffix, 'application/octet-stream'), file, size)

    def reply(self, status, kind, body, size=None, location=None):
        self.send_response(status)
        if kind:
            self.send_header('Content-Type', kind)
        if location:
            self.send_header('Location', location)
        self.send_header('Content-Length', str(len(body) if size is None else size))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Cross-Origin-Resource-Policy', 'same-origin')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('X-Frame-Options', 'SAMEORIGIN')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.end_headers()
        if self.command != 'GET':
            return
        if size is None:
            self.wfile.write(body)
        else:
            with open(body, 'rb') as stream:
                for chunk in iter(lambda: stream.read(1 << 20), b''):
                    self.wfile.write(chunk)


def main(argv):
    if len(argv) > 1 or (argv and len(argv[0]) != 64):
        raise SystemExit(__doc__)
    data, served, notices = load(argv[0] if argv else None)
    Handler.served = served
    Handler.root = home(data, served, notices)
    with http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler) as server:
        Handler.host = '127.0.0.1:' + str(server.server_address[1])
        print('Checked', len(served), 'files. Open http://' + Handler.host + '/', flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == '__main__':
    main(sys.argv[1:])
