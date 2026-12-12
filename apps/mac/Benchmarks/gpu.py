"""Matched real Metal renders with synthetic files only. Run via scripts/lane.py after build-gpu.sh."""
import argparse
import csv
import hashlib
import json
import math
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import time
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

from mesh import scan

STAGES = ["stage", "parts", "scan", "together"]
EXTRA_STAGES = ["touching", "lifetime"]


def grid(side, x=0, y=0):
    v = [(i * .5 + x, j * .5 + y, 8 * math.sin((i + 2*x)/21) * math.cos((j + 2*y)/25))
         for i in range(side+1) for j in range(side+1)]
    tri = []
    for i in range(side):
        for j in range(side):
            a = i * (side + 1) + j
            tri.extend(((a, a + side + 1, a + 1), (a + 1, a + side + 1, a + side + 2)))
    return v, tri


def stl(path, vertices, triangles):
    with path.open("wb") as out:
        out.write(struct.pack("<80xI", len(triangles)))
        for a, b, c in triangles:
            out.write(struct.pack("<12x9f2x", *vertices[a], *vertices[b], *vertices[c]))


def authored(folder, binary):
    """Exercise exactly the nonzero normals written by the production scan export."""
    path = folder / "authored.stl"
    env = {**os.environ, "CFFIXED_USER_HOME": str(folder / "home"), "HOME": str(folder / "home")}
    (folder / "home").mkdir(exist_ok=True)
    subprocess.run([binary.parent / "helper/release/mac-reconstruct", "stl", folder / "scan.usda", path],
                   stdout=subprocess.DEVNULL, check=True, env=env, timeout=30)
    data = path.read_bytes()
    count = struct.unpack_from("<I", data, 80)[0]
    assert count == 204800 and len(data) == 84 + 50 * count
    directed = bytearray(data)
    for i in range(count):
        normal = struct.unpack_from("<3f", data, 84 + 50 * i)
        assert abs(sum(n * n for n in normal) - 1) < 0.0001
        # Deliberately disagree with winding. Recomputing these normals changes the picture.
        direction = (0, 1, 0) if i % 2 else (0, 0, -1)
        struct.pack_into("<3f", directed, 84 + 50 * i, *direction)
    (folder / "directed.stl").write_bytes(directed)
    # Simulate the exporter's zero normal on collapsed faces before, among and after valid ones.
    collapsed = bytearray(data)
    for i in (0, count // 2, count - 1):
        at = 84 + 50 * i
        collapsed[at:at + 48] = bytes(12) + data[at + 12:at + 24] * 3
    (folder / "collapsed.stl").write_bytes(collapsed)
    # One scan divided along triangle boundaries, with every original corner retained.
    for i in range(93):
        start, end = i * count // 93, (i + 1) * count // 93
        (folder / f"authored-{i}.stl").write_bytes(
            struct.pack("<80xI", end - start) + data[84 + 50 * start:84 + 50 * end])


def fixtures(folder):
    scan(folder / "scan.usda", 320)
    v, tri = grid(320)
    stl(folder / "large.stl", v, tri)
    for i in range(93):
        stl(folder / f"{i}.stl", *grid(32, i % 12 * 17, i // 12 * 17))
    def start_model(archive):
        archive.writestr("_rels/.rels", '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                         '<Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>')
        archive.writestr("[Content_Types].xml", '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                         '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>')

    with ZipFile(folder / "part.3mf", "w", ZIP_DEFLATED, compresslevel=1) as archive:
        start_model(archive)
        archive.writestr("3D/3dmodel.model", '<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources>'
                         '<basematerials id="9"><base name="red" displaycolor="#FF2000"/><base name="blue" displaycolor="#1050FF"/></basematerials>'
                         '<object id="1" type="model"><mesh><vertices>'
                         + ''.join(f'<vertex x="{x}" y="{y}" z="{z:.5f}"/>' for x, y, z in v)
                         + '</vertices><triangles>'
                         + ''.join(f'<triangle v1="{a}" v2="{b}" v3="{c}" pid="9" p1="{a//6420 % 2}"/>' for a, b, c in tri)
                         + '</triangles></mesh></object></resources><build><item objectid="1"/></build></model>')

    # The production extension stores each component in a separate model part. Exercise
    # the ordinary package listing, relationships, root model and 32 individual extractions.
    with ZipFile(folder / "components.3mf", "w", ZIP_DEFLATED, compresslevel=1) as archive:
        start_model(archive)
        header = ('<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" '
                  'xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06"><resources>')
        entries = []
        for i in range(32):
            path = f"3D/tile-{i}.model"
            x, y = i % 8 * 17, i // 8 * 17
            entries.append(f'<component objectid="1" p:path="/{path}" transform="1 0 0 0 1 0 0 0 1 {x} {y} 0"/>')
            points, faces = grid(32, x, y)
            archive.writestr(path, header + '<object id="1" type="model"><mesh><vertices>'
                             + ''.join(f'<vertex x="{a-x}" y="{b-y}" z="{c:.5f}"/>' for a, b, c in points)
                             + '</vertices><triangles>'
                             + ''.join(f'<triangle v1="{a}" v2="{b}" v3="{c}"/>' for a, b, c in faces)
                             + '</triangles></mesh></object></resources><build/></model>')
        archive.writestr("3D/3dmodel.model", header + '<object id="2" type="model"><components>'
                         + ''.join(entries) + '</components></object></resources><build><item objectid="2"/></build></model>')


def textured(folder, texture):
    """A self-contained, 64-byte aligned USDZ, no downloads or installed scene assets."""
    n = 160
    points, triangles = grid(n)
    usd = '''#usda 1.0
(
    defaultPrim = "Scan"
    metersPerUnit = 1
    upAxis = "Y"
)
def Xform "Scan" {
    def Material "Paint" {
        token outputs:surface.connect = </Scan/Paint/Finish.outputs:surface>
        def Shader "Finish" {
            uniform token info:id = "UsdPreviewSurface"
            color3f inputs:diffuseColor.connect = </Scan/Paint/Image.outputs:rgb>
            token outputs:surface
        }
        def Shader "Image" {
            uniform token info:id = "UsdUVTexture"
            asset inputs:file = @texture.png@
            float2 inputs:st.connect = </Scan/Paint/UV.outputs:result>
            float3 outputs:rgb
        }
        def Shader "UV" {
            uniform token info:id = "UsdPrimvarReader_float2"
            string inputs:varname = "st"
            float2 outputs:result
        }
    }
    def Mesh "Surface" (prepend apiSchemas = ["MaterialBindingAPI"]) {
        uniform token subdivisionScheme = "none"
        bool doubleSided = true
        rel material:binding = </Scan/Paint>
'''
    usd += '        point3f[] points = [' + ','.join(f'({x/1000},{z/1000:.6f},{-y/1000})' for x, y, z in points) + ']\n'
    usd += '        int[] faceVertexCounts = [' + ','.join(['3'] * len(triangles)) + ']\n'
    usd += '        int[] faceVertexIndices = [' + ','.join(f'{a},{b},{c}' for a, b, c in triangles) + ']\n'
    usd += '        texCoord2f[] primvars:st = [' + ','.join(f'({x/80},{y/80})' for x, y, _ in points) + '] (interpolation = "vertex")\n    }\n}\n'
    with ZipFile(folder / "scan.usdz", "w") as archive:
        for path, data in [("scan.usda", usd.encode()), ("texture.png", texture.read_bytes())]:
            info = ZipInfo(path)
            pad = -(archive.fp.tell() + 30 + len(path) + 4) % 64
            info.extra = struct.pack("<HH", 0x1986, pad) + bytes(pad)
            archive.writestr(info, data)


def cli(binary, root, job, out, env):
    # The companion launches a fresh helper once per picture. Capture launch and teardown too.
    name = job.removeprefix("cli-")
    png = out / "picture.png"
    command = [binary.parent / "helper/release/mac-reconstruct", "picture", png, "--z-up", "--pixels", "720"]
    if name in ("gallery", "authored-gallery"):
        palette = ["FF8811", "11FFFF", "8822DD", "FFFF33", "3366FF", "22CC66"]
        prefix = "authored-" if name == "authored-gallery" else ""
        for i in range(93):
            command.extend(["--part", root / f"{prefix}{i}.stl", "--part-tint", palette[i % 6]])
    else:
        model = {"3mf": "part.3mf", "components": "components.3mf", "stl": "large.stl",
                 "authored": "authored.stl", "authored-directions": "directed.stl",
                 "authored-degenerate": "collapsed.stl"}[name]
        command.extend(["--model", root / model])
    start = time.monotonic()
    with subprocess.Popen(command, env=env, stdout=subprocess.DEVNULL) as child:
        _, status, usage = os.wait4(child.pid, 0)
        elapsed = 1000 * (time.monotonic() - start)
        child.returncode = os.waitstatus_to_exitcode(status)
        assert child.returncode == 0
    data = png.read_bytes()
    assert data[:8] == b"\x89PNG\r\n\x1a\n" and struct.unpack(">II", data[16:24]) == (720, 720)
    digest = hashlib.sha256(data).hexdigest()
    # Decode after wait4 so the CLI's process timing and memory exclude image validation.
    subprocess.run([binary, root, job, out, "1", "1"], env=env, stdout=subprocess.DEVNULL, check=True, timeout=30)
    row = dict(job=job, phase="process", count=1, device="", wall_ms=elapsed, cpu_ms=(usage.ru_utime + usage.ru_stime) * 1000,
               rss_peak=usage.ru_maxrss, gpu_ms="", metal_bytes="", footprint="", footprint_peak="", fds="")
    return [row], {job: digest}


def measure(binary, root, job, out, frames, iterations=12):
    out.mkdir()
    home = root / "home"
    home.mkdir(exist_ok=True)
    env = {**os.environ, "CFFIXED_USER_HOME": str(home), "HOME": str(home)}
    if job.startswith("cli-"):
        return cli(binary, root, job, out, env)
    run = subprocess.run([binary, root, job, out, str(frames), str(iterations)], env=env,
                         capture_output=True, text=True, timeout=max(180, iterations * 6 + 90))
    if run.returncode:
        raise RuntimeError(f"{binary} {job}: {run.returncode}\n{run.stderr[-2400:]}\n{run.stdout[-1500:]}")
    data = [json.loads(line) for line in run.stdout.splitlines() if line.startswith("{")]
    rows = [row for row in data if "phase" in row]
    images = {row["image"]: row["sha256"] for row in data if "image" in row}
    assert rows, run.stdout
    if job == "thumbnails":
        counts = [row["images"] for row in data if "images" in row]
        assert len(counts) == len(rows) == 2 and counts[0] == 24
        for row, count in zip(rows, counts):
            row["images"] = count
        return rows, images
    assert len(images) == (4 if job in STAGES or job == "touching" else 1), run.stdout
    trace = out / "media.ndjson"
    events = [json.loads(line)["event"] for path in (trace.with_suffix(".ndjson.1"), trace)
              if path.exists() for line in path.read_text().splitlines()]
    if job in STAGES or job in EXTRA_STAGES:
        expected = iterations if job == "lifetime" else iterations + 1
        assert events.count("poster.submitted") == events.count("poster.onComplete") == events.count("poster.readback") == expected
        if job == "lifetime":
            assert events.count("mesh.new") == events.count("poster.renderer-made") == iterations
        else:
            lifetime = next(row for row in data if "entity_alive" in row)
            rows[-1].update(lifetime)
        rows[-1].update(mesh_loads=events.count("mesh.new"), posters=events.count("poster.submitted"),
                        renderers=events.count("poster.renderer-made"))
        print(f'{job}: {events.count("mesh.new")} mesh loads, {events.count("poster.submitted")} posters, '
              f'{events.count("poster.renderer-made")} renderer creations', file=sys.stderr)
    return rows, images


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("before", type=Path)
    parser.add_argument("after", type=Path)
    parser.add_argument("--rounds", type=int, default=5)
    parser.add_argument("--frames", type=int, default=120)
    parser.add_argument("--iterations", type=int, default=12)
    jobs = [*STAGES, *EXTRA_STAGES, "stl", "gallery", "3mf", "overview", "thumbnails",
            "cli-stl", "cli-gallery", "cli-3mf", "cli-components", "cli-authored",
            "cli-authored-gallery", "cli-authored-directions", "cli-authored-degenerate"]
    parser.add_argument("--jobs", nargs="+", choices=jobs, default=jobs)
    args = parser.parse_args()
    if min(args.frames, args.iterations, args.rounds) < 1:
        parser.error("frames, iterations and rounds must be positive")
    writer = None
    with tempfile.TemporaryDirectory(prefix="gpu894-") as tmp:
        root = Path(tmp)
        fixtures(root)
        subprocess.run(["/usr/bin/usdchecker", root / "scan.usda"], stdout=sys.stderr, check=True)
        if "touching" in args.jobs:
            for i in range(93):
                stl(root / f"touch-{i}.stl", *grid(32, i % 12 * 16, i // 12 * 16))
        if any(job.startswith("cli-authored") for job in args.jobs):
            authored(root, args.before)
        if set(args.jobs).intersection({"thumbnails", "scan", "together"}):
            generate = root / "thumbnail"
            measure(args.before, root, "gallery", generate, args.frames)
            textured(root, generate / "picture.png")
            subprocess.run(["/usr/bin/usdchecker", root / "scan.usdz"], stdout=sys.stderr, check=True)
            for i in range(24):
                shutil.copyfile(generate / "picture.png", root / f"image-{i}.png")
        for i in range(args.rounds):
            for job in args.jobs:
                with tempfile.TemporaryDirectory(dir=root) as run:
                    paths = [Path(run) / name for name in ("before", "after")]
                    results = {}
                    for k in (i % 2, 1 - i % 2):
                        results[k] = measure([args.before, args.after][k], root, job, paths[k], args.frames, args.iterations)
                    assert results[0][1].keys() == results[1][1].keys()
                    maximum, exact = 0, True
                    for image, digest in results[0][1].items():
                        delta = 0
                        if digest != results[1][1][image]:
                            exact = False
                            a, b = [(p / f"{image}.rgba").read_bytes() for p in paths]
                            assert len(a) == len(b)
                            delta = max(abs(x - y) for x, y in zip(a, b))
                            maximum = max(maximum, delta)
                        print(f'{job}/{image} {digest[:12]} max channel delta {delta}', file=sys.stderr)
                        if delta > 1:
                            raise ValueError(f"{job}/{image}: changed pixels")
                    for k in (0, 1):
                        for row in results[k][0]:
                            row = dict(run=i+1, revision=paths[k].name, **row)
                            if results[0][1]:
                                row.update(max_channel_delta=maximum, exact=exact)
                            if not writer:
                                fields = ("run revision job phase count device wall_ms cpu_ms gpu_ms metal_bytes footprint "
                                          "footprint_peak rss_peak fds images mesh_loads posters renderers entity_alive "
                                          "mesh_owner_alive max_channel_delta exact")
                                writer = csv.DictWriter(sys.stdout, fieldnames=fields.split(), lineterminator="\n")
                                writer.writeheader()
                            writer.writerow(row)
                    sys.stdout.flush()


if __name__ == "__main__":
    main()
