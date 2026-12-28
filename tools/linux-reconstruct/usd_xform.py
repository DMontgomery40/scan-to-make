"""World transforms for USD prims read with LightUSD, following OpenUSD's UsdGeomXformable at Default time.

LightUSD 1.0.0's own world_transform() drops single-axis ops (translateX, scaleZ), reads non-unit quaternions
differently and applies xformOps on prims that have none, each a silently wrong shape. An op this module cannot
evaluate is an error. tools/capture-mesh-convert and tools/linux-reconstruct ship apart, so each has this file;
the converter's tests keep the two copies identical.
"""
import math

GPRIM_TYPES = frozenset((
    "Mesh", "Cube", "Sphere", "Cone", "Cylinder", "Cylinder_1",
    "Capsule", "Capsule_1", "Plane", "BasisCurves", "NurbsCurves",
    "NurbsPatch", "Points", "TetMesh",
    "HermiteCurves", "ParticleField", "ParticleField3DGaussianSplat", "Volume",
))

# Prims OpenUSD gives a transform; xformOps written on any other type (Scope, Material, untyped) have no effect.
XFORMABLE_TYPES = GPRIM_TYPES | frozenset((
    "Xform", "PointInstancer", "Camera", "SkelRoot", "Skeleton", "SpatialAudio",
    "OpenVDBAsset", "Field3DAsset", "GenerativeProcedural",
    "CylinderLight", "DiskLight", "DistantLight", "DomeLight", "DomeLight_1", "GeometryLight",
    "PluginLight", "PortalLight", "RectLight", "SphereLight", "LightFilter", "PluginLightFilter",
))

# Prims with a purpose and a visibility; either one written on any other type has no effect, even on its children.
IMAGEABLE_TYPES = XFORMABLE_TYPES | frozenset((
    "Scope", "PhysicsJoint", "PhysicsDistanceJoint", "PhysicsFixedJoint", "PhysicsPrismaticJoint",
    "PhysicsRevoluteJoint", "PhysicsSphericalJoint",
))

_IDENTITY4 = (
    (1.0, 0.0, 0.0, 0.0),
    (0.0, 1.0, 0.0, 0.0),
    (0.0, 0.0, 1.0, 0.0),
    (0.0, 0.0, 0.0, 1.0),
)


def authored_default(prim, attr_name):
    if attr_name not in prim.attributes:
        return None
    attr = prim.attribute(attr_name)
    if not attr.has_authored_default or attr.is_default_blocked:
        return None
    return attr.get()


def _mat_mul(a, b):
    return tuple(
        tuple(
            a[r][0] * b[0][c] + a[r][1] * b[1][c] + a[r][2] * b[2][c] + a[r][3] * b[3][c]
            for c in range(4)
        )
        for r in range(4)
    )


def _mat_inv_4x4(m):
    aug = [list(m[r]) + [1.0 if r == c else 0.0 for c in range(4)] for r in range(4)]
    for col in range(4):
        pivot = max(range(col, 4), key=lambda r: abs(aug[r][col]))
        if abs(aug[pivot][col]) < 1e-18:
            return None
        aug[col], aug[pivot] = aug[pivot], aug[col]
        div = aug[col][col]
        aug[col] = [x / div for x in aug[col]]
        for r in range(4):
            if r != col:
                f = aug[r][col]
                aug[r] = [aug[r][k] - f * aug[col][k] for k in range(8)]
    return tuple(tuple(row[4:]) for row in aug)


def _rot_axis(axis, deg):
    rad = math.radians(float(deg))
    c, s = math.cos(rad), math.sin(rad)
    if axis == "X":
        return ((1.0, 0.0, 0.0, 0.0), (0.0, c, s, 0.0), (0.0, -s, c, 0.0), (0.0, 0.0, 0.0, 1.0))
    if axis == "Y":
        return ((c, 0.0, -s, 0.0), (0.0, 1.0, 0.0, 0.0), (s, 0.0, c, 0.0), (0.0, 0.0, 0.0, 1.0))
    return ((c, s, 0.0, 0.0), (-s, c, 0.0, 0.0), (0.0, 0.0, 1.0, 0.0), (0.0, 0.0, 0.0, 1.0))


def _translate(x, y, z):
    return ((1.0, 0.0, 0.0, 0.0), (0.0, 1.0, 0.0, 0.0), (0.0, 0.0, 1.0, 0.0), (float(x), float(y), float(z), 1.0))


def _scale(x, y, z):
    return ((float(x), 0.0, 0.0, 0.0), (0.0, float(y), 0.0, 0.0), (0.0, 0.0, float(z), 0.0), (0.0, 0.0, 0.0, 1.0))


def _orient(w, x, y, z):
    # As OpenUSD's GfRotation: the real part alone sets the angle, so non-unit quaternions still rotate.
    length = math.sqrt(x * x + y * y + z * z)
    if length <= 1e-10:
        return _IDENTITY4
    half = math.acos(max(-1.0, min(1.0, w)))
    k = math.sin(half) / length
    w, x, y, z = math.cos(half), x * k, y * k, z * k
    return (
        (1.0 - 2.0 * (y * y + z * z), 2.0 * (x * y + w * z), 2.0 * (x * z - w * y), 0.0),
        (2.0 * (x * y - w * z), 1.0 - 2.0 * (x * x + z * z), 2.0 * (y * z + w * x), 0.0),
        (2.0 * (x * z + w * y), 2.0 * (y * z - w * x), 1.0 - 2.0 * (x * x + y * y), 0.0),
        (0.0, 0.0, 0.0, 1.0),
    )


def _xform_op_matrix(path, op_name, val):
    """Matrix for one xformOp. An op this code cannot evaluate is an error, never a silent identity."""
    parts = op_name.split(":")
    kind = parts[1] if len(parts) > 1 and parts[0] == "xformOp" else ""
    try:
        if kind == "translate":
            return _translate(val[0], val[1], val[2])
        if kind == "scale":
            return _scale(val[0], val[1], val[2])
        if kind in ("translateX", "translateY", "translateZ"):
            return _translate(*(val if axis == kind[-1] else 0.0 for axis in "XYZ"))
        if kind in ("scaleX", "scaleY", "scaleZ"):
            return _scale(*(val if axis == kind[-1] else 1.0 for axis in "XYZ"))
        if kind in ("rotateX", "rotateY", "rotateZ"):
            return _rot_axis(kind[-1], val)
        if kind in ("rotateXYZ", "rotateXZY", "rotateYXZ", "rotateYZX", "rotateZXY", "rotateZYX"):
            # The value is always (x, y, z); the op name only gives the order of application.
            mat = _IDENTITY4
            for axis in kind[6:]:
                mat = _mat_mul(mat, _rot_axis(axis, val["XYZ".index(axis)]))
            return mat
        if kind == "orient":
            return _orient(float(val[0]), float(val[1]), float(val[2]), float(val[3]))  # (w, x, y, z)
        if kind == "transform":
            if len(val) == 4 and hasattr(val[0], "__len__"):
                return tuple(tuple(float(c) for c in row) for row in val)
            flat = [float(c) for c in val]
            return tuple(tuple(flat[r * 4:(r + 1) * 4]) for r in range(4))
    except (TypeError, ValueError, IndexError) as exc:
        raise RuntimeError(f"{path}: invalid value for {op_name}: {exc}") from exc
    raise RuntimeError(f"{path}: unsupported transform operation {op_name}")


def _xform_order(prim):
    """xformOpOrder as (attribute name, inverted) pairs, and whether it resets the parent transform."""
    if prim.type_name not in XFORMABLE_TYPES:
        return [], False
    ops, resets = [], False
    for raw_op in authored_default(prim, "xformOpOrder") or ():
        op = str(raw_op)
        if op == "!resetXformStack!":
            ops, resets = [], True
            continue
        invert = op.startswith("!invert!")
        name = op[len("!invert!"):] if invert else op
        if name not in prim.attributes:
            raise RuntimeError(f"{prim.path}: xformOpOrder names missing attribute {name}")
        ops.append((name, invert))
    return ops, resets


def _local_transform(prim):
    """Local transform at USD Default time, following UsdGeomXformable."""
    ops, resets = _xform_order(prim)
    local = _IDENTITY4
    i = 0
    while i < len(ops):
        name, invert = ops[i]
        if i + 1 < len(ops) and ops[i + 1] == (name, not invert):
            i += 2  # An op next to its own inverse cancels out, even when singular.
            continue
        i += 1
        val = authored_default(prim, name)
        if val is None:
            continue
        mat = _xform_op_matrix(prim.path, name, val)
        if invert:
            mat = _mat_inv_4x4(mat)
            if mat is None:
                raise RuntimeError(f"{prim.path}: non-finite composed transform")
        local = _mat_mul(mat, local)
    return local, resets


def has_time_varying_xform(prim):
    # One time sample cannot vary, as in UsdGeomXformable.TransformMightBeTimeVarying.
    return any(
        prim.attribute(name).has_timesamples and len(prim.attribute(name).timesamples) > 1
        for name, _ in _xform_order(prim)[0]
    )


def world_transform(prim):
    world = _IDENTITY4
    while prim is not None:
        local, resets = _local_transform(prim)
        world = _mat_mul(world, local)
        if resets:
            break
        prim = prim.parent
    return world
