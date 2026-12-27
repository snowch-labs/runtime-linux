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

The library of the simulated GPU, an add-on beside Linux, holds small pieces of
GCC 12.2.0-14+deb12u1 and glibc 2.36-9+deb12u15, the versions on the C
development disk. Their source is in `complete-corresponding-source.tar.gz` too:
the files `gcc-12_*` and `glibc_*` in `licences/c-dev/sources/`.

## How the C development disk is made

`tools/base/disk.py` in `runtime-linux-source.tar.gz`, on the same release
page, makes this version's disk from the RC.4 disk. It takes the files off that
disk, puts in the two expat libraries of Debian's package and a text file that
says where the source is, and writes the disk again with the same tool and
settings.

## Put in a library of your own

The disk is served in numbered blocks, and three files hold their checksums:
`c-dev.json`, `profiles.mjs` and `profile-data.mjs`. You need Linux with Python 3
and squashfs-tools 4.6.1. Unpack the offline archive of the release and, in the
same folder, `runtime-linux-source.tar.gz`. Below, RUNTIME is the version folder,
such as `runtime-linux/v0.2.0-rc.5`, and SOURCE the unpacked source folder.

```sh
cat $(ls RUNTIME/c-dev/*.bin | sort -V) > disk.img
unsquashfs -no-xattrs -d root disk.img
# Now replace the library under root/.
python3 SOURCE/tools/base/disk.py RUNTIME root
```

The last command writes the disk, its blocks and all three files again. The saved
snapshot belongs to the old disk, so it also takes out the row in
`profile-data.mjs` that names the snapshot, and Linux boots without it. Serve the
folder that holds `runtime-linux/` with a web server of your own on 127.0.0.1.
`preview.py` of the archive refuses changed files. If the browser kept files of
this version from the same address, clear that site's data first.
`tools/capture/README.md` in the source says how to make a new snapshot.
