# SPDX-License-Identifier: MIT
import hashlib
import io
from pathlib import Path
import tempfile
import unittest
import urllib.request

import fetch

URL = 'https://github.com/snowch-labs/example/releases/download/t/file.tar'
DATA = b'example release file\n' * 100
PIN = hashlib.sha256(DATA).hexdigest()


class Response(io.BytesIO):
    def __init__(self, data, status=200):
        super().__init__(data)
        self.status = status


def server(*answers):
    calls = []

    def open_url(url, timeout):
        calls.append(url)
        answer = answers[min(len(calls), len(answers)) - 1]
        if isinstance(answer, Exception):
            raise answer
        return Response(answer.getvalue(), answer.status)
    open_url.calls = calls
    return open_url


class Fetch(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.path = self.root/'file.tar'

    def fetch(self, open_url, size=len(DATA), pin=PIN, url=URL):
        return fetch.fetch(url, size, pin, self.path, open_url, wait=0)

    def assertNothingLeft(self):
        self.assertEqual(list(self.root.iterdir()), [])

    def test_matching_download(self):
        self.assertEqual(self.fetch(server(Response(DATA))), self.path)
        self.assertEqual(self.path.read_bytes(), DATA)
        self.assertEqual(list(self.root.iterdir()), [self.path])

    def test_wrong_bytes_fail_at_once(self):
        for data in (DATA[:-1] + b'?', DATA + b'more'):
            open_url = server(Response(data))
            with self.subTest(size=len(data)), self.assertRaisesRegex(ValueError, 'differ|too large'):
                self.fetch(open_url)
            self.assertEqual(len(open_url.calls), 1)
            self.assertNothingLeft()

    def test_short_or_missing_answers_retry_then_fail(self):
        for answer in (Response(DATA[:10]), Response(DATA, status=203), OSError('reset')):
            open_url = server(answer)
            with self.subTest(answer=answer), self.assertRaises(OSError):
                self.fetch(open_url)
            self.assertEqual(len(open_url.calls), fetch.ATTEMPTS)
            self.assertNothingLeft()

    def test_retry_then_success(self):
        open_url = server(OSError('reset'), Response(DATA))
        self.fetch(open_url)
        self.assertEqual(len(open_url.calls), 2)
        self.assertEqual(self.path.read_bytes(), DATA)

    def test_cached_file_is_checked_not_fetched(self):
        self.path.write_bytes(DATA)
        open_url = server(OSError('no network'))
        self.fetch(open_url)
        self.assertEqual(open_url.calls, [])
        self.path.write_bytes(DATA + b'x')
        with self.assertRaisesRegex(ValueError, 'Wrong size'):
            self.fetch(open_url)
        self.path.unlink()
        self.path.symlink_to(self.root/'elsewhere')
        with self.assertRaisesRegex(ValueError, 'Not a regular file'):
            self.fetch(open_url)

    def test_earlier_partial_download_stops(self):
        (self.root/'file.tar.part').write_bytes(b'half')
        with self.assertRaisesRegex(ValueError, 'partial'):
            self.fetch(server(Response(DATA)))

    def test_untrusted_urls_and_bad_pins(self):
        for url in ('http://github.com/a', 'https://example.com/a', 'https://github.com:8443/a',
                    'https://user@github.com/a', 'ftp://github.com/a', 'https://GITHUB.COM.example/a'):
            with self.subTest(url=url), self.assertRaisesRegex(ValueError, 'Untrusted'):
                self.fetch(server(Response(DATA)), url=url)
        for size, pin in ((0, PIN), (-1, PIN), ('1', PIN), (1, PIN.upper()), (1, PIN[:-1])):
            with self.subTest(size=size, pin=pin), self.assertRaisesRegex(ValueError, 'Bad pin'):
                self.fetch(server(Response(DATA)), size=size, pin=pin)

    def test_redirects_only_to_trusted_hosts(self):
        handler = fetch.TrustedRedirect()
        request = urllib.request.Request(URL)
        for target in ('https://release-assets.githubusercontent.com/x?sig=1',
                       'https://objects.githubusercontent.com/x'):
            self.assertIsNotNone(handler.redirect_request(request, None, 302, 'Found', {}, target))
        for target in ('http://release-assets.githubusercontent.com/x', 'https://example.com/x',
                       'https://github.com.example.com/x'):
            with self.subTest(target=target), self.assertRaises(fetch.Refused):
                handler.redirect_request(request, None, 302, 'Found', {}, target)


if __name__ == '__main__':
    unittest.main()
