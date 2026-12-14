"""Minimal PLY triangle-mesh handling plus COLMAP model parsing.

Only what the pipeline needs: read OpenMVS PLY output (ascii or binary
little-endian, vertex xyz + optional colours, triangle faces), find
connected components, measure extents, check winding via signed volume,
and write a PLY back for cached reuse.
"""
import math
import struct
from pathlib import Path

try:
    import numpy as np
except ImportError:
    np = None

_PLY_TYPES = {
    "char": ("b", 1), "int8": ("b", 1), "uchar": ("B", 1), "uint8": ("B", 1),
    "short": ("h", 2), "int16": ("h", 2), "ushort": ("H", 2), "uint16": ("H", 2),
    "int": ("i", 4), "int32": ("i", 4), "uint": ("I", 4), "uint32": ("I", 4),
    "float": ("f", 4), "float32": ("f", 4), "double": ("d", 8), "float64": ("d", 8),
}
MAX_VERTICES = 20_000_000
MAX_FACES = 40_000_000

_PLY_VERT_STRUCT = struct.Struct("<fff")
_PLY_FACE_STRUCT = struct.Struct("<Biii")
_STL_FACE_STRUCT = struct.Struct("<12fH")
_WRITE_CHUNK = 65536

if np is not None:
    _NP_PLY_FACE_DTYPE = np.dtype([("n", "<u1"), ("v", "<i4", 3)])
    _NP_STL_DTYPE = np.dtype([
        ("n", "<f4", 3), ("v0", "<f4", 3), ("v1", "<f4", 3), ("v2", "<f4", 3),
        ("attr", "<u2"),
    ])


class MeshError(ValueError):
    pass


def _validate_numpy(verts, faces):
    n = len(verts)
    if n < 4 or len(faces) == 0:
        raise MeshError("mesh is empty or degenerate")
    if not np.all(np.isfinite(verts)):
        raise MeshError("mesh contains non-finite vertices")
    if (int(faces.min()) < 0 or int(faces.max()) >= n
            or bool(np.any((faces[:, 0] == faces[:, 1])
                           | (faces[:, 1] == faces[:, 2])
                           | (faces[:, 0] == faces[:, 2])))):
        raise MeshError("mesh contains an invalid face index")
    v0 = verts[faces[:, 0]]
    u = verts[faces[:, 1]] - v0
    v = verts[faces[:, 2]] - v0
    cross = np.cross(u, v)
    area2 = float(np.sqrt(np.einsum("ij,ij->i", cross, cross)).sum())
    if area2 <= 0:
        raise MeshError("mesh has zero total area")


class Mesh:
    def __init__(self, vertices, faces):
        self.vertices = vertices    # list[(x,y,z)] floats
        self.faces = faces          # list[(a,b,c)] ints

    def extents(self):
        if np is not None and isinstance(self.vertices, np.ndarray) and len(self.vertices):
            lo = self.vertices.min(axis=0).tolist()
            hi = self.vertices.max(axis=0).tolist()
            return lo, hi, {"x": hi[0] - lo[0], "y": hi[1] - lo[1], "z": hi[2] - lo[2]}
        it = iter(self.vertices)
        try:
            x0, y0, z0 = next(it)
        except StopIteration:
            raise ValueError("min() iterable argument is empty") from None
        min_x = max_x = x0
        min_y = max_y = y0
        min_z = max_z = z0
        for x, y, z in it:
            if x < min_x:
                min_x = x
            elif x > max_x:
                max_x = x
            if y < min_y:
                min_y = y
            elif y > max_y:
                max_y = y
            if z < min_z:
                min_z = z
            elif z > max_z:
                max_z = z
        lo = [min_x, min_y, min_z]
        hi = [max_x, max_y, max_z]
        return lo, hi, {"x": max_x - min_x, "y": max_y - min_y, "z": max_z - min_z}

    def signed_volume(self):
        if len(self.faces) == 0:
            return 0.0
        if np is not None and (isinstance(self.vertices, np.ndarray)
                               or isinstance(self.faces, np.ndarray)):
            pts = np.asarray(self.vertices, dtype=np.float64)
            f = np.asarray(self.faces, dtype=np.intp)
            v0 = pts[f[:, 0]]
            v1 = pts[f[:, 1]]
            v2 = pts[f[:, 2]]
            return float(np.einsum("ij,ij->i", v0, np.cross(v1, v2)).sum() / 6.0)
        total = 0.0
        vs = self.vertices
        for a, b, c in self.faces:
            ax, ay, az = vs[a]
            bx, by, bz = vs[b]
            cx, cy, cz = vs[c]
            total += (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx)
                      + az * (bx * cy - by * cx))
        return total / 6.0

    def validate(self):
        n = len(self.vertices)
        if n < 4 or len(self.faces) == 0:
            raise MeshError("mesh is empty or degenerate")
        if np is not None:
            _validate_numpy(
                np.asarray(self.vertices, dtype=np.float64),
                np.asarray(self.faces, dtype=np.int64),
            )
            return
        isfinite = math.isfinite
        sqrt = math.sqrt
        vs = self.vertices
        for x, y, z in vs:
            if not (isfinite(x) and isfinite(y) and isfinite(z)):
                raise MeshError("mesh contains non-finite vertices")
        area2 = 0.0
        for a, b, c in self.faces:
            if not (0 <= a < n and 0 <= b < n and 0 <= c < n) or a == b or b == c or a == c:
                raise MeshError("mesh contains an invalid face index")
            ax, ay, az = vs[a]
            bx, by, bz = vs[b]
            cx, cy, cz = vs[c]
            ux = bx - ax
            uy = by - ay
            uz = bz - az
            vx = cx - ax
            vy = cy - ay
            vz = cz - az
            nx = uy * vz - uz * vy
            ny = uz * vx - ux * vz
            nz = ux * vy - uy * vx
            area2 += sqrt(nx * nx + ny * ny + nz * nz)
        if area2 <= 0:
            raise MeshError("mesh has zero total area")


def read_ply(path):
    raw = Path(path).read_bytes()
    header_end = raw.find(b"end_header")
    if header_end < 0:
        raise MeshError(f"{Path(path).name} is not a PLY file")
    header = raw[:header_end].decode("ascii", "strict")
    body_start = header_end + len(b"end_header")
    while body_start < len(raw) and raw[body_start:body_start + 1] in (b"\r", b"\n"):
        body_start += 1
    fmt = None
    elements = []   # (name, count, [(prop, type, is_list, count_type, item_type)])
    current = None
    for line in header.splitlines():
        parts = line.split()
        if not parts:
            continue
        if parts[0] == "format":
            fmt = parts[1]
        elif parts[0] == "element":
            current = (parts[1], int(parts[2]), [])
            elements.append(current)
        elif parts[0] == "property" and current is not None:
            if parts[1] == "list":
                current[2].append((parts[4], None, True, parts[2], parts[3]))
            else:
                current[2].append((parts[2], parts[1], False, None, None))
    if fmt not in ("ascii", "binary_little_endian"):
        raise MeshError(f"unsupported PLY format: {fmt}")
    by_name = {e[0]: e for e in elements}
    if "vertex" not in by_name or "face" not in by_name:
        raise MeshError("PLY has no vertex/face elements")
    if by_name["vertex"][1] > MAX_VERTICES or by_name["face"][1] > MAX_FACES:
        raise MeshError("PLY is implausibly large")

    def records_ascii(elem, lines, offset):
        out = []
        for i in range(elem[1]):
            vals = lines[offset + i].split()
            out.append(vals)
        return out, offset + elem[1]

    vertices, faces = [], []
    if fmt == "ascii":
        lines = raw[body_start:].decode("ascii", "strict").splitlines()
        offset = 0
        for elem in elements:
            recs, offset = records_ascii(elem, lines, offset)
            names = [p[0] for p in elem[2]]
            if elem[0] == "vertex":
                xi, yi, zi = names.index("x"), names.index("y"), names.index("z")
                vertices = [(float(r[xi]), float(r[yi]), float(r[zi])) for r in recs]
            elif elem[0] == "face":
                for r in recs:
                    count = int(r[0])
                    idx = [int(v) for v in r[1:1 + count]]
                    for k in range(1, count - 1):
                        faces.append((idx[0], idx[k], idx[k + 1]))
    else:
        pos = body_start
        raw_len = len(raw)
        verts_np = None
        faces_np = None
        for elem in elements:
            names = [p[0] for p in elem[2]]
            if elem[0] == "vertex":
                vcount = elem[1]
                scalar_props = [p for p in elem[2] if not p[2]]
                xi, yi, zi = names.index("x"), names.index("y"), names.index("z")
                if vcount > 0:
                    if np is not None:
                        v_dtype = np.dtype([
                            (f"p{i}", "<" + _PLY_TYPES[p[1]][0])
                            for i, p in enumerate(scalar_props)
                        ])
                        end = pos + v_dtype.itemsize * vcount
                        if end > raw_len:
                            raise MeshError("truncated PLY vertex data")
                        v_arr = np.frombuffer(raw, dtype=v_dtype, count=vcount, offset=pos)
                        vx = v_arr[f"p{xi}"].astype(np.float64, copy=False)
                        vy = v_arr[f"p{yi}"].astype(np.float64, copy=False)
                        vz = v_arr[f"p{zi}"].astype(np.float64, copy=False)
                        verts_np = np.column_stack((vx, vy, vz))
                        vertices = list(zip(vx.tolist(), vy.tolist(), vz.tolist()))
                        pos = end
                    else:
                        pattern = "<" + "".join(_PLY_TYPES[p[1]][0] for p in scalar_props)
                        vstruct = struct.Struct(pattern)
                        end = pos + vstruct.size * vcount
                        if end > raw_len:
                            raise MeshError("truncated PLY vertex data")
                        mv = memoryview(raw)[pos:end]
                        if (len(scalar_props) == 3 and (xi, yi, zi) == (0, 1, 2)
                                and pattern in ("<fff", "<ddd")):
                            vertices = list(vstruct.iter_unpack(mv))
                        else:
                            vertices = [(float(vals[xi]), float(vals[yi]), float(vals[zi]))
                                        for vals in vstruct.iter_unpack(mv)]
                        pos = end
            elif elem[0] == "face":
                list_prop = next(p for p in elem[2] if p[2])
                cf, csize = _PLY_TYPES[list_prop[3]]
                itf, _ = _PLY_TYPES[list_prop[4]]
                fcount = elem[1]
                parsed = (fcount == 0)
                if not parsed and np is not None:
                    tri_dtype = np.dtype([("n", "<" + cf), ("v", "<" + itf, 3)])
                    tri_end = pos + fcount * tri_dtype.itemsize
                    if tri_end <= raw_len:
                        f_arr = np.frombuffer(raw, dtype=tri_dtype, count=fcount, offset=pos)
                        if bool(np.all(f_arr["n"] == 3)):
                            fv = f_arr["v"]
                            tri_faces = list(zip(
                                fv[:, 0].tolist(), fv[:, 1].tolist(), fv[:, 2].tolist()
                            ))
                            if not faces:
                                faces = tri_faces
                                faces_np = fv.astype(np.int64, copy=False)
                            else:
                                faces.extend(tri_faces)
                                faces_np = None
                            pos = tri_end
                            parsed = True
                elif not parsed:
                    tri_struct = struct.Struct("<" + cf + itf * 3)
                    tri_end = pos + fcount * tri_struct.size
                    if tri_end <= raw_len:
                        tri_faces = []
                        append_tri = tri_faces.append
                        all_tri = True
                        for n_v, a, b, c in tri_struct.iter_unpack(memoryview(raw)[pos:tri_end]):
                            if n_v != 3:
                                all_tri = False
                                break
                            append_tri((a, b, c))
                        if all_tri:
                            if not faces:
                                faces = tri_faces
                            else:
                                faces.extend(tri_faces)
                            pos = tri_end
                            parsed = True
                if not parsed:
                    faces_np = None
                    c_unpack = struct.Struct("<" + cf).unpack_from
                    idx_structs = {}
                    append_face = faces.append
                    for _ in range(fcount):
                        (count,) = c_unpack(raw, pos)
                        pos += csize
                        st = idx_structs.get(count)
                        if st is None:
                            st = struct.Struct("<" + itf * count)
                            idx_structs[count] = st
                        idx = st.unpack_from(raw, pos)
                        pos += st.size
                        if count >= 3:
                            i0 = idx[0]
                            for k in range(1, count - 1):
                                append_face((i0, idx[k], idx[k + 1]))
            else:
                raise MeshError(f"unsupported PLY element before face data: {elem[0]}")
    mesh = Mesh(vertices, faces)
    if np is not None and fmt == "binary_little_endian" and verts_np is not None and faces_np is not None:
        _validate_numpy(verts_np, faces_np)
    else:
        mesh.validate()
    return mesh


def write_ply(path, mesh):
    vs = mesh.vertices
    fs = mesh.faces
    lines = ["ply", "format binary_little_endian 1.0",
             f"element vertex {len(vs)}",
             "property float x", "property float y", "property float z",
             f"element face {len(fs)}",
             "property list uchar int vertex_indices", "end_header"]
    with open(path, "wb") as f:
        f.write(("\n".join(lines) + "\n").encode("ascii"))
        if len(vs):
            if np is not None and isinstance(vs, np.ndarray):
                f.write(np.ascontiguousarray(vs, dtype="<f4").tobytes())
            else:
                pack_v = _PLY_VERT_STRUCT.pack_into
                vbuf = bytearray(min(len(vs), _WRITE_CHUNK) * 12)
                for start in range(0, len(vs), _WRITE_CHUNK):
                    chunk = vs[start:start + _WRITE_CHUNK]
                    need = len(chunk) * 12
                    if need != len(vbuf):
                        vbuf = bytearray(need)
                    off = 0
                    for x, y, z in chunk:
                        pack_v(vbuf, off, x, y, z)
                        off += 12
                    f.write(vbuf)
        if len(fs):
            if np is not None and isinstance(fs, np.ndarray):
                fbuf = np.empty(len(fs), dtype=_NP_PLY_FACE_DTYPE)
                fbuf["n"] = 3
                fbuf["v"] = fs
                f.write(fbuf.tobytes())
            else:
                pack_f = _PLY_FACE_STRUCT.pack_into
                fbuf = bytearray(min(len(fs), _WRITE_CHUNK) * 13)
                for start in range(0, len(fs), _WRITE_CHUNK):
                    chunk = fs[start:start + _WRITE_CHUNK]
                    need = len(chunk) * 13
                    if need != len(fbuf):
                        fbuf = bytearray(need)
                    off = 0
                    for a, b, c in chunk:
                        pack_f(fbuf, off, 3, a, b, c)
                        off += 13
                    f.write(fbuf)


def write_stl(path, mesh):
    """Binary STL in the mesh's own (reconstruction) coordinates.

    STL carries no units; the header says so plainly so a preview is never
    read as metres before scale is proven. Same vertices/faces as the PLY.
    """
    header = b"Counterpart reconstruction preview - arbitrary units, NOT metres"
    header = header[:80].ljust(80, b"\0")
    vs = mesh.vertices
    fs = mesh.faces
    with open(path, "wb") as f:
        f.write(header)
        f.write(struct.pack("<I", len(fs)))
        if not fs:
            return
        if np is not None:
            pts = np.asarray(vs, dtype=np.float64)
            fidx = np.asarray(fs, dtype=np.intp)
            v0 = pts[fidx[:, 0]]
            v1 = pts[fidx[:, 1]]
            v2 = pts[fidx[:, 2]]
            cross = np.cross(v1 - v0, v2 - v0)
            lengths = np.sqrt(np.einsum("ij,ij->i", cross, cross))
            lengths[lengths == 0.0] = 1.0
            normals = cross / lengths[:, None]
            buf = np.empty(len(fs), dtype=_NP_STL_DTYPE)
            buf["n"] = normals
            buf["v0"] = v0
            buf["v1"] = v1
            buf["v2"] = v2
            buf["attr"] = 0
            f.write(buf.tobytes())
            return
        sqrt = math.sqrt
        pack_stl = _STL_FACE_STRUCT.pack_into
        buf = bytearray(min(len(fs), _WRITE_CHUNK) * 50)
        for start in range(0, len(fs), _WRITE_CHUNK):
            chunk = fs[start:start + _WRITE_CHUNK]
            need = len(chunk) * 50
            if need != len(buf):
                buf = bytearray(need)
            off = 0
            for a, b, c in chunk:
                ax, ay, az = vs[a]
                bx, by, bz = vs[b]
                cx, cy, cz = vs[c]
                ux = bx - ax
                uy = by - ay
                uz = bz - az
                vx = cx - ax
                vy = cy - ay
                vz = cz - az
                nx = uy * vz - uz * vy
                ny = uz * vx - ux * vz
                nz = ux * vy - uy * vx
                length = sqrt(nx * nx + ny * ny + nz * nz) or 1.0
                pack_stl(buf, off, nx / length, ny / length, nz / length,
                         ax, ay, az, bx, by, bz, cx, cy, cz, 0)
                off += 50
            f.write(buf)


def connected_components(mesh):
    """Vertex-sharing components. Returns list of (vertex_set, face_indices)
    sorted by vertex count descending."""
    parent = list(range(len(mesh.vertices)))

    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    for a, b, c in mesh.faces:
        ra, rb, rc = find(a), find(b), find(c)
        if ra != rb:
            parent[rb] = ra
        if ra != rc:
            parent[find(c)] = ra
    groups = {}
    for fi, (a, _, _) in enumerate(mesh.faces):
        groups.setdefault(find(a), []).append(fi)
    out = []
    for root, face_ids in groups.items():
        verts = set()
        for fi in face_ids:
            verts.update(mesh.faces[fi])
        out.append((verts, face_ids))
    out.sort(key=lambda g: -len(g[0]))
    return out


def submesh(mesh, face_ids):
    used = sorted({v for fi in face_ids for v in mesh.faces[fi]})
    remap = {old: new for new, old in enumerate(used)}
    vertices = [mesh.vertices[i] for i in used]
    faces = [tuple(remap[v] for v in mesh.faces[fi]) for fi in face_ids]
    return Mesh(vertices, faces)


def read_colmap_cameras(images_txt):
    """{image basename: camera centre (x,y,z) in COLMAP units} from images.txt.

    COLMAP stores world-to-camera [R|t] as quaternion (qw,qx,qy,qz) + t;
    the centre is C = -R^T t.
    """
    centres = {}
    # Pose lines are IMAGE_ID QW..QZ TX..TZ CAMERA_ID NAME; the following
    # POINTS2D line is all-numeric (and may be empty), so detect pose lines
    # by a non-numeric 10th token rather than by line pairing.
    for line in Path(images_txt).read_text(encoding="utf-8").splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        parts = line.split()
        if len(parts) < 10:
            continue
        try:
            float(parts[9])
            continue    # a POINTS2D line
        except ValueError:
            pass
        qw, qx, qy, qz = (float(parts[k]) for k in range(1, 5))
        tx, ty, tz = (float(parts[k]) for k in range(5, 8))
        name = Path(parts[9]).name
        # R^T t with R from the (w,x,y,z) quaternion.
        r = [
            [1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy - qz * qw), 2 * (qx * qz + qy * qw)],
            [2 * (qx * qy + qz * qw), 1 - 2 * (qx * qx + qz * qz), 2 * (qy * qz - qx * qw)],
            [2 * (qx * qz - qy * qw), 2 * (qy * qz + qx * qw), 1 - 2 * (qx * qx + qy * qy)],
        ]
        centre = tuple(-(r[0][k] * tx + r[1][k] * ty + r[2][k] * tz) for k in range(3))
        if all(math.isfinite(c) for c in centre):
            centres[name] = centre
    return centres
