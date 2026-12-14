# SPDX-License-Identifier: GPL-3.0-or-later
"""Deterministic measured close-up candidates and texture-free highlighted views."""
from collections import defaultdict
import math
from pathlib import Path

import bpy
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree
import evidence

SIDES=('pos_x','neg_x','pos_y','neg_y','pos_z','neg_z')
LABELS=dict(zip(SIDES,('Right side (+X)','Left side (-X)','Far side (+Y)','Near side (-Y)',
                       'Upper side (+Z)','Underside (-Z)')))
REASONS={'inferred_fill':'not captured; reconstructed (inferred)',
         'surface_lumpy':'surface lumpy (local roughness/curvature anomaly)',
         'fine_feature':'fine feature likely (small concave geometry)',
         'dark_texture':'fine feature likely (dark texture cluster)',
         'size_check':'scan envelope differs from reference; include a ruler'}


def analyse(obj,source,bm,stats,reference,limit,labels):
    bm.verts.ensure_lookup_table();bm.verts.index_update()
    bm.faces.ensure_lookup_table();bm.faces.index_update();bm.normal_update()
    coords=np.array([tuple(v.co) for v in bm.verts])
    lower,upper=coords.min(0),coords.max(0)
    centre=(lower+upper)/2;extent=upper-lower
    longest=float(extent.max())
    if not longest>0:
        raise ValueError('advice requires nonzero geometry')
    areas=np.array([f.calc_area() for f in bm.faces])
    median=float(np.median(areas[areas>0]))
    centres=np.array([tuple(f.calc_center_median()) for f in bm.faces])
    groups={}
    warnings=[]
    half_extent=np.maximum(extent/2,1e-6)
    def side(point):
        relative=(np.array(point)-centre)/half_extent
        axis=int(np.argmax(np.abs(relative)))
        return SIDES[axis*2+(1 if relative[axis]<0 else 0)]
    rel_all=(centres-centre)/half_extent
    axes_all=np.argmax(np.abs(rel_all),axis=1)
    neg_all=rel_all[np.arange(len(centres)),axes_all]<0
    side_idx=axes_all*2+neg_all.astype(np.int64)
    side_totals=np.bincount(side_idx,weights=areas,minlength=6)
    def add(code,faces,score,details):
        faces=sorted(set(int(i) for i in faces))
        if not faces:return
        point=np.average(centres[faces],axis=0,weights=areas[faces])
        direction=side(point)
        key=(code,direction)
        if key not in groups:
            groups[key]={'code':code,'side':direction,'faces':set(),'score':score,'details':details}
        groups[key]['faces'].update(faces)
        if score>groups[key]['score']:
            groups[key]['details']=details
        groups[key]['score']=max(groups[key]['score'],score)

    textured=False
    mask=None
    try:
        classification=evidence.classify(source,.12)
        mask=source.data.attributes.get('filled')
        textured=True
    except ValueError:
        classification=None
        warnings.append('Texture evidence unavailable; geometry heuristics only.')
    mask_vals=None
    if mask is not None:
        mask_vals=np.empty(len(mask.data),dtype=np.int32)
        mask.data.foreach_get('value',mask_vals)
    coarse=defaultdict(list)
    for fi,f in enumerate(bm.faces):
        if areas[fi]>median*20 and max(abs(x) for x in f.normal)>.75:
            coarse[SIDES[int(side_idx[fi])]].append(fi)
    total_area=float(areas.sum())
    for direction,faces in coarse.items():
        faces_arr=np.array(faces,dtype=np.int64)
        face_area_sum=float(areas[faces_arr].sum())
        if mask_vals is not None:
            valid_m=faces_arr<len(mask_vals)
            supported=float(areas[faces_arr[valid_m]][mask_vals[faces_arr[valid_m]]==1].sum())
        else:
            supported=0.0
        fraction=float(supported/face_area_sum)
        total_side=float(side_totals[SIDES.index(direction)])
        coverage=float(face_area_sum/max(total_side,1e-12))
        affected=float(face_area_sum/total_area)
        score=min(99,round(70+10*fraction+12*coverage+8*math.sqrt(affected)))
        add('inferred_fill',faces,score,
            {'coarseAreaMm2':round(face_area_sum,6),'coarseCoverageFraction':round(coverage,6),'textureFilledFraction':round(fraction,6),
             'method':'large near-axis faces versus median tessellation; saturation supports but does not prove fill'})
    # Fit each connected opening, rather than aiming at its incident walls.
    boundary=[e for e in bm.edges if e.is_boundary]
    incident=defaultdict(list)
    for index,edge in enumerate(boundary):
        for v in edge.verts:incident[v.index].append(index)
    remaining=set(range(len(boundary)))
    for seed in range(len(boundary)):
        if seed not in remaining:continue
        remaining.remove(seed);stack=[seed];component=[]
        while stack:
            edge=boundary[stack.pop()];component.append(edge)
            for v in edge.verts:
                for other in incident[v.index]:
                    if other in remaining:remaining.remove(other);stack.append(other)
        vertices=sorted({v.index for e in component for v in e.verts})
        points=coords[vertices];target=points.mean(0)
        _,singular,basis=np.linalg.svd(points-target,full_matrices=False)
        if len(singular)<2 or singular[1]<1e-8:continue
        normal=basis[-1]
        # A virtual closing face winds opposite the adjacent boundary face.
        # Use that orientation when available, with the mesh envelope as fallback.
        closing=np.zeros(3)
        for edge in component:
            loop=next(loop for loop in edge.link_faces[0].loops if loop.edge==edge)
            closing+=np.cross(np.array(loop.link_loop_next.vert.co)-target,
                              np.array(loop.vert.co)-target)
        outward=closing if abs(float(normal@closing))>1e-8 else target-centre
        if float(normal@outward)<0:normal=-normal
        axis=int(np.argmax(np.abs(normal)))
        direction=SIDES[axis*2+(1 if normal[axis]<0 else 0)]
        faces={f.index for e in component for f in e.link_faces}
        groups[('boundary',seed)]={'code':'inferred_fill','side':direction,'faces':faces,'score':98,
            'details':{'method':'open boundary centroid and fitted outward plane; missing coverage inferred'},
            'points':points,'target':target,'direction':normal,
            'openingEdges':[[list(e.verts[0].co),list(e.verts[1].co)] for e in component]}

    # Local normal curvature and normal-projected neighbour residual, without fitting a product model.
    n_verts=len(bm.verts)
    n_edges=len(bm.edges)
    if 2*n_edges>3000000:
        raise ValueError('advice adjacency work cap exceeded')
    residual=np.zeros(n_verts)
    curvature=np.zeros(n_verts)
    candidates=[]
    if n_edges:
        e_u=np.array([e.verts[0].index for e in bm.edges],dtype=np.int64)
        e_v=np.array([e.verts[1].index for e in bm.edges],dtype=np.int64)
        vnormals=np.array([tuple(v.normal) for v in bm.verts],dtype=np.float64)
        deg=np.bincount(e_u,minlength=n_verts)+np.bincount(e_v,minlength=n_verts)
        safe_deg=np.maximum(deg,1)
        nbr_sum=np.column_stack((
            np.bincount(e_u,weights=coords[e_v,0],minlength=n_verts)+np.bincount(e_v,weights=coords[e_u,0],minlength=n_verts),
            np.bincount(e_u,weights=coords[e_v,1],minlength=n_verts)+np.bincount(e_v,weights=coords[e_u,1],minlength=n_verts),
            np.bincount(e_u,weights=coords[e_v,2],minlength=n_verts)+np.bincount(e_v,weights=coords[e_u,2],minlength=n_verts),
        ))
        residual_all=np.abs(np.einsum('ij,ij->i',coords-nbr_sum/safe_deg[:,None],vnormals))
        edge_len=np.linalg.norm(coords[e_u]-coords[e_v],axis=1)
        edge_ang=np.arccos(np.clip(np.einsum('ij,ij->i',vnormals[e_u],vnormals[e_v]),-1.0,1.0))
        len_sum=np.bincount(e_u,weights=edge_len,minlength=n_verts)+np.bincount(e_v,weights=edge_len,minlength=n_verts)
        ang_sum=np.bincount(e_u,weights=edge_ang,minlength=n_verts)+np.bincount(e_v,weights=edge_ang,minlength=n_verts)
        curvature_all=(ang_sum/safe_deg)/np.maximum(len_sum/safe_deg,1e-6)
        ineligible=np.array([v.is_boundary for v in bm.verts],dtype=bool)
        ineligible|=(deg==0)
        pi_4=math.pi/4
        concave_limit=longest*.2
        for ei,e in enumerate(bm.edges):
            if e.is_manifold:
                ang=e.calc_face_angle_signed()
                if abs(ang)>pi_4:
                    ineligible[e_u[ei]]=True
                    ineligible[e_v[ei]]=True
                if ang<-.3 and edge_len[ei]<concave_limit:
                    candidates.append(e)
        eligible_mask=~ineligible
        residual=np.where(eligible_mask,residual_all,0.0)
        curvature=np.where(eligible_mask,curvature_all,0.0)
        res_thresh=max(.1,longest*.002)
        for i in np.flatnonzero(eligible_mask&(residual>res_thresh)):
            v=bm.verts[int(i)]
            nbrs=[e.other_vert(v).index for e in v.link_edges]
            local=float(np.median(curvature[nbrs]))
            if abs(curvature[i]-local)>max(.015,local*.15):
                add('surface_lumpy',[f.index for f in v.link_faces],
                    min(84,round(72+residual[i]/longest*100)),
                    {'normalResidualMm':round(float(residual[i]),6),'curvaturePerMm':round(float(curvature[i]),6),
                     'method':'local normal curvature variation; smooth intentional details may also trigger'})

    # Small connected concave edges distinguish blind pockets/holes from convex outside corners.
    incident=defaultdict(list)
    for index,e in enumerate(candidates):
        for v in e.verts:incident[v.index].append(index)
    remaining=set(range(len(candidates)))
    for seed in range(len(candidates)):
        if seed not in remaining:continue
        remaining.remove(seed);stack=[seed];component=[]
        while stack:
            index=stack.pop();component.append(candidates[index])
            for v in candidates[index].verts:
                for other in incident[v.index]:
                    if other in remaining:remaining.remove(other);stack.append(other)
        points=np.array([tuple(v.co) for e in component for v in e.verts])
        if len(component)>=3 and np.ptp(points,axis=0).max()<longest*.35:
            add('fine_feature',[f.index for e in component for f in e.link_faces],68,
                {'concaveEdges':len(component),'method':'small connected sharp concavity; possible port, hole or seam'})
    if textured:
        try:
            sampled=evidence.samples(source,2000,0,texture=True)
            found=evidence.clusters(sampled,.32,max(.4,longest*.015),4)
            small_clusters=[cluster for cluster in found if max(cluster['extentsMm'])<=longest*.25]
            if small_clusters:
                tree=BVHTree.FromBMesh(bm)
                for cluster in small_clusters:
                    hit=tree.find_nearest(Vector(cluster['centreMm']))
                    if hit[0] is None:continue
                    fi=hit[2]
                    if (mask_vals is not None and fi<len(mask_vals) and mask_vals[fi]==1) or areas[fi]>median*20:continue
                    add('dark_texture',[fi],62,{'samples':cluster['samples'],'method':'dark texture cluster; may be marking, shadow or fine feature'})
        except ValueError:
            warnings.append('Texture clustering reached its work cap; no texture-cluster targets emitted.')
    comparison=None
    if reference is not None:
        errors=[a-b for a,b in zip(stats['boxExtentsMm'],reference)]
        comparison={'referenceMm':reference,'boxExtentsMm':stats['boxExtentsMm'],'errorMm':errors}
        if any(abs(e)>max(.3,r*.01) for e,r in zip(errors,reference)):
            axis=int(np.argmin(extent))
            faces=[f.index for f in bm.faces if f.normal[axis]>.75]
            if not faces:
                best=max(f.normal[axis] for f in bm.faces)
                faces=[f.index for f in bm.faces if f.normal[axis]>=best-1e-6]
            add('size_check',faces,40,{'method':'oriented-box discrepancy; reference dimensions are declarations'})
    ranked=sorted(groups.values(),key=lambda g:(-g['score'],SIDES.index(g['side']),g['code']))
    # One view per side; preserve the strongest reason and its measured region.
    selected=[];seen=set()
    for group in ranked:
        if group['side'] in seen:continue
        seen.add(group['side']);faces=sorted(group.pop('faces'))
        points=group.get('points')
        if points is None:points=np.array([tuple(v.co) for i in faces for v in bm.faces[i].verts])
        target=group.get('target')
        if target is None:target=np.average(centres[faces],axis=0,weights=areas[faces])
        axis=SIDES.index(group['side'])//2;direction=[0,0,0]
        direction[axis]=-1 if group['side'].startswith('neg') else 1
        direction=group.get('direction',direction)
        direction=[round(float(x),6) for x in direction]
        distance=max(50,float(np.linalg.norm(extent))*1.5,float(np.linalg.norm(np.ptp(points,axis=0)))*4)
        selected.append({'rank':len(selected)+1,'label':labels.get(group['side'],LABELS[group['side']]),
                         'labelSource':'caller' if group['side'] in labels else 'input-axis-default',
                         'side':group['side'],'reasonCode':group['code'],'reason':REASONS[group['code']],
                         'viewDirection':direction,'targetMm':[round(float(x),6) for x in target],
                         'distanceMm':round(distance,6),'expectedBenefitScore':group['score'],
                         'regionBoundsMm':{'min':points.min(0).round(6).tolist(),'max':points.max(0).round(6).tolist()},
                         'evidence':{**group['details'],'faces':len(faces),'heuristic':True},'_faces':faces,
                         '_openingEdges':group.get('openingEdges',[])})
        if len(selected)>=limit:break
    return {'schemaVersion':1,'coordinateFrame':'input axes; target-to-camera view direction; mm',
            'targets':selected,'specComparison':comparison,'regionClassification':classification,
            'warnings':warnings,'limitations':['Heuristic priorities, not proof of capture history or product anatomy.',
                'Distance is a geometry-based starting point, not a calibrated phone focus distance.',
                'Smooth intentional curvature, markings and shadows can resemble defects.'],
            'previewOnly':True,'provesPhysicalAccuracy':False}


def render_target(obj,bm,target,path,resolution,core):
    bm.to_mesh(obj.data)
    obj.data.materials.clear()
    for name,colour in [('neutral',(.55,.55,.55,1)),('highlight',(1,.24,.025,1))]:
        material=bpy.data.materials.new(name);material.diffuse_color=colour;material.use_nodes=False
        obj.data.materials.append(material)
    faces=target.pop('_faces')
    opening=target.pop('_openingEdges')
    mat_idx=np.zeros(len(obj.data.polygons),dtype=np.int32)
    if not opening and faces:
        mat_idx[list(faces)]=1
    obj.data.polygons.foreach_set('material_index',mat_idx)
    obj.data.update()
    scene=bpy.context.scene;scene.render.engine='BLENDER_WORKBENCH'
    scene.display.shading.light='STUDIO';scene.display.shading.color_type='MATERIAL'
    scene.display.shading.show_shadows=False;scene.display.shading.show_cavity=False
    scene.display.shading.show_specular_highlight=False
    scene.display.shading.background_type='WORLD';scene.world.color=(.08,.08,.08)
    scene.render.resolution_x=scene.render.resolution_y=resolution;scene.render.resolution_percentage=100
    scene.render.image_settings.file_format='PNG';scene.render.image_settings.color_mode='RGBA'
    scene.render.film_transparent=False
    camera_data=bpy.data.cameras.new('advice');camera=bpy.data.objects.new('advice',camera_data)
    scene.collection.objects.link(camera);scene.camera=camera
    point=Vector(target['targetMm']);direction=Vector(target['viewDirection'])
    camera.location=point+direction*target['distanceMm'];camera.rotation_euler=(point-camera.location).to_track_quat('-Z','Y').to_euler()
    bounds=target['regionBoundsMm'];region=(Vector(bounds['max'])-Vector(bounds['min'])).length
    bbox=np.array([corner[:] for corner in obj.bound_box],dtype=np.float64)
    overall=float(np.ptp(bbox,axis=0).max())
    rim=None
    if opening:
        curve=bpy.data.curves.new('opening-rim','CURVE');curve.dimensions='3D'
        curve.bevel_depth=target.pop('_markerRadiusMm',max(overall*.004,.001));curve.bevel_resolution=0
        curve.materials.append(obj.data.materials[1])
        for ends in opening:
            spline=curve.splines.new('POLY');spline.points.add(1)
            for point,co in zip(spline.points,ends):point.co=(*co,1)
        rim=bpy.data.objects.new('opening-rim',curve);scene.collection.objects.link(rim)
    camera_data.type='ORTHO';camera_data.ortho_scale=max(region*1.25,overall*.65,.1)
    camera_data.clip_start=.001;camera_data.clip_end=target['distanceMm']+overall*4
    path=Path(path);path.parent.mkdir(exist_ok=True,parents=True)
    scene.render.filepath=str(path);bpy.ops.render.render(write_still=True);core.strip_png_metadata(path)
    bpy.data.objects.remove(camera,do_unlink=True)
    if rim is not None:
        bpy.data.objects.remove(rim,do_unlink=True)
        bpy.data.curves.remove(curve)
