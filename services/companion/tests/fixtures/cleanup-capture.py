# SPDX-License-Identifier: MIT
"""Synthetic textured metric box and PNG still for the full companion job."""
from pathlib import Path
import sys
from PIL import Image
import lightusd

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / 'tools/capture-mesh-convert'))
from make_fixtures import write_usdz

root = Path(sys.argv[1]); root.mkdir(parents=True, exist_ok=True)
image = Image.new('RGB', (32, 32), 'white')
for x in range(10, 22):
    for y in range(14, 18): image.putpixel((x, y), (10, 10, 10))
image.save(root/'synthetic.png')

stage = lightusd.Stage.create()
stage.meters_per_unit = 0.001
stage.up_axis = 'Z'
mesh = stage.define_prim('/Box', 'Mesh')
mesh.set('subdivisionScheme', 'none', type='token')
mesh.set('points', [(float(x), float(y), float(z)) for z in (0, 21) for y in (0, 42) for x in (0, 63)], type='point3f[]')
faces = [0,2,3,1,4,5,7,6,0,1,5,4,2,6,7,3,0,4,6,2,1,3,7,5]
mesh.set('faceVertexCounts', [4]*6, type='int[]')
mesh.set('faceVertexIndices', faces, type='int[]')
mesh.set('primvars:st', [(float(u), float(v)) for u, v in [(0,0),(1,0),(1,1),(0,1)]*6], type='texCoord2f[]')
stage.prim_at('/Box').attribute('primvars:st').set_metadata('interpolation', 'faceVarying')
mat = stage.define_prim('/Skin', 'Material')
mat.declare('outputs:surface', 'token')
surface = stage.define_prim('/Skin/Surface', 'Shader')
surface.set('info:id', 'UsdPreviewSurface', type='token', uniform=True)
surface.declare('outputs:surface', 'token')
surface.declare('inputs:diffuseColor', 'color3f')
tex = stage.define_prim('/Skin/Tex', 'Shader')
tex.set('info:id', 'UsdUVTexture', type='token', uniform=True)
tex.set('inputs:file', './synthetic.png', type='asset')
for name in ('wrapS', 'wrapT'): tex.set('inputs:' + name, 'repeat', type='token')
tex.declare('inputs:st', 'float2')
tex.declare('outputs:rgb', 'float3')
reader = stage.define_prim('/Skin/UV', 'Shader')
reader.set('info:id', 'UsdPrimvarReader_float2', type='token', uniform=True)
reader.set('inputs:varname', 'st', type='string')
reader.declare('outputs:result', 'float2')
stage.prim_at('/Skin/Tex').attribute('inputs:st').connect('/Skin/UV.outputs:result')
stage.prim_at('/Skin/Surface').attribute('inputs:diffuseColor').connect('/Skin/Tex.outputs:rgb')
stage.prim_at('/Skin').attribute('outputs:surface').connect('/Skin/Surface.outputs:surface')
stage.prim_at('/Box').add_relationship('material:binding', ['/Skin'])
stage.set_default_prim('Box')
usdc_bytes = stage.export_usdc()
stage.close()
write_usdz(root/'capture.usdz', [('source.usdc', usdc_bytes), ('synthetic.png', (root/'synthetic.png').read_bytes())])
