# SPDX-License-Identifier: MIT
"""Make release/sets.json from a version folder's c-dev disk. Run by hand, never in CI.

Usage: python3 -B tools/release/sets_from_disk.py VERSION_FOLDER WORK > release/sets.json

VERSION_FOLDER is a released version folder, such as the one in the offline
archive. WORK is an empty folder for the disk images and their files (about
850 MB). It needs unsquashfs (squashfs-tools), readelf (binutils) and the
Python packages PySquashfsImage 0.9.0 and lz4.

The c-dev disk is one squashfs image cut into 256 KiB blocks, each pinned
in c-dev.json. A file's bytes sit in one or more blocks, and a block can
hold parts of many files. This tool finds, for every file of the image, the
blocks its bytes are in, then sorts the blocks into sets:

- core: the blocks of the files that GCC, binutils, make, nano and the C
  headers use, with the ELF libraries they load, block 0 (the superblock)
  and the blocks from the inode table to the end (squashfs metadata). Not
  the LLVM linker plugin. ar, nm and ranlib load every plugin in
  /usr/lib/bfd-plugins, and the LLVM one pulls in libLLVM, which is in the
  clang set. So with core alone they work offline only on a runtime that
  hides that plugin in every session. v0.2.0-rc.1 does not; the runtime
  change that does must ship in the same version as these sets.
- gdb: GDB and the Python 3.11 it starts, with their libraries and data.
- clang: Clang and LLVM 14, with the LLVM linker plugin.
- gcc-extras: the sanitizer, OpenMP and static C libraries, gold, gcov,
  lto-dump and gprofng.
- other: every block in no set above. offline_files.py adds the packs:
  a restore never reads them, only a normal boot.

An add-on set lists every block it needs outside core, so blocks shared by
two add-ons are in both. Its blocks never include core's. The browser check
(offline/check.cjs, stage 5) checks that core alone builds with GCC and
TinyCC, runs make, and makes a static library with ar, ranlib and nm
offline, after a restore and after a normal boot, and that GDB works once
its set is saved. It fails on a runtime that does not hide the plugin.
"""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

CHUNK = 262144
GCC = '/usr/lib/gcc/x86_64-linux-gnu/12'
LIB = '/usr/lib/x86_64-linux-gnu'
LIBDIRS = [LIB, '/lib/x86_64-linux-gnu', '/usr/lib', '/lib', '/usr/lib/llvm-14/lib']
TITLES = {
    'core': 'Linux with GCC, TinyCC, make and nano, and every notice and licence text',
    'gdb': 'GDB and Python 3.11',
    'clang': 'Clang and LLVM 14',
    'gcc-extras': 'GCC extras: sanitizers, OpenMP, static C library, gold, gcov, lto-dump and gprofng',
    'other': 'Everything else on the disk, such as C++ headers and documentation',
}
CORE_ROOTS = [f'/usr/bin/x86_64-linux-gnu-gcc-12', '/usr/bin/x86_64-linux-gnu-cpp-12', GCC + '/cc1',
              GCC + '/collect2', GCC + '/lto-wrapper', GCC + '/liblto_plugin.so', '/usr/bin/make', '/bin/nano',
              '/usr/bin/nano'] + ['/usr/bin/x86_64-linux-gnu-' + t for t in
                                  ('as', 'ld.bfd', 'ar', 'nm', 'objdump', 'size', 'strip', 'readelf')]
CORE_PATHS = ['/usr/include', GCC, '/etc', '/usr/share/nano', LIB + '/ldscripts'] + [
    LIB + '/' + n for n in ('crt1.o', 'crti.o', 'crtn.o', 'Scrt1.o', 'libc.so', 'libc_nonshared.a', 'libm.so',
                            'libm.a', 'libmvec.so', 'libmvec.a', 'libm-2.36.a', 'libpthread.a', 'libdl.a',
                            'librt.a')]
NOT_CORE = ['/usr/include/c++', '/usr/include/clang']
ADDONS = {
    'gdb': (['/usr/bin/gdb', '/usr/bin/python3.11'],
            ['/usr/share/gdb', '/usr/share/source-highlight', '/usr/bin/gdb-add-index', '/usr/bin/gcore',
             '/usr/bin/gdbtui', '/etc/gdb', '/usr/share/gcc/python', '/usr/lib/python3.11', '/usr/lib/python3',
             '/usr/share/python3', '/usr/bin/py3clean', '/usr/bin/py3compile', '/usr/bin/py3versions']),
    'clang': (['/usr/lib/llvm-14/bin/clang', '/usr/lib/llvm-14/lib/LLVMgold.so'],
              ['/usr/lib/llvm-14', '/usr/lib/clang', '/usr/include/clang', LIB + '/libclang-14.so.14.0.6']),
    'gcc-extras': (['/usr/bin/x86_64-linux-gnu-' + t for t in ('lto-dump-12', 'ld.gold', 'dwp', 'gprofng', 'gcov-12',
                                                               'gcov-tool-12', 'gcov-dump-12')]
                   + [LIB + '/' + n for n in ('libasan.so.8.0.0', 'libtsan.so.2.0.0', 'liblsan.so.0.0.0',
                                              'libubsan.so.1.0.0', 'libgomp.so.1.0.0')],
                   [LIB + '/gprofng', LIB + '/libc.a', LIB + '/libtirpc.a']),
}


def ranges(blocks):
    """[0, 1, 2, 5] -> '0-2,5'."""
    out, run = [], None
    for b in sorted(blocks):
        if run and b == run[1] + 1:
            run[1] = b
        else:
            run = [b, b]
            out.append(run)
    return ','.join(f'{a}-{z}' if a != z else str(a) for a, z in out)


def assemble(folder, work):
    """Join the c-dev and base blocks into images, each block checked against c-dev.json."""
    profile = json.loads((folder/'c-dev.json').read_bytes())
    for disk in ('base', 'c-dev'):
        spec = profile[disk]
        with open(work/(disk + '.img'), 'wb') as out:
            for i, pin in enumerate(spec['parts']):
                data = (folder/disk/f'{i}.bin').read_bytes()
                if hashlib.sha256(data).hexdigest() != pin:
                    raise SystemExit(f'{disk}/{i}.bin differs from c-dev.json')
                out.write(data)
        if (work/(disk + '.img')).stat().st_size != spec['size']:
            raise SystemExit(disk + ' has the wrong size')
        subprocess.run(['unsquashfs', '-q', '-n', '-d', str(work/('x-' + disk)), str(work/(disk + '.img'))],
                       check=True, stdout=subprocess.DEVNULL)
    return profile


def main(folder, work):
    import lz4.block
    from PySquashfsImage import SquashFsImage, compressor
    compressor.LZ4Compressor.uncompress = lambda self, src, size, outsize: lz4.block.decompress(
        src, uncompressed_size=outsize or 131072)
    folder, work = Path(folder), Path(work)
    profile = assemble(folder, work)
    if profile['chunk'] != CHUNK:
        raise SystemExit('Unexpected chunk size')
    size = profile['c-dev']['size']
    count = len(profile['c-dev']['parts'])
    image = SquashFsImage.from_file(str(work/'c-dev.img'))
    files = {}
    for f in image:
        if not f.is_file:
            continue
        ino, start, blocks = f.inode, f.inode.start_block, set()
        if ino.blocks:
            for length in image._read_block_list(ino.block_start, ino.block_offset, ino.blocks):
                length &= ~(1 << 24)
                if length:
                    blocks.update(range(start // CHUNK, (start + length - 1) // CHUNK + 1))
                    start += length
        if ino.frag_bytes:
            at, length = image._read_fragment(ino.fragment)
            length &= ~(1 << 24)
            blocks.update(range(at // CHUNK, (at + length - 1) // CHUNK + 1))
        files[f.path] = blocks
    metadata = image._sblk.inode_table_start // CHUNK
    layers = [work/'x-c-dev', work/'x-base']

    def real(p):
        return next((str(r) + p for r in layers if os.path.lexists(str(r) + p)), None)

    def resolve(p):
        for _ in range(40):
            r = real(p)
            if r is None or not os.path.islink(r):
                return p
            t = os.readlink(r)
            p = os.path.normpath(t if t.startswith('/') else os.path.join(os.path.dirname(p), t))
        return p

    def closure(roots):
        seen, todo = set(), [resolve(r) for r in roots]
        while todo:
            p = todo.pop()
            if p in seen:
                continue
            seen.add(p)
            r = real(p)
            if r is None:
                continue
            text = subprocess.run(['readelf', '-dW', r], capture_output=True, text=True).stdout
            for line in text.splitlines():
                if '(NEEDED)' in line:
                    lib = line.split('[')[1].split(']')[0]
                    q = next((resolve(d + '/' + lib) for d in LIBDIRS if real(resolve(d + '/' + lib))), None)
                    if q:
                        todo.append(q)
        return seen

    def under(prefixes):
        return {p for p in files if any(p == x or p.startswith(x.rstrip('/') + '/') for x in prefixes)}

    def blocks_of(paths):
        out = set()
        for p in paths:
            out |= files.get(resolve(p), set())
        return out

    core_files = (closure(CORE_ROOTS) | under(CORE_PATHS)) - under(NOT_CORE)
    core = blocks_of(core_files) | {0} | set(range(metadata, count))
    sets = {'core': core}
    for name, (roots, paths) in ADDONS.items():
        sets[name] = blocks_of(closure(roots) | under(paths)) - core
    sets['other'] = set(range(count)) - set().union(*sets.values())
    data = {
        'about': 'Offline sets of the c-dev disk, by block. Made by tools/release/sets_from_disk.py from the '
                 'disk that c-dev.json pins. core is saved first. Each add-on lists every block it needs '
                 'outside core. tools/release/offline_files.py adds to other the packs, because a restore never '
                 'reads them, and the copies of an add-on\'s source files, and every other file of the '
                 'version folder to core.',
        'disk': 'c-dev',
        'profile': {'path': 'c-dev.json', 'sha256': hashlib.sha256((folder/'c-dev.json').read_bytes()).hexdigest()},
        'blocks': count,
        'sets': {name: {'title': TITLES[name], 'blocks': ranges(b)} for name, b in sets.items()},
    }
    # Sets of files beside the runtime do not come from the disk. Keep those of the present list.
    present = json.loads((Path(__file__).resolve().parents[2]/'release'/'sets.json').read_text())['sets']
    data['sets'].update({name: spec for name, spec in present.items() if 'files' in spec})
    sys.stdout.write(json.dumps(data, indent=1) + '\n')
    for name, b in sets.items():
        print(name, len(b), sum(min(CHUNK, size - i * CHUNK) for i in b), file=sys.stderr)


if __name__ == '__main__':
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    main(*sys.argv[1:])
