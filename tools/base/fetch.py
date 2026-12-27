# SPDX-License-Identifier: MIT
"""Download a public file without credentials and check its size and SHA-256.

Ported from shared's pages/rc4.py (fetch) and platform/release/pipeline.py
(fetch, with the trusted redirects of platform/source-release/publish.py),
at shared commit e1382c1. The changes: Python's urllib replaces curl, a
redirect may only go to a trusted host over HTTPS, and a download is
written beside its target and renamed only once size and digest match.

A wrong size or digest is a definite failure and is never retried. No
answer, a cut-off download or another status is retried a few times, then
fails. Nothing is left at the target path after a failure.

Usage: fetch.py URL SIZE SHA256 PATH
"""
import hashlib
import http.client
import os
from pathlib import Path
import re
import sys
import time
import urllib.parse
import urllib.request

# GitHub answers a release download with one redirect to a signed URL on
# one of its asset hosts (spike test 5). Debian serves the supplement inputs and
# the newer guest package.
HOSTS = frozenset({
    'github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com',
    'deb.debian.org', 'security.debian.org', 'snapshot.debian.org',
})
ATTEMPTS = 3
WAIT = 15
CHUNK = 1024 * 1024
PIN = re.compile(r'[0-9a-f]{64}')


class Refused(OSError):
    """No usable answer. A later attempt may succeed."""


def require(condition, message):
    if not condition:
        raise ValueError(message)


def trusted(url):
    parts = urllib.parse.urlsplit(url)
    return (parts.scheme == 'https' and parts.hostname in HOSTS and parts.port is None
            and parts.username is None and parts.password is None and parts.netloc == parts.hostname)


class TrustedRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not trusted(newurl):
            raise Refused('Refused redirect to ' + urllib.parse.urlsplit(newurl).netloc)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def opener():
    # build_opener adds no credential handlers. Nothing here reads a token.
    return urllib.request.build_opener(TrustedRedirect).open


def digest(stream):
    h = hashlib.sha256()
    for block in iter(lambda: stream.read(CHUNK), b''):
        h.update(block)
    return h.hexdigest()


def check(path, size, pin):
    """Fail unless path is a regular file of exactly size bytes with this SHA-256."""
    require(path.is_file() and not path.is_symlink(), 'Not a regular file: ' + path.name)
    with path.open('rb') as stream:
        require(path.stat().st_size == size and digest(stream) == pin, 'Wrong size or SHA-256: ' + path.name)
    return path


def download(open_url, url, size, pin, part):
    with open_url(url, timeout=120) as response, part.open('xb') as out:
        if response.status != 200:
            raise Refused(f'Unexpected download status {response.status}')
        total, sha = 0, hashlib.sha256()
        while chunk := response.read(CHUNK):
            total += len(chunk)
            require(total <= size, 'Public file is too large: ' + url)
            sha.update(chunk)
            out.write(chunk)
    if total < size:
        raise Refused('Download ended early: ' + url)
    require(sha.hexdigest() == pin, 'Public bytes differ: ' + url)


def fetch(url, size, pin, path, open_url=None, wait=WAIT):
    """Download url to path, or check the file already there, as rc4.py does with its cache."""
    require(trusted(url), 'Untrusted URL ' + url)
    require(isinstance(size, int) and size > 0 and PIN.fullmatch(pin), 'Bad pin for ' + url)
    path = Path(path)
    if path.exists() or path.is_symlink():
        return check(path, size, pin)
    open_url = open_url or opener()
    part = path.with_name(path.name + '.part')
    require(not (part.exists() or part.is_symlink()), 'Remove the earlier partial download ' + part.name)
    for attempt in range(1, ATTEMPTS + 1):
        try:
            download(open_url, url, size, pin, part)
            os.replace(part, path)
            return check(path, size, pin)
        except (OSError, http.client.HTTPException) as error:
            part.unlink(missing_ok=True)
            print(f'Download {attempt} of {url} failed: {error!r}', file=sys.stderr, flush=True)
            if attempt == ATTEMPTS:
                raise
            time.sleep(wait * attempt)
        except BaseException:
            part.unlink(missing_ok=True)
            raise


if __name__ == '__main__':
    if len(sys.argv) != 5:
        raise SystemExit(__doc__.rsplit('Usage: ', 1)[1])
    url, size, pin, path = sys.argv[1:]
    fetch(url, int(size), pin, Path(path))
    print('Verified', size, pin, url, flush=True)
