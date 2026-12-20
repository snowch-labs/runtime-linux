from pathlib import Path
import tempfile
import unittest

from source_check import screen


class ScreenTests(unittest.TestCase):
    def test_excluded_paths_before_content(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "example"
            path.write_bytes(b"\0")
            for name in ("a/cuda-interface/sample", "BUILTIN_TYPES.H", "a/v86.wasm"):
                with self.assertRaisesRegex(ValueError, "Excluded"):
                    screen(path.parent, ["example", name])

    def test_private_session_metadata(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "example.patch"
            for marker in ("Claude-" + "Session: ", "https://claude.ai/code/" + "session_example",
                           "https://chatgpt.com/" + "share/example"):
                path.write_text(marker)
                with self.assertRaisesRegex(ValueError, "private session link"):
                    screen(path.parent, ["example.patch"])

    def test_generated_and_sensitive_content(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "example"
            path.write_text("ordinary source")
            screen(path.parent, ["example"])
            for data in (b"\0", b"-----BEGIN " + b"OPENSSH PRIVATE KEY-----", b"ghp_" + b"a" * 36):
                path.write_bytes(data)
                with self.assertRaisesRegex(ValueError, "Possible binary or credential"):
                    screen(path.parent, ["example"])
