"""Small, explicit USD Preview Surface / OBJ texture constants and filename helpers."""
import re


class UnsupportedTexture(RuntimeError):
    pass


# Object Capture's material also carries the surface's measured detail: a tangent-space normal map and an
# ambient-occlusion map, baked from its dense reconstruction onto the coarse mesh. They share the base colour's UVs.
SURFACE_MAPS = (("normal", "normal", "rgb"), ("occlusion", "occlusion", "r"))


def safe_stem(path):
    return re.sub(r"[^A-Za-z0-9_-]", "_", path.stem) or "capture"
