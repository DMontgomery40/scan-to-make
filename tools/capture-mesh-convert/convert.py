#!/usr/bin/env python3
"""Offline USDZ/USD -> OBJ converter (INT-003).

Requires usd-core (pxr). Composes each mesh's local-to-world transform exactly
once, writes native (unrescaled) stage-unit coordinates, and emits a JSON report.
No rescaling, fitting, hole filling, or completeness/fit claims.
"""
import argparse
import hashlib
import json
import math
import zipfile
import sys
from pathlib import Path

try:
    import numpy as _np
except ImportError:
    _np = None

from textures import UnsupportedTexture, base_colour, surface_maps, uv_coordinates, safe_stem

Ar = Gf = Sdf = Usd = UsdGeom = UsdUtils = None  # pxr is imported lazily so a missing install exits 2

TOOL_VERSION = "0.5.0"
SUBDIVISION_POLICY = ("explicit-none-only: per OpenUSD an unauthored subdivisionScheme means catmullClark "
                      "(a subdivision surface, not a polygon mesh); only an explicitly authored 'none' is polygonal. "
                      "Any other scheme exports the control cage and is not metric-qualified")
SKIPPED_PURPOSES = ("guide", "proxy", "render")


def _load_pxr():
    global Ar, Gf, Sdf, Usd, UsdGeom, UsdUtils
    if Usd is None:
        try:
            from pxr import Ar as _a, Gf as _g, Sdf as _s, Usd as _u, UsdGeom as _ug, UsdUtils as _uu
        except ImportError as e:
            raise RuntimeError(f"USD runtime unavailable (pip install usd-core): {e}") from e
        Ar, Gf, Sdf, Usd, UsdGeom, UsdUtils = _a, _g, _s, _u, _ug, _uu


def _finite(*vals):
    return all(math.isfinite(v) for v in vals)


def _layer_bytes(src, ident):
    """Return (relative name, bytes) for a layer/asset identifier inside src, or raise."""
    src_abs = str(src.resolve())
    # Ar (not Sdf.Layer) owns the package-relative path API in pxr 26.x: "/a/x.usdz[mesh.usdc]".
    outer, inner = Ar.SplitPackageRelativePathOuter(ident) if Ar.IsPackageRelativePath(ident) else (ident, "")
    if inner:
        if str(Path(outer).resolve()) != src_abs:
            raise RuntimeError(f"asset boundary: dependency outside package: {ident}")
        with zipfile.ZipFile(src) as z:
            try:
                return inner, z.read(inner)
            except KeyError:
                raise RuntimeError(f"asset boundary: packaged entry missing: {ident}") from None
    if str(Path(ident).resolve()) != src_abs:
        raise RuntimeError(f"asset boundary: dependency outside source: {ident}")
    if zipfile.is_zipfile(src):  # package root layer = first zip entry
        with zipfile.ZipFile(src) as z:
            first = z.infolist()[0].filename
            return first, z.read(first)
    return src.name, src.read_bytes()


def _layer_digest(src, ident):
    """(relative name, sha256, bytes) for a layer or asset inside src, read in 1 MiB pieces: a rebuild's 80 MB
    displacement map is hashed, never held whole in memory (#852, review P1-1)."""
    src_abs = str(src.resolve())
    outer, inner = Ar.SplitPackageRelativePathOuter(ident) if Ar.IsPackageRelativePath(ident) else (ident, "")
    digest, size = hashlib.sha256(), 0
    def read(stream):
        nonlocal size
        for chunk in iter(lambda: stream.read(1 << 20), b""):
            digest.update(chunk); size += len(chunk)
    if inner:
        if str(Path(outer).resolve()) != src_abs:
            raise RuntimeError(f"asset boundary: dependency outside package: {ident}")
        with zipfile.ZipFile(src) as z:
            try:
                with z.open(inner) as stream: read(stream)
            except KeyError:
                raise RuntimeError(f"asset boundary: packaged entry missing: {ident}") from None
        return inner, digest.hexdigest(), size
    if str(Path(ident).resolve()) != src_abs:
        raise RuntimeError(f"asset boundary: dependency outside source: {ident}")
    if zipfile.is_zipfile(src):  # package root layer = first zip entry
        with zipfile.ZipFile(src) as z:
            first = z.infolist()[0].filename
            with z.open(first) as stream: read(stream)
        return first, digest.hexdigest(), size
    with open(src, "rb") as stream: read(stream)
    return src.name, digest.hexdigest(), size


def _file_digest(path):
    """sha256 and size of a file, read in 1 MiB pieces."""
    digest, size = hashlib.sha256(), 0
    with open(path, "rb") as stream:
        for chunk in iter(lambda: stream.read(1 << 20), b""):
            digest.update(chunk); size += len(chunk)
    return digest.hexdigest(), size


def check_asset_boundary(src, stage):
    layers, assets, unresolved = UsdUtils.ComputeAllDependencies(Sdf.AssetPath(str(src)))
    if unresolved:
        raise RuntimeError(f"asset boundary: unresolved dependencies: {sorted(map(str, unresolved))}")
    idents = [l.identifier for l in layers] + [str(a) for a in assets]
    session = stage.GetSessionLayer()
    idents += [l.identifier for l in stage.GetUsedLayers() if l != session and not l.anonymous]
    out = {}
    for ident in idents:
        name, digest, size = _layer_digest(src, ident)
        out[name] = {"identifier": name, "sha256": digest, "bytes": size}
    return [out[k] for k in sorted(out)]


def _newell(pts):
    nx = ny = nz = 0.0
    for i, p in enumerate(pts):
        q = pts[(i + 1) % len(pts)]
        nx += (p[1] - q[1]) * (p[2] + q[2])
        ny += (p[2] - q[2]) * (p[0] + q[0])
        nz += (p[0] - q[0]) * (p[1] + q[1])
    return nx, ny, nz


PLANAR_TOL = 1e-6      # max out-of-plane distance, relative to the face's largest extent
DEGENERATE_TOL = 1e-9  # min |Newell normal| (2x area), relative to extent^2


def face_validity(pts):
    """Return None if the face is a valid planar, non-degenerate polygon, else a reason string.
    Applies to every face size, including triangles."""
    if len(pts) < 3:
        return "fewer than 3 vertices"
    ext = max(max(p[k] for p in pts) - min(p[k] for p in pts) for k in range(3))
    if not (ext > 0 and math.isfinite(ext)):
        return "zero extent"
    nrm = _newell(pts)
    mag = math.sqrt(sum(c * c for c in nrm))
    if mag <= DEGENERATE_TOL * ext * ext:
        return "degenerate (zero area / collinear)"
    nh = [c / mag for c in nrm]
    cen = [sum(p[k] for p in pts) / len(pts) for k in range(3)]
    dev = max(abs(sum((p[k] - cen[k]) * nh[k] for k in range(3))) for p in pts)
    if dev > PLANAR_TOL * ext:
        return f"nonplanar (max out-of-plane {dev:.3g})"
    return None


def _to_int_list(values):
    if not values:
        return []
    try:
        return memoryview(values).tolist()
    except (TypeError, NotImplementedError, ValueError):
        return list(values)


def triangulate(pts, _validated=False):
    """Ear-clip a planar polygon (list of xyz) on its face plane.
    Returns triangles as index triples into pts, preserving winding, or None if the face is
    invalid (see face_validity) or cannot be ear-clipped (e.g. self-intersecting)."""
    if not _validated and face_validity(pts) is not None:
        return None
    n = len(pts)
    nrm = _newell(pts)
    mag = math.sqrt(sum(c * c for c in nrm))
    ax = max(range(3), key=lambda i: abs(nrm[i]))
    u, v = [i for i in range(3) if i != ax]
    # (u, v) is right-handed about +axis for x and z; for y, (x, z) is left-handed.
    sign = (1.0 if nrm[ax] > 0 else -1.0) * (-1.0 if ax == 1 else 1.0)
    p2 = [(p[u], p[v]) for p in pts]

    def cross(a, b, c):
        return ((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) * sign

    eps = 1e-12 * mag
    idx = list(range(n))
    tris = []
    guard = 0
    while len(idx) > 3:
        guard += 1
        if guard > n * n:
            return None
        for k in range(len(idx)):
            i0, i1, i2 = idx[k - 1], idx[k], idx[(k + 1) % len(idx)]
            a, b, c = p2[i0], p2[i1], p2[i2]
            if cross(a, b, c) <= eps:
                continue
            if any(j not in (i0, i1, i2) and cross(a, b, p2[j]) >= 0 and cross(b, c, p2[j]) >= 0
                   and cross(c, a, p2[j]) >= 0 for j in idx):
                continue
            tris.append((i0, i1, i2))
            idx.pop(k)
            break
        else:
            return None
    if cross(p2[idx[0]], p2[idx[1]], p2[idx[2]]) <= eps:
        return None
    tris.append(tuple(idx))
    return tris


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def _has_time_samples(attr):
    return attr and attr.IsValid() and attr.GetNumTimeSamples() > 0


class _GeometryOnly(Exception):
    """Skips a mesh's material and UVs in a geometry-only conversion."""


def convert(src, out_obj, geometry_only=False):
    """`geometry_only` (#852): the same triangles in the same frame, with no material or texture read or written. A Mac
    rebuild is mostly textures (a 200 MB scan holds about 3 MB of mesh); a design engine reads the mesh."""
    _load_pxr()
    src = Path(src)
    out_obj = Path(out_obj)
    if src.resolve() == out_obj.resolve():
        raise RuntimeError("output must not overwrite source")
    src_sha256, src_size = _file_digest(src)
    stage = Usd.Stage.Open(str(src))
    if stage is None:
        raise RuntimeError(f"could not open USD stage: {src}")
    layer_hashes = check_asset_boundary(src, stage)

    units_authored = UsdGeom.StageHasAuthoredMetersPerUnit(stage)
    up_authored = stage.HasAuthoredMetadata("upAxis")
    mpu = UsdGeom.GetStageMetersPerUnit(stage)
    up = UsdGeom.GetStageUpAxis(stage)
    if not (isinstance(mpu, (int, float)) and math.isfinite(mpu) and mpu > 0):
        raise RuntimeError(f"invalid metersPerUnit={mpu!r}: must be positive and finite")
    unsupported = []
    warnings = []
    skipped = []
    meshes = []
    lines = [f"# capture-mesh-convert {TOOL_VERSION} from {src.name}",
             f"# native stage units; metersPerUnit={mpu!r} (authored={units_authored}); upAxis={up} (authored={up_authored})"]
    v_offset = 0
    vt_offset = 0
    materials = []
    artifacts = {}
    stem = safe_stem(out_obj)
    mtl_name = stem + ".mtl"
    t = Usd.TimeCode.Default()

    it = iter(Usd.PrimRange(stage.GetPseudoRoot(), Usd.TraverseInstanceProxies(Usd.PrimAllPrimsPredicate)))
    for prim in it:
        path = str(prim.GetPath())
        if prim.IsPseudoRoot():
            continue
        if prim.IsAbstract() or not prim.IsDefined():
            it.PruneChildren()
            continue
        if not prim.IsActive():
            skipped.append({"prim": path, "reason": "inactive"})
            it.PruneChildren()
            continue
        if prim.IsInstance() or prim.IsInstanceProxy():
            if prim.IsInstance():
                unsupported.append({"feature": "nativeInstancing", "prim": path,
                                    "detail": "instanced prims are not exported"})
            continue
        if prim.IsA(UsdGeom.PointInstancer):
            unsupported.append({"feature": "pointInstancer", "prim": path, "detail": "not exported"})
            continue
        if prim.IsA(UsdGeom.Gprim) and not prim.IsA(UsdGeom.Mesh):
            unsupported.append({"feature": "nonMeshGprim:" + prim.GetTypeName(), "prim": path,
                                "detail": "not exported"})
            continue
        if not prim.IsA(UsdGeom.Mesh):
            continue
        mesh = UsdGeom.Mesh(prim)
        img = UsdGeom.Imageable(prim)
        purpose = str(img.ComputePurpose())
        if purpose in SKIPPED_PURPOSES:
            skipped.append({"prim": path, "reason": f"purpose={purpose}"})
            continue
        if img.ComputeVisibility(t) == UsdGeom.Tokens.invisible:
            skipped.append({"prim": path, "reason": "invisible"})
            continue
        scheme_attr = mesh.GetSubdivisionSchemeAttr()
        scheme_authored = scheme_attr.HasAuthoredValue()
        scheme = scheme_attr.Get(t)
        if scheme != UsdGeom.Tokens.none:
            unsupported.append({"feature": "subdivision", "prim": path,
                                "detail": f"subdivisionScheme={scheme} (authored={scheme_authored}); "
                                          "exported control cage only"})
        for name, attr in (("points", mesh.GetPointsAttr()),
                           ("faceVertexCounts", mesh.GetFaceVertexCountsAttr()),
                           ("faceVertexIndices", mesh.GetFaceVertexIndicesAttr()),
                           ("holeIndices", mesh.GetHoleIndicesAttr()),
                           ("orientation", mesh.GetOrientationAttr()),
                           ("subdivisionScheme", scheme_attr)):
            if _has_time_samples(attr):
                feat = "animatedPoints" if name == "points" else "timeSampledTopology"
                unsupported.append({"feature": feat, "prim": path,
                                    "detail": f"{name} is time-sampled; default time used"})
        anc = prim
        while anc and anc.IsValid() and not anc.IsPseudoRoot():
            xf = UsdGeom.Xformable(anc)
            if xf and xf.TransformMightBeTimeVarying():
                unsupported.append({"feature": "animatedTransform", "prim": str(anc.GetPath()),
                                    "detail": "default time used"})
            anc = anc.GetParent()
        holes = set(mesh.GetHoleIndicesAttr().Get(t) or [])
        if holes:
            unsupported.append({"feature": "holeIndices", "prim": path,
                                "detail": f"{len(holes)} hole face(s) omitted from OBJ"})

        points = mesh.GetPointsAttr().Get(t) or []
        counts = _to_int_list(mesh.GetFaceVertexCountsAttr().Get(t))
        indices = _to_int_list(mesh.GetFaceVertexIndicesAttr().Get(t))
        total_indices = sum(counts)
        if (counts and min(counts) < 0) or total_indices != len(indices):
            raise RuntimeError(f"{path}: invalid topology: faceVertexCounts sum {total_indices} != "
                               f"faceVertexIndices length {len(indices)}")
        n_points = len(points)
        if indices and (min(indices) < 0 or max(indices) >= n_points):
            bad_idx = next(i for i in indices if i < 0 or i >= n_points)
            raise RuntimeError(f"{path}: invalid topology: index {bad_idx} out of range for {n_points} points")
        material = None
        uv_name = "st"
        uvs = None
        try:
            if geometry_only:
                raise _GeometryOnly()
            material = base_colour(prim, src, _layer_bytes)
            if material:
                uv_name = material.get("uvPrimvar", "st")
            uvs = uv_coordinates(prim, uv_name, counts, indices, len(points))
            if material and "png" in material and uvs is None:
                raise RuntimeError(f"{path}: textured mesh missing UV primvar {uv_name}")
            if material and material.get("textureWarnings"):
                warnings.extend(f"{path}: {warning}" for warning in material["textureWarnings"])
                if any(mode == "black" and any(uv[axis] < 0 or uv[axis] > 1 for uv in uvs)
                       for axis,mode in enumerate(material["wrapModes"])):
                    unsupported.append({"feature":"textureWrapping", "prim":path,
                                        "detail":"out-of-range UVs affected by " +
                                                 "; ".join(material["textureWarnings"])})
        except _GeometryOnly:
            material, uvs = None, None
        except UnsupportedTexture as exc:
            unsupported.append({"feature":"baseColour", "prim":path, "detail":str(exc)})
            material, uvs = None, None
        material_name = None
        if material:
            material_name = "material_%d" % len(materials)
            mtl = ["newmtl " + material_name, "Kd " + " ".join(map(str,material["colour"]))]
            if "png" in material:
                png_name = stem + "_basecolor_%d.png" % len(materials)
                artifacts[png_name] = material.pop("png")
                mtl.append("map_Kd -clamp %s %s" % ("on" if material["clamp"] else "off",png_name))
                material["textureOutput"] = png_name
                # The normal and occlusion maps ride on the same UVs. They are files beside the OBJ, listed in the
                # report; the MTL stays base colour only, so every OBJ reader sees what it saw before.
                maps, map_warnings = surface_maps(prim, src, _layer_bytes, uv_name)
                warnings.extend(f"{path}: {warning}" for warning in map_warnings)
                material["surfaceMaps"] = []
                for surface_map in maps:
                    map_name = stem + "_%s_%d.png" % (surface_map["role"], len(materials))
                    artifacts[map_name] = surface_map.pop("png")
                    material["surfaceMaps"].append({**surface_map, "textureOutput": map_name})
            materials.append((mtl, material))
        # Composed exactly once: full local-to-world (includes the prim's own ops).
        m = img.ComputeLocalToWorldTransform(t)
        m00, m01, m02, m03 = m[0][0], m[0][1], m[0][2], m[0][3]
        m10, m11, m12, m13 = m[1][0], m[1][1], m[1][2], m[1][3]
        m20, m21, m22, m23 = m[2][0], m[2][1], m[2][2], m[2][3]
        m30, m31, m32, m33 = m[3][0], m[3][1], m[3][2], m[3][3]
        if not _finite(m00, m01, m02, m03, m10, m11, m12, m13,
                       m20, m21, m22, m23, m30, m31, m32, m33):
            raise RuntimeError(f"{path}: non-finite composed transform")
        det = Gf.Matrix3d(m00, m01, m02, m10, m11, m12, m20, m21, m22).GetDeterminant()
        left = mesh.GetOrientationAttr().Get(t) == UsdGeom.Tokens.leftHanded
        flip = (det < 0) != left
        lines.append(f"o {prim.GetName()}")
        is_affine = (m03 == 0.0 and m13 == 0.0 and m23 == 0.0 and m33 == 1.0)
        isfinite = math.isfinite
        if not n_points:
            world = []
        elif is_affine and _np is not None:
            pts_arr = _np.asarray(points, dtype=_np.float64)
            if not _np.isfinite(pts_arr).all():
                bad_i = int(_np.flatnonzero(~_np.isfinite(pts_arr).all(axis=1))[0])
                bp = pts_arr[bad_i]
                raise RuntimeError(f"{path}: non-finite point {(float(bp[0]), float(bp[1]), float(bp[2]))}")
            px = pts_arr[:, 0]
            py = pts_arr[:, 1]
            pz = pts_arr[:, 2]
            wx = px * m00 + py * m10 + pz * m20 + m30
            wy = px * m01 + py * m11 + pz * m21 + m31
            wz = px * m02 + py * m12 + pz * m22 + m32
            if not (_np.isfinite(wx).all() and _np.isfinite(wy).all() and _np.isfinite(wz).all()):
                raise RuntimeError(f"{path}: non-finite transformed point")
            world = list(zip(wx.tolist(), wy.tolist(), wz.tolist()))
            lines.extend(f"v {x!r} {y!r} {z!r}" for x, y, z in world)
        elif is_affine:
            try:
                raw_pts = memoryview(points).tolist()
            except (TypeError, NotImplementedError, ValueError):
                raw_pts = [(p[0], p[1], p[2]) for p in points]
            world = []
            w_append = world.append
            l_append = lines.append
            for x, y, z in raw_pts:
                if not (isfinite(x) and isfinite(y) and isfinite(z)):
                    raise RuntimeError(f"{path}: non-finite point {(x, y, z)}")
                wx = x * m00 + y * m10 + z * m20 + m30
                wy = x * m01 + y * m11 + z * m21 + m31
                wz = x * m02 + y * m12 + z * m22 + m32
                if not (isfinite(wx) and isfinite(wy) and isfinite(wz)):
                    raise RuntimeError(f"{path}: non-finite transformed point")
                w_append((wx, wy, wz))
                l_append(f"v {wx!r} {wy!r} {wz!r}")
        else:
            world = []
            for p in points:
                x, y, z = p[0], p[1], p[2]
                if not (isfinite(x) and isfinite(y) and isfinite(z)):
                    raise RuntimeError(f"{path}: non-finite point {(x, y, z)}")
                w = m.Transform(Gf.Vec3d(x, y, z))
                wx, wy, wz = w[0], w[1], w[2]
                if not (isfinite(wx) and isfinite(wy) and isfinite(wz)):
                    raise RuntimeError(f"{path}: non-finite transformed point")
                world.append((wx, wy, wz))
                lines.append(f"v {wx!r} {wy!r} {wz!r}")
        if uvs is not None:
            lines.extend(f"vt {u!r} {v!r}" for u, v in uvs)
        # Explicit reset avoids a preceding mesh's material leaking to an unbound mesh.
        if material_name or materials:
            lines.append("usemtl " + (material_name or "unbound"))
        rejected = 0
        reasons = []
        triangles = 0
        k = 0
        written = 0
        has_holes = bool(holes)
        has_uvs = uvs is not None
        v_base = 1 + v_offset
        vt_base = 1 + vt_offset
        l_append = lines.append
        sqrt = math.sqrt
        for fi, c in enumerate(counts):
            corner = k
            k += c
            if has_holes and fi in holes:
                continue
            if c == 3:
                i0 = indices[corner]
                i1 = indices[corner + 1]
                i2 = indices[corner + 2]
                x0, y0, z0 = world[i0]
                x1, y1, z1 = world[i1]
                x2, y2, z2 = world[i2]
                if x0 < x1:
                    min_x, max_x = x0, x1
                else:
                    min_x, max_x = x1, x0
                if x2 < min_x:
                    min_x = x2
                elif x2 > max_x:
                    max_x = x2
                ext = max_x - min_x

                if y0 < y1:
                    min_y, max_y = y0, y1
                else:
                    min_y, max_y = y1, y0
                if y2 < min_y:
                    min_y = y2
                elif y2 > max_y:
                    max_y = y2
                dy = max_y - min_y
                if dy > ext:
                    ext = dy

                if z0 < z1:
                    min_z, max_z = z0, z1
                else:
                    min_z, max_z = z1, z0
                if z2 < min_z:
                    min_z = z2
                elif z2 > max_z:
                    max_z = z2
                dz = max_z - min_z
                if dz > ext:
                    ext = dz

                if not (ext > 0.0 and isfinite(ext)):
                    rejected += 1
                    if len(reasons) < 10:
                        reasons.append(f"face {fi}: zero extent")
                    continue
                ax = x1 - x0
                ay = y1 - y0
                az = z1 - z0
                bx = x2 - x0
                by = y2 - y0
                bz = z2 - z0
                nx = ay * bz - az * by
                ny = az * bx - ax * bz
                nz = ax * by - ay * bx
                if sqrt(nx * nx + ny * ny + nz * nz) <= DEGENERATE_TOL * ext * ext:
                    rejected += 1
                    if len(reasons) < 10:
                        reasons.append(f"face {fi}: degenerate (zero area / collinear)")
                    continue
                if has_uvs:
                    t0 = corner + vt_base
                    if flip:
                        l_append(f"f {i2 + v_base}/{t0 + 2} {i1 + v_base}/{t0 + 1} {i0 + v_base}/{t0}")
                    else:
                        l_append(f"f {i0 + v_base}/{t0} {i1 + v_base}/{t0 + 1} {i2 + v_base}/{t0 + 2}")
                else:
                    if flip:
                        l_append(f"f {i2 + v_base} {i1 + v_base} {i0 + v_base}")
                    else:
                        l_append(f"f {i0 + v_base} {i1 + v_base} {i2 + v_base}")
                triangles += 1
                written += 1
                continue
            if c < 3:
                warnings.append(f"{path}: degenerate face with {c} vertices skipped")
                continue
            face = indices[corner:k]
            fpts = [world[i] for i in face]
            reason = face_validity(fpts)
            tris = None if reason else triangulate(fpts, _validated=True)
            if tris is None:
                rejected += 1
                if len(reasons) < 10:
                    reasons.append(f"face {fi}: {reason or 'not ear-clippable (self-intersecting?)'}")
                continue
            for tri in tris:
                if flip:
                    tri = tri[::-1]
                if has_uvs:
                    l_append(f"f {face[tri[0]] + v_base}/{corner + tri[0] + vt_base} "
                             f"{face[tri[1]] + v_base}/{corner + tri[1] + vt_base} "
                             f"{face[tri[2]] + v_base}/{corner + tri[2] + vt_base}")
                else:
                    l_append(f"f {face[tri[0]] + v_base} {face[tri[1]] + v_base} {face[tri[2]] + v_base}")
                triangles += 1
            written += 1
        if rejected:
            unsupported.append({"feature": "untriangulatablePolygon", "prim": path,
                                "detail": f"{rejected} invalid face(s) not emitted: " + "; ".join(reasons[:10])})
        v_offset += len(points)
        if uvs is not None:
            vt_offset += len(uvs)
        meshes.append({"prim": path, "points": len(points), "faces": written, "triangles": triangles,
                       "rejectedFaces": rejected, "authoredFaces": len(counts),
                       "holeFacesOmitted": len(holes), "purpose": purpose,
                       "worldDeterminant": det, "authoredOrientation": "leftHanded" if left else "rightHanded",
                       "windingFlipped": flip, "subdivisionScheme": str(scheme),
                       "subdivisionSchemeAuthored": scheme_authored,
                       "uvPrimvar":uv_name if uvs is not None else None,
                       "uvCorners":len(uvs) if uvs is not None else 0,
                       "material":material_name})

    if not meshes:
        raise RuntimeError("no exportable meshes found")
    if materials:
        lines.insert(2, "mtllib " + mtl_name)
        artifacts[mtl_name] = ("newmtl unbound\nKd 0.18 0.18 0.18\n\n" +
                               "\n\n".join("\n".join(mtl) for mtl,_ in materials)+"\n").encode()
    obj_bytes = ("\n".join(lines) + "\n").encode()
    if out_obj.name in artifacts or any((out_obj.parent/name).resolve() == src.resolve() for name in artifacts):
        raise RuntimeError("output artifact collision")
    artifacts[out_obj.name] = obj_bytes
    # All validation, texture decoding and hashing precede the first output write.
    outputs = [{"path":name, "sha256":sha256_bytes(data), "bytes":len(data)}
               for name,data in sorted(artifacts.items())]
    for name,data in artifacts.items():
        (out_obj.parent/name).write_bytes(data)
    metric_qualified = bool(units_authored and not unsupported)
    return {
        "tool": "capture-mesh-convert", "toolVersion": TOOL_VERSION,
        "usdVersion": ".".join(map(str, Usd.GetVersion())),
        "contributingLayers": layer_hashes,
        "outputs":outputs, "materials":[desc for _,desc in materials],
        "source": {"path": src.name, "sha256": src_sha256, "bytes": src_size},
        "output": {"path": Path(out_obj).name, "format": "obj", "sha256": sha256_bytes(obj_bytes),
                   "bytes": len(obj_bytes)},
        "metersPerUnit": mpu, "unitsAuthored": units_authored,
        "upAxis": str(up), "upAxisAuthored": up_authored,
        "outputBasis": {"coordinates": "world", "units": "native stage units (unrescaled)",
                        "metersPerUnit": mpu, "upAxis": str(up), "handedness": "right",
                        "winding": "counter-clockwise front faces",
                        "faces": "triangles (ear clipping on face plane)"},
        "metricQualified": metric_qualified, "geometryOnly": bool(geometry_only),
        "metricQualifiedReason": None if metric_qualified else
            ("metersPerUnit not authored (default used)" if not units_authored else "unsupported features present"),
        "subdivisionPolicy": SUBDIVISION_POLICY,
        "skippedPurposes": list(SKIPPED_PURPOSES), "skippedPrims": skipped,
        "unsupportedFeatures": unsupported, "warnings": warnings, "meshes": meshes,
        "provesCompleteCapture": False, "provesPhysicalFit": False,
    }


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("source")
    ap.add_argument("--out", required=True, help="output .obj path")
    ap.add_argument("--report", help="output JSON report path (default: stdout)")
    ap.add_argument("--geometry-only", action="store_true", help="the mesh alone: no material or texture is read or written")
    a = ap.parse_args(argv)
    try:
        if a.report:
            report_path = Path(a.report).resolve()
            out = Path(a.out)
            stem = safe_stem(out)
            if report_path in (Path(a.source).resolve(), out.resolve()) or (
                report_path.parent == out.resolve().parent and
                (report_path.name == stem+".mtl" or
                 (report_path.suffix == ".png" and any(report_path.name.startswith(stem+"_"+role+"_")
                                                       for role in ("basecolor", "normal", "occlusion"))))):
                raise RuntimeError("report must not overwrite source or output artifacts")
        report = convert(a.source, a.out, geometry_only=a.geometry_only)
    except Exception as e:  # noqa: BLE001
        print(f"error: {e}", file=sys.stderr)
        return 2
    text = json.dumps(report, indent=2, sort_keys=True)
    if a.report:
        Path(a.report).write_text(text + "\n")
    else:
        print(text)
    return 0 if report["metricQualified"] else 4


if __name__ == "__main__":
    sys.exit(main())
