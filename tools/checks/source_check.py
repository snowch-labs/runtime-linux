"""Screen the tracked source tree before CI reads file contents."""
from pathlib import Path
import re
import subprocess

ROOT = Path(__file__).resolve().parents[2]
EXCLUDED = {
    "cuda-interface", "cuda-math.h", "builtin_types.h", "device_types.h",
    "driver_types.h", "vector_types.h", "driver_api.cc", "libcuda", "libcuda.so",
}
BINARY = {".pyc", ".wasm", ".bin", ".cpio", ".sqfs", ".deb", ".tar", ".jar", ".rom"}
CREDENTIAL = re.compile(
    rb"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|gh[pousr]_[A-Za-z0-9]{35,}"
    rb"|(?i:claude[.]ai/code/session_|claude[-]session:|chatgpt[.]com/share/)"
    rb"|github_pat_[a-zA-Z0-9_]{60,}|AKIA[A-Z0-9]{16}|sk-[A-Za-z0-9_-]{36,}"
)


def screen(root, paths):
    files = []
    for name in paths:
        path = root / name
        if (EXCLUDED.intersection(Path(name.lower()).parts) or path.suffix.lower() in BINARY
                or path.is_symlink() or not path.is_file()):
            raise ValueError(f"Excluded source path or generated file: {name!r}")
        files.append(path)
    for path in files:
        data = path.read_bytes()
        if b"\0" in data or CREDENTIAL.search(data):
            raise ValueError(f"Possible binary or credential, or private session link: {path.relative_to(root)!r}")


if __name__ == "__main__":
    paths = subprocess.check_output(["git", "ls-files", "-z"], cwd=ROOT).decode().split("\0")
    screen(ROOT, filter(None, paths))
    print("Tracked source tree passed filename, binary and credential screening.")
