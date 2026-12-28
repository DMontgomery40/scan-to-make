#!/usr/bin/env python3
"""Generate synthetic asymmetric .usdz fixtures (binary USDC) with LightUSD."""
import struct
import sys
import zipfile
from pathlib import Path

import lightusd

# Asymmetric box 1 x 2 x 3, outward-facing CCW (right-handed) quads.
BOX_POINTS = [(0, 0, 0), (1, 0, 0), (1, 2, 0), (0, 2, 0),
              (0, 0, 3), (1, 0, 3), (1, 2, 3), (0, 2, 3)]
BOX_FACES = [(0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4),
             (3, 7, 6, 2), (0, 4, 7, 3), (1, 2, 6, 5)]

# Concave L-shaped hexagon in z=0 (area 3), CCW seen from +Z.
CONCAVE = [(0, 0), (2, 0), (2, 1), (1, 1), (1, 2), (0, 2)]
NONPLANAR_QUAD = [(0, 0, 0), (1, 0, 0), (1, 1, 1), (0, 1, 0)]
COLLINEAR_TRI = [(0, 0, 0), (1, 0, 0), (2, 0, 0)]


def write_usdz(out_usdz, entries):
    """Write a 64-byte aligned, uncompressed USDZ zip archive from [(name, bytes), ...]."""
    out_usdz = Path(out_usdz)
    with zipfile.ZipFile(out_usdz, "w", compression=zipfile.ZIP_STORED) as z:
        for name, data in entries:
            info = zipfile.ZipInfo(name)
            info.compress_type = zipfile.ZIP_STORED
            offset = z.fp.tell()
            header_len = 30 + len(name.encode("utf-8"))
            rem = (offset + header_len) % 64
            if rem != 0:
                pad = (64 - rem) % 64
                if pad < 4:
                    pad += 64
                info.extra = struct.pack("<HH", 0x1986, pad - 4) + b"\x00" * (pad - 4)
            z.writestr(info, data)
    return out_usdz


def add_box(stage, path, size=(1, 2, 3), scheme="none"):
    mesh = stage.define_prim(path, "Mesh")
    mesh.set("points", [(x * size[0], y * size[1] / 2.0, z * size[2] / 3.0)
                        for x, y, z in BOX_POINTS], type="point3f[]")
    mesh.set("faceVertexCounts", [4] * 6, type="int[]")
    mesh.set("faceVertexIndices", [i for f in BOX_FACES for i in f], type="int[]")
    if scheme is not None:
        mesh.set("subdivisionScheme", str(scheme), type="token")
    return mesh


def _package(build, out_usdz):
    out_usdz = Path(out_usdz)
    # Use loads('#usda 1.0\n') so metersPerUnit/upAxis stay unauthored unless build() sets them.
    stage = lightusd.loads("#usda 1.0\n")
    build(stage)
    data = stage.export_usdc()
    stage.close()
    return write_usdz(out_usdz, [(out_usdz.stem + ".usdc", data)])


def _units(stage, mpu=0.01, up="Z"):
    stage.meters_per_unit = float(mpu)
    stage.up_axis = str(up)


def build_nested_multi(stage):
    """/A: scale(2,1,1) then rotateZ 90; /A/B: rotateX 90 then translate(10,0,0).
    Expected world bounds of /A/B/Box: min (0,20,0) max (3,22,2).
    /Second: translate(100,0,0), box 1x2x3 -> min (100,0,0) max (101,2,3)."""
    _units(stage)
    a = stage.define_prim("/A", "Xform")
    a.set("xformOp:rotateZ", 90.0, type="float")
    a.set("xformOp:scale", (2.0, 1.0, 1.0), type="float3")
    a.set("xformOpOrder", ["xformOp:rotateZ", "xformOp:scale"], type="token[]", uniform=True)
    b = stage.define_prim("/A/B", "Xform")
    b.set("xformOp:translate", (10.0, 0.0, 0.0), type="double3")
    b.set("xformOp:rotateX", 90.0, type="float")
    b.set("xformOpOrder", ["xformOp:translate", "xformOp:rotateX"], type="token[]", uniform=True)
    add_box(stage, "/A/B/Box")
    s = stage.define_prim("/Second", "Xform")
    s.set("xformOp:translate", (100.0, 0.0, 0.0), type="double3")
    s.set("xformOpOrder", ["xformOp:translate"], type="token[]", uniform=True)
    add_box(stage, "/Second/Box")
    stage.set_default_prim("A")


def build_reflected(stage):
    """/M: scale(-1,1,1). Expected bounds min (-1,0,0) max (0,2,3), cm."""
    _units(stage)
    m = stage.define_prim("/M", "Xform")
    m.set("xformOp:scale", (-1.0, 1.0, 1.0), type="float3")
    m.set("xformOpOrder", ["xformOp:scale"], type="token[]", uniform=True)
    add_box(stage, "/M/Box")
    stage.set_default_prim("M")


def build_no_units(stage):
    """No metersPerUnit/upAxis authored. Box bounds (0,0,0)-(1,2,3)."""
    add_box(stage, "/Box")
    stage.set_default_prim("Box")


def build_subdiv(stage):
    _units(stage)
    add_box(stage, "/Box", scheme="catmullClark")


def build_unauthored_subdiv(stage):
    """subdivisionScheme not authored (USD fallback catmullClark): treated as polygonal."""
    _units(stage)
    add_box(stage, "/Box", scheme=None)


def build_holes(stage):
    """Box + one extra quad marked as a hole (face 6) + one 2-vertex degenerate face (face 7)."""
    _units(stage)
    m = add_box(stage, "/Box")
    m.set("faceVertexCounts", [4] * 7 + [2], type="int[]")
    m.set("faceVertexIndices", [i for f in BOX_FACES for i in f] + [0, 1, 2, 3, 0, 1], type="int[]")
    m.set("holeIndices", [6], type="int[]")


def build_purpose(stage):
    """Default-purpose box; guide/proxy/render-purpose meshes and an inactive mesh far away."""
    _units(stage)
    add_box(stage, "/Box")
    for i, p in enumerate(("guide", "proxy", "render")):
        g = add_box(stage, f"/P_{p}")
        g.set("purpose", p, type="token", uniform=True)
        g.set("xformOp:translate", (1000.0 * (i + 1), 0.0, 0.0), type="double3")
        g.set("xformOpOrder", ["xformOp:translate"], type="token[]", uniform=True)
    off = add_box(stage, "/Inactive")
    off.set("xformOp:translate", (-1000.0, 0.0, 0.0), type="double3")
    off.set("xformOpOrder", ["xformOp:translate"], type="token[]", uniform=True)
    off.set_metadata("active", False)


def build_animated_topology(stage):
    _units(stage)
    m = add_box(stage, "/Box")
    m.set("faceVertexIndices", [i for f in BOX_FACES for i in f], type="int[]", time=1.0)


def build_nan_point(stage):
    _units(stage)
    m = add_box(stage, "/Box")
    pts = list(BOX_POINTS)
    pts[2] = (float("nan"), float("nan"), float("nan"))
    m.set("points", pts, type="point3f[]")


def build_bad_index(stage):
    """4 points, one quad referencing index 99."""
    _units(stage)
    m = stage.define_prim("/Quad", "Mesh")
    m.set("points", [(0.0, 0.0, 0.0), (1.0, 0.0, 0.0), (1.0, 1.0, 0.0), (0.0, 1.0, 0.0)], type="point3f[]")
    m.set("faceVertexCounts", [4], type="int[]")
    m.set("faceVertexIndices", [0, 1, 2, 99], type="int[]")
    m.set("subdivisionScheme", "none", type="token")


def build_zero_mpu(stage):
    _units(stage, mpu=0.0)
    add_box(stage, "/Box")


def build_concave(stage):
    _units(stage)
    m = stage.define_prim("/L", "Mesh")
    m.set("points", [(float(x), float(y), 0.0) for x, y in CONCAVE], type="point3f[]")
    m.set("faceVertexCounts", [6], type="int[]")
    m.set("faceVertexIndices", list(range(6)), type="int[]")
    m.set("subdivisionScheme", "none", type="token")


def _single_face(path, pts):
    def build(stage):
        _units(stage)
        m = stage.define_prim(path, "Mesh")
        m.set("points", [(float(p[0]), float(p[1]), float(p[2])) for p in pts], type="point3f[]")
        m.set("faceVertexCounts", [len(pts)], type="int[]")
        m.set("faceVertexIndices", list(range(len(pts))), type="int[]")
        m.set("subdivisionScheme", "none", type="token")
    return build


def make_two_layer(out_dir):
    """root.usdc references ./mesh.usdc; both binary, both packaged (dependency bundling)."""
    out = Path(out_dir) / "two_layer.usdz"
    ms = lightusd.Stage.create()
    _units(ms)
    add_box(ms, "/Mesh")
    ms.set_default_prim("Mesh")
    mesh_bytes = ms.export_usdc()
    ms.close()

    rs = lightusd.Stage.create()
    _units(rs)
    p = rs.define_prim("/Root")
    p.add_reference("./mesh.usdc")
    p.set("xformOp:translate", (5.0, 0.0, 0.0), type="double3")
    p.set("xformOpOrder", ["xformOp:translate"], type="token[]", uniform=True)
    rs.set_default_prim("Root")
    root_bytes = rs.export_usdc()
    rs.close()
    return write_usdz(out, [("root.usdc", root_bytes), ("mesh.usdc", mesh_bytes)])


def make_external(out_dir):
    """external_ref.usdz references an absolute .usdc outside the package; missing_ref references
    a path that does not exist."""
    ext = Path(out_dir).resolve() / "outside" / "ext.usdc"
    ext.parent.mkdir(parents=True, exist_ok=True)
    st = lightusd.Stage.create()
    add_box(st, "/Ext")
    st.set_default_prim("Ext")
    st.save(str(ext), format="usdc")
    st.close()

    def ref(target):
        def build(stage):
            _units(stage)
            p = stage.define_prim("/Root", "Xform")
            p.add_reference(str(target))
            stage.set_default_prim("Root")
        return build
    return {"external_ref": _package(ref(ext), Path(out_dir) / "external_ref.usdz"),
            "missing_ref": _package(ref(Path(out_dir).resolve() / "nope" / "missing.usdc"),
                                    Path(out_dir) / "missing_ref.usdz")}


FIXTURES = {"nonplanar_quad": _single_face("/Q", NONPLANAR_QUAD),
            "collinear_tri": _single_face("/T", COLLINEAR_TRI), "nan_point": build_nan_point, "bad_index": build_bad_index, "zero_mpu": build_zero_mpu,
            "concave": build_concave,
            "unauthored_subdiv": build_unauthored_subdiv, "holes": build_holes,
            "purpose": build_purpose, "animated_topology": build_animated_topology,
            "nested_multi": build_nested_multi, "reflected": build_reflected,
            "no_units": build_no_units, "subdiv": build_subdiv}


def make_all(out_dir):
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    out = {n: _package(b, out_dir / f"{n}.usdz") for n, b in FIXTURES.items()}
    out.update(make_external(out_dir))
    out["two_layer"] = make_two_layer(out_dir)
    return out


if __name__ == "__main__":
    for name, p in make_all(sys.argv[1] if len(sys.argv) > 1 else "fixtures").items():
        print(name, p)
