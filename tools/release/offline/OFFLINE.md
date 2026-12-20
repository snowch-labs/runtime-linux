# {{runtime}} {{version}}, offline archive

This archive holds one version of the browser Linux runtime with
everything that goes with it: every file its Pages site serves, under
`{{prefix}}`, the notices and licence texts, every source file of the
release, `inventory.json`, `SHA256SUMS`, and a small local preview.
Release: {{release}}

Use trusted code only. Keep secrets out of the guest.

## Check it

From this folder:

```sh
sha256sum -c SHA256SUMS
```

Every row must say OK. Compare the SHA-256 of `inventory.json` with the
one on the release page. To check that the release workflow made it:

```sh
gh attestation verify inventory.json --repo {{repository}} \
  --cert-identity https://github.com/{{repository}}/.github/workflows/release.yml@refs/heads/main \
  --source-ref refs/heads/main --deny-self-hosted-runners
```

## Preview it

With Python 3.8 or later:

```sh
python3 -I preview.py
```

It checks every file against `inventory.json` first, then serves the
folder on 127.0.0.1 only and prints the address to open. Pass the
SHA-256 of `inventory.json` from the release page as an argument to
check that file too. The start page restores the snapshot, which works
from any 127.0.0.1 address, or boots normally.

## Source

The source files sit beside this file. They are the same bytes as the
files on the release page:

{{sources}}

`{{prefix}}index.html` is the notices page. It lists each component,
its licences, its notice files and its source files.

## If you pass it on

Anyone who copies or serves these files distributes them and takes on
the duties of their licences. Keep the notices, the licence texts and
the source files with them. This archive is self-contained for that
reason. To report a missing or wrong source file: {{report}}
