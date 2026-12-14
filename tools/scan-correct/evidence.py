# SPDX-License-Identifier: GPL-3.0-or-later
"""Texture evidence and sampled distances on a retained source mesh."""
from collections import defaultdict
from itertools import product
import math

import bpy
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree


def clipped_triangles(mesh, triangles, region, _points=None):
    """Clip in barycentric coordinates so both surface density and UVs survive."""
    if _points is not None:
        points = _points
    else:
        n_tris = len(triangles)
        if not n_tris:
            raise ValueError('region contains no surface area')
        n_verts = len(mesh.vertices)
        verts_f32 = np.empty(n_verts * 3, dtype=np.float32)
        mesh.vertices.foreach_get('co', verts_f32)
        verts = verts_f32.astype(np.float64).reshape(n_verts, 3)
        if isinstance(triangles, np.ndarray):
            tri_verts = triangles
        elif n_tris == len(mesh.loop_triangles):
            tri_verts = np.empty(n_tris * 3, dtype=np.int32)
            mesh.loop_triangles.foreach_get('vertices', tri_verts)
            tri_verts = tri_verts.reshape(n_tris, 3)
        else:
            tri_verts = np.array([tri.vertices[:] for tri in triangles], dtype=np.int32)
        points = verts[tri_verts]
    if not len(points):
        raise ValueError('region contains no surface area')
    low, high = np.array(region[0], dtype=np.float64), np.array(region[1], dtype=np.float64)
    tri_min = points.min(1)
    tri_max = points.max(1)
    candidates = np.flatnonzero(((tri_max >= low) & (tri_min <= high)).all(1))
    if not len(candidates):
        raise ValueError('region contains no surface area')
    interior_mask = ((tri_min[candidates] >= low) & (tri_max[candidates] <= high)).all(1)
    eye3 = np.eye(3)
    if interior_mask.all():
        int_pts = points[candidates]
        int_areas = np.linalg.norm(
            np.cross(int_pts[:, 1] - int_pts[:, 0], int_pts[:, 2] - int_pts[:, 0]), axis=1
        ) * 0.5
        keep = int_areas > 1e-12
        n_keep = int(keep.sum())
        if n_keep > 1000000:
            raise ValueError('regional triangulation cap exceeded')
        if n_keep == 0:
            raise ValueError('region contains no surface area')
        return (
            candidates[keep].astype(np.int64),
            np.broadcast_to(eye3, (n_keep, 3, 3)).copy(),
            int_areas[keep],
        )
    int_areas = None
    if interior_mask.any():
        int_pts = points[candidates[interior_mask]]
        int_areas = np.linalg.norm(
            np.cross(int_pts[:, 1] - int_pts[:, 0], int_pts[:, 2] - int_pts[:, 0]), axis=1
        ) * 0.5
    planes = [(i, low[i], 1) for i in range(3)] + [(i, high[i], -1) for i in range(3)]
    indices, weights, areas = [], [], []
    int_pos = 0
    for index, is_int in zip(candidates, interior_mask):
        if is_int:
            area = float(int_areas[int_pos])
            int_pos += 1
            if area > 1e-12:
                indices.append(int(index)); weights.append(eye3); areas.append(area)
            if len(indices) > 1000000:
                raise ValueError('regional triangulation cap exceeded')
            continue
        triangle = points[index]; polygon = list(eye3)
        for axis, bound, sign in planes:
            clipped = []
            for a, b in zip(polygon, polygon[1:] + polygon[:1]):
                da, db = sign * ((a @ triangle)[axis] - bound), sign * ((b @ triangle)[axis] - bound)
                if da >= 0: clipped.append(a)
                if (da >= 0) != (db >= 0): clipped.append(a + (b - a) * da / (da - db))
            polygon = clipped
            if not polygon: break
        for j in range(1, len(polygon) - 1):
            bary = np.array([polygon[0], polygon[j], polygon[j + 1]])
            p = bary @ triangle; area = np.linalg.norm(np.cross(p[1] - p[0], p[2] - p[0])) / 2
            if area > 1e-12:
                indices.append(int(index)); weights.append(bary); areas.append(area)
            if len(indices) > 1000000: raise ValueError('regional triangulation cap exceeded')
    if not areas: raise ValueError('region contains no surface area')
    return np.array(indices), np.array(weights), np.array(areas)


def samples(obj, count, seed, texture=False, region=None):
    mesh = obj.data
    mesh.calc_loop_triangles()
    n_tris = len(mesh.loop_triangles)
    areas_f32 = np.empty(n_tris, dtype=np.float32)
    mesh.loop_triangles.foreach_get('area', areas_f32)
    areas = areas_f32.astype(np.float64)
    if not n_tris or areas.sum() <= 0:
        raise ValueError('source has no surface area')
    rng = np.random.default_rng(seed)
    selected = rng.choice(n_tris, size=count, p=areas / areas.sum())
    bary = rng.random((count, 2))
    root = np.sqrt(bary[:, 0])
    weights = np.column_stack((1 - root, root * (1 - bary[:, 1]), root * bary[:, 1]))
    n_verts = len(mesh.vertices)
    verts_f32 = np.empty(n_verts * 3, dtype=np.float32)
    mesh.vertices.foreach_get('co', verts_f32)
    verts = verts_f32.astype(np.float64).reshape(n_verts, 3)
    tri_verts = np.empty(n_tris * 3, dtype=np.int32)
    mesh.loop_triangles.foreach_get('vertices', tri_verts)
    tri_verts = tri_verts.reshape(n_tris, 3)
    if region is not None:
        indices, clipped, reg_areas = clipped_triangles(mesh, tri_verts, region, _points=verts[tri_verts])
        selected = rng.choice(len(indices), size=count, p=reg_areas / reg_areas.sum())
        weights = np.einsum('ni,nij->nj', weights, clipped[selected])
        selected = indices[selected]
    uv_layer = mesh.uv_layers.active
    if texture and uv_layer is None:
        raise ValueError('texture sampling requires source UVs')
    poly_indices = np.empty(n_tris, dtype=np.int32)
    mesh.loop_triangles.foreach_get('polygon_index', poly_indices)
    xyz = np.einsum('ni,nij->nj', weights, verts[tri_verts[selected]])
    xyz_list = xyz.tolist()
    face_list = poly_indices[selected].tolist()
    if not texture:
        return [{'pointMm': pt, 'face': fi} for pt, fi in zip(xyz_list, face_list)]
    if count == 0:
        return []
    tri_loops = np.empty(n_tris * 3, dtype=np.int32)
    mesh.loop_triangles.foreach_get('loops', tri_loops)
    tri_loops = tri_loops.reshape(n_tris, 3)
    uv_f32 = np.empty(len(uv_layer.data) * 2, dtype=np.float32)
    uv_layer.data.foreach_get('uv', uv_f32)
    uvs = uv_f32.astype(np.float64).reshape(-1, 2)
    sel_uv = np.einsum('ni,nij->nj', weights, uvs[tri_loops[selected]])
    images = {}
    override = obj.get('texture_override')

    def load_image(image):
        if image.name not in images:
            width, height = image.size
            if not width or not height or width * height > 16777216:
                raise ValueError('texture missing or exceeds 16M pixels')
            buf = np.empty(width * height * 4, dtype=np.float32)
            image.pixels.foreach_get(buf)
            images[image.name] = buf.reshape(height, width, 4)
        return images[image.name]

    if override:
        pixels = load_image(bpy.data.images[override])
        uv_w = np.mod(sel_uv, 1.0)
        h, w = pixels.shape[0], pixels.shape[1]
        xs = np.minimum((uv_w[:, 0] * w).astype(np.int64), w - 1)
        ys = np.minimum((uv_w[:, 1] * h).astype(np.int64), h - 1)
        rgb_list = pixels[ys, xs, :3].tolist()
    else:
        mat_indices = np.empty(n_tris, dtype=np.int32)
        mesh.loop_triangles.foreach_get('material_index', mat_indices)
        sel_mats = mat_indices[selected]
        unique_mats = np.unique(sel_mats)
        mat_info = {}
        for mi in unique_mats.tolist():
            mat = mesh.materials[mi] if mi < len(mesh.materials) else None
            nodes = [n for n in mat.node_tree.nodes if n.type == 'TEX_IMAGE' and n.image] if mat and mat.use_nodes else []
            if len(nodes) != 1:
                raise ValueError('source face needs one base-colour texture image')
            image, extension = nodes[0].image, nodes[0].extension
            mat_info[mi] = (load_image(image), extension)
        if len(mat_info) == 1:
            pixels, extension = next(iter(mat_info.values()))
            uv_w = np.mod(sel_uv, 1.0) if extension == 'REPEAT' else np.clip(sel_uv, 0.0, 1.0)
            h, w = pixels.shape[0], pixels.shape[1]
            xs = np.minimum((uv_w[:, 0] * w).astype(np.int64), w - 1)
            ys = np.minimum((uv_w[:, 1] * h).astype(np.int64), h - 1)
            rgb_list = pixels[ys, xs, :3].tolist()
        else:
            rgbs = np.empty((count, 3), dtype=np.float32)
            for mi, (pixels, extension) in mat_info.items():
                mask = sel_mats == mi
                uv_sub = sel_uv[mask]
                uv_w = np.mod(uv_sub, 1.0) if extension == 'REPEAT' else np.clip(uv_sub, 0.0, 1.0)
                h, w = pixels.shape[0], pixels.shape[1]
                xs = np.minimum((uv_w[:, 0] * w).astype(np.int64), w - 1)
                ys = np.minimum((uv_w[:, 1] * h).astype(np.int64), h - 1)
                rgbs[mask] = pixels[ys, xs, :3]
            rgb_list = rgbs.tolist()
    return [{'pointMm': pt, 'face': fi, 'rgb': rgb} for pt, fi, rgb in zip(xyz_list, face_list, rgb_list)]


def describe(points, indices):
    centre=points.mean(0)
    _,singular,axes=np.linalg.svd(points-centre,full_matrices=False)
    for axis in axes:
        if axis[np.argmax(np.abs(axis))]<0:axis*=-1
    return {'centreMm':centre.tolist(),'extentsMm':np.ptp(points,axis=0).tolist(),
            'samples':len(points),'sampleIndices':sorted(indices),
            'principalAxes':axes.tolist(),'principalSpansMm':np.ptp((points-centre)@axes.T,axis=0).tolist(),
            'principalRmsMm':(singular/np.sqrt(len(points))).tolist(),
            'extentMethod':'exact sampled bounds; not sub-pixel or physical accuracy'}


def local_contrast(data, radius):
    """Bounded approximate neighbourhood median: at most 64 candidates per point."""
    if not data:
        return np.empty(0, dtype=np.float64)
    points = np.array([s['pointMm'] for s in data], dtype=np.float64)
    values = np.array([s['rgb'] for s in data], dtype=np.float64) @ np.array([.2126, .7152, .0722])
    cells = np.floor(points / radius).astype(np.int64)
    grid = defaultdict(list)
    for i, c in enumerate(cells.tolist()):
        grid[tuple(c)].append(i)
    medians = np.empty(len(points), dtype=np.float64)
    offsets = tuple(product((-1, 0, 1), repeat=3))
    radius_sq = radius * radius
    for (cx, cy, cz), members in grid.items():
        near = []
        for dx, dy, dz in offsets:
            bucket = grid.get((cx + dx, cy + dy, cz + dz))
            if bucket:
                near.extend(bucket)
        cand = np.array(near, dtype=np.int64)[np.linspace(0, len(near) - 1, min(64, len(near)), dtype=int)]
        cand_pts = points[cand]
        cand_vals = values[cand]
        for start in range(0, len(members), 1024):
            chunk = members[start:start + 1024]
            mem_pts = points[chunk]
            diff = mem_pts[:, None, :] - cand_pts[None, :, :]
            within = np.einsum('kmj,kmj->km', diff, diff) <= radius_sq
            for idx_pos, i in enumerate(chunk):
                w = within[idx_pos]
                medians[i] = np.median(cand_vals[w]) if int(w.sum()) >= 3 else values[i]
    return medians - values


def fit_plane(data, features, ids, tolerance, fraction):
    if max(ids)>=len(features) or len(set(ids))!=len(ids):raise ValueError('invalid feature IDs')
    if len(features)>=128:raise ValueError('feature count cap exceeded')
    indices=sorted({i for fid in ids for i in features[fid]['sampleIndices']})
    points=np.array([data[i]['pointMm'] for i in indices],dtype=np.float64)
    if len(points)<3:raise ValueError('plane needs at least three observations')
    rng=np.random.default_rng(0)
    n_pts=len(points)
    triplets=np.array([rng.choice(n_pts,3,replace=False) for _ in range(512)],dtype=np.intp)
    a=points[triplets[:,0]]
    b=points[triplets[:,1]]
    c=points[triplets[:,2]]
    normals=np.cross(b-a,c-a)
    lengths=np.linalg.norm(normals,axis=1)
    valid=lengths>=1e-8
    best=np.zeros(n_pts,dtype=bool)
    if valid.any():
        unit_normals=normals[valid]/lengths[valid,None]
        offsets=np.einsum('ij,ij->i',a[valid],unit_normals)
        inliers=np.abs(points@unit_normals.T-offsets[None,:])<=tolerance
        counts=inliers.sum(axis=0)
        best_idx=int(np.argmax(counts))
        if counts[best_idx]>0:
            best=inliers[:,best_idx]
    if best.sum()<3:raise ValueError('plane observations are collinear')
    for _ in range(3):
        centre=points[best].mean(0);normal=np.linalg.svd(points[best]-centre,full_matrices=False)[2][2]
        mask=np.abs((points-centre)@normal)<=tolerance
        if mask.sum()<3:raise ValueError('plane refinement lost support')
        best=mask
    if best.mean()<fraction:raise ValueError('plane inlier fraction below requested minimum')
    item=describe(points[best],[indices[i] for i in np.flatnonzero(best)])
    rms=item['principalRmsMm']
    if rms[1]<.1*rms[0] or rms[1]<tolerance*2:raise ValueError('plane observations too nearly collinear')
    return dict(item,id=len(features),kind='fitted-plane',sourceFeatureIds=ids,
                inlierFraction=float(best.mean()),toleranceMm=tolerance,method='512 seeded plane hypotheses, least-squares refinement')


def clusters(data, threshold, link, minimum, contrast_min=0, contrast_radius_mm=1.5):
    contrast=local_contrast(data,contrast_radius_mm) if contrast_min else np.zeros(len(data))
    selected=[i for i,s in enumerate(data) if sum(a*b for a,b in zip(s['rgb'],(.2126,.7152,.0722)))<threshold or
              (contrast_min>0 and contrast[i]>=contrast_min)]
    chosen = [data[i] for i in selected]
    grid = defaultdict(list)
    points = np.array([s['pointMm'] for s in chosen], dtype=np.float64) if chosen else np.empty((0, 3), dtype=np.float64)
    cells = [tuple(c) for c in np.floor(points / link).astype(np.int64).tolist()] if len(points) else []
    for i, c in enumerate(cells):
        grid[c].append(i)
    pts_list = [tuple(p) for p in points.tolist()] if len(points) else []
    offsets = tuple(product((-1, 0, 1), repeat=3))
    link_sq = link * link
    remaining = set(range(len(points)))
    groups = []
    work = 0
    for seed in range(len(points)):
        if seed not in remaining:
            continue
        remaining.remove(seed)
        stack,group = [seed],[seed]
        while stack:
            i = stack.pop()
            cx, cy, cz = cells[i]
            px, py, pz = pts_list[i]
            for dx, dy, dz in offsets:
                bucket = grid.get((cx + dx, cy + dy, cz + dz))
                if not bucket:
                    continue
                for j in bucket:
                    work += 1
                    if work > 2000000:
                        raise ValueError('feature clustering work cap exceeded; reduce samples/link')
                    if j in remaining:
                        qx, qy, qz = pts_list[j]
                        rx, ry, rz = px - qx, py - qy, pz - qz
                        if rx * rx + ry * ry + rz * rz <= link_sq:
                            remaining.remove(j)
                            stack.append(j)
                            group.append(j)
        if len(group) >= minimum:
            subset = points[group]
            groups.append(describe(subset,[selected[i] for i in group]))
    groups.sort(key=lambda item:(-item['samples'],item['centreMm']))
    return [dict(item,id=i) for i,item in enumerate(groups[:128])]


def classify(source, saturation):
    # Stable area samples vote on source faces; unseen faces are explicitly unknown/captured.
    data = samples(source, 20000, 0, texture=True)
    n_faces = len(source.data.polygons)
    faces = np.array([item['face'] for item in data], dtype=np.int64)
    rgbs = np.array([item['rgb'] for item in data], dtype=np.float64)
    cmax = rgbs.max(axis=1)
    cmin = rgbs.min(axis=1)
    sat = (cmax - cmin) / np.maximum(cmax, 1e-10)
    totals = np.bincount(faces, minlength=n_faces)
    positives = np.bincount(faces[sat >= saturation], minlength=n_faces)
    arr = np.full(n_faces, -1, dtype=np.int32)
    observed = totals > 0
    arr[observed] = (positives[observed] * 2 > totals[observed]).astype(np.int32)
    attr = source.data.attributes.get('filled') or source.data.attributes.new('filled', 'INT', 'FACE')
    attr.data.foreach_set('value', arr)
    return {'filledFaces': int((arr == 1).sum()), 'totalFaces': len(attr.data),
            'unobservedFaces': int((~observed).sum()),
            'method': 'sampled saturation majority; heuristic, unobserved faces unclassified',
            'provesCaptureCoverage': False}


def deviation(source, current, count, seed):
    mask = source.data.attributes.get('filled')
    if mask is None:
        raise ValueError('classify_regions is required before region-split deviation')
    mask_vals = np.empty(len(mask.data), dtype=np.int32)
    mask.data.foreach_get('value', mask_vals)
    mask_list = mask_vals.tolist()
    region_names = {1: 'filled', 0: 'captured', -1: 'unknown'}
    def tree(obj):
        return BVHTree.FromPolygons([v.co for v in obj.data.vertices],
                                   [list(p.vertices) for p in obj.data.polygons],all_triangles=False)
    original_tree,corrected_tree = tree(source),tree(current)
    result = {}
    for direction,obj,target in (('source_to_corrected',source,corrected_tree),
                                 ('corrected_to_source',current,original_tree)):
        distances = {'captured':[],'filled':[],'unknown':[]}
        is_source = (obj == source)
        for item in samples(obj,count,seed):
            point = Vector(item['pointMm'])
            nearest = target.find_nearest(point)
            if nearest[0] is None:
                raise ValueError('deviation target empty')
            face = item['face'] if is_source else nearest[2]
            distances[region_names[mask_list[face]]].append(nearest[3])
        result[direction] = {region:{'samples':len(values),'meanMm':float(np.mean(values)) if values else None,
                                    'p95Mm':float(np.percentile(values,95)) if values else None,
                                    'maxMm':max(values) if values else None}
                             for region,values in distances.items()}
    return {'directions':result,'method':'two-sided area samples, not Hausdorff/physical accuracy'}
