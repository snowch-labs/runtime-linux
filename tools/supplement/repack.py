"""Create a reproducible TinyCC source tar without the unused DECUS test."""
from pathlib import Path
import sys
import tarfile

excluded = {'tests/tests2/46_grep.c', 'tests/tests2/46_grep.expect'}
with tarfile.open(Path(sys.argv[1]), 'r:bz2') as original, tarfile.open(
        Path(sys.argv[2]), 'w:bz2', format=tarfile.GNU_FORMAT) as filtered:
    for item in original:
        if item.name in excluded:
            excluded.remove(item.name)
            continue
        if not (item.isfile() or item.isdir()):
            raise ValueError(item.name)
        filtered.addfile(item, original.extractfile(item) if item.isfile() else None)
if excluded:
    raise ValueError(excluded)
