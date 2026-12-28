#!/usr/bin/env python3
"""Build only the source paths and pinned downloads declared in distribution.json."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from urllib.parse import urlparse, unquote

MAC = Path(__file__).resolve().parents[1]
REPO = MAC.parents[1]
sys.path.insert(0, str(REPO / 'tools/licence-audit'))
from mac_distribution import is_mach_o  # noqa: E402

MANIFEST = json.loads((MAC / 'distribution.json').read_text())
# #826: the app's own npm, from the same Node.js release as its node, so Settings → Printers can install printer
# software on a Mac without Node.js. Run by the node beside it: no PATH, shebang or Node.js install needed.
NPM_LAUNCHER = '''#!/bin/sh
# npm from the same Node.js release as the node beside it, run by that node (Scan to Make, #826). Its own real path
# first, so a symlink to it elsewhere still finds that node.
self=$0
while [ -L "$self" ]; do
  link=$(/usr/bin/readlink "$self")
  case $link in /*) self=$link ;; *) case $self in */*) self=${self%/*}/$link ;; *) self=$link ;; esac ;; esac
done
case $self in */*) bin=${self%/*} ;; *) bin=. ;; esac
exec "$bin/node" "$bin/../lib/node_modules/npm/bin/npm-cli.js" "$@"
'''


def run(*args, **kwargs):
    subprocess.run([str(a) for a in args], check=True, **kwargs)


def download(component, directory):
    target = directory / unquote(Path(urlparse(component['downloadUrl']).path).name)
    run('curl', '--fail', '--location', '--retry', '3', component['downloadUrl'], '-o', target)
    if hashlib.sha256(target.read_bytes()).hexdigest() != component['sha256']:
        raise ValueError('Downloaded artifact checksum mismatch: ' + component['name'])
    return target


def slim_binaries(payload):
    """Drop what no Mac that runs the app can use: Intel code (macOS 27 needs Apple silicon) and local symbols, which
    only a debugger reads. Exported symbols stay, so libraries still link. Each file is signed again, because Apple
    silicon runs no binary whose signature doesn't match; sign-runtime.py puts the app's own signature on it later."""
    before = after = 0
    for path in sorted(payload.rglob('*')):
        if path.is_symlink() or not path.is_file() or not is_mach_o(path):
            continue
        before += path.stat().st_size
        architectures = subprocess.run(['lipo', '-archs', path], check=True, capture_output=True, text=True).stdout.split()
        if 'arm64' not in architectures:
            raise ValueError(f'{path.relative_to(payload)} has no Apple silicon code: {architectures}')
        if len(architectures) > 1:
            thin = path.with_name(path.name + '.arm64')
            run('lipo', '-thin', 'arm64', path, '-output', thin)
            shutil.copymode(path, thin)
            thin.replace(path)
        run('strip', '-x', path, stderr=subprocess.DEVNULL)  # it warns that the signature is replaced: the next line does
        run('codesign', '--force', '--sign', '-', path, stderr=subprocess.DEVNULL)
        after += path.stat().st_size
    print(f'Runtime binaries: {before / 1e6:.0f} MB to {after / 1e6:.0f} MB')


with tempfile.TemporaryDirectory() as temporary:
    work = Path(temporary).resolve()  # npm must not see /var vs /private/var aliases
    payload = work / 'Payload'
    for name, subdirectory in [('Node.js', 'node'), ('CPython standalone', 'python')]:
        component = next(c for c in MANIFEST['components'] if c['name'] == name)
        archive = download(component, work)
        destination = payload / subdirectory
        destination.mkdir(parents=True)
        run('tar', '-xzf', archive, '--strip-components=1', '-C', destination)
    source = payload / 'source'
    source.mkdir()
    archive = os.environ.get('SOURCE_ARCHIVE')
    if not archive:
        archive = str(work / 'source.tar')
        run('git', '-C', REPO, 'archive', '--output=' + archive, 'HEAD', *MANIFEST['sourcePaths'])
    # Also filter supplied archives: they may contain a full companion install.
    # A removed/forbidden worker never re-enters the app through SOURCE_ARCHIVE.
    run('tar', '-xf', archive, '-C', source, *MANIFEST['sourcePaths'])
    for helper in MANIFEST['firstPartyExecutables']:
        package = source / helper['sourcePath']
        run('swift', 'build', '-c', 'release', '--package-path', package, '--product', helper['name'])
        destination = payload / helper['path']
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(package / '.build/release' / helper['name'], destination)
        shutil.rmtree(package / '.build')
    env = dict(os.environ, PATH=str(payload / 'node/bin') + ':' + os.environ['PATH'])
    for package in MANIFEST['npmPackages']:
        run('npm', 'ci', '--ignore-scripts', '--prefix', source / package, env=env)
    run('npm', 'run', 'build', '--prefix', source / 'services/companion', env=env)
    # One set of shared files instead of about 600, then without the code it replaces (services/companion/scripts).
    bundler = [payload / 'node/bin/node', source / 'services/companion/scripts/bundle.mjs']
    run(*bundler)
    for package in MANIFEST['npmPackages']:
        run('npm', 'prune', '--omit=dev', '--ignore-scripts', '--prefix', source / package, env=env)
    run(*bundler, '--slim')
    python = payload / 'python/bin/python3'
    for component in MANIFEST['components']:
        if 'pythonPackage' in component:
            wheel = download(component, work)
            run(python, '-m', 'pip', 'install', '--no-deps', '--no-index', wheel)
    # Build tools, headers and docs are not runtime dependencies. Remove their vendored closures, except npm, which
    # installs and updates printer software (#826): kept unmodified from the checksum-verified Node.js archive.
    shutil.rmtree(payload / 'node/lib/node_modules/corepack')
    for extra in ['node/include', 'node/share']:
        path = payload / extra
        if path.exists():
            shutil.rmtree(path)
    for name in ['npm', 'npx', 'corepack']:
        (payload / 'node/bin' / name).unlink(missing_ok=True)
    node_component = next(c for c in MANIFEST['components'] if c['name'] == 'Node.js')
    npm_version = json.loads((payload / 'node/lib/node_modules/npm/package.json').read_text())['version']
    if npm_version != node_component['npmVersion']:
        raise ValueError(f"The Node.js archive's npm is {npm_version}, not the pinned {node_component['npmVersion']}")
    launcher = payload / 'node/bin/npm'
    launcher.write_text(NPM_LAUNCHER)
    launcher.chmod(0o755)
    # It runs with nothing on PATH, the way a Mac without Node.js runs it.
    answered = subprocess.run([launcher, '--version'], check=True, capture_output=True, text=True,
                              env={'PATH': '', 'HOME': str(work)}).stdout.strip()
    if answered != npm_version:
        raise ValueError(f'The bundled npm answered {answered!r}, not {npm_version}')
    # Strip build metadata and first-party test suites from the bundled source tree (never touch node_modules).
    for tsbuild in source.rglob('*.tsbuildinfo'):
        tsbuild.unlink()
    for test_dir in sorted(source.rglob('tests'), reverse=True):
        if test_dir.is_dir() and not test_dir.is_symlink() and 'node_modules' not in test_dir.parts:
            shutil.rmtree(test_dir)
    site = payload / 'python/lib/python3.12/site-packages'
    for path in site.glob('pip*'):
        if path.is_dir(): shutil.rmtree(path)
        else: path.unlink()
    # Prune unused Python stdlib, headers, docs, and Tcl/Tk (matching tools/linux-host/prepare-python.py,
    # while retaining python/lib/python3.12/LICENSE.txt and libpython*.dylib which macOS python3 links).
    python_root = payload / 'python'
    for pattern in [
        'bin/pip*', 'bin/idle3*', 'bin/pydoc3*', 'bin/2to3*', 'bin/python3*-config',
        'include', 'share', 'lib/pkgconfig',
        'lib/libtcl*', 'lib/libtk*', 'lib/tcl*', 'lib/tk*', 'lib/itcl*', 'lib/thread*', 'lib/tdbc*',
        'lib/python3.12/ensurepip', 'lib/python3.12/test', 'lib/python3.12/idlelib',
        'lib/python3.12/tkinter', 'lib/python3.12/turtledemo', 'lib/python3.12/turtle.py',
        'lib/python3.12/lib2to3', 'lib/python3.12/pydoc_data', 'lib/python3.12/config-3.12-*',
        'lib/python3.12/lib-dynload/_tkinter.*', 'lib/python3.12/lib-dynload/_test*',
        'lib/python3.12/lib-dynload/_ctypes_test.*', 'lib/python3.12/lib-dynload/xxlimited*',
        'lib/python3.12/lib-dynload/xxsubtype*',
    ]:
        for path in python_root.glob(pattern):
            if path.is_dir() and not path.is_symlink():
                shutil.rmtree(path)
            else:
                path.unlink(missing_ok=True)
    slim_binaries(payload)
    # Plain bytecode level only (-o 0): the companion never runs Python with -O or -OO.
    run(python, '-m', 'compileall', '-q', '--invalidation-mode', 'unchecked-hash',
        '-o', '0', '-s', payload, payload / 'python/lib', source / 'tools')
    # Bind readiness to the actual supplied source archive and pinned runtime
    # manifest, including when SOURCE_ARCHIVE differs from this checkout's HEAD.
    identity = hashlib.sha256(Path(archive).read_bytes())
    identity.update(json.dumps(MANIFEST, sort_keys=True).encode())
    (payload / 'BUILD-ID').write_text('mac-' + identity.hexdigest() + '\n')
    run(source / 'tools/linux-reconstruct/linux-reconstruct', 'check', '--mode', 'qualify',
        env={'HOME': str(work), 'PATH': '/usr/bin:/bin'})
    run(python, REPO / 'tools/licence-audit/mac_distribution.py', '--repo-root', REPO, '--payload', payload)
    run(python, REPO / 'scripts/package_size_limits.py', 'mac-payload', payload)
    if (MAC / 'Payload').exists(): shutil.rmtree(MAC / 'Payload')
    shutil.move(str(payload), MAC / 'Payload')
