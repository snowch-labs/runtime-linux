# SPDX-License-Identifier: MIT
"""Check from link maps that the static tools hold no GCC code but its two start-up objects.

GCC-RUNTIME-NOTICE.txt says that the only GCC files linked into the shipped
tcc and session are crtbeginS.o and crtendS.o, and that no member of
libgcc.a or libgcc_eh.a is. build.sh relinks both tools with a link map
(ld -Map), checks that the results are the shipped bytes, and runs this on
the maps. A build that links in any other GCC file, any member of a GCC
archive, or any other file under /usr/ fails, so the notice stays true.

Usage: python3 -I -B linkcheck.py GCC_DIR MAP...
  GCC_DIR  GCC's library folder: the folder of `gcc -print-libgcc-file-name`
Prints a JSON report. Fails closed.
"""
import json
import posixpath
import re
import sys

START = ('crtbeginS.o', 'crtendS.o')
SEARCHED = ('libgcc.a', 'libgcc_eh.a')
MEMBERS = 'Archive member included to satisfy reference by file (symbol)'
MAP = 'Linker script and memory map'
# Headers that may follow the archive member section in a GNU ld map. Any
# other line at the start of a row there fails, so a new layout is noticed.
AFTER = ('Merging program properties', 'Discarded input sections', 'Memory Configuration',
         'Allocating common symbols', 'As-needed library included', 'Linker script and memory map')
MEMBER = re.compile(r'(\S+?)\(([^()\s]+)\)(?:\s|$)')


def require(condition, message):
    if not condition:
        raise ValueError(message)


def parse(text):
    """The input files (LOAD lines) and archive members (archive, member) of a link map."""
    lines = text.splitlines()
    require('Memory Configuration' in lines and MAP in lines, 'Not a link map')
    members = []
    if MEMBERS in lines:
        for line in lines[lines.index(MEMBERS) + 1:]:
            if line in AFTER:
                break
            if line and not line[0].isspace():
                found = MEMBER.match(line)
                require(found, 'Unexpected line in the archive member section: ' + line)
                members.append((found[1], found[2]))
    loads = [line[5:] for line in lines[lines.index(MAP) + 1:] if line.startswith('LOAD ')]
    require(loads, 'No input files in the link map')
    return loads, members


def inside(path, folder):
    path = posixpath.normpath(path)
    return path.startswith(folder + '/')


def check(text, gcc):
    """What one map links from GCC. Fails on anything the notice does not name."""
    gcc = posixpath.normpath(gcc)
    require(posixpath.isabs(gcc) and gcc != '/', 'GCC_DIR must be an absolute folder')
    loads, members = parse(text)
    linked = []
    for path in loads:
        name = posixpath.basename(path)
        if inside(path, gcc):
            require(name in START + SEARCHED and posixpath.dirname(posixpath.normpath(path)) == gcc,
                    'Links GCC file ' + path + ', which GCC-RUNTIME-NOTICE.txt does not name')
            linked.append(name)
        else:
            require(not inside(path, '/usr'), 'Links system file ' + path)
    for name in START:
        require(linked.count(name) == 1, 'Does not link ' + name + ' once, as GCC-RUNTIME-NOTICE.txt says')
    for archive, member in members:
        require(not inside(archive, gcc), f'Uses {member} from GCC archive {archive}')
        require(not inside(archive, '/usr'), f'Uses {member} from system archive {archive}')
    return {'gcc_objects': [name for name in linked if name in START],
            'gcc_archives_searched': sorted(set(name for name in linked if name in SEARCHED)),
            'gcc_archive_members': 0, 'archive_members': len(members), 'inputs': len(loads)}


def main(args):
    require(len(args) >= 2, 'Usage: linkcheck.py GCC_DIR MAP...')
    report = {}
    for name in args[1:]:
        with open(name, encoding='utf-8', errors='replace') as handle:
            report[posixpath.basename(name)] = check(handle.read(), args[0])
    print(json.dumps(report, indent=1, sort_keys=True))


if __name__ == '__main__':
    main(sys.argv[1:])
