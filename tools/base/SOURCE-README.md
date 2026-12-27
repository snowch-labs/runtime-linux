# Base source of runtime-linux

This archive is the source of the Linux guest that runtime-linux ships: the
kernel, the boot archive, the guest packages on both disks, the emulator and
the firmware.

- `complete-corresponding-source.tar.gz` is the base source of the RC.4
  guest, byte for byte as earlier versions carried it. Unpack it in an empty
  folder of its own. Its `BUILD.txt` files say how each part is built, and
  how to replace a library.
- `expat/` is the source of the one package that is newer than that:
  Debian's `expat` 2.5.0-1+deb12u6, a security update. It is on the C
  development disk as `libexpat1`, for GDB and Python. Unpack it with
  `dpkg-source -x expat_2.5.0-1+deb12u6.dsc`, and build it on Debian 12 with
  `dpkg-buildpackage -b -uc -us`.

`complete-corresponding-source.tar.gz` also holds the source of
2.5.0-1+deb12u5, the older expat of earlier versions. This version does not
ship that one.

## How the C development disk is made

`tools/base/disk.py` in `runtime-linux-source.tar.gz`, on the same release
page, makes this version's disk from the RC.4 disk. It takes the files off that
disk, puts in the two expat libraries of Debian's package and a text file that
says where the source is, and writes the disk again with the same tool and
settings. The disk is served in numbered blocks. To put in a library of your
own, join the files `c-dev/0.bin`, `c-dev/1.bin` and so on in the order of their
numbers, unpack the result with `unsquashfs`, replace the file, and write the
disk again as `write_image` in that file does. Then cut it into blocks and write
the new checksums, as `write_blocks` does.
