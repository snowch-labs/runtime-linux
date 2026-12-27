# Source of the simulated GPU in runtime-linux

The folder `gpu/` of this version holds a simulated GPU for C++ programs in
Linux. This page says which source belongs to it, how to build it again and
how to use a changed one.

This project is independent. NVIDIA did not make, approve or support it. "CUDA"
and "NVIDIA" only describe what is taught. The simulator is not a model of any
product, and it says nothing about the speed of one.

## The files

`gpu/libsimulated-gpu.so`, `gpu/gpgpusim.config`, `gpu/gpucc`, `gpu/gpu.h` and
`gpu/gpu-direct.o` are those of runtime-gpu v0.1.0-rc.4, byte for byte. They
were built there, not here. Their notices and licence texts are in
`licences/gpu/`. The frame puts both into `/opt/gpu` in Linux.

| Source file | What it holds |
| --- | --- |
| `gpgpu-sim-c3eeb6d-files-removed.tar.gz` | GPGPU-Sim, with some files taken out |
| `gpgpu-sim-files-removed.txt` | which files those are, and why |
| `zlib-1.3.1-files-removed.tar` | zlib: the files at the top of its archive, which are all that the build uses |
| `zlib-files-removed.txt` | which files were taken out, and why |
| `runtime-gpu-source.tar.gz` | the project's own part: the driver layer, the patches, `gpucc`, `gpu.h`, `gpu-direct.c`, the build scripts and tests. `runtime/generated-linux` in it has the parsers and scanners that Bison and Flex wrote, the linker's map and the versions of Debian's packages |
| `linked-objects.txt` | the objects inside the library. It also lists what is in three other files, which are not in runtime-linux |
| `linux-base-source.tar` | the source of GCC 12.2.0-14+deb12u1 and glibc 2.36-9+deb12u15, of which small pieces are inside the library |

All are on the release page of this version. All but the last are also on the
site, in `sources/gpu/`, beside the files.

For the source of GCC and glibc, unpack `linux-base-source.tar`, then
`complete-corresponding-source.tar.gz` in it. They are the files `gcc-12_*` and
`glibc_*` in `licences/c-dev/sources/`. The notice
`licences/gpu/gcc-and-glibc.txt` names two files. The first,
`gcc-and-glibc-debian-source.tar`, is on the release of runtime-gpu and holds the
same six files. The second, `complete-corresponding-source.tar.gz`, is inside
`linux-base-source.tar` on this release.

## Build it again

You need Linux on x86-64 with Docker, CMake, Node.js, GNU Bison 3.8.2 and Flex
2.6.4, as in Ubuntu 24.04. Docker fetches the compiler, Debian 12's GCC 12.2, as an
image that is pinned by digest. Put the source files into one empty folder. Then:

```sh
tar xf runtime-gpu-source.tar.gz
mkdir runtime-gpu/downloads
mv gpgpu-sim-c3eeb6d-files-removed.tar.gz runtime-gpu/downloads/
mv zlib-1.3.1-files-removed.tar runtime-gpu/downloads/zlib-1.3.1.tar.gz
cd runtime-gpu
# The build asks for zlib's whole archive by its checksum. Name this one instead.
new=$(sha256sum downloads/zlib-1.3.1.tar.gz | cut -d' ' -f1)
sed -i "s/9a93b2b7dfdac77ceba5a558a580e74667dd6fede4585b91eefb60f03b72df23/$new/" runtime/sources.json
runtime/recipes/gpgpu-sim-linux/build.sh "$PWD/build"
```

The files are then in `build/out`, with the same bytes as in `gpu/`. The build
takes a few minutes.

## Use a changed one

Change what you like and build again. To change GPGPU-Sim or zlib, unpack its
archive, change it, pack it again under the same name in `downloads`, and put its
new SHA-256 in `runtime/sources.json`.

- **In Linux:** copy your files over those in `/opt/gpu`. A program that
  `gpucc` built finds the library there when it starts, so it need not be
  built again.
- **In your own copy of the runtime:** put your files into `gpu/`, and their
  size and SHA-256 into `offline-manifest.json`. The frame checks the files
  against that list.

To link the library with other pieces of GCC or glibc, change
`runtime/recipes/gpgpu-sim-linux/build.sh`.
