#!/usr/bin/env python3
"""A scan shaped like a Mac's Object Capture rebuild (#852): one textured mesh in metres, Y up, packaged as USDZ.

    make_rebuild_fixture.py <out.usdz> [--texture-bytes N]

The object is an asymmetric box the size of a real rig rebuild (195.7 x 22.7 x 107 mm). `--texture-bytes` makes its
base colour an incompressible PNG of about that many bytes, so the same object can be packaged small or over the
converter's 32 MiB limit, as a full-detail rebuild is (its size is textures; the mesh is a few MB).
"""
import argparse
import io
import math
import os
import sys
from pathlib import Path

from PIL import Image
import lightusd

sys.path.insert(0, str(Path(__file__).resolve().parent))
from make_fixtures import write_usdz

SIZE_M = (0.1957, 0.107, 0.0227)  # x, y (up), z


def build(out, texture_bytes):
    out = Path(out)
    side = max(2, math.ceil(math.sqrt(max(12, texture_bytes) / 3)))
    x, y, z = SIZE_M
    # Placed off the origin, as a rebuild is: the converter keeps world coordinates unrescaled.
    ox, oy, oz = 0.031, 0.012, -0.044
    corners = [(ox + a * x, oy + b * y, oz + c * z) for a in (0, 1) for b in (0, 1) for c in (0, 1)]
    faces = [(0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3)]

    buf = io.BytesIO()
    Image.frombytes("RGB", (side, side), os.urandom(side * side * 3)).save(buf, format="PNG", compress_level=0)
    stage = lightusd.Stage.create()
    stage.meters_per_unit = 1.0
    stage.up_axis = "Y"
    stage.define_prim("/Root", "Xform")
    stage.set_default_prim("Root")
    mesh = stage.define_prim("/Root/Mesh", "Mesh")
    mesh.set("points", corners, type="point3f[]")
    mesh.set("faceVertexCounts", [4] * len(faces), type="int[]")
    mesh.set("faceVertexIndices", [i for face in faces for i in face], type="int[]")
    mesh.set("subdivisionScheme", "none", type="token")
    mesh.set("primvars:st", [(u, v) for _ in faces for u, v in ((0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0))], type="texCoord2f[]")
    stage.prim_at("/Root/Mesh").attribute("primvars:st").set_metadata("interpolation", "faceVarying")
    mat = stage.define_prim("/Root/Material", "Material")
    mat.declare("outputs:surface", "token")
    surface = stage.define_prim("/Root/Material/Surface", "Shader")
    surface.set("info:id", "UsdPreviewSurface", type="token", uniform=True)
    surface.declare("outputs:surface", "token")
    surface.declare("inputs:diffuseColor", "color3f")
    tex = stage.define_prim("/Root/Material/Texture", "Shader")
    tex.set("info:id", "UsdUVTexture", type="token", uniform=True)
    tex.set("inputs:file", "./tex0.png", type="asset")
    tex.set("inputs:wrapS", "repeat", type="token")
    tex.set("inputs:wrapT", "repeat", type="token")
    tex.declare("inputs:st", "float2")
    tex.declare("outputs:rgb", "float3")
    reader = stage.define_prim("/Root/Material/UV", "Shader")
    reader.set("info:id", "UsdPrimvarReader_float2", type="token", uniform=True)
    reader.set("inputs:varname", "st", type="string")
    reader.declare("outputs:result", "float2")
    stage.prim_at("/Root/Material/Texture").attribute("inputs:st").connect("/Root/Material/UV.outputs:result")
    stage.prim_at("/Root/Material/Surface").attribute("inputs:diffuseColor").connect("/Root/Material/Texture.outputs:rgb")
    stage.prim_at("/Root/Material").attribute("outputs:surface").connect("/Root/Material/Surface.outputs:surface")
    stage.prim_at("/Root/Mesh").add_relationship("material:binding", ["/Root/Material"])
    usdc_bytes = stage.export_usdc()
    stage.close()
    write_usdz(out, [("baked_mesh.usdc", usdc_bytes), ("tex0.png", buf.getvalue())])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out")
    parser.add_argument("--texture-bytes", type=int, default=12)
    args = parser.parse_args()
    build(Path(args.out), args.texture_bytes)
    return 0


if __name__ == "__main__":
    sys.exit(main())
