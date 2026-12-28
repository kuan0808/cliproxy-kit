#!/usr/bin/env python3
"""Build quota-session's client archives, one per platform the proxy library is released for:
dist/quota-session_<goos>_<goarch>.tar.gz, each a folder quota-session/ with bin/quota-session,
setup and a manifest.json naming the version, the platform and each file's SHA-256; the ones for
Windows also hold setup.cmd, which finds Python there. The names carry no version, so
releases/latest/download/ finds them; the manifest and setup say it. The same input gives the
same bytes. Prints each archive's SHA-256 line for checksums.txt.
  python3 scripts/build-client.py <version> [out dir]"""
import gzip
import hashlib
import io
import json
import os
import re
import sys
import tarfile

KIT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PLATFORMS = ('darwin-amd64', 'darwin-arm64', 'linux-amd64', 'linux-arm64', 'windows-amd64', 'windows-arm64')
FILES = {'bin/quota-session': 'scripts/quota-session.py', 'setup': 'scripts/quota-session-setup.py'}
STARTER = {'setup.cmd': 'scripts/quota-session.cmd'}  # Windows: setup installs it as quota-session.cmd too
# The commands the bundle answers: the companion's active ones and its read-only status line.
COMMANDS = ['show', 'watch', 'switch', 'identify', 'prefer', 'cancel-preference', 'statusline']


def build(version, out):
    if not re.match(r'^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$', version):
        sys.exit(f'{version} is not a version such as 0.5.0')
    contents = {}
    for rel, src in {**FILES, **STARTER}.items():
        with open(os.path.join(KIT, src), 'rb') as f:
            # Whatever line ends this checkout has, a starter goes out with those cmd.exe needs.
            contents[rel] = f.read() if rel in FILES else f.read().replace(b'\r\n', b'\n').replace(b'\n', b'\r\n')
    os.makedirs(out, exist_ok=True)
    lines = []
    for plat in PLATFORMS:
        data = {rel: b for rel, b in contents.items() if rel in FILES or plat.startswith('windows-')}
        manifest = {'name': 'quota-session', 'version': version, 'platform': plat, 'python': '3.9',
                    'commands': COMMANDS, 'files': {rel: hashlib.sha256(b).hexdigest() for rel, b in sorted(data.items())}}
        files = {**data, 'manifest.json': (json.dumps(manifest, indent=2) + '\n').encode()}
        raw = io.BytesIO()
        with tarfile.open(fileobj=raw, mode='w', format=tarfile.PAX_FORMAT) as tar:
            top = 'quota-session'
            for d in (top, f'{top}/bin'):
                info = tarfile.TarInfo(d)
                info.type, info.mode, info.mtime = tarfile.DIRTYPE, 0o755, 0
                tar.addfile(info)
            for rel in sorted(files):
                info = tarfile.TarInfo(f'{top}/{rel}')
                info.size, info.mtime = len(files[rel]), 0
                info.mode = 0o755 if rel in data else 0o644
                tar.addfile(info, io.BytesIO(files[rel]))
        name = f"quota-session_{plat.replace('-', '_')}.tar.gz"
        packed = io.BytesIO()
        with gzip.GzipFile(filename='', mode='wb', fileobj=packed, mtime=0) as gz:
            gz.write(raw.getvalue())
        with open(os.path.join(out, name), 'wb') as f:
            f.write(packed.getvalue())
        lines.append(f'{hashlib.sha256(packed.getvalue()).hexdigest()}  {name}')
    print('\n'.join(lines))


if __name__ == '__main__':
    if len(sys.argv) not in (2, 3):
        sys.exit(__doc__.split('\n  ')[-1])
    build(sys.argv[1], sys.argv[2] if len(sys.argv) == 3 else os.path.join(KIT, 'dist'))
