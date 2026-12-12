"""Compare two mac-reconstruct release binaries on the same generated USD scan."""
import argparse
import hashlib
import json
import math
from pathlib import Path
import os
import subprocess
import tempfile
import time


def scan(path, n):
    def corners(i, j):
        a = i * (n + 1) + j
        return f'{a},{a+n+1},{a+1},{a+1},{a+n+1},{a+n+2}'

    with path.open('w') as out:
        out.write('#usda 1.0\n(\n defaultPrim = "Surface"\n metersPerUnit = 1\n upAxis = "Y"\n)\ndef Mesh "Surface" {\n')
        out.write(' uniform token subdivisionScheme = "none"\n point3f[] points = [')
        out.write(','.join(f'({i*.0005:.6f},{.01*math.sin(i/23)*math.cos(j/29):.6f},{j*.0005:.6f})'
                           for i in range(n+1) for j in range(n+1)))
        out.write(']\n int[] faceVertexCounts = [' + ','.join(['3'] * (2*n*n)) + ']\n')
        out.write(' int[] faceVertexIndices = [')
        out.write(','.join(corners(i, j) for i in range(n) for j in range(n)))
        out.write(']\n}\n')


def measure(binary, root):
    output = root / 'out.stl'
    output.unlink(missing_ok=True)
    start = time.monotonic()
    with subprocess.Popen([binary, 'stl', root/'fixture.usda', output], stdout=subprocess.PIPE) as child:
        _, status, usage = os.wait4(child.pid, 0)
        elapsed = (time.monotonic() - start) * 1000
        child.returncode = os.waitstatus_to_exitcode(status)
        assert child.returncode == 0
        report = json.loads(child.stdout.read())
    data = output.read_bytes()
    assert len(data) == 84 + report['triangles'] * 50
    return dict(wall=elapsed, cpu=(usage.ru_utime + usage.ru_stime) * 1000, peakMiB=usage.ru_maxrss/2**20,
                triangles=report['triangles'], sha256=hashlib.sha256(data).hexdigest())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('before', type=Path)
    parser.add_argument('after', type=Path)
    parser.add_argument('--side', type=int, default=320)
    parser.add_argument('--rounds', type=int, default=5)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='MacMesh-') as folder:
        root = Path(folder)
        scan(root / 'fixture.usda', args.side)
        expected = None
        for cycle in range(args.rounds):
            for case in (['before','after'] if not cycle % 2 else ['after','before']):
                sample = measure(getattr(args,case), root)
                assert sample['triangles'] == 2 * args.side**2
                expected = expected or sample['sha256']
                assert sample['sha256'] == expected, 'output bytes changed'
                print(json.dumps(dict(case=case, **sample)), flush=True)


if __name__ == '__main__':
    main()
