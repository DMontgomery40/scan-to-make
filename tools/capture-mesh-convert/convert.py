#!/usr/bin/env python3
"""Offline USDZ/USD -> OBJ converter (INT-003).

Requires lightusd. Composes each mesh's local-to-world transform exactly
once, writes native (unrescaled) stage-unit coordinates, and emits a JSON report.
No rescaling, fitting, hole filling, or completeness/fit claims.
"""
import argparse
import hashlib
import json
import math
import sys
from pathlib import Path

from textures import safe_stem

_lightusd = None  # imported lazily so a missing install exits 2

TOOL_VERSION = "0.5.0"
SUBDIVISION_POLICY = ("explicit-none-only: per OpenUSD an unauthored subdivisionScheme means catmullClark "
                      "(a subdivision surface, not a polygon mesh); only an explicitly authored 'none' is polygonal. "
                      "Any other scheme exports the control cage and is not metric-qualified")
SKIPPED_PURPOSES = ("guide", "proxy", "render")


def _load_lightusd():
    global _lightusd
    if _lightusd is None:
        try:
            import lightusd as _lu
        except ImportError as e:
            raise RuntimeError(f"USD runtime unavailable (pip install lightusd): {e}") from e
        _lightusd = _lu
    return _lightusd


def _finite(*vals):
    return all(math.isfinite(v) for v in vals)


def _file_digest(path):
    """sha256 and size of a file, read in 1 MiB pieces."""
    digest, size = hashlib.sha256(), 0
    with open(path, "rb") as stream:
        for chunk in iter(lambda: stream.read(1 << 20), b""):
            digest.update(chunk)
            size += len(chunk)
    return digest.hexdigest(), size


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


class _GeometryOnly(Exception):
    """Skips a mesh's material and UVs in a geometry-only conversion."""


def convert(src, out_obj, geometry_only=False, *, diffuse_only=False):
    """`geometry_only` (#852): the same triangles in the same frame, with no material or texture read or written. A Mac
    rebuild is mostly textures (a 200 MB scan holds about 3 MB of mesh); a design engine reads the mesh."""
    lu = _load_lightusd()
    from usd_lightusd import convert_lightusd
    return convert_lightusd(
        lu, src, out_obj, geometry_only=geometry_only, diffuse_only=diffuse_only,
        helpers={
            "TOOL_VERSION": TOOL_VERSION,
            "SUBDIVISION_POLICY": SUBDIVISION_POLICY,
            "SKIPPED_PURPOSES": SKIPPED_PURPOSES,
            "DEGENERATE_TOL": DEGENERATE_TOL,
            "_finite": _finite,
            "_file_digest": _file_digest,
            "face_validity": face_validity,
            "triangulate": triangulate,
            "sha256_bytes": sha256_bytes,
            "_GeometryOnly": _GeometryOnly,
        },
    )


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
                (report_path.name == stem + ".mtl" or
                 (report_path.suffix == ".png" and any(report_path.name.startswith(stem + "_" + role + "_")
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
