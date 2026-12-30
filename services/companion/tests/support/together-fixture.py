"""Generate independent scan, working arrangement and print layout for gallery tests.
Use cuboids and wedges with several orientations, captured units and origins.
"""
import json
from pathlib import Path
import struct
import sys
import zipfile

import lightusd
sys.path.insert(0, str(Path(__file__).resolve().parents[4]/"tools/capture-mesh-convert"))
from make_fixtures import _package, _units, add_box, BOX_FACES, BOX_POINTS


def box(at, size):
    x, y, z = at
    u, v, w = size
    points = [(x+a*u,y+b*v/2,z+c*w/3) for a,b,c in BOX_POINTS]
    triangles = []
    for a,b,c,d in BOX_FACES:
        triangles.extend(((a,b,c),(a,c,d)))
    return points, triangles


def stl(path, pieces):
    data = bytearray(80)
    data.extend(struct.pack("<I",sum(len(t) for _,t in pieces)))
    for points, triangles in pieces:
        for face in triangles:
            data.extend(struct.pack("<12fH",0,0,0,*(v for i in face for v in points[i]),0))
    path.write_bytes(data)


def wedge(stage, width, up):
    # A non-centred triangular prism. Its far corner is deliberately absent
    # so a reflection or a re-centred bounding box cannot pass as a fit.
    points = [(x,y,z) for y in (0,8) for x,z in ((0,0), (width,0), (2,10))]
    if up == "Y":
        points = [(x/10,z/10,-y/10) for x,y,z in points]
    _units(stage, .01 if up == "Y" else .001, up)
    mesh = stage.define_prim("/Wedge", "Mesh")
    mesh.set("points", points, type="point3f[]")
    mesh.set("faceVertexCounts", [3,3,4,4,4], type="int[]")
    mesh.set("faceVertexIndices", [0,1,2, 3,5,4, 0,3,4,1, 1,4,5,2, 2,5,3,0], type="int[]")
    mesh.set("subdivisionScheme", "none", type="token")


def create(root, width, offset, view=None):
    root.mkdir(parents=True,exist_ok=True)
    def subject(stage):
        if view:
            return wedge(stage, width, view["up"])
        _units(stage, .001, "Z")
        add_box(stage, "/Specimen", (width, 8, 10))
    _package(subject, root/"scan.usdz")
    # The tall end piece fits against the left edge. Slicing puts both
    # pieces far away and the tall piece on its side.
    joined = [box((offset,0,0),(width+6,12,2)),box((offset,0,2),(2,12,10))]
    bed = [box((181,82,0),(width+6,12,2)),box((301,102,0),(10,12,2))]
    if view:
        u, v = view["mm"], 8*view["mm"]/width
        # Orient the assembled rails using an explicit permutation. The
        # server instead receives Euler angles for the scanned wedge.
        def orient(pt):
            return tuple(d + (pt[abs(k)-1] if k>0 else -pt[abs(k)-1])
                         for d,k in zip(view["origin"],view["perm"]))
        rails = [box((-2,-2,-2),(u+4,v+4,2)),box((-2,-2,0),(2,v+4,6))]
        joined = [([orient(pt) for pt in pts],faces) for pts,faces in rails]
        bed = [box((125,70,0),(u+4,v+4,2)),box((52,12,0),(6,v+4,2))]
        if view.get("reverse"):
            bed.reverse()
    stl(root/"built.stl",bed)
    stl(root/"use.stl",joined)
    objects = []
    for i,(points,triangles) in enumerate(bed,1):
        vertices = "".join('<vertex x="%g" y="%g" z="%g"/>' % row for row in points)
        faces = "".join('<triangle v1="%d" v2="%d" v3="%d"/>' % row for row in triangles)
        objects.append(f'<object id="{i}" type="model"><mesh><vertices>{vertices}</vertices><triangles>{faces}</triangles></mesh></object>')
    with zipfile.ZipFile(root/"plate.3mf","w") as z:
        z.writestr("[Content_Types].xml", '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                   '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                   '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>')
        z.writestr("_rels/.rels", '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                   '<Relationship Id="model" Target="/3D/3dmodel.model" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>')
        z.writestr("3D/3dmodel.model",'<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources>'
                   +''.join(objects)+'</resources><build><item objectid="1"/><item objectid="2"/></build></model>')


def read(file, vertices=False):
    result = {}
    with zipfile.ZipFile(file) as z:
        for item in z.infolist():
            assert item.compress_type == zipfile.ZIP_STORED
            assert (item.header_offset+30+len(item.filename)+len(item.extra))%64 == 0
    stage=lightusd.load(str(file))
    assert stage.up_axis.upper()=='Y' and stage.meters_per_unit==1
    for p in stage.traverse():
        if p.type_name!='Mesh':
            continue
        xyz=[(x*1000,-z*1000,y*1000) for x,y,z in p.get("points")]
        if vertices:
            result[str(p.path)]=sorted(set(tuple(round(c,3) for c in pt) for pt in xyz))
        else:
            result[str(p.path)]=[[round(op(a),3) for a in zip(*xyz)] for op in (min,max)]
    stage.close()
    print(json.dumps(result))


if __name__ == "__main__":
    if sys.argv[1]=="create":
        create(Path(sys.argv[2]),int(sys.argv[3]),int(sys.argv[4]),
               json.loads(sys.argv[5]) if len(sys.argv)>5 else None)
    else:
        read(Path(sys.argv[2]), sys.argv[1]=="vertices")

