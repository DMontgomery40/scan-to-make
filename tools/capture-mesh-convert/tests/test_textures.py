"""Synthetic packaged textures; independent OBJ/MTL checks, no personal captures."""
import hashlib
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import zipfile

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
from convert import convert
from make_fixtures import add_box, BOX_FACES, write_usdz
try:
    from PIL import Image
except ImportError:
    Image = None
import lightusd


@unittest.skipUnless(Image is not None, "Pillow absent; install converter requirements for texture tests")
class TextureTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)
        self.source = self.base/'source'
        self.source.mkdir()
        self.output = self.base/'out'
        self.output.mkdir()

    def fixture(self, mode='faceVarying', indexed=True, reflected=False,
                kind='PNG', bad=None, multiple=False, inherited=False, concave=False, wraps=None, outside=False, wrap_metadata=None,
                surface_maps=None):
        texture = self.source/('colour.png' if kind == 'PNG' else 'colour.jpg')
        image = Image.new('RGB',(2,2))
        image.putdata([(255,0,0),(0,255,0),(0,0,255),(255,255,0)])
        if wrap_metadata:
            from PIL.PngImagePlugin import PngInfo
            info = PngInfo()
            for name,value in wrap_metadata.items():
                info.add_text(name,value)
            image.save(texture,format=kind,pnginfo=info)
        else:
            image.save(texture,format=kind)
        count = {'faceVarying':24,'vertex':8,'varying':8,'uniform':6,'constant':1}[mode]
        if concave:
            count = 6
        values = [(i/(count+1),1-i/(count+1)) for i in range(count)]
        if outside:
            values[0] = (-.25,1.25)

        stage = lightusd.Stage.create()
        stage.meters_per_unit = 0.01
        stage.up_axis = 'Z'
        mesh = add_box(stage, '/Box')
        if concave:
            mesh.set('points', [(float(x), float(y), 0.0) for x, y in [(0,0),(2,0),(2,1),(1,1),(1,2),(0,2)]], type='point3f[]')
            mesh.set('faceVertexCounts', [6], type='int[]')
            mesh.set('faceVertexIndices', list(range(6)), type='int[]')
        if reflected:
            mesh.set('xformOp:scale', (-1.0, 1.0, 1.0), type='float3')
            mesh.set('xformOpOrder', ['xformOp:scale'], type='token[]', uniform=True)
        uv_vals = [(float(u), float(v)) for u, v in (values[::-1] if indexed else values)]
        mesh.set('primvars:uvCapture', uv_vals, type='texCoord2f[]')
        stage.prim_at('/Box').attribute('primvars:uvCapture').set_metadata('interpolation', mode)
        if indexed:
            stage.prim_at('/Box').set('primvars:uvCapture:indices', list(range(count-1, -1, -1)), type='int[]')
        if bad == 'indices':
            stage.prim_at('/Box').set('primvars:uvCapture:indices', [99]*count, type='int[]')
        if bad == 'cardinality':
            stage.prim_at('/Box').set('primvars:uvCapture', [(0.0, 0.0)], type='texCoord2f[]')
            if 'primvars:uvCapture:indices' in stage.prim_at('/Box').attributes:
                stage.prim_at('/Box').attribute('primvars:uvCapture:indices').block()
        if bad == 'nan':
            stage.prim_at('/Box').set('primvars:uvCapture', [(float('nan'), 0.0)]*count, type='texCoord2f[]')
            if 'primvars:uvCapture:indices' in stage.prim_at('/Box').attributes:
                stage.prim_at('/Box').attribute('primvars:uvCapture:indices').block()
        if bad == 'animated':
            stage.prim_at('/Box').set('primvars:uvCapture', [(0.0, 0.0)]*count, type='texCoord2f[]', time=1.0)
        mat = stage.define_prim('/Material', 'Material')
        mat.declare('outputs:surface', 'token')
        surface = stage.define_prim('/Material/Surface', 'Shader')
        surface.set('info:id', 'UsdPreviewSurface', type='token', uniform=True)
        surface.declare('outputs:surface', 'token')
        surface.declare('inputs:diffuseColor', 'color3f')
        tex = stage.define_prim('/Material/Texture', 'Shader')
        tex.set('info:id', 'UsdUVTexture', type='token', uniform=True)
        for name, value in (wraps or {}).items():
            tex.set('inputs:' + name, value, type='token')
        tex.set('inputs:file', './' + texture.name, type='asset')
        tex.declare('inputs:st', 'float2')
        tex.declare('outputs:rgb', 'float3')
        reader = stage.define_prim('/Material/UV', 'Shader')
        reader.set('info:id', 'UsdPrimvarReader_float2', type='token', uniform=True)
        reader.set('inputs:varname', 'uvCapture', type='string')
        reader.declare('outputs:result', 'float2')
        stage.prim_at('/Material/Texture').attribute('inputs:st').connect('/Material/UV.outputs:result')
        stage.prim_at('/Material/Surface').attribute('inputs:diffuseColor').connect('/Material/Texture.outputs:rgb')
        stage.prim_at('/Material').attribute('outputs:surface').connect('/Material/Surface.outputs:surface')
        extra_assets = {}
        for role, output, varname in (surface_maps or []):
            simg = Image.new('RGB' if output == 'rgb' else 'L', (4,4), (128,128,255) if output == 'rgb' else 200)
            spath = self.source / f'{role}.png'
            simg.save(spath)
            extra_assets[f'{role}.png'] = spath.read_bytes()
            shader = stage.define_prim(f'/Material/{role}_texture', 'Shader')
            shader.set('info:id', 'UsdUVTexture', type='token', uniform=True)
            shader.set('inputs:file', f'./{role}.png', type='asset')
            shader.set('inputs:sourceColorSpace', 'raw', type='token')
            if role == 'normal':
                shader.set('inputs:scale', (2.0, 2.0, 2.0, 2.0), type='float4')
                shader.set('inputs:bias', (-1.0, -1.0, -1.0, -1.0), type='float4')
            shader.declare('inputs:st', 'float2')
            shader.declare('outputs:' + output, 'float3' if output == 'rgb' else 'float')
            uv_path = '/Material/UV'
            if varname != 'uvCapture':
                uv_path = f'/Material/{role}_uv'
                uv_sh = stage.define_prim(uv_path, 'Shader')
                uv_sh.set('info:id', 'UsdPrimvarReader_float2', type='token', uniform=True)
                uv_sh.set('inputs:varname', varname, type='string')
                uv_sh.declare('outputs:result', 'float2')
            stage.prim_at(f'/Material/{role}_texture').attribute('inputs:st').connect(f'{uv_path}.outputs:result')
            kind_ = 'normal3f' if role == 'normal' else 'float'
            stage.prim_at('/Material/Surface').declare('inputs:' + role, kind_)
            stage.prim_at('/Material/Surface').attribute('inputs:' + role).connect(f'/Material/{role}_texture.outputs:{output}')
        stage.prim_at('/Box').add_relationship('material:binding', ['/Material'])
        if bad == 'graph':
            stage.prim_at('/Material/Texture').set('inputs:scale', (2.0, 1.0, 1.0, 1.0), type='float4')
        if bad == 'hole':
            stage.prim_at('/Box').set('holeIndices', [0], type='int[]')
        if bad == 'late_geometry':
            broken = add_box(stage, '/Broken')
            broken.set('faceVertexIndices', [99]*24, type='int[]')
        if bad == 'missing_uv':
            stage.prim_at('/Box').remove_property('primvars:uvCapture')
        if multiple:
            second = add_box(stage, '/Second')
            second.set('xformOp:translate', (5.0, 0.0, 0.0), type='double3')
            second.set('xformOpOrder', ['xformOp:translate'], type='token[]', uniform=True)
            second.set('primvars:uvCapture', [(0.0, 0.0)]*8, type='texCoord2f[]')
            stage.prim_at('/Second').attribute('primvars:uvCapture').set_metadata('interpolation', 'vertex')
            stage.prim_at('/Second').add_relationship('material:binding', ['/Material'])
            add_box(stage, '/Unbound')
        if inherited:
            parent = stage.define_prim('/Parent', 'Xform')
            parent.set('primvars:uvCapture', [(0.25, 0.75)], type='texCoord2f[]')
            stage.prim_at('/Parent').attribute('primvars:uvCapture').set_metadata('interpolation', 'constant')
            add_box(stage, '/Parent/Child')
            stage.prim_at('/Parent').add_relationship('material:binding', ['/Material'])
            stage.prim_at('/Material').set('inputs:frame:stPrimvarName', 'uvCapture', type='string')
            stage.prim_at('/Material/UV').attribute('inputs:varname').connect('/Material.inputs:frame:stPrimvarName')
        stage.set_default_prim('Box')
        package = self.base/'capture.usdz'
        if bad in ('external', 'missing'):
            stage.prim_at('/Material/Texture').set('inputs:file', str(texture if bad == 'external' else self.source/'absent.png'), type='asset')
            usdc_bytes = stage.export_usdc()
            stage.close()
            write_usdz(package, [('root.usdc', usdc_bytes)])
        else:
            usdc_bytes = stage.export_usdc()
            stage.close()
            entries = [('root.usdc', usdc_bytes), (texture.name, texture.read_bytes())]
            for ename, ebytes in sorted(extra_assets.items()):
                entries.append((ename, ebytes))
            write_usdz(package, entries)
        return package, texture, values

    def decode(self,path):
        vertices,uvs,faces,assignments = [],[],[],[]
        material = None
        for line in path.read_text().splitlines():
            fields = line.split()
            if fields[0] == 'v': vertices.append(tuple(map(float,fields[1:])))
            elif fields[0] == 'vt': uvs.append(tuple(map(float,fields[1:])))
            elif fields[0] == 'usemtl': material = fields[1]
            elif fields[0] == 'f':
                faces.append([tuple(int(i)-1 for i in f.split('/')) for f in fields[1:]])
                assignments.append(material)
        return vertices,uvs,faces,assignments

    def test_geometry_only_writes_the_same_mesh_and_frame_without_textures(self):
        # #852: a Mac rebuild is mostly textures (200 MB, of which 3 MB is mesh). Geometry only gives the code engine the
        # same triangles in the same frame as a full conversion, with no texture decoded or written.
        package,_,_ = self.fixture(surface_maps=[('normal','rgb','uvCapture'),('occlusion','r','uvCapture')])
        full = convert(package,self.output/'full.obj')
        bare = self.base/'bare'; bare.mkdir()
        geometry = convert(package,bare/'mesh.obj',geometry_only=True)
        def shape(path):
            return [line for line in Path(path).read_text().splitlines() if line.startswith(('v ','f '))]
        strip = lambda faces: [' '.join(token.split('/')[0] for token in line.split(' ')) for line in faces]
        self.assertEqual(strip(shape(bare/'mesh.obj')),strip(shape(self.output/'full.obj')))
        self.assertEqual(sorted(p.name for p in bare.iterdir()),['mesh.obj'],'no MTL, no PNG')
        for key in ('metersPerUnit','upAxis','metricQualified','unitsAuthored'):
            self.assertEqual(geometry[key],full[key],key)
        self.assertTrue(geometry['geometryOnly'])
        self.assertEqual(geometry['materials'],[])
        self.assertFalse(full.get('geometryOnly',False))

    def test_indexed_corner_uvs_survive_reflection_and_triangulation(self):
        package,texture,values = self.fixture(reflected=True)
        out = self.output/'capture.obj'
        report = convert(package,out)
        vertices,uvs,faces,_ = self.decode(out)
        self.assertTrue(report['metricQualified'])
        self.assertEqual(len(uvs),24)
        self.assertEqual(len(faces),12)
        for face in faces:
            source_face = face[0][1]//4
            for vi,ti in face:
                self.assertEqual(ti//4,source_face)
                self.assertEqual(vi,BOX_FACES[source_face][ti%4])
                self.assertAlmostEqual(uvs[ti][0],values[ti][0],places=6)
        volume = sum((vertices[f[0][0]][0]*(vertices[f[1][0]][1]*vertices[f[2][0]][2]-vertices[f[1][0]][2]*vertices[f[2][0]][1])
                      -vertices[f[0][0]][1]*(vertices[f[1][0]][0]*vertices[f[2][0]][2]-vertices[f[1][0]][2]*vertices[f[2][0]][0])
                      +vertices[f[0][0]][2]*(vertices[f[1][0]][0]*vertices[f[2][0]][1]-vertices[f[1][0]][1]*vertices[f[2][0]][0]))/6 for f in faces)
        self.assertAlmostEqual(volume,6)
        png = self.output/'capture_basecolor_0.png'
        self.assertEqual(png.read_bytes(),texture.read_bytes())
        self.assertIn('map_Kd -clamp off capture_basecolor_0.png',(self.output/'capture.mtl').read_text())
        self.assertIn('mtllib capture.mtl',out.read_text())
        for artifact in report['outputs']:
            data = (self.output/artifact['path']).read_bytes()
            self.assertEqual(artifact['sha256'],hashlib.sha256(data).hexdigest())
            self.assertEqual(artifact['bytes'],len(data))
        self.assertEqual(len(report['outputs']),3)
        with zipfile.ZipFile(package) as z:
            for layer in report['contributingLayers']:
                self.assertEqual(layer['sha256'],hashlib.sha256(z.read(layer['identifier'])).hexdigest())
        self.assertEqual(report,convert(package,out))

    def test_missing_wrap_outside_unit_square_is_not_silently_qualified(self):
        package,_,_ = self.fixture(outside=True)
        report = convert(package,self.output/'capture.obj')
        self.assertFalse(report['metricQualified'])
        self.assertTrue(any('wrapping' in u['detail'] and 'black' in u['detail']
                            for u in report['unsupportedFeatures']))
        self.assertTrue(any('wrap' in w and 'repeat' in w for w in report['warnings']))
        self.assertTrue((self.output/'capture_basecolor_0.png').exists())

    def test_explicit_repeat_accepts_outside_uvs(self):
        package,_,_ = self.fixture(outside=True,wraps={'wrapS':'repeat','wrapT':'repeat'})
        report = convert(package,self.output/'capture.obj')
        self.assertTrue(report['metricQualified'])
        self.assertEqual(report['warnings'],[])

    def test_use_metadata_black_border_and_repeat_metadata(self):
        for metadata in (None, {'wrapS':'repeat','wrapT':'repeat'}):
            with self.subTest(metadata=metadata):
                package,_,_ = self.fixture(outside=True,wraps={'wrapS':'useMetadata','wrapT':'useMetadata'},
                                           wrap_metadata=metadata)
                report = convert(package,self.output/'capture.obj')
                self.assertEqual(report['metricQualified'],metadata is not None)
                self.assertEqual(report['materials'][0]['wrapModes'],
                                 ['repeat','repeat'] if metadata else ['black','black'])

    def test_all_uv_interpolations(self):
        for mode in ('constant','uniform','vertex','varying','faceVarying'):
            with self.subTest(mode=mode):
                package,_,values = self.fixture(mode=mode,indexed=False)
                out = self.output/'capture.obj'
                convert(package,out)
                _,uvs,faces,_ = self.decode(out)
                for face in faces:
                    for vi,ti in face:
                        fi = ti//4
                        index = {'constant':0,'uniform':fi,'vertex':vi,'varying':vi,'faceVarying':ti}[mode]
                        self.assertAlmostEqual(uvs[ti][0],values[index][0],places=6)

    def test_jpeg_becomes_png_without_uv_flip(self):
        package,texture,_ = self.fixture(kind='JPEG')
        r = convert(package,self.output/'capture.obj')
        with Image.open(texture) as original,Image.open(self.output/'capture_basecolor_0.png') as output:
            self.assertEqual(output.format,'PNG')
            self.assertEqual(original.tobytes(),output.tobytes())
        self.assertEqual(r['materials'][0]['sourceFormat'],'JPEG')

    def test_normal_and_occlusion_maps_are_kept_beside_base_colour(self):
        package,_,_ = self.fixture(surface_maps=[('normal','rgb','uvCapture'),('occlusion','r','uvCapture')])
        r = convert(package,self.output/'capture.obj')
        maps = {m['role']:m for m in r['materials'][0]['surfaceMaps']}
        self.assertEqual(set(maps),{'normal','occlusion'})
        self.assertEqual(maps['normal']['textureOutput'],'capture_normal_0.png')
        self.assertEqual((maps['normal']['scale'],maps['normal']['bias']),([2,2,2,2],[-1,-1,-1,-1]))
        self.assertEqual((maps['normal']['uvPrimvar'],maps['normal']['sourceColorSpace']),('uvCapture','raw'))
        self.assertEqual(maps['occlusion']['textureOutput'],'capture_occlusion_0.png')
        for role in ('normal','occlusion'):
            data = (self.output/f'capture_{role}_0.png').read_bytes()
            self.assertEqual(data,(self.source/f'{role}.png').read_bytes())
            self.assertIn({'path':f'capture_{role}_0.png','sha256':hashlib.sha256(data).hexdigest(),'bytes':len(data)},r['outputs'])
        # The MTL stays base colour only: every OBJ reader sees what it saw before.
        mtl = (self.output/'capture.mtl').read_text()
        self.assertNotIn('normal',mtl)
        self.assertNotIn('occlusion',mtl)
        self.assertTrue(r['metricQualified'])

    def test_surface_map_on_other_uvs_is_left_out_with_a_warning(self):
        package,_,_ = self.fixture(surface_maps=[('normal','rgb','otherUVs')])
        r = convert(package,self.output/'capture.obj')
        self.assertEqual(r['materials'][0]['surfaceMaps'],[])
        self.assertTrue(any('normal map not exported' in w for w in r['warnings']),r['warnings'])
        self.assertFalse((self.output/'capture_normal_0.png').exists())
        self.assertTrue(r['metricQualified'])

    def test_multiple_mesh_uv_offsets_materials_and_reset(self):
        package,_,_ = self.fixture(multiple=True)
        r = convert(package,self.output/'capture.obj')
        _,uvs,faces,materials = self.decode(self.output/'capture.obj')
        self.assertEqual(materials,['material_0']*12+['material_1']*12+['unbound']*12)
        self.assertTrue(all(vi>=8 and ti>=24 for face in faces[12:24] for vi,ti in face))
        self.assertEqual(len(uvs),48)
        self.assertEqual(len(r['outputs']),4)

    def test_invalid_uvs_and_assets_write_nothing(self):
        for bad in ('indices','cardinality','nan','missing_uv','external','missing','late_geometry'):
            with self.subTest(bad=bad):
                package,_,_ = self.fixture(bad=bad)
                with self.assertRaises(RuntimeError):
                    convert(package,self.output/'capture.obj')
                self.assertEqual(list(self.output.iterdir()),[])

    def test_unsupported_graph_and_animated_uv_are_reported(self):
        for bad in ('graph','animated'):
            with self.subTest(bad=bad):
                package,_,_ = self.fixture(bad=bad)
                r = convert(package,self.output/'capture.obj')
                self.assertFalse(r['metricQualified'])
                self.assertIn('baseColour',[u['feature'] for u in r['unsupportedFeatures']])

    def test_concave_uvs_and_omitted_hole_corner_offsets(self):
        package,_,_ = self.fixture(concave=True)
        convert(package,self.output/'capture.obj')
        _,_,faces,_ = self.decode(self.output/'capture.obj')
        self.assertEqual(len(faces),4)
        self.assertTrue(all(vi == ti for face in faces for vi,ti in face))
        package,_,_ = self.fixture(bad='hole')
        r = convert(package,self.output/'capture.obj')
        _,_,faces,_ = self.decode(self.output/'capture.obj')
        self.assertEqual(len(faces),10)
        self.assertTrue(all(ti>=4 for face in faces for _,ti in face))
        self.assertFalse(r['metricQualified'])

    def test_inherited_uv_material_and_connected_varname(self):
        package,_,_ = self.fixture(inherited=True)
        r = convert(package,self.output/'capture.obj')
        self.assertTrue(r['metricQualified'])
        _,uvs,faces,materials = self.decode(self.output/'capture.obj')
        self.assertEqual(uvs[24:],[(.25,.75)]*24)
        self.assertEqual(materials[12:],['material_1']*12)

    def test_a_stronger_ancestor_binding_wins_over_a_descendants_own(self):
        # Expected materials are OpenUSD's ComputeBoundMaterial() answers. (root, group, mesh) bindings; * is stronger.
        cases = {('Red', None, 'Blue'): 'Blue', ('Red*', None, 'Blue'): 'Red', ('Red', 'Green*', 'Blue'): 'Green',
                 ('Red*', 'Green*', 'Blue'): 'Red', ('Red*', None, None): 'Red', ('Red', None, 'Blue*'): 'Blue',
                 # A binding to a prim that doesn't exist still counts, so nothing is bound when it wins.
                 ('Red', None, 'Gone'): None, ('Gone*', None, 'Blue'): None, ('Gone', None, 'Blue'): 'Blue'}
        colours = {'Red': (1.0, 0.0, 0.0), 'Green': (0.0, 1.0, 0.0), 'Blue': (0.0, 0.0, 1.0)}

        def binding(name):
            if name is None:
                return ''
            strength = '(bindMaterialAs = "strongerThanDescendants")' if name.endswith('*') else ''
            return f'rel material:binding = </Looks/{name.rstrip("*")}> {strength}\n'

        materials = ''.join(f'''
    def Material "{name}"
    {{
        token outputs:surface.connect = </Looks/{name}/S.outputs:surface>
        def Shader "S"
        {{
            uniform token info:id = "UsdPreviewSurface"
            color3f inputs:diffuseColor = {colour}
            token outputs:surface
        }}
    }}''' for name, colour in colours.items())
        for (root, group, mesh), expected in cases.items():
            with self.subTest(root=root, group=group, mesh=mesh):
                source = self.base/'strength.usda'
                source.write_text(f'''#usda 1.0
(
    metersPerUnit = 0.01
    upAxis = "Z"
)
def Scope "Looks"
{{{materials}
}}
def Xform "Root"
{{
    {binding(root)}
    def Xform "Group"
    {{
        {binding(group)}
        def Mesh "Triangle"
        {{
            {binding(mesh)}
            uniform token subdivisionScheme = "none"
            point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
            int[] faceVertexCounts = [3]
            int[] faceVertexIndices = [0, 1, 2]
        }}
    }}
}}
''')
                report = convert(source, self.output/'strength.obj')
                self.assertTrue(report['metricQualified'])
                self.assertEqual([(m['materialPrim'], tuple(m['colour'])) for m in report['materials']],
                                 [(f'/Looks/{expected}', colours[expected])] if expected else [])

    def test_corrupt_texture_fails_before_writing(self):
        package,_,_ = self.fixture()
        # Repackage synthetic layer and invalid image as an aligned USDZ.
        with zipfile.ZipFile(package) as z:
            blobs = {n:z.read(n) for n in z.namelist()}
        corrupt = self.base/'corrupt.usdz'
        write_usdz(corrupt, [(name, b'not an image' if name.endswith('.png') else data)
                             for name, data in blobs.items()])
        with self.assertRaises(Exception):
            convert(corrupt,self.output/'capture.obj')
        self.assertEqual(list(self.output.iterdir()),[])

    @unittest.skipUnless(os.environ.get('BLENDER'), 'set BLENDER for actual OBJ/MTL/PNG import check')
    def test_blender_imports_serialized_uvs_and_texture(self):
        package,_,_ = self.fixture()
        out = self.output/'capture.obj'
        convert(package,out)
        script = self.base/'check_import.py'
        script.write_text("""import bpy, sys
bpy.ops.object.select_all(action='SELECT')
bpy.ops.object.delete(use_global=False)
bpy.ops.wm.obj_import(filepath=sys.argv[-1],forward_axis='Y',up_axis='Z')
obj = next(o for o in bpy.context.scene.objects if o.type == 'MESH')
assert len(obj.data.polygons) == 12
assert len(obj.data.uv_layers.active.data) == 36
images = [n.image for slot in obj.material_slots for n in slot.material.node_tree.nodes
          if n.type == 'TEX_IMAGE' and n.image]
assert len(images) == 1
assert tuple(images[0].size) == (2,2)
assert images[0].filepath.endswith('capture_basecolor_0.png')
""")
        result = subprocess.run([os.environ['BLENDER'],'--background','--factory-startup',
                                 '--python-exit-code','1','--python',str(script),'--',str(out)],
                                capture_output=True,text=True)
        self.assertEqual(result.returncode,0,result.stdout+result.stderr)

    def test_cli_report_cannot_overwrite_artifacts(self):
        package,_,_ = self.fixture()
        for report in (package,self.output/'capture.obj',self.output/'capture.mtl',self.output/'capture_basecolor_0.png'):
            result = subprocess.run([sys.executable,str(HERE/'convert.py'),str(package),'--out',str(self.output/'capture.obj'),
                                     '--report',str(report)],capture_output=True)
            self.assertEqual(result.returncode,2)
            self.assertEqual(list(self.output.iterdir()),[])


if __name__ == '__main__':
    unittest.main()
