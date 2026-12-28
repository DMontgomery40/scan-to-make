"""Metric USDZ export: explicit metres, Y-up, right-handed, polygonal.

The stage authors metersPerUnit=1.0 and upAxis=Y and every mesh authors
subdivisionScheme=none (an unauthored scheme means catmullClark in OpenUSD,
which downstream metric tooling rightly refuses). Faces are emitted
counter-clockwise when viewed from outside (USD right-handed winding);
the caller guarantees outward orientation via signed volume. The file is
reopened and checked before the caller may publish it.
"""
import math
from pathlib import Path

from usd_xform import world_transform

_lightusd = None


def _load_lightusd():
    global _lightusd
    if _lightusd is None:
        try:
            import lightusd as _lu
        except ImportError as e:
            raise RuntimeError(
                "USD runtime unavailable (pip install lightusd): " + str(e)) from e
        _lightusd = _lu
    return _lightusd


def _load_stage(lu, path):
    # LightUSD refuses files over 512 MB by default; a large textured scan can be bigger.
    return lu.load(str(path), composed=True, max_memory=max(512 * 1024 * 1024, Path(path).stat().st_size * 4))


def check_runtime():
    """Verify the USD runtime imports the exact modules export/qualify load."""
    lu = _load_lightusd()
    _ = (lu.Stage, lu.AssetResolver, lu.load)
    return f"lightusd {getattr(lu, '__version__', 'unknown')} (Stage,AssetResolver,load importable)"


def _authored_header_keys(stage):
    for rp in list(stage.root_prims):
        stage.remove_prim(rp.path)
    text = stage.export_usda()
    i = text.find("(")
    if i < 0:
        return set()
    i += 1
    n = len(text)
    keys = set()
    depth = 0
    line_start = True
    while i < n:
        ch = text[i]
        if ch == '"':
            if text[i:i + 3] == '"""':
                end = text.find('"""', i + 3)
                i = n if end < 0 else end + 3
            else:
                i += 1
                while i < n:
                    if text[i] == "\\":
                        i += 2
                        continue
                    if text[i] == '"':
                        i += 1
                        break
                    i += 1
            line_start = False
            continue
        if ch == "@":
            end = text.find("@", i + 1)
            i = n if end < 0 else end + 1
            line_start = False
            continue
        if ch == "#":
            end = text.find("\n", i)
            i = n if end < 0 else end + 1
            line_start = True
            continue
        if ch in "{[":
            depth += 1
            line_start = False
            i += 1
            continue
        if ch in "}]":
            depth = max(0, depth - 1)
            line_start = False
            i += 1
            continue
        if ch == ")" and depth == 0:
            break
        if ch == "\n":
            line_start = True
            i += 1
            continue
        if ch in " \t\r":
            i += 1
            continue
        if depth == 0 and line_start and (ch.isalpha() or ch == "_"):
            j = i + 1
            while j < n and (text[j].isalnum() or text[j] in "_:"):
                j += 1
            k = j
            while k < n and text[k] in " \t":
                k += 1
            if k < n and text[k] == "=":
                keys.add(text[i:j])
            i = j
            line_start = False
            continue
        line_start = False
        i += 1
    return keys


def export_usdz(mesh, usdc_path, usdz_path):
    """Write mesh (already in metres) to usdc_path, package as usdz_path,
    then validate the package by reopening it. Raises on any mismatch."""
    lu = _load_lightusd()
    usdc_path, usdz_path = Path(usdc_path), Path(usdz_path)
    lo = [min(v[i] for v in mesh.vertices) for i in range(3)]
    hi = [max(v[i] for v in mesh.vertices) for i in range(3)]
    stage = lu.Stage.create()
    stage.meters_per_unit = 1.0
    stage.up_axis = "Y"
    stage.define_prim("/Scan", "Xform")
    stage.set_default_prim("Scan")
    prim = stage.define_prim("/Scan/Mesh", "Mesh")
    prim.set("points", [tuple(float(c) for c in v) for v in mesh.vertices], type="point3f[]")
    prim.set("faceVertexCounts", [3] * len(mesh.faces), type="int[]")
    prim.set("faceVertexIndices", [int(i) for face in mesh.faces for i in face], type="int[]")
    prim.set("subdivisionScheme", "none", type="token")
    prim.set("extent", [tuple(float(c) for c in lo), tuple(float(c) for c in hi)], type="float3[]")
    stage.save(str(usdc_path), format="usdc")
    stage.save_usdz(str(usdz_path))
    stage.close()
    validate_usdz(usdz_path, expect_vertices=len(mesh.vertices),
                  expect_faces=len(mesh.faces))


def read_usdz_mesh(usdz_path):
    """All mesh prims of a USD/USDZ merged into one mesh in world (stage)
    coordinates: points composed through each prim's local-to-world
    transform exactly once, faces triangulated as fans. Units are whatever
    the source stage used; callers must not assume metres. Raises on
    non-finite or missing geometry. Returns (vertices, faces).
    """
    lu = _load_lightusd()
    try:
        stage = _load_stage(lu, usdz_path)
    except Exception as e:
        raise RuntimeError("input USDZ does not open: " + str(e)) from e
    vertices, faces = [], []
    try:
        for prim in stage.traverse():
            if prim.type_name != "Mesh":
                continue
            points = prim.attribute("points").get() if "points" in prim.attributes and prim.attribute("points").has_authored_default else None
            counts = prim.attribute("faceVertexCounts").get() if "faceVertexCounts" in prim.attributes and prim.attribute("faceVertexCounts").has_authored_default else None
            indices = prim.attribute("faceVertexIndices").get() if "faceVertexIndices" in prim.attributes and prim.attribute("faceVertexIndices").has_authored_default else None
            if points is None or counts is None or indices is None:
                raise RuntimeError("input USDZ mesh is missing geometry attributes")
            m = world_transform(prim)
            m00, m01, m02, m03 = m[0]
            m10, m11, m12, m13 = m[1]
            m20, m21, m22, m23 = m[2]
            m30, m31, m32, m33 = m[3]
            is_affine = (m03 == 0.0 and m13 == 0.0 and m23 == 0.0 and m33 == 1.0)
            base = len(vertices)
            for p in points:
                x, y, z = float(p[0]), float(p[1]), float(p[2])
                wx = x * m00 + y * m10 + z * m20 + m30
                wy = x * m01 + y * m11 + z * m21 + m31
                wz = x * m02 + y * m12 + z * m22 + m32
                if not is_affine:
                    ww = x * m03 + y * m13 + z * m23 + m33
                    if ww == 0.0:
                        raise RuntimeError("input USDZ contains non-finite points")
                    wx, wy, wz = wx / ww, wy / ww, wz / ww
                v = (wx, wy, wz)
                if not all(math.isfinite(c) for c in v):
                    raise RuntimeError("input USDZ contains non-finite points")
                vertices.append(v)
            counts_list = memoryview(counts).tolist() if hasattr(counts, "tolist") else list(counts)
            indices_list = memoryview(indices).tolist() if hasattr(indices, "tolist") else list(indices)
            offset = 0
            for count in counts_list:
                face = [base + int(i) for i in indices_list[offset:offset + count]]
                offset += count
                for k in range(1, count - 1):
                    faces.append((face[0], face[k], face[k + 1]))
    finally:
        stage.close()
    if not faces:
        raise RuntimeError("input USDZ contains no mesh faces")
    return vertices, faces


def validate_usdz(usdz_path, expect_vertices=None, expect_faces=None):
    lu = _load_lightusd()
    try:
        stage = _load_stage(lu, usdz_path)
    except Exception as e:
        raise RuntimeError("exported USDZ does not reopen: " + str(e)) from e
    try:
        mpu = stage.meters_per_unit
        up = str(stage.up_axis)
        meshes = [p for p in stage.traverse() if p.type_name == "Mesh"]
        if len(meshes) != 1:
            raise RuntimeError(f"exported USDZ has {len(meshes)} meshes, expected 1")
        prim = meshes[0]
        scheme_attr = prim.attribute("subdivisionScheme") if "subdivisionScheme" in prim.attributes else None
        scheme = str(scheme_attr.get()) if (scheme_attr is not None and scheme_attr.has_authored_default and not scheme_attr.is_default_blocked) else None
        if scheme != "none":
            raise RuntimeError("exported mesh does not author subdivisionScheme=none")
        points = prim.attribute("points").get() if "points" in prim.attributes and prim.attribute("points").has_authored_default else None
        counts = prim.attribute("faceVertexCounts").get() if "faceVertexCounts" in prim.attributes and prim.attribute("faceVertexCounts").has_authored_default else None
        indices = prim.attribute("faceVertexIndices").get() if "faceVertexIndices" in prim.attributes and prim.attribute("faceVertexIndices").has_authored_default else None
        if points is None or counts is None or indices is None:
            raise RuntimeError("exported mesh is missing geometry attributes")
        n_points = len(points)
        counts_list = memoryview(counts).tolist() if hasattr(counts, "tolist") else list(counts)
        indices_list = memoryview(indices).tolist() if hasattr(indices, "tolist") else list(indices)
        if expect_vertices is not None and n_points != expect_vertices:
            raise RuntimeError("exported vertex count changed")
        if expect_faces is not None and len(counts_list) != expect_faces:
            raise RuntimeError("exported face count changed")
        if any(c != 3 for c in counts_list) or len(indices_list) != 3 * len(counts_list):
            raise RuntimeError("exported mesh is not all triangles")
        if any(i < 0 or i >= n_points for i in indices_list):
            raise RuntimeError("exported mesh has out-of-range indices")
        if any(not all(math.isfinite(float(c)) for c in p) for p in points):
            raise RuntimeError("exported mesh has non-finite points")
        orient_attr = prim.attribute("orientation") if "orientation" in prim.attributes else None
        orient = str(orient_attr.get()) if (orient_attr is not None and orient_attr.has_authored_default and not orient_attr.is_default_blocked) else "rightHanded"
        if orient != "rightHanded":
            raise RuntimeError("exported mesh orientation is not rightHanded")
        authored = _authored_header_keys(stage)
        if "metersPerUnit" not in authored or abs(float(mpu) - 1.0) > 1e-12:
            raise RuntimeError("exported USDZ does not author metersPerUnit=1")
        if "upAxis" not in authored or up != "Y":
            raise RuntimeError("exported USDZ does not author upAxis=Y")
        return {"vertices": n_points, "faces": len(counts_list)}
    finally:
        stage.close()
